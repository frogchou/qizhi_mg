import { Value } from '@sinclair/typebox/value';
import { quoteOutput, quoteToolId } from '../../codex-runtime/src/quote-tool.js';
import { object, type ResourceReceipt } from './types.js';

export function quoteCreation(receipt:ResourceReceipt) {
  if(receipt.provider!==quoteToolId || receipt.effect!=='external_write'||receipt.mode!=='real'||!object(receipt.result))return;
  const created=receipt.result.structuredContent;
  if(Value.Check(quoteOutput,created))return created;
}
type WriteProof=Pick<ResourceReceipt,'resource'|'provider'|'effect'|'mode'>&{quoteCreated?:ReturnType<typeof quoteCreation>};
/** A business result containing a quote ID is a claim. The broker supplies the creation evidence. */
export function verifyQuoteOutcome(out:Record<string,unknown>,receipts:WriteProof[],trial:boolean,toolTokens:string[]){
  if(!['published','simulated'].includes(String(out.status)) || (!toolTokens.length && !Object.hasOwn(out,'quoteId')))return;
  const writes=receipts.filter(r=>r.effect==='external_write'&&toolTokens.includes(r.resource));
  const actual=writes.filter(r=>r.provider===quoteToolId && r.quoteCreated && (out.quoteId==null || String(out.quoteId)===r.quoteCreated.id)).at(-1)?.quoteCreated;
  delete out.quoteId;delete out.imageUrl;
  if(actual&&!trial){
    out.status='published';out.quoteId=actual.id;if(actual.imageUrl)out.imageUrl=actual.imageUrl;
    out.answer='语录库已确认创建，编号 '+actual.id+'。'+(actual.imageUrl?'\n配图：'+actual.imageUrl:'');
  } else if(trial && writes.some(r=>r.mode==='simulated')){
    out.status='simulated';out.answer='本次工厂试跑已取得语录提交的模拟回执。';
  } else {
    out.status='pending_verification';out.answer='尚未收到与本次定稿相符的语录库创建回执。请核对发布记录。';
  }
  return true;
}

