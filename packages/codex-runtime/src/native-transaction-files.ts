import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { samePath, sha256 } from './native-image-store.js';
import { artifactPath } from './native-task-store.js';
import { TaskFault, type NativeTaskInput, type NativeTaskTool } from './native-task-types.js';

export const listTransactionFiles='list_transaction_files',readTransactionFile='read_transaction_file';
const reference={type:'string',pattern:'^[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}:(?:0|[1-9][0-9]{0,8})$'};

async function publishInput(work:string,path:string,bytes:Buffer){
  let dir=join(work,'inputs');
  for(const part of ['', 'transaction-library', ...path.split('/').slice(0,-1)]){
    if(part){
      dir=join(dir,part);
      await mkdir(dir,{mode:0o700}).catch((error:NodeJS.ErrnoException)=>{if(error.code!=='EEXIST')throw error;});
    }
    if(!(await lstat(dir)).isDirectory()||!samePath(dir,await realpath(dir)))throw new TaskFault('事务输入目录无效或经过链接。');
  }
  // Stage outside both mounts. The read-only worker sees a complete file at its final name, or no file.
  const temporary=join(dirname(work),'.transaction-input-'+randomUUID());
  try{
    await writeFile(temporary,bytes,{flag:'wx',mode:0o600});
    await link(temporary,join(work,'inputs','transaction-library',path));
  }finally{await rm(temporary,{force:true});}
}

/** Only this host process adds files to the worker's existing read-only /work/inputs mount. */
export function transactionFileTools(input:NativeTaskInput,work:string):NativeTaskTool[] {
  const library=input.transactionFiles;if(!library)return [];
  const granted=new Map<string,{path:string;sha256:string;sizeBytes:number}>(),locations=new Map<string,string>();
  let count=input.files?.length??0,bytesUsed=(input.files??[]).reduce((n,f)=>n+f.bytes.length,0),queue=Promise.resolve();
  const list:NativeTaskTool={name:listTransactionFiles,description:'分页列出本事务已验收的成果、已登记的资料及文件标识。有 nextCursor 时可继续读取下一页。',
    inputSchema:{type:'object',additionalProperties:false,properties:{cursor:reference}},async invoke(args){
      try{return await library.list(typeof args.cursor==='string'?args.cursor:undefined);}
      catch(error){return {status:'unavailable',message:error instanceof TaskFault?error.message:'暂时无法列出本事务的已发布文件。'};}
    }};
  async function fetchOne(id:string){
    const cached=granted.get(id);if(cached)return cached;
    const file=await library!.read(id);
    const path=artifactPath(file.path,true),key=path.normalize('NFC').toLowerCase();
    if(!Buffer.isBuffer(file.bytes)||sha256(file.bytes)!==file.sha256)throw new TaskFault('事务文件与已发布摘要不匹配。');
    if(locations.has(key))throw new TaskFault('该路径已有另一份事务文件。');
    if(count>=32||file.bytes.length>24*1024*1024||bytesUsed+file.bytes.length>48*1024*1024)throw new TaskFault('事务资料超出本轮输入上限，每轮最多 32 个文件、单个 24 MiB、合计 48 MiB。');
    const relative='inputs/transaction-library/'+path;
    await publishInput(work,path,file.bytes);
    const receipt={path:'/work/'+relative,sha256:file.sha256,sizeBytes:file.bytes.length};
    granted.set(id,receipt);locations.set(key,id);count++;bytesUsed+=file.bytes.length;
    return receipt;
  }
  const read:NativeTaskTool={name:readTransactionFile,description:'使用索引中的 fileId 领取已发布的文件。在当前会话的只读输入目录按返回的绝对路径打开原件。',
    inputSchema:{type:'object',additionalProperties:false,required:['fileId'],properties:{fileId:reference}},
    invoke(args){const result=queue.then(()=>fetchOne(String(args.fileId)));queue=result.then(()=>{},()=>{});
      return result.catch(error=>({status:'unavailable',message:error instanceof TaskFault?error.message:'本轮无法读取该事务文件。'}));}};
  const memory:NativeTaskTool={name:'list_transaction_memory',description:'分页读取本事务已发布的历史事件摘要与归档工单笔记。每页返回 items 和 nextCursor，可继续翻阅更早记录。',
    inputSchema:{type:'object',additionalProperties:false,properties:{cursor:reference}},async invoke(args){
      try{return await library.memory(typeof args.cursor==='string'?args.cursor:undefined);}
      catch(error){return {status:'unavailable',message:error instanceof TaskFault?error.message:'本事务历史记忆暂不可用。'};}
    }};
  return [list,read,memory];
}
