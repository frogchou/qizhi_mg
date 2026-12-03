import { lstat, mkdir, opendir, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { checkTransactionWorkPaths, transactionWorkBytes, transactionWorkLimits, transactionWorkPath, transactionWorkRelativePath,
  type TransactionWorkChange, type TransactionWorkClient, type TransactionWorkSnapshot } from '../../agent-protocol/src/transaction-work-files.js';
import { samePath, sha256 } from './native-image-store.js';
import { readOrdinary } from './native-task-store.js';
import { object, TaskFault } from './native-task-types.js';

const limits=transactionWorkLimits;
const tree=(work:string)=>join(work,basename(transactionWorkPath));
const quota=()=>new TaskFault('事务工作文件上限为 256 个，单个 4 MiB、合计 16 MiB。');

export function checkedWorkSnapshot(value:unknown):TransactionWorkSnapshot {
  if(!object(value)||typeof value.revision!=='number'||!Number.isSafeInteger(value.revision)||value.revision<0||
    !Array.isArray(value.files)||value.files.length>limits.maxFiles)throw new TaskFault('事务工作文件快照缺少有效版本或文件清单。');
  let total=0;
  const files=value.files.map((item:unknown)=>{
    if(!object(item)||typeof item.contentBase64!=='string'||typeof item.sha256!=='string')throw new TaskFault('事务工作文件清单格式无效。');
    const path=transactionWorkRelativePath(item.path),bytes=transactionWorkBytes(item.contentBase64);
    if((total+=bytes.length)>limits.totalBytes)throw quota();
    if(sha256(bytes)!==item.sha256)throw new TaskFault('事务工作文件快照与内容摘要不一致。');
    return {path,contentBase64:item.contentBase64,sha256:item.sha256};
  });
  checkTransactionWorkPaths(files.map(file=>file.path));
  return {revision:value.revision,files};
}

/** Materialize into a new task-private directory before the runtime or any package process starts. */
export async function checkoutTransactionWork(work:string,client:TransactionWorkClient) {
  const {revision,files}=checkedWorkSnapshot(await client.checkout()),directory=tree(work);
  await mkdir(directory,{mode:0o700});
  const hashes=new Map<string,string>();
  for(const file of files){
    const path=join(directory,file.path);
    await mkdir(dirname(path),{recursive:true,mode:0o700});
    await writeFile(path,Buffer.from(file.contentBase64,'base64'),{flag:'wx',mode:0o600});
    hashes.set(file.path,file.sha256);
  }
  return {revision,hashes};
}

/** Called only after the runtime's process tree is quiescent. Commit all regular file changes together. */
export async function commitTransactionWork(work:string,client:TransactionWorkClient,checkout:Awaited<ReturnType<typeof checkoutTransactionWork>>) {
  const current=new Set<string>(),changes:TransactionWorkChange[]=[];
  let entries=0,total=0;
  async function walk(directory:string,prefix:string){
    if(!(await lstat(directory)).isDirectory()||!samePath(directory,await realpath(directory)))
      throw new TaskFault('事务工作文件目录已被替换或经过链接，整批改动未提交。');
    for await(const entry of await opendir(directory)){
      if(++entries>limits.maxFiles*16)throw quota();
      const name=transactionWorkRelativePath(prefix+entry.name),path=join(directory,entry.name);
      if(entry.isDirectory()){await walk(path,name+'/');continue;}
      if(!entry.isFile())throw new TaskFault('事务工作文件只接收普通文件，整批改动未提交。');
      if(current.size>=limits.maxFiles)throw quota();
      current.add(name);
      const bytes=await readOrdinary(path,Math.min(limits.fileBytes,limits.totalBytes-total));
      total+=bytes.length;
      if(sha256(bytes)===checkout.hashes.get(name))continue;
      changes.push({path:name,contentBase64:bytes.toString('base64')});
    }
  }
  await walk(tree(work),'');
  checkTransactionWorkPaths(current);
  for(const name of checkout.hashes.keys())if(!current.has(name))changes.push({path:name,contentBase64:null});
  if(!changes.length)return {revision:checkout.revision,changed:0};
  changes.sort((a,b)=>Buffer.compare(Buffer.from(a.path),Buffer.from(b.path)));
  const result=await client.commit(checkout.revision,changes);
  return {revision:result.revision,changed:changes.length};
}
