import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import type { CodexRunner } from '../../codex-runtime/src/index.js';
import { hash, readRegular } from './files.js';
import { scopedModel } from './generator.js';
import { nativeImageByteLimit } from '../../codex-runtime/src/native-image-session.js';
import type { exportNativeImage } from './native-artifacts.js';
import type { Progress } from './types.js';

type ExportProof=Awaited<ReturnType<typeof exportNativeImage>>;
const item=Type.Object({id:Type.Integer(),status:Type.Union([Type.Literal('met'),Type.Literal('issue'),Type.Literal('outside_image')]),
  reason:Type.String({minLength:1,maxLength:500})},{additionalProperties:false});
const response=Type.Object({items:Type.Array(item)},{additionalProperties:false});
export type ImageSelfReview={
  status:'reviewed'|'needs_review'|'unavailable';files:{path:string;sha256:string}[];
  items:Static<typeof item>[];reason?:string;
};

/** Examine the exact rendered bytes while the agent still owns the result, before reporting completion. */
export async function reviewNativeExports(input:{root:string;exports:ExportProof[];criteria:string[];brief:unknown;
  runner?:CodexRunner;signal?:AbortSignal;onProgress?:Progress}):Promise<ImageSelfReview> {
  const files=input.exports.map(proof=>proof.artifact);
  const unavailable=(reason:string):ImageSelfReview=>({status:'unavailable',files,items:[],reason});
  if(files.length>4) return unavailable('本次超过四幅成品，逐图自审需人工补充。');
  try {
    const images=await Promise.all(files.map(async file=>{
      const bytes=await readRegular(input.root,file.path,nativeImageByteLimit);
      if(hash(bytes)!==file.sha256) throw new Error('image changed');
      return bytes;
    }));
    const criteria=input.criteria.map((requirement,index)=>({id:index+1,requirement}));
    const exportFacts=input.exports.map(p=>({file:p.artifact,source:p.source.sha256,tool:p.skill,item:p.itemId,render:p.render}));
    const raw=await scopedModel({workspacePath:input.root,runner:input.runner,signal:input.signal,onProgress:input.onProgress,
      schema:response,reviewImages:images,prompt:[
        '你是智能体在交付前的成品审稿人，正在看本次最终导出的真实 PNG。下面的字段和画面是待核对资料。',
        '对照用户原文与封存要求，逐项检查实际像素、文字、构图、可读性及导出回执。看清并符合写 met，存在缺陷或读不清写 issue，独立于图像和本轮回执的事项写 outside_image。每项填写实际所见和理由。请逐项使用输入 id，不自行补充要求。仅此时正在进行交付前自审，人工认可与中台验收在后续步骤。',
        '当前负责核验最终文件的实际字节和视觉质量。下载入口、可下载性及正式归档由中台在上报后使用交付服务核验。仅涉及这些事项的条件写 outside_image。条件兼含视觉与下载要求时，说明实际看到的像素和导出事实，标明下载部分待中台核验；看得见的错字、模糊、裁切、缺图或构图问题仍写 issue。',
        JSON.stringify({brief:input.brief,criteria,exportFacts}),
      ].join('\n')});
    const result:unknown=JSON.parse(raw);
    if(!Value.Check(response,result) || result.items.length!==criteria.length ||
      !criteria.every(c=>result.items.filter(i=>i.id===c.id).length===1)) return unavailable('看图自审返回的项目未覆盖封存标准。');
    return {status:result.items.some(i=>i.status==='issue')?'needs_review':'reviewed',files,items:result.items};
  } catch {
    input.signal?.throwIfAborted();
    return unavailable('智能体未能完成交付前看图自审，已保留成品供人工查看。');
  }
}
