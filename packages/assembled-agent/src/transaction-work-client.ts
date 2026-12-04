import type { TaskEnvelope } from '../../agent-protocol/src/index.js';
import { legacyTransactionWorkPath, transactionWorkPath, type TransactionWorkClient } from '../../agent-protocol/src/transaction-work-files.js';
import { checkedWorkSnapshot } from '../../codex-runtime/src/transaction-work.js';
import { TaskFault, object } from '../../codex-runtime/src/native-task-types.js';
import { receiveTransactionResponse } from './transaction-file-client.js';

/** The worker holds the lease. Package code gets the checkout or a receipt, never the callback token. */
export function transactionWorkClient(envelope:TaskEnvelope,signal?:AbortSignal):TransactionWorkClient {
  const context=envelope.workOrderContext;
  if(context?.kind!=='transaction'||!context.transactionId||context.workFiles?.access!=='read-write'||
     ![transactionWorkPath,legacyTransactionWorkPath].includes(context.workFiles.path))
    throw new TaskFault('本单没有获得事务工作文件授权。');
  const origin=new URL(envelope.callback.url),base='/internal/v1/instances/'+encodeURIComponent(envelope.instanceId)+'/';
  if(!['http:','https:'].includes(origin.protocol)||origin.username||origin.password||origin.pathname!==base+'events')
    throw new TaskFault('事务工作文件回调与执行租约不符。');
  async function post(action:'checkout'|'commit',fields:Record<string,unknown>,limit:number):Promise<unknown> {
    const deadline=AbortSignal.timeout(60_000);
    const response=await fetch(new URL(base+'transaction-work-files/'+action,origin.origin),{
      method:'POST',redirect:'error',headers:{'content-type':'application/json'},signal:signal?AbortSignal.any([signal,deadline]):deadline,
      body:JSON.stringify({leaseToken:envelope.leaseToken,...fields})});
    if(!response.ok){
      await response.body?.cancel();
      if(response.status===409)throw new TaskFault('事务工作文件版本已变化，本次提交未覆盖现有内容。请在最新版本上重新应用改动。');
      if(response.status===401||response.status===403)throw new TaskFault('本单的事务工作文件授权已失效。');
      if(response.status===413)throw new TaskFault('事务工作文件超过中台的文件或总量限制。');
      if(response.status===400)throw new TaskFault('事务工作文件的路径、类型或内容不符合项目文件规则。');
      throw new TaskFault('事务工作文件服务未确认本次操作。');
    }
    return JSON.parse((await receiveTransactionResponse(response,limit)).toString('utf8'));
  }
  return {transactionId:context.transactionId,
    async checkout(){return checkedWorkSnapshot(await post('checkout',{},24*1024*1024));},
    async commit(baseRevision,changes){
      const result=await post('commit',{baseRevision,changes},4096);
      if(!object(result)||typeof result.revision!=='number'||!Number.isSafeInteger(result.revision)||result.revision<baseRevision)
        throw new TaskFault('事务工作文件服务未返回有效版本。');
      return {revision:result.revision};
    }};
}
