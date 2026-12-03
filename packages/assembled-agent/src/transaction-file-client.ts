import type { TaskEnvelope } from '../../agent-protocol/src/index.js';
import { TaskFault, type NativeTransactionFiles } from '../../codex-runtime/src/native-task-types.js';
import { transactionFilePage, transactionMemoryPage } from './transaction-actions.js';

export async function receiveTransactionResponse(response:Response,max:number) {
  const reader=response.body?.getReader();
  if(!reader)throw new Error('读取事务文件时未收到响应。');
  try {
    let size=0;const chunks:Buffer[]=[];
    for(;;){
      const {value,done}=await reader.read();if(done)break;
      if((size+=value.length)>max){await reader.cancel();throw new Error('事务资料响应超过本次读取的 '+(max/1024/1024)+' MiB 上限。');}
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks,size);
  } finally {reader.releaseLock();}
}

/** The active worker keeps the callback and lease private; the model receives only index references. */
export function transactionFileClient(envelope:TaskEnvelope,transactionId:string,signal?:AbortSignal):NativeTransactionFiles {
  const url=new URL(envelope.callback.url),base='/internal/v1/instances/'+encodeURIComponent(envelope.instanceId)+'/';
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.pathname!==base+'events')throw new Error('事务文件回调与执行租约不符。');
  async function post(endpoint:string,fields:Record<string,unknown>) {
    const deadline=AbortSignal.timeout(60_000);
    const response=await fetch(new URL(base+endpoint,url.origin),{
      method:'POST',redirect:'error',headers:{'content-type':'application/json'},signal:signal?AbortSignal.any([deadline,signal]):deadline,
      body:JSON.stringify({leaseToken:envelope.leaseToken,...fields})});
    if(!response.ok){
      await response.body?.cancel();
      const reasons:Record<number,string>={400:'事务文件标识无效。',403:'本单的事务文件读取授权已失效。',404:'此文件或游标不在本事务已发布的索引中。',
        409:'归档文件与已发布的事务索引不一致。',413:'单个事务文件超过运行时的 24 MiB 输入上限。'};
      throw new TaskFault(reasons[response.status]??'事务资料服务暂时无法完成本次读取。');
    }
    return response;
  }
  return {transactionId,
    async list(cursor){
      const data:unknown=JSON.parse((await receiveTransactionResponse(await post('transaction-files/list',cursor?{cursor}:{}),1024*1024)).toString());
      return transactionFilePage(data);
    },
    async memory(cursor){
      const data:unknown=JSON.parse((await receiveTransactionResponse(await post('transaction-memory/list',cursor?{cursor}:{}),1024*1024)).toString());
      return transactionMemoryPage(data);
    },
    async read(fileId,maxBytes=24*1024*1024){
      const response=await post('transaction-files/read',{fileId}),path=response.headers.get('x-qizhi-path'),sha256=response.headers.get('x-qizhi-sha256');
      if(!path||!sha256||!/^[a-f0-9]{64}$/.test(sha256)){await response.body?.cancel();throw new Error('事务文件缺少已发布元数据。');}
      return {path:decodeURIComponent(path),sha256,bytes:await receiveTransactionResponse(response,Math.min(24*1024*1024,maxBytes))};
    }};
}
