import { basename, extname } from 'node:path';
import { decodePng } from '../../codex-runtime/src/png.js';
import { safeId } from '../../codex-runtime/src/native-image-store.js';
import { atomicWrite, boundedJson, contentBytes, ensureDirectory, fileName, hash, localPath, readRegular } from './files.js';
import { nativeExportBytes, nativeImageSkill } from './native-artifacts.js';
import { nativeBridge, type AuditReceipt, type NativeInputFile, type NativeTaskRunner, type NativeWait } from './native-bridge.js';
import type { FileData, Job, NativeFile, NativeReply, Reply, RuntimeExport } from './sdk.js';
import type { AssemblyConfig, AssemblyResources, ResourceBroker } from './types.js';

type StoredFile=NativeFile & {source:{path:string;sha256:string};sizeBytes:number;itemId?:string;sourceName?:string};
type Round={scope:string;index:number;requestSha256:string;promptSha256:string;threadId:string;turnId:string;text:string;textSha256:string;
  files:StoredFile[];receipts:AuditReceipt[];wait?:NativeWait;answer?:Reply};
type TaskEvent=NonNullable<Parameters<NativeTaskRunner>[0]['onEvent']>;
const fileLimit=24*1024*1024,recordLimit=4*1024*1024;
export const nativeFileBudget=48*1024*1024;
const dir=(scope:string,index:number)=>'checkpoints/native-tasks/'+scope+'/round-'+index;
function fileRef(scope:string,index:number,threadId:string,turnId:string,name:string,sha256:string,itemId?:string) {
  return 'native-'+hash(JSON.stringify([scope,index,threadId,turnId,name,sha256,itemId]));
}
async function verifiedFile(root:string,file:StoredFile) {
  const bytes=await readRegular(root,file.source.path,fileLimit);
  if(bytes.length!==file.sizeBytes || hash(bytes)!==file.sha256)throw new Error('原生会话文件与已登记的字节数或摘要不符。');
  return bytes;
}
async function readRound(root:string,scope:string,index:number,digest?:string) {
  let bytes:Buffer;
  try{bytes=await readRegular(root,dir(scope,index)+'/completed.json',recordLimit);}
  catch(error){if(digest===undefined&&(error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
  const sha256=hash(bytes),round=JSON.parse(bytes.toString('utf8')) as Round;
  if(digest!==undefined&&sha256!==digest || round.scope!==scope||round.index!==index ||
    !safeId(round.threadId)||!safeId(round.turnId)||typeof round.text!=='string'||hash(round.text)!==round.textSha256 ||
    !Array.isArray(round.files)||round.files.length>32||!Array.isArray(round.receipts))throw new Error('原生会话完成回执与本次工单不匹配。');
  for(const f of round.files){
    if(f.ref!==fileRef(scope,index,round.threadId,round.turnId,f.name,f.sha256,f.itemId) || f.source.sha256!==f.sha256 ||
      !f.source.path.startsWith(dir(scope,index)+'/sources/'))throw new Error('原生文件引用与当前回执不匹配。');
    await verifiedFile(root,f);
  }
  return {round,sha256};
}
export async function restoreNativeRounds(root:string,scope:string,digests:string[]) {
  const rounds:Round[]=[];
  for(const [i,digest] of digests.entries()){
    const record=await readRound(root,scope,i+1,digest);
    if(!record)throw new Error('已完成的原生会话回执缺失。');
    rounds.push(record.round);
  }
  return rounds;
}
export function nativeReply(history:Round[]):NativeReply {
  const latest=history[history.length-1];
  return {kind:'native',text:latest.text,artifacts:history.flatMap(r=>r.files.map(({name,mediaType,sha256,ref,itemId})=>
    ({name,mediaType,sha256,ref,...(itemId?{nativeImage:true as const}:{})})))};
}
async function nativeInputs(root:string,granted:FileData[],history:Round[]) {
  const files:NativeInputFile[]=granted.map((f,i)=>{
    const original=basename(localPath(f.path)),extension=extname(original);
    let name=/^\.[A-Za-z0-9]{1,16}$/.test(extension)?'attachment'+extension:'attachment';
    try{if(Buffer.byteLength(original)<=180)name=fileName(original);}catch{/* Keep the original display name in the prompt. */}
    return {path:'order/'+(i+1)+'/'+name,bytes:contentBytes(f),name:f.name,binding:f.path,target:f.target,mediaType:f.mediaType};
  });
  for(const round of history)for(const f of round.files)files.push({
    path:'previous/'+round.index+'/'+f.name,name:f.name,bytes:await verifiedFile(root,f),
  });
  return files;
}
function sourceName(raw:string,taken:Set<string>,index:number) {
  const parts=localPath(raw).split('/').map(fileName);
  let name=parts[parts.length-1];
  if(taken.has(name.normalize('NFC').toLowerCase()))name=fileName(index+'-'+name);
  if(taken.has(name.normalize('NFC').toLowerCase()))throw new Error('原生会话交付包含重复的文件名。');
  taken.add(name.normalize('NFC').toLowerCase());
  return name;
}
export async function runNativeRound(input:{root:string;scope:string;history:Round[];config:AssemblyConfig;instructions?:string;originalGoal?:string;
  job:Job;locked:AssemblyResources;broker?:ResourceBroker;allowImage:boolean;run:NativeTaskRunner;signal?:AbortSignal;
  onEvent:TaskEvent;onAudit:(receipt:AuditReceipt)=>Promise<void>|void}) {
  const {root,scope,history,config,job}=input,index=history.length+1,directory=dir(scope,index);
  const files=await nativeInputs(root,job.files,history);
  const prompt=[
    '你负责执行当前节点的实际分工。originalGoal 保留用户最初的完整委托作为背景；具体执行范围见 nodeInput。结合角色、工作流程、验收条件及已授权资料，自主选择适合的做法和当前可用工具。交付可以是直接文字或相应的真实文件。',
    '需要文件时将可交付的最终文件放入 outputs/。使用平台工具申请补充或子能力后，请结束本轮，等待真实答复。已经完成的外部操作与图片可用其回执和文件继续处理，勿重复提交。',
    JSON.stringify({role:config.displayName,description:config.description,workflow:config.workflow,criteria:config.criteria,
      handoff:input.instructions,originalGoal:input.originalGoal??job.input.brief,nodeInput:job.input,
      files:files.map(({path,name,binding,target,mediaType})=>({path:'inputs/'+path,name,binding,target,mediaType})),
      datasets:job.resources.datasetIds,capabilities:job.resources.catalog,
      history:history.map(r=>({threadId:r.threadId,turnId:r.turnId,answer:r.answer,text:r.text,wait:r.wait,receipts:r.receipts})),
      ...(job.reply?{latestAnswer:job.reply}:{}),trial:job.trial}),
  ].join('\n');
  const promptSha256=hash(prompt);
  const requestSha256=hash(JSON.stringify([scope,index,promptSha256,input.allowImage,files.map(f=>[f.path,hash(f.bytes)]),
    input.locked.skills.map(x=>x.digest),input.locked.mcpTools.map(x=>x.digest),job.resources.capabilities]));
  const cached=await readRound(root,scope,index);
  if(cached){
    if(cached.round.requestSha256!==requestSha256)throw new Error('本轮已有不同委托或授权的完成回执，请核对原工单。');
    await input.onEvent({stage:'reused',message:'已核验并复用本轮原生会话结果。',threadId:cached.round.threadId,turnId:cached.round.turnId});
    return {...cached,inputs:files};
  }
  const bridge=await nativeBridge({root,directory,requestSha256,resources:job.resources,pins:input.locked.mcpTools,
    files,broker:input.broker,trial:job.trial,onAudit:input.onAudit});
  const workspacePath=await ensureDirectory(root,directory+'/session');
  input.signal?.throwIfAborted();
  const result=await input.run({workspacePath,prompt,allowImage:input.allowImage,files:files.map(({path,bytes})=>({path,bytes})),
    skills:input.locked.skills,tools:bridge.tools,signal:input.signal,onEvent:input.onEvent});
  const log=await bridge.completed();
  input.signal?.throwIfAborted();
  if(!safeId(result.threadId)||!safeId(result.turnId)||typeof result.text!=='string'||Buffer.byteLength(result.text)>1024*1024||
    !Array.isArray(result.files)||result.files.length>32||!result.text.trim()&&!result.files.length&&!log.wait)
    throw new Error('原生会话缺少可核验的终态、回复或交付。');
  const stored:StoredFile[]=[],taken=new Set<string>(),seenImageIds=new Set<string>();
  let total=0;
  for(const [i,f] of result.files.entries()){
    const name=sourceName(f.name,taken,i+1),suffix=extname(name).toLowerCase(),bytes=f.bytes;
    if(!Buffer.isBuffer(bytes)||bytes.length>fileLimit||(total+=bytes.length)>nativeFileBudget ||
      typeof f.mediaType!=='string'||!/^[\w.+-]+\/[\w.+-]+$/.test(f.mediaType))throw new Error('原生交付文件的大小或类型无效。');
    if(f.nativeImage){
      if(!input.allowImage||f.nativeImage.threadId!==result.threadId||f.nativeImage.turnId!==result.turnId||
        !safeId(f.nativeImage.itemId)||seenImageIds.has(f.nativeImage.itemId)||suffix!=='.png'||f.mediaType!=='image/png')
        throw new Error('原生图像未取得匹配本轮授权、会话和工具的回执。');
      seenImageIds.add(f.nativeImage.itemId);decodePng(bytes);
    }
    const sha256=hash(bytes),itemId=f.nativeImage?.itemId;
    const source={path:await atomicWrite(root,directory+'/sources',String(i+1)+suffix,bytes),sha256};
    stored.push({ref:fileRef(scope,index,result.threadId,result.turnId,name,sha256,itemId),name,mediaType:f.mediaType,
      sizeBytes:bytes.length,sha256,source,...(name!==f.name?{sourceName:f.name}:{}),...(itemId?{itemId,nativeImage:true as const}:{})});
  }
  const round:Round={scope,index,requestSha256,promptSha256,threadId:result.threadId,turnId:result.turnId,text:result.text,
    textSha256:hash(result.text),files:stored,receipts:log.receipts,wait:log.wait,...(job.reply?{answer:job.reply}:{})};
  const recorded=boundedJson(round,recordLimit,'原生会话完成回执');
  await atomicWrite(root,directory,'completed.json',recorded);
  await input.onEvent({stage:'verified',message:'已核验并保存原生会话的回复与实际文件。',threadId:round.threadId,turnId:round.turnId});
  return {round,sha256:hash(recorded),inputs:files};
}
export async function exportNativeFile(root:string,history:Round[],entry:RuntimeExport,remaining:number,signal?:AbortSignal) {
  const round=history.find(r=>r.files.some(f=>f.ref===entry.ref)),file=round?.files.find(f=>f.ref===entry.ref);
  if(!round||!file)throw new Error('未获得本次执行签发的原生文件引用。');
  if(extname(entry.name).toLowerCase()!==extname(file.name).toLowerCase() || entry.render && file.mediaType!=='image/png')
    throw new Error('导出名称或排版操作与已签发原生文件的格式不匹配。');
  const original=await verifiedFile(root,file),bytes=await nativeExportBytes(original,entry.render,signal);
  if(bytes.length>fileLimit||bytes.length>remaining)throw new Error('本次工单原生文件导出超过单个 24 MiB 或合计 48 MiB 的上限。');
  signal?.throwIfAborted();
  const artifact={path:await atomicWrite(root,'outputs',entry.name,bytes),sha256:hash(bytes)};
  const common={ref:file.ref,threadId:round.threadId,turnId:round.turnId,source:file.source,artifact,...(entry.render?{render:entry.render}:{})};
  const delivery={...common,name:entry.name,mediaType:file.mediaType,sizeBytes:bytes.length,
    ...(file.sourceName?{sourceName:file.sourceName}:{}),...(file.itemId?{itemId:file.itemId}:{})};
  const image=file.itemId?{...common,skill:nativeImageSkill,itemId:file.itemId,promptSha256:round.promptSha256}:undefined;
  return {delivery,image};
}
export function nativeSessionProof(history:Round[],files:Awaited<ReturnType<typeof exportNativeFile>>['delivery'][]) {
  const last=history[history.length-1];
  return {threadId:last.threadId,turnId:last.turnId,textSha256:last.textSha256,files};
}
