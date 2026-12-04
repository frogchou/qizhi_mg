/** Worker-visible checkout location. Its authority is the current instance lease. */
export const transactionWorkPath='transaction-work' as const;
export const legacyTransactionWorkPath='/work/transaction-work' as const;
export const transactionWorkLimits={maxFiles:256,fileBytes:4*1024*1024,totalBytes:16*1024*1024} as const;
export type TransactionWorkFile={path:string;contentBase64:string;sha256:string};
export type TransactionWorkSnapshot={revision:number;files:TransactionWorkFile[]};
export type TransactionWorkChange={path:string;contentBase64:string|null};
export type TransactionWorkClient={
  transactionId:string;
  checkout():Promise<TransactionWorkSnapshot>;
  commit(baseRevision:number,changes:TransactionWorkChange[]):Promise<{revision:number}>;
};
/** Fixed platform messages suitable for an agent-facing receipt. */
export class TransactionWorkFileError extends Error {}

export function transactionWorkRelativePath(value:unknown):string {
  if(typeof value!=='string'||!value||value.length>512||value!==value.normalize('NFC')||
    Buffer.from(value).toString('utf8')!==value||/[\\<>:"|?*\x00-\x1f\x7f]/.test(value))
    throw new TransactionWorkFileError('事务工作文件需要规范的相对路径。');
  const parts=value.split('/');
  if(parts.length>16||parts.some(p=>!p||p==='.'||p==='..'||p.trim()!==p||p.endsWith('.')||Buffer.byteLength(p)>200||
    /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(p)||
    /^[^ .~]{1,6}~[1-9]\d*(?:\.[^ .]{1,3})?$/.test(p)))
    throw new TransactionWorkFileError('事务工作文件路径含有非法组件或超过 16 层。');
  return value;
}

export function transactionWorkBytes(value:unknown):Buffer {
  if(typeof value!=='string'||value.length>4*Math.ceil(transactionWorkLimits.fileBytes/3))
    throw new TransactionWorkFileError('事务工作文件需要 4 MiB 以内的文件内容。');
  const bytes=Buffer.from(value,'base64');
  if(bytes.length>transactionWorkLimits.fileBytes||bytes.toString('base64')!==value)
    throw new TransactionWorkFileError('事务工作文件内容编码或大小无效。');
  return bytes;
}

/** Case differences in directories are significant even when their individual files differ. */
export function checkTransactionWorkPaths(paths:Iterable<string>):void {
  const names=new Map<string,{name:string;directory:boolean}>();
  for(const path of paths){
    const parts=transactionWorkRelativePath(path).split('/');
    let name='';
    for(const [i,part] of parts.entries()){
      name=name?name+'/'+part:part;
      const key=name.toLowerCase(),directory=i<parts.length-1,previous=names.get(key);
      if(previous && (!directory||!previous.directory||previous.name!==name))
        throw new TransactionWorkFileError('事务工作文件路径重名或与目录冲突。');
      names.set(key,{name,directory});
    }
  }
}
