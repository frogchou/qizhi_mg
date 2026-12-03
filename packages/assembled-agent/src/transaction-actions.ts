import { posix } from 'node:path';
import type { NativeTransactionFiles } from '../../codex-runtime/src/native-task-types.js';
import { contentBytes, encoded, fileBudget, hash, localPath } from './files.js';
import type { Action, Reply, TransactionFile } from './sdk.js';
import { object } from './types.js';

export const transactionReference=/^[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}:(?:0|[1-9][0-9]{0,8})$/;
type TransactionKind='list_transaction_files'|'read_transaction_file'|'list_transaction_memory';
export function isTransactionKind(kind:string):kind is TransactionKind {
  return kind==='list_transaction_files'||kind==='read_transaction_file'||kind==='list_transaction_memory';
}
function validCursor(value:unknown):value is string|null {
  return value===null||typeof value==='string'&&transactionReference.test(value);
}

export function transactionFilePage(value:unknown) {
  const validEntry=(f:unknown):f is TransactionFile=>object(f)&&typeof f.fileId==='string'&&transactionReference.test(f.fileId)&&
    typeof f.path==='string'&&localPath(f.path)===f.path&&typeof f.title==='string'&&typeof f.sizeBytes==='number'&&
    Number.isSafeInteger(f.sizeBytes)&&f.sizeBytes>=0&&typeof f.sha256==='string'&&/^[a-f0-9]{64}$/.test(f.sha256)&&
    (f.source==='accepted_result'||f.source==='registered_material');
  if(!object(value)||!validCursor(value.nextCursor)||!Array.isArray(value.items)||value.items.length>40||!value.items.every(validEntry))
    throw new Error('事务文件索引无效。');
  return {items:value.items,nextCursor:value.nextCursor};
}
export function transactionMemoryPage(value:unknown) {
  if(!object(value)||!validCursor(value.nextCursor)||!Array.isArray(value.items)||value.items.length>16||
    !value.items.every((entry):entry is Record<string,unknown>=>object(entry)&&typeof entry.memoryId==='string'&&
      typeof entry.kind==='string'&&typeof entry.transactionStatus==='string'&&typeof entry.createdAt==='string'&&
      (entry.taskId===null||typeof entry.taskId==='string')&&
      (entry.entryType==='summary'&&typeof entry.summary==='string'||entry.entryType==='work_note'&&object(entry.note)&&typeof entry.note.text==='string')))
    throw new Error('事务记忆页无效。');
  return {items:value.items,nextCursor:value.nextCursor};
}
function fileReply(fileId:string,path:string,sha256:string,bytes:Buffer):Extract<Reply,{kind:'read_transaction_file'}>{
  if(bytes.length>fileBudget)throw new Error('业务 SDK 单次最多读取 12 MiB 的事务文件。');
  if(localPath(path)!==path||hash(bytes)!==sha256)throw new Error('事务文件与已发布路径或摘要不符。');
  return {kind:'read_transaction_file',fileId,file:{path,name:posix.basename(path),sha256,...encoded(bytes)}};
}

export async function readTransactionAction(library:NativeTransactionFiles,action:Extract<Action,{kind:TransactionKind}>):Promise<Reply>{
  if(action.kind==='list_transaction_files')return {kind:action.kind,...await library.list(action.cursor)};
  if(action.kind==='list_transaction_memory')return {kind:action.kind,...await library.memory(action.cursor)};
  const {bytes,path,sha256}=await library.read(action.fileId,fileBudget);
  return fileReply(action.fileId,path,sha256,bytes);
}

/** A fixed receipt is data only. It must describe the exact file requested by this example. */
export function transactionFixtureReply(kind:TransactionKind,value:unknown,action?:Action):Reply {
  if(kind==='list_transaction_files')return {kind,...transactionFilePage(value)};
  if(kind==='list_transaction_memory')return {kind,...transactionMemoryPage(value)};
  if(!object(value)||typeof value.fileId!=='string'||!transactionReference.test(value.fileId)||
    action?.kind==='read_transaction_file'&&action.fileId!==value.fileId||!object(value.file))
    throw new Error('事务文件用例的标识与请求不符。');
  const f=value.file;
  if(typeof f.path!=='string'||typeof f.sha256!=='string'||typeof f.content!=='string'||
     (f.encoding!=='utf8'&&f.encoding!=='base64')||f.name!==posix.basename(f.path))throw new Error('事务文件用例缺少文件内容、路径或摘要。');
  return fileReply(value.fileId,f.path,f.sha256,contentBytes({name:f.name,content:f.content,encoding:f.encoding}));
}
