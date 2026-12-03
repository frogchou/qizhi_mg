import { posix } from 'node:path';
import { checkTransactionWorkPaths, transactionWorkBytes, transactionWorkLimits, transactionWorkRelativePath, type TransactionWorkClient } from '../../agent-protocol/src/transaction-work-files.js';
import { contentBytes, encoded, hash } from './files.js';
import type { Action, Reply, WorkFile } from './sdk.js';
import { object } from './types.js';

type WorkKind='list_work_files'|'read_work_file'|'write_work_file';
export const isWorkFileKind=(kind:string):kind is WorkKind=>kind==='list_work_files'||kind==='read_work_file'||kind==='write_work_file';

function projectPath(value:unknown){
  return transactionWorkRelativePath(value);
}
function workBytes(path:string,content:string,encoding?:'utf8'|'base64'){
  const bytes=contentBytes({name:posix.basename(path),content,encoding});
  if(bytes.length>transactionWorkLimits.fileBytes)throw new Error('事务工作文件超出单个文件大小限制。');
  return bytes;
}
export async function workFileAction(client:TransactionWorkClient,action:Extract<Action,{kind:WorkKind}>):Promise<Reply>{
  if(action.kind==='write_work_file'){
    const path=projectPath(action.path);
    const bytes=action.content===null?null:workBytes(path,action.content,action.encoding);
    const {revision}=await client.commit(action.baseRevision,[{path:action.path,contentBase64:bytes?.toString('base64')??null}]);
    return {kind:action.kind,path:action.path,revision};
  }
  const {revision,files}=await client.checkout();
  if(action.kind==='list_work_files')return {kind:action.kind,revision,items:files.map(f=>({
    path:f.path,sha256:f.sha256,sizeBytes:Buffer.byteLength(f.contentBase64,'base64'),
  }))};
  const found=files.find(f=>f.path===action.path);
  if(!found)throw new Error('当前事务中没有工作文件 '+action.path);
  return {kind:action.kind,revision,file:{path:found.path,name:posix.basename(found.path),sha256:found.sha256,...encoded(transactionWorkBytes(found.contentBase64))}};
}

export function workFileFixtureReply(kind:WorkKind,value:unknown,action?:Action):Reply{
  if(!object(value)||typeof value.revision!=='number'||!Number.isSafeInteger(value.revision)||value.revision<0)
    throw new Error('事务工作文件用例需要有效的修订号。');
  const revision=value.revision;
  if(kind==='list_work_files'){
    if(!Array.isArray(value.items)||value.items.length>transactionWorkLimits.maxFiles)throw new Error('事务工作文件列表无效。');
    const items:WorkFile[]=value.items.map((item:unknown)=>{
      if(!object(item)||typeof item.sha256!=='string'||!/^[a-f0-9]{64}$/.test(item.sha256)||typeof item.sizeBytes!=='number'||
        !Number.isSafeInteger(item.sizeBytes)||item.sizeBytes<0||item.sizeBytes>transactionWorkLimits.fileBytes)throw new Error('事务工作文件列表缺少合法的摘要或大小。');
      return {path:projectPath(item.path),sizeBytes:item.sizeBytes,sha256:item.sha256};
    });
    checkTransactionWorkPaths(items.map(item=>item.path));
    if(items.reduce((size,item)=>size+item.sizeBytes,0)>transactionWorkLimits.totalBytes)throw new Error('事务工作文件列表超出容量限制。');
    return {kind,revision,items};
  }
  if(kind==='read_work_file'){
    const f=value.file;
    if(!object(f)||typeof f.path!=='string'||projectPath(f.path)!==f.path||f.name!==posix.basename(f.path)||
      typeof f.content!=='string'||(f.encoding!=='utf8'&&f.encoding!=='base64')||action?.kind===kind&&action.path!==f.path)
      throw new Error('事务工作文件读取用例与所请求的路径不符。');
    const bytes=workBytes(f.path,f.content,f.encoding);
    const sha256=hash(bytes);
    if(sha256!==f.sha256)throw new Error('事务工作文件读取用例的摘要无效。');
    return {kind,revision,file:{path:f.path,name:posix.basename(f.path),sha256,...encoded(bytes)}};
  }
  const path=projectPath(value.path);
  if(action?.kind===kind){
    if(action.path!==path||revision!==action.baseRevision+1)throw new Error('事务工作文件保存用例与请求不符。');
    if(action.content!==null)workBytes(path,action.content,action.encoding);
  }
  return {kind,revision,path};
}
