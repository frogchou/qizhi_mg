import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Inject, NotFoundException, Param, PayloadTooLargeException, Post, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import type { DataSource } from 'typeorm';
import { hash, localPath, readRegular } from '../../../../packages/assembled-agent/src/files.js';
import { CONTROL_PLANE_DATA_SOURCE } from '../registry/registry.service.js';
import { TaskWorkspaceService } from '../tasks/task-workspace.service.js';
import type { TransactionResult } from '../transactions/types.js';
import { activeTaskLease } from './active-task-lease.js';

function archive(personalArchive:boolean) {
  const visible='m.transaction_id=$1 AND m.published AND m.revoked_at IS NULL'+(personalArchive?'':' AND m.shared');
  return {
    visible,
    published:visible,
    notes:personalArchive
      ? "CASE WHEN jsonb_typeof(m.snapshot->'workNotes')='array' THEN m.snapshot->'workNotes' ELSE '[]'::jsonb END"
      : "'[]'::jsonb",
  };
}
const pageSize=40;
const maxFileBytes=24*1024*1024;
function reference(token:unknown){
  const pair=typeof token==='string'&&/^([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}):(0|[1-9][0-9]{0,8})$/i.exec(token);
  if(!pair)throw new BadRequestException('请使用事务文件索引返回的文件标识。');
  return [pair[1],Number(pair[2])] as const;
}

@Controller('/internal/v1/instances/:instanceId')
export class TransactionFilesController {
  constructor(@Inject(CONTROL_PLANE_DATA_SOURCE) private readonly db:DataSource,@Inject(TaskWorkspaceService) private readonly workspaces:TaskWorkspaceService){}
  private async transaction(instanceId:string,body:{leaseToken?:unknown}|null) {
    const scope=await activeTaskLease(this.db.manager,instanceId,body?.leaseToken);
    if(!scope.transactionId)throw new ForbiddenException('这张工单没有绑定事务。');
    return {transactionId:scope.transactionId,...archive(scope.personalArchive)};
  }
  @Post('transaction-files/list')
  async list(@Param('instanceId') instanceId:string,@Body() body:{leaseToken?:unknown;cursor?:unknown}) {
    const {transactionId,published}=await this.transaction(instanceId,body);
    const args:unknown[]=[transactionId];
    let page='';
    if(body.cursor!==undefined){
      const [id,index]=reference(body.cursor);
      const [anchor]=await this.db.query(`SELECT m.created_at::text AS time FROM transaction_file_index m WHERE ${published} AND m.id=$2
        AND jsonb_array_length(m.results)>$3`,[transactionId,id,index]);
      if(!anchor)throw new NotFoundException('此事务的文件索引中没有该游标。');
      args.push(anchor.time,id,index+1);page=' AND (m.created_at,m.id,f.ordinality)<($2::timestamptz,$3::uuid,$4::bigint)';
    }
    const items=await this.db.query<Array<{fileId:string;path:string;title:string;sizeBytes:number;sha256:string;source:string}>>(`
      SELECT m.id::text||':'||(f.ordinality-1)::text AS "fileId", f.item->>'path' AS path,f.item->>'title' AS title,
        (f.item->>'sizeBytes')::bigint::float8 AS "sizeBytes", f.item->>'sha256' AS sha256,
        CASE WHEN m.kind='task_accepted' THEN 'accepted_result' ELSE 'registered_material' END AS source
      FROM transaction_file_index m CROSS JOIN LATERAL jsonb_array_elements(m.results) WITH ORDINALITY f(item,ordinality)
      WHERE ${published}${page} ORDER BY m.created_at DESC,m.id DESC,f.ordinality DESC LIMIT ${pageSize+1}`,args);
    await activeTaskLease(this.db.manager,instanceId,body.leaseToken);
    const more=items.length>pageSize;
    if(more)items.pop();
    return {items,nextCursor:more?items[items.length-1].fileId:null};
  }
  @Post('transaction-memory/list')
  async memory(@Param('instanceId') instanceId:string,@Body() body:{leaseToken?:unknown;cursor?:unknown}){
    const {transactionId,visible,notes}=await this.transaction(instanceId,body), page=16;
    const args:unknown[]=[transactionId];let boundary='',start='0';
    if(body.cursor!==undefined){
      const [id,offset]=reference(body.cursor);
      const [anchor]=await this.db.query(`SELECT m.created_at::text AS time FROM transaction_memory m WHERE ${visible} AND m.id=$2
        AND $3<=jsonb_array_length(${notes})`,[transactionId,id,offset]);
      if(!anchor)throw new NotFoundException('此事务的已发布记忆中没有该游标。');
      args.push(anchor.time,id,offset+1);
      boundary='AND (m.created_at,m.id)<=($2::timestamptz,$3::uuid)';
      start='CASE WHEN m.id=$3::uuid THEN $4::integer ELSE 0 END';
    }
    // Row zero is the event summary. Every archived note has its own cursor so even a single large event can be paged.
    const rows=await this.db.query<Array<{cursor:string;entry:Record<string,unknown>}>>(`
      WITH page_events AS (SELECT m.id,m.task_id,m.kind,m.created_at,m.transaction_status,
        CASE WHEN m.kind='decision' THEN m.summary ELSE left(m.summary,2000) END AS summary,
        m.kind<>'decision' AND length(m.summary)>2000 AS truncated,${notes} AS notes,${start} AS first
        FROM transaction_memory m WHERE ${visible} ${boundary}
        ORDER BY m.created_at DESC,m.id DESC LIMIT ${page+2})
      SELECT m.id::text||':'||i::text AS cursor,jsonb_build_object('memoryId',m.id,'taskId',m.task_id,'kind',m.kind,
        'transactionStatus',m.transaction_status,'createdAt',m.created_at) ||
        CASE WHEN i=0 THEN jsonb_build_object('entryType','summary','summary',m.summary,'summaryTruncated',m.truncated)
          ELSE jsonb_build_object('entryType','work_note','note',m.notes->(i-1)) END AS entry
        FROM page_events m CROSS JOIN LATERAL generate_series(m.first,least(jsonb_array_length(m.notes),m.first+${page})) i
        ORDER BY m.created_at DESC,m.id DESC,i LIMIT ${page+1}`,args);
    await activeTaskLease(this.db.manager,instanceId,body.leaseToken);
    const more=rows.length>page;if(more)rows.pop();
    return {items:rows.map(row=>row.entry),nextCursor:more?rows[rows.length-1].cursor:null};
  }
  @Post('transaction-files/read')
  async read(@Param('instanceId') instanceId:string,@Body() body:{leaseToken?:unknown;fileId?:unknown},@Res() reply:FastifyReply){
    const {transactionId,published}=await this.transaction(instanceId,body),[id,index]=reference(body.fileId);
    const [record]=await this.db.query<Array<{file:TransactionResult|null;kind:string;directory:string|null}>>(`SELECT m.results->$3::int AS file,
      m.kind,m.directory FROM transaction_file_index m WHERE ${published} AND m.id=$2`,[transactionId,id,index]);
    if(!record?.file)throw new NotFoundException('此事务的文件索引中没有该文件。');
    const file=record.file,path=localPath(file.path);
    if(record.kind==='inputs'||record.kind==='artifacts' ?
      /^tasks\/[^/]+\/(inputs|artifacts)\//.exec(path)?.[1]!==record.kind :
      record.kind==='task_accepted'?!path.startsWith('results/'):
      !record.directory||['memory','tasks','results'].includes(path.split('/')[0].toLowerCase())||!path.startsWith(localPath(record.directory)+'/'))
      throw new ConflictException('该索引的归档目录无效。');
    if(!Number.isSafeInteger(file.sizeBytes)||file.sizeBytes<0||!/^[a-f0-9]{64}$/.test(file.sha256))throw new ConflictException('该文件缺少有效的归档摘要。');
    if(file.sizeBytes>maxFileBytes)throw new PayloadTooLargeException('工单运行时单个事务文件最多为 24 MiB。');
    const bytes=await readRegular(this.workspaces.transactionRoot(transactionId),path,file.sizeBytes)
      .catch(()=>{throw new ConflictException('无法读取与索引匹配的事务归档文件。');});
    if(bytes.length!==file.sizeBytes || hash(bytes)!==file.sha256)throw new ConflictException('事务归档文件校验失败。');
    await activeTaskLease(this.db.manager,instanceId,body.leaseToken);
    const [stillPublished]=await this.db.query(`SELECT 1 FROM transaction_file_index m WHERE ${published} AND m.id=$2`,[transactionId,id]);
    if (!stillPublished) throw new NotFoundException('该事务文件已停止共享。');
    return reply.type('application/octet-stream').header('x-qizhi-path',encodeURIComponent(path))
      .header('x-qizhi-sha256',file.sha256).send(bytes);
  }
}
