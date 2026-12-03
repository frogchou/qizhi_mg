import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { nativeImageByteLimit, runNativeImage, type NativeImageEvent } from '../../codex-runtime/src/native-image-session.js';
import { pngDimensions } from '../../codex-runtime/src/png.js';
import { atomicWrite, ensureDirectory, hash, json, readRegular } from './files.js';
import { renderNativeImage } from './image-export.js';
import type { Action, ImageRender, RuntimeArtifact, RuntimeExport } from './sdk.js';

export const nativeImageSkill='codex.imagegen';
const digest=Type.String({pattern:'^[a-f0-9]{64}$'});
const id=Type.String({minLength:1,maxLength:512});
const imageReceipt=Type.Object({
  scope:digest,slot:Type.Integer({minimum:1,maximum:48}),promptSha256:digest,sha256:digest,
  sizeBytes:Type.Integer({minimum:1,maximum:nativeImageByteLimit}),threadId:id,turnId:id,itemId:id,
},{additionalProperties:false});
export type ImageReceipt=Static<typeof imageReceipt>;
export type NativeImages={
  root:string;scope:string;history:ImageReceipt[];generate:typeof runNativeImage;signal?:AbortSignal;
  onEvent:(event:NativeImageEvent)=>Promise<void>|void;
};
function directory(scope:string,slot:number) {return 'checkpoints/native-images/'+scope+'/call-'+slot;}
function sourcePath(receipt:ImageReceipt) {return directory(receipt.scope,receipt.slot)+'/source.png';}
function reference(receipt:ImageReceipt) {
  return 'image-'+hash(JSON.stringify([receipt.scope,receipt.slot,receipt.promptSha256,receipt.sha256,
    receipt.threadId,receipt.turnId,receipt.itemId]));
}
function replyArtifact(receipt:ImageReceipt):RuntimeArtifact {
  return {ref:reference(receipt),name:'source.png',mediaType:'image/png',sha256:receipt.sha256};
}
async function verifiedSource(context:NativeImages,receipt:ImageReceipt) {
  if (!Value.Check(imageReceipt,receipt) || receipt.scope!==context.scope) throw new Error('原生图像回执与本节点或候选不匹配。');
  const bytes=await readRegular(context.root,sourcePath(receipt),nativeImageByteLimit);
  if (bytes.length!==receipt.sizeBytes || hash(bytes)!==receipt.sha256) throw new Error('原生图像与本次工具回执的大小或摘要不一致。');
  pngDimensions(bytes,'source');
  return bytes;
}
async function cachedReceipt(root:string,path:string) {
  let bytes:Buffer;
  try { bytes=await readRegular(root,path,8*1024); }
  catch (error) { if ((error as NodeJS.ErrnoException).code==='ENOENT') return; throw error; }
  const receipt:unknown=JSON.parse(bytes.toString('utf8'));
  if (!Value.Check(imageReceipt,receipt)) throw new Error('已保存的原生图像回执无效。');
  return receipt;
}
/** A logical request keeps its slot across leases. The adapter fences in-flight submissions in this slot's session directory. */
export async function requestNativeImage(context:NativeImages,prompt:string):Promise<RuntimeArtifact> {
  const promptSha256=hash(prompt),previous=context.history.find(entry=>entry.promptSha256===promptSha256);
  const slot=previous?.slot??context.history.length+1;
  const dir=directory(context.scope,slot);
  const existing=await cachedReceipt(context.root,dir+'/receipt.json');
  if (existing) {
    if (existing.scope!==context.scope || existing.slot!==slot || existing.promptSha256!==promptSha256 ||
      previous && reference(previous)!==reference(existing)) throw new Error('此步骤已有不同的原生图像请求回执，请核对原工单。');
    await verifiedSource(context,existing);
    if (!previous) context.history.push(existing);
    await context.onEvent({stage:'reused',message:'已核对并复用本工单的原生底图',threadId:existing.threadId,turnId:existing.turnId,itemId:existing.itemId});
    return replyArtifact(existing);
  }
  if (previous) throw new Error('本次原生图像回执已缺失，需核对原调用。');
  const workspacePath=await ensureDirectory(context.root,dir+'/session');
  context.signal?.throwIfAborted();
  const image=await context.generate({workspacePath,prompt,signal:context.signal,onEvent:context.onEvent});
  if (!Buffer.isBuffer(image.png) || !image.png.length)throw new Error('原生生图未返回 PNG 文件。');
  pngDimensions(image.png,'source');
  const receipt:ImageReceipt={scope:context.scope,slot,promptSha256,sha256:hash(image.png),sizeBytes:image.png.length,
    threadId:image.threadId,turnId:image.turnId,itemId:image.itemId};
  if (!Value.Check(imageReceipt,receipt)) throw new Error('原生图像缺少可核验的会话或工具回执。');
  await atomicWrite(context.root,dir,'source.png',image.png);
  await atomicWrite(context.root,dir,'receipt.json',json(receipt));
  context.history.push(receipt);
  return replyArtifact(receipt);
}
export function nativeDeliveryProblem(action:Extract<Action,{kind:'finish'}>,required:boolean,granted:boolean,nativeSession=false) {
  if(nativeSession) {
    if(!action.delivery?.items.length&&!action.artifacts?.length&&!action.runtimeArtifacts?.length&&!Object.entries(action.output).some(([key,value])=>
      key!=='assemblyVerification'&&value!=null&&(typeof value!=='string'||value.trim().length>0)))
      return '本轮原生会话已完成，程序未交回可核验的业务结果或文件。';
    return;
  }
  if (required && !action.runtimeArtifacts?.length) return '此版本要求原生生图，当前交付缺少来自本次工具回执的 PNG。';
  if (action.runtimeArtifacts?.length && !granted) return '当前节点没有导出原生图像的授权。';
}
export async function nativeExportBytes(source:Buffer,render?:ImageRender,signal?:AbortSignal) {
  signal?.throwIfAborted();
  if (!render) return source;
  const png=await renderNativeImage(source,render,signal);
  const {w,h}=pngDimensions(png,'export');
  if (w!==render.width || h!==render.height) throw new Error(`导出的 PNG 实际尺寸为 ${w}×${h}，排版要求 ${render.width}×${render.height}。`);
  return png;
}
export async function exportNativeImage(context:NativeImages,entry:RuntimeExport) {
  const receipt=context.history.find(record=>reference(record)===entry.ref);
  if (!receipt) throw new Error('未获得本次执行签发的原生图像引用。');
  const original=await verifiedSource(context,receipt);
  const {threadId,turnId,itemId}=receipt;
  if (entry.render) await context.onEvent({stage:'rendering',message:'正在排版并校验 PNG 尺寸',threadId,turnId,itemId});
  const bytes=await nativeExportBytes(original,entry.render,context.signal);
  context.signal?.throwIfAborted();
  const artifact={path:await atomicWrite(context.root,'outputs',entry.name,bytes),sha256:hash(bytes)};
  const proof={skill:nativeImageSkill,ref:entry.ref,threadId,turnId,itemId,promptSha256:receipt.promptSha256,
    source:{path:sourcePath(receipt),sha256:receipt.sha256},artifact,...(entry.render?{render:entry.render}:{})};
  await atomicWrite(context.root,directory(context.scope,receipt.slot),'export-'+hash(json(proof))+'.json',json(proof));
  await context.onEvent({stage:'verified',message:'已核验 '+entry.name,threadId,turnId,itemId});
  return proof;
}
