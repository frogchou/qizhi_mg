import type { TaskEnvelope } from '../../agent-protocol/src/index.js';
import { object, type ResourceBroker, type ResourceReceipt } from './types.js';

/** Only this trusted process can access the live lease and the platform callback. */
export function leaseBroker(envelope:TaskEnvelope,packageDigest:string,signal?:AbortSignal):ResourceBroker {
  const url=new URL(envelope.callback.url);
  const expected='/internal/v1/instances/'+encodeURIComponent(envelope.instanceId)+'/events';
  if (!['http:','https:'].includes(url.protocol) || url.username || url.password || url.pathname!==expected) throw new Error('装配资源回调地址与当前租约不匹配。');
  async function post(endpoint:'check'|'invoke'|'resolve',payload:Record<string,unknown>) {
    const deadline=AbortSignal.timeout(120_000);
    const response=await fetch(new URL(expected.slice(0,-'events'.length)+'assembly-resources/'+endpoint,url.origin),{
      method:'POST',redirect:'error',headers:{'Content-Type':'application/json'},
      signal:signal?AbortSignal.any([signal,deadline]):deadline,body:JSON.stringify({leaseToken:envelope.leaseToken,packageDigest,...payload}),
    });
    if (!response.ok) throw new Error('受信任资源服务未批准本次操作（HTTP '+response.status+'）。');
    const reader=response.body?.getReader();
    if (!reader) throw new Error('资源服务回执为空。');
    const chunks:Buffer[]=[];
    let size=0;
    try {
      for (;;) {
        const {done,value}=await reader.read();
        if (done) break;
        size+=value.length;
        if (size>(endpoint==='resolve'?16:1)*1024*1024) { await reader.cancel(); throw new Error('资源回执超过上限。'); }
        chunks.push(Buffer.from(value));
      }
    } finally { reader.releaseLock(); }
    return JSON.parse(Buffer.concat(chunks,size).toString('utf8')) as unknown;
  }
  return {
    async resolve() {return post('resolve',{});},
    async check() {
      const reply=await post('check',{});
      if (!object(reply) || reply.ok!==true) throw new Error('选用资源已停用或资源版本不匹配。');
    },
    async invoke(request) {
      const result=await post('invoke',request);
      if (!object(result) || typeof result.resource!=='string' || !['real','simulated','unverified'].includes(String(result.mode))
        || !['read','simulate','external_write'].includes(String(result.effect))) throw new Error('资源服务返回无效回执。');
      return result as ResourceReceipt;
    },
  };
}
