import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Inject, Param, PayloadTooLargeException, Post } from '@nestjs/common';
import type { DataSource, EntityManager } from 'typeorm';
import type { RouteOptions } from 'fastify';
import { hash } from '../../../../packages/assembled-agent/src/files.js';
import {
  checkTransactionWorkPaths, transactionWorkBytes, transactionWorkLimits, transactionWorkRelativePath,
  type TransactionWorkSnapshot,
} from '../../../../packages/agent-protocol/src/transaction-work-files.js';
import { CONTROL_PLANE_DATA_SOURCE } from '../registry/registry.service.js';
import { activeTaskLease } from './active-task-lease.js';

type FileChange={path:string;contentBase64:string|null;sha256:string|null;size:number};
type RequestBody={leaseToken?:unknown;baseRevision?:unknown;changes?:unknown};
const limit=transactionWorkLimits;
const object=(value:unknown):value is Record<string,unknown>=>!!value && typeof value==='object' && !Array.isArray(value);

/** Only this lease-scoped upload can carry a base64-encoded working tree. */
export function transactionWorkUploadLimit(route:Pick<RouteOptions,'method'|'url'|'bodyLimit'>) {
  if(route.method==='POST' && route.url==='/internal/v1/instances/:instanceId/transaction-work-files/commit')
    route.bodyLimit=Math.ceil(limit.totalBytes/3)*4+2*1024*1024;
}

function checkedChanges(raw:unknown):FileChange[] {
  if(!Array.isArray(raw)||raw.length>limit.maxFiles*2)throw new BadRequestException('工作文件变更清单无效。');
  const seen=new Set<string>();
  let total=0;
  return raw.map(item=>{
    if(!object(item)||Object.keys(item).some(k=>k!=='path'&&k!=='contentBase64'))throw new BadRequestException('工作文件变更格式无效。');
    let path:string,bytes:Buffer|null;
    try {
      path=transactionWorkRelativePath(item.path);
      bytes=item.contentBase64===null?null:transactionWorkBytes(item.contentBase64);
    } catch(error){throw new BadRequestException((error as Error).message);}
    if(seen.has(path))throw new BadRequestException('同一提交重复指定了工作文件。');
    seen.add(path);
    const size=bytes?.length??0;
    total+=size;
    if(total>limit.totalBytes)throw new PayloadTooLargeException('提交内容超过事务工作文件容量。');
    return {path,contentBase64:item.contentBase64 as string|null,size,sha256:bytes?hash(bytes):null};
  }).sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
}

async function workScope(db:EntityManager,instanceId:string,token:unknown,write:boolean) {
  const lease=await activeTaskLease(db,instanceId,token,write?'write':'read');
  if(!lease.transactionId||!lease.workFiles)throw new ForbiddenException('当前执行租约未获事务工作文件授权。');
  // A shared lock keeps the metadata and checkout contents on one revision.
  const [owner]=await db.query<{revision:number;status:string}[]>(`SELECT work_revision AS revision,status FROM factory_transactions
    WHERE id=$1 FOR `+(write?'UPDATE':'SHARE'),[lease.transactionId]);
  if(!owner || owner.status!=='active')throw new ForbiddenException('此事务已停止接受工作文件读写。');
  return {transactionId:lease.transactionId,taskId:lease.taskId,revision:owner.revision};
}

@Controller('/internal/v1/instances/:instanceId/transaction-work-files')
export class TransactionWorkFilesController {
  constructor(@Inject(CONTROL_PLANE_DATA_SOURCE) private readonly db:DataSource){}

  @Post('checkout')
  async checkout(@Param('instanceId') instanceId:string,@Body() body:RequestBody):Promise<TransactionWorkSnapshot>{
    return this.db.transaction(async db=>{
      const scope=await workScope(db,instanceId,body?.leaseToken,false);
      if(Object.keys(body).some(k=>k!=='leaseToken'))throw new BadRequestException('工作区归属由本单租约确定。');
      const rows=await db.query<{path:string;content:Buffer;sha256:string}[]>(
        'SELECT path,content,sha256 FROM transaction_work_files WHERE transaction_id=$1 ORDER BY path',[scope.transactionId]);
      const lease=await activeTaskLease(db,instanceId,body.leaseToken);
      if(!lease.workFiles || lease.transactionId!==scope.transactionId)throw new ForbiddenException('工作文件授权已失效。');
      return {revision:scope.revision,files:rows.map(({path,content,sha256})=>({path,contentBase64:content.toString('base64'),sha256}))};
    });
  }

  @Post('commit')
  async commit(@Param('instanceId') instanceId:string,@Body() body:RequestBody) {
    return this.db.transaction(async db=>{
      const scope=await workScope(db,instanceId,body?.leaseToken,true);
      const base=body.baseRevision;
      if(Object.keys(body).some(k=>!['leaseToken','baseRevision','changes'].includes(k)) || typeof base!=='number' || !Number.isSafeInteger(base) || base<0 || base>=2147483647)
        throw new BadRequestException('请提交本单签出的工作文件版本与相对路径变更。');
      const changes=checkedChanges(body.changes), revision=base+1;
      const digest=hash(JSON.stringify(changes.map(({path,sha256})=>[path,sha256])));
      if(base!==scope.revision) {
        // A lost acknowledgement can be replayed even after a later checkout has committed.
        const [prior]=await db.query(`SELECT id FROM transaction_memory WHERE transaction_id=$1 AND kind='work_files_updated'
          AND (snapshot->>'revision')::integer=$2 AND snapshot->>'instanceId'=$3 AND snapshot->>'digest'=$4`,
          [scope.transactionId,revision,instanceId,digest]);
        if(prior)return {revision};
        throw new ConflictException('事务工作文件已更新，请从最新版本重新读取并合并变更。');
      }
      if(!changes.length)return {revision:base};
      const existing=await db.query<{path:string;size:number}[]>(
        'SELECT path,octet_length(content) AS size FROM transaction_work_files WHERE transaction_id=$1',[scope.transactionId]);
      const sizes=new Map(existing.map(f=>[f.path,f.size]));
      const deleted:string[]=[],written:FileChange[]=[];
      for(const file of changes){
        if(file.contentBase64===null){sizes.delete(file.path);deleted.push(file.path);}
        else {sizes.set(file.path,file.size);written.push(file);}
      }
      if(sizes.size>limit.maxFiles || [...sizes.values()].reduce((a,b)=>a+b,0)>limit.totalBytes)
        throw new PayloadTooLargeException('提交后的事务工作文件超过文件数或总容量限制。');
      try{checkTransactionWorkPaths(sizes.keys());}catch(error){throw new BadRequestException((error as Error).message);}
      if(deleted.length)await db.query('DELETE FROM transaction_work_files WHERE transaction_id=$1 AND path=ANY($2::text[])',[scope.transactionId,deleted]);
      if(written.length)await db.query(`INSERT INTO transaction_work_files(transaction_id,path,content,sha256)
        SELECT $1,f.path,decode(f.encoded,'base64'),f.sha256 FROM unnest($2::text[],$3::text[],$4::text[]) AS f(path,encoded,sha256)
        ON CONFLICT(transaction_id,path) DO UPDATE SET content=EXCLUDED.content,sha256=EXCLUDED.sha256`,
        [scope.transactionId,written.map(f=>f.path),written.map(f=>f.contentBase64),written.map(f=>f.sha256)]);
      await db.query('UPDATE factory_transactions SET work_revision=$2,updated_at=clock_timestamp() WHERE id=$1',[scope.transactionId,revision]);
      const summary=`事务工作文件第${revision}版：写入 ${written.length} 项，删除 ${deleted.length} 项。`;
      const snapshot={revision,instanceId,digest,changes:changes.map(({path,sha256})=>({path,sha256}))};
      await db.query(`INSERT INTO transaction_memory(transaction_id,task_id,kind,summary,transaction_status,snapshot)
        VALUES($1,$2,'work_files_updated',$3,'active',$4::jsonb)`,[scope.transactionId,scope.taskId,summary,JSON.stringify(snapshot)]);
      await activeTaskLease(db,instanceId,body.leaseToken);
      return {revision};
    });
  }
}
