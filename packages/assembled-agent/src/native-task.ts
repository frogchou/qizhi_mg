import { basename, extname } from 'node:path';
import type { TaskEnvelope } from '../../agent-protocol/src/index.js';
import type { NativeTaskTool } from '../../codex-runtime/src/native-task-types.js';
import { nativeWorkspaceGuide, previousNativeWorkspaceGuide } from './work-notes.js';
import { describeNativeOrder } from './native-order-context.js';
import { canRunPackageScript } from '../../codex-runtime/src/native-package-scripts.js';
import { pngDimensions } from '../../codex-runtime/src/png.js';
import { safeId } from '../../codex-runtime/src/native-image-store.js';
import type { NativePackageScript, NativeTransactionFiles } from '../../codex-runtime/src/native-task-types.js';
import type { TransactionWorkClient } from '../../agent-protocol/src/transaction-work-files.js';
import { replaySlot, requestDigest } from '../../codex-runtime/src/native-task-store.js';
import { atomicWrite, boundedJson, collectedFileName, contentBytes, ensureDirectory, fileName, hash, localPath, readCreatedOutput, readRegular } from './files.js';
import { nativeExportBytes, nativeImageSkill } from './native-artifacts.js';
import { inspectNativeHandoff } from './native-handoff.js';
import { nativeBridge, type AuditReceipt, type NativeInputFile, type NativeTaskRunner, type NativeWait } from './native-bridge.js';
import type { FileData, Job, NativeDeliverable, NativeFile, NativeReply, Reply, RuntimeExport } from './sdk.js';
import type { AssemblyConfig, AssemblyResources, ResourceBroker } from './types.js';

type StoredFile=NativeFile & {source:{path:string;sha256:string};sizeBytes:number;itemId?:string;sourceName?:string;sourcePathSha256?:string};
type Round={scope:string;index:number;requestSha256:string;promptSha256:string;threadId:string;turnId:string;text:string;textSha256:string;
  files:StoredFile[];receipts:AuditReceipt[];wait?:NativeWait;answer?:Reply};
type TaskEvent=NonNullable<Parameters<NativeTaskRunner>[0]['onEvent']>;
const fileLimit=24*1024*1024,recordLimit=4*1024*1024;
export const nativeFileBudget=48*1024*1024;
const dir=(scope:string,index:number)=>'checkpoints/native-tasks/'+scope+'/round-'+index;
export const nativeTaskScope=(taskId:string,nodeId:string,packageDigest:string,trial:boolean)=>hash(JSON.stringify([taskId,nodeId,packageDigest,trial]));
function fileRef(scope:string,index:number,threadId:string,turnId:string,name:string,sha256:string,itemId?:string) {
  return 'native-'+hash(JSON.stringify([scope,index,threadId,turnId,name,sha256,itemId]));
}

/** Publish only user-facing outputs of this turn, never the provider's implicit image or scratch files. */
export async function stageReviewFiles(root:string,round:Round|undefined) {
  const artifacts:{path:string;sha256:string}[]=[];
  if(!round)return artifacts;
  let remaining=nativeFileBudget;
  for(const file of round.files){
    if(!file.sourceName?.startsWith('final/'))continue;
    const bytes=await verifiedFile(root,file);
    remaining-=bytes.length;
    if(remaining<0)throw new Error('待确认文件超过本轮交付上限。');
    const path=await atomicWrite(root,'outputs/review-'+round.index,file.name,bytes);
    artifacts.push({path,sha256:file.sha256});
  }
  return artifacts;
}

export function reviewQuestion(question:string,count:number) {
  const clean=question.replace(/\[([^\]\n]+)\]\(<?(?:sandbox:|file:|\/|outputs\/)[^)\n]*>?\)/gi,'$1')
    .replace(/(?:sandbox:|file:\/\/|\/[^\s()]*\/materials-[^/\s]+\/outputs\/)[^\s)\]，。；]+/gi,'（文件）');
  if(!count)return clean;
  const note='请在「交付成果」查看本轮待确认文件（'+count+' 份）。\n\n';
  return clean.length+note.length<=4000?note+clean:clean;
}
async function verifiedFile(root:string,file:StoredFile) {
  const bytes=await readRegular(root,file.source.path,fileLimit);
  if(bytes.length!==file.sizeBytes || hash(bytes)!==file.sha256)throw new Error('原生会话文件与已登记的字节数或摘要不符。');
  if(file.itemId)pngDimensions(bytes,'source');
  return bytes;
}
async function optionalRecord(root:string,path:string,limit:number):Promise<Record<string,unknown>|undefined> {
  let bytes:Buffer;
  try{bytes=await readRegular(root,path,limit);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
  const value:unknown=JSON.parse(bytes.toString('utf8'));
  if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('已保存的原生提交记录无效。');
  return value as Record<string,unknown>;
}
async function readRound(root:string,scope:string,index:number,digest?:string) {
  let bytes:Buffer;
  try{bytes=await readRegular(root,dir(scope,index)+'/completed.json',recordLimit);}
  catch(error){if(digest===undefined&&(error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
  const sha256=hash(bytes),round=JSON.parse(bytes.toString('utf8')) as Round;
  if(digest!==undefined&&sha256!==digest || round.scope!==scope||round.index!==index ||
    !safeId(round.threadId)||!safeId(round.turnId)||typeof round.text!=='string'||hash(round.text)!==round.textSha256 ||
    !Array.isArray(round.files)||round.files.length>32||!Array.isArray(round.receipts))throw new Error('原生会话完成回执与本次工单不匹配。');
  const seen=new Set<string>(),imageIds=new Set<string>();
  let total=0;
  for(const [i,f] of round.files.entries()){
    fileName(f.name);
    if(f.sourceName)localPath(f.sourceName).split('/').forEach(fileName);
    if(f.ref!==fileRef(scope,index,round.threadId,round.turnId,f.name,f.sha256,f.itemId) || f.source.sha256!==f.sha256 ||
      !/^[a-f0-9]{64}$/.test(f.sha256) || seen.has(f.ref) || !Number.isSafeInteger(f.sizeBytes)||f.sizeBytes<0||(total+=f.sizeBytes)>nativeFileBudget||
      (f.itemId!==undefined||f.nativeImage!==undefined)&&(!safeId(f.itemId)||f.nativeImage!==true||imageIds.has(f.itemId)||
        f.mediaType!=='image/png'||extname(f.name).toLowerCase()!=='.png')||
      f.source.path!==dir(scope,index)+'/sources/'+(i+1)+extname(f.name).toLowerCase())throw new Error('原生文件引用与当前回执不匹配。');
    seen.add(f.ref);if(f.itemId)imageIds.add(f.itemId);
    await verifiedFile(root,f);
  }
  return {round,sha256};
}
export async function restoreNativeRounds(root:string,scope:string,digests:string[]) {
  if(!/^[a-f0-9]{64}$/.test(scope)||digests.length>48||digests.some(d=>typeof d!=='string'||!/^[a-f0-9]{64}$/.test(d)))
    throw new Error('原生会话的工单范围或封存回执摘要无效。');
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
  return {kind:'native',text:latest.text,artifacts:history.flatMap(r=>r.files.map(({name,mediaType,sha256,ref,itemId,sourceName})=>
    ({name,mediaType,sha256,ref,...(sourceName?{sourceName}:{}),...(itemId?{nativeImage:true as const}:{})})))};
}
export async function nativeHandoff(root:string,history:Round[],grantedInputHashes:readonly string[]=[],legacyFormats=true) {
  const last=history[history.length-1],all=history.flatMap(r=>r.files);
  return inspectNativeHandoff(last.text,last.files,all,async file=>{
    const stored=all.find(f=>f.ref===file.ref);
    if(!stored)throw new Error('缺少本次工单的封存文件。');
    return verifiedFile(root,stored);
  },grantedInputHashes,{threadId:last.threadId,items:last.files.flatMap(f=>f.itemId?[{ref:f.ref,itemId:f.itemId,sourcePathSha256:f.sourcePathSha256}]:[])},legacyFormats);
}
async function nativeInputs(root:string,granted:FileData[],history:Round[]) {
  const files:NativeInputFile[]=granted.map((f,i)=>{
    const original=basename(localPath(f.path)),extension=extname(original);
    let name=/^\.[A-Za-z0-9]{1,16}$/.test(extension)?'attachment'+extension:'attachment';
    try{if(Buffer.byteLength(original)<=180)name=fileName(original);}catch{/* Keep the original display name in the prompt. */}
    const bound = localPath(f.path);
    const transactionPrefix = 'input/task-inputs/transaction/';
    const path = bound.startsWith(transactionPrefix) ? 'transaction/'+bound.slice(transactionPrefix.length) : 'order/'+(i+1)+'/'+name;
    return {path,bytes:contentBytes(f),name:f.name,binding:f.path,target:f.target,mediaType:f.mediaType};
  });
  for(const round of history)for(const f of round.files)files.push({
    path:'previous/'+round.index+'/'+f.name,name:f.name,bytes:await verifiedFile(root,f),
  });
  return files;
}
export async function runNativeRound(input:{root:string;scope:string;history:Round[];config:AssemblyConfig;instructions?:string;originalGoal?:string;packageScripts?:NativePackageScript[];skillAssets?:ReadonlyMap<string,Buffer>;transactionFiles?:NativeTransactionFiles;
  transactionWork?:TransactionWorkClient;
  workOrderContext?:TaskEnvelope['workOrderContext'];noteTools?:NativeTaskTool[];
  job:Job;locked:AssemblyResources;broker?:ResourceBroker;allowImage:boolean;run:NativeTaskRunner;signal?:AbortSignal;
  onEvent:TaskEvent;onAudit:(receipt:AuditReceipt)=>Promise<void>|void}) {
  const {root,scope,history,config,job}=input,index=history.length+1,directory=dir(scope,index);
  const files=await nativeInputs(root,job.files,history);
  const assignment={role:config.displayName,description:config.description,workflow:config.workflow,criteria:config.criteria,
    ...(config.workOrderScriptPaths?.length?{workOrderScriptPaths:config.workOrderScriptPaths}:{})};
  const materials={handoff:input.instructions,originalGoal:input.originalGoal??job.input.brief,nodeInput:job.input,
    ...(input.skillAssets?.size?{skillAssetDirectory:'skill-assets/',skillAssetInstructions:'原始随包文件按目录层级放在本轮工作目录的 skill-assets/ 下，脚本可从工作目录按原相对路径读取所需资源。'}:{}),
    ...(input.packageScripts?.length?{packageScripts:input.packageScripts.map(({path,sha256})=>({path,sha256})),
      scriptInstructions:'工作步骤需要内置脚本时，通过 middleground.run_package_script 以清单路径调用。原文件只读，位于 /work/inputs/package/ 下。按实际退出状态报告。'}:{}),
    files:files.map(({path,name,binding,target,mediaType})=>({path:'inputs/'+path,name,binding,target,mediaType})),
    datasets:job.resources.datasetIds,capabilities:job.resources.catalog,
    history:history.map(r=>({threadId:r.threadId,turnId:r.turnId,answer:r.answer,text:r.text,wait:r.wait,receipts:r.receipts})),
    ...(job.reply?{latestAnswer:job.reply}:{}),trial:job.trial};
  const outputInstructions='需要文件时将可交付的最终文件放入 outputs/。使用平台工具申请补充或子能力后，请结束本轮，等待真实答复。已经完成的外部操作与图片可用其回执和文件继续处理，勿重复提交。';
  const transactionInstructions=files.some(f=>f.target==='transactionMemory')?['transactionMemory 文件记录规划时的事务背景。按本次分工使用其中的历史事实和已绑定的正式成果，将新成果交给中台验收。对于多文件项目，读取已绑定项目归档中的目录树，保留相对引用继续开发，并将完整项目树打包为 ZIP 交付；用户有其他格式要求时遵其约定。']:[];
  const basePrompt=['按智能体包的职责和工作步骤执行 nodeInput 的分工，originalGoal 是用户原始委托。自行选择原生工具、已授权的企业资源和适合的自检方式。可以直接回复文字、交付文件，或说明已完成的操作。',
    outputInstructions,JSON.stringify({...assignment,...materials})];
  const prompt=[...basePrompt,...transactionInstructions].join('\n');
  const runnablePaths=(input.packageScripts??[]).map(script=>script.path).filter(canRunPackageScript);
  const available={
    archive:!!input.transactionFiles,workingFiles:!!input.transactionWork,
    notes:!!input.noteTools?.some(tool=>tool.name==='append_work_note'),
    memoryPath:files.find(file=>file.target==='transactionMemory')?.path,
  };
  const order=describeNativeOrder(input.workOrderContext,available);
  const resourcePreferences={
    skills:input.locked.skills.map(({id,version})=>({id,version})),
    mcpTools:input.locked.mcpTools.map(({id,version})=>({id,version})),
  };
  const preferencePrompt=(promptMaterials:typeof materials,workspaceGuide:string)=>[
    'originalGoal 是用户委托，nodeInput 是本节点在流程中的分工。按用户目标选择方法。resourcePreferences 是装配时选定的资源，适用时优先使用，实际调用方式见本轮工具和技能说明。已有资料足以完成的步骤直接执行。只有缺少会影响结果的业务信息或需要用户作决定时才提问。',
    '通过平台工具登记补充请求或子任务后结束本轮，收到实际答复后继续。已完成的操作可沿用回执。',
    JSON.stringify({...assignment,...promptMaterials,resourcePreferences}),workspaceGuide,
  ].join('\n');
  const prompts=[preferencePrompt(materials.packageScripts ? {...materials,
    scriptInstructions:'通过 middleground.run_package_script 以清单路径调用随包脚本。脚本位于本轮材料目录的 inputs/package/ 下。按实际退出状态报告。'} : materials,order)];
  const cached=await readRound(root,scope,index);
  const workspacePath=await ensureDirectory(root,directory+'/session');
  const claim=await optionalRecord(workspacePath,'.native-task-submitted.json',4096);
  // A prior worker may have submitted a turn with either historical prompt. Match only existing receipts.
  if(cached||claim){
    // Before workers started in the materials directory this sentence was part of the stored digest.
    prompts.push(prompts[0].replace('Codex 从本轮材料目录启动。工单清单中的相对路径', 'Codex 从节点执行账号的主目录启动。工单清单中的相对路径'));
    const previousOrder=describeNativeOrder(input.workOrderContext,available,
      '/work 是本轮工作区。绑定材料位于 /work/inputs/（只读）。最终文件放入 /work/outputs/final/ 或其子目录，完成后进入工单下载清单。过程文件放在交付目录外。文字成果可直接回复。');
    prompts.push(preferencePrompt(materials,previousOrder));
    const formerOrder=describeNativeOrder(input.workOrderContext,available,
      '工作目录为 /work，绑定材料在 /work/inputs/（只读）。需要归档给用户的文件放入 /work/outputs/，文字结果直接回复。');
    prompts.push([
      'originalGoal 是用户委托，nodeInput 是本单分工。根据目标、实际材料、本轮工具列表及可用的企业资源自行选择方法。保留用户明确指定的做法。只有需要用户决定交付目标或业务资料范围时才询问。',
      outputInstructions,JSON.stringify({...assignment,...materials}),formerOrder,
    ].join('\n'));
    const guide=nativeWorkspaceGuide(input.workOrderContext,files,runnablePaths);
    const priorPrompt=input.transactionWork?basePrompt.join('\n'):prompt;
    prompts.push(guide?priorPrompt+'\n\n中台下发的工作区说明\n'+guide:priorPrompt);
    if(input.workOrderContext?.workFiles){
      const preWorkGuide=nativeWorkspaceGuide({...input.workOrderContext,workFiles:undefined},files,runnablePaths);
      prompts.push(prompt+'\n\n中台下发的工作区说明\n'+preWorkGuide);
    }
    const priorGuide=previousNativeWorkspaceGuide(input.workOrderContext,files);
    if(priorGuide)prompts.push(prompt+'\n\n中台下发的工作区说明\n'+priorGuide);
    prompts.push(prompt);
    const old=[
    '你负责执行当前节点的实际分工。originalGoal 保留用户最初的完整委托作为背景；具体执行范围见 nodeInput。结合角色、工作流程、验收条件及已授权资料，自主选择适合的做法和当前可用工具。交付可以是直接文字或相应的真实文件。',
    outputInstructions,JSON.stringify({...assignment,criterionPolicies:config.criterionPolicies,...materials}),...transactionInstructions];
    prompts.push(old.join('\n'));
    if(input.allowImage)old.splice(2,0,
    '若在本轮工具生成的 PNG 上排版或加工，请读取实际使用的提供方原图字节，计算其 SHA-256。将这 64 位小写十六进制值写入最终 PNG 的文本字段 BackgroundSource，或写入 iTXt 的 qizhi.layout JSON 字段 sourceSha256。保留工单核定的全部引文字段。成品写完后再计算成品自身的 SHA-256、大小、解码尺寸，并在指定的检查记录中核对。',
    '依照 handoff 的交接格式，完整列出供本单使用的最终文件及独立检查记录。格式允许 deliverables 时，成品用 name 和 sha256 指定，inspection 指向相应的检查文件，derivedFrom 可写为仅含原图 sha256 的对象。若回复字段已固定，请沿用既有字段并把来源摘要存入 PNG。');
    prompts.push(old.join('\n'));
  }
  const fileHashes=files.map(f=>[f.path,hash(f.bytes)]);
  const versions=[...new Set(prompts)].map(prompt=>{
    const promptSha256=hash(prompt),requestSha256=hash(JSON.stringify([scope,index,promptSha256,input.allowImage,fileHashes,
      input.locked.skills.map(x=>x.digest),input.locked.mcpTools.map(x=>x.digest),job.resources.capabilities]));
    return {prompt,promptSha256,requestSha256};
  });
  const mismatch=()=>new Error('本轮已有不同委托或授权的完成回执，请核对原工单。');
  if(cached){
    if(!versions.some(v=>v.promptSha256===cached.round.promptSha256&&v.requestSha256===cached.round.requestSha256))throw mismatch();
    await input.onEvent({stage:'reused',message:'已核验并复用本轮原生会话结果。',threadId:cached.round.threadId,turnId:cached.round.turnId});
    return {...cached,inputs:files};
  }
  // The provider persists its own claim and complete result before the outer checkpoint is written.
  // Recover only the exact filed request. An unfinished or inconsistent claim must never dispatch a second turn.
  const ledger=claim?await optionalRecord(root,directory+'/bridge.json',1024*1024):undefined;
  const possible=ledger?versions.filter(v=>v.requestSha256===ledger.requestSha256):versions;
  if(!possible.length)throw mismatch();
  const bridge=await nativeBridge({root,directory,requestSha256:possible[0].requestSha256,resources:job.resources,pins:input.locked.mcpTools,
    files,broker:input.broker,trial:job.trial,onAudit:input.onAudit});
  const runtime={workspacePath,allowImage:input.allowImage,files:files.map(({path,bytes})=>({path,bytes})),skills:input.locked.skills,packageScripts:input.packageScripts,skillAssets:input.skillAssets,transactionFiles:input.transactionFiles,transactionWork:input.transactionWork,
    tools:[...bridge.tools,...(input.noteTools??[])],signal:input.signal,onEvent:input.onEvent};
  // Only a completed, previously submitted request may use an older tool description on replay.
  const version=claim?possible.find(v=>requestDigest({...runtime,prompt:v.prompt})===claim.digest ||
    v.prompt!==prompts[0] && (requestDigest({...runtime,transactionWork:undefined,prompt:v.prompt})===claim.digest ||
    requestDigest({...runtime,tools:bridge.tools,transactionWork:undefined,transactionFiles:undefined,prompt:v.prompt})===claim.digest)):possible[0];
  if(!version)throw mismatch();
  const {promptSha256,requestSha256}=version;
  input.signal?.throwIfAborted();
  const result=claim?await replaySlot(workspacePath,String(claim.digest)):await input.run({...runtime,prompt:version.prompt});
  if(!result)throw mismatch();
  const log=await bridge.completed();
  input.signal?.throwIfAborted();
  if(!safeId(result.threadId)||!safeId(result.turnId)||typeof result.text!=='string'||Buffer.byteLength(result.text)>1024*1024||
    !Array.isArray(result.files)||result.files.length>32||!result.text.trim()&&!result.files.length&&!log.wait)
    throw new Error('原生会话缺少可核验的终态、回复或交付。');
  const stored:StoredFile[]=[],taken=new Set<string>(),seenImageIds=new Set<string>();
  let total=0;
  for(const [i,f] of result.files.entries()){
    const name=collectedFileName(f.name,taken,i+1),suffix=extname(name).toLowerCase(),bytes=f.bytes;
    if(!Buffer.isBuffer(bytes)||bytes.length>fileLimit||(total+=bytes.length)>nativeFileBudget ||
      typeof f.mediaType!=='string'||!/^[\w.+-]+\/[\w.+-]+$/.test(f.mediaType))throw new Error('原生交付文件的大小或类型无效。');
    if(f.nativeImage){
      if(!input.allowImage||f.nativeImage.threadId!==result.threadId||f.nativeImage.turnId!==result.turnId||
        !safeId(f.nativeImage.itemId)||seenImageIds.has(f.nativeImage.itemId)||suffix!=='.png'||f.mediaType!=='image/png')
        throw new Error('原生图像未取得匹配本轮授权、会话和工具的回执。');
      seenImageIds.add(f.nativeImage.itemId);pngDimensions(bytes,'source');
    }
    const sha256=hash(bytes),itemId=f.nativeImage?.itemId;
    const source={path:await atomicWrite(root,directory+'/sources',String(i+1)+suffix,bytes),sha256};
    stored.push({ref:fileRef(scope,index,result.threadId,result.turnId,name,sha256,itemId),name,mediaType:f.mediaType,
      sizeBytes:bytes.length,sha256,source,...(name!==f.name?{sourceName:f.name}:{}),...(itemId?{itemId,nativeImage:true as const,sourcePathSha256:f.nativeImage?.sourcePathSha256}:{})});
  }
  const round:Round={scope,index,requestSha256,promptSha256,threadId:result.threadId,turnId:result.turnId,text:result.text,
    textSha256:hash(result.text),files:stored,receipts:log.receipts,wait:log.wait,...(job.reply?{answer:job.reply}:{})};
  const recorded=boundedJson(round,recordLimit,'原生会话完成回执');
  await atomicWrite(root,directory,'completed.json',recorded);
  await input.onEvent({stage:'verified',message:'已核验并保存原生会话的回复与实际文件。',threadId:round.threadId,turnId:round.turnId});
  return {round,sha256:hash(recorded),inputs:files};
}
export async function exportNativeFile(root:string,history:Round[],entry:RuntimeExport,remaining:number,signal?:AbortSignal,selection?:NativeDeliverable,
  writeMode:'replace'|'create_or_verify'|'verify_only'='replace') {
  const round=history.find(r=>r.files.some(f=>f.ref===entry.ref)),file=round?.files.find(f=>f.ref===entry.ref);
  if(!round||!file)throw new Error('未获得本次执行签发的原生文件引用。');
  if(extname(entry.name).toLowerCase()!==extname(file.name).toLowerCase() || entry.render && file.mediaType!=='image/png')
    throw new Error('导出名称或排版操作与已签发原生文件的格式不匹配。');
  const original=await verifiedFile(root,file),bytes=await nativeExportBytes(original,entry.render,signal);
  if(bytes.length>fileLimit||bytes.length>remaining)throw new Error('本次工单原生文件导出超过单个 24 MiB 或合计 48 MiB 的上限。');
  signal?.throwIfAborted();
  if(selection&&(selection.ref!==file.ref||selection.sha256!==file.sha256))throw new Error('导出的文件与已核成品不一致。');
  const sha256=hash(bytes),path='outputs/'+fileName(entry.name);
  try{if(writeMode!=='verify_only')await atomicWrite(root,'outputs',entry.name,bytes,writeMode==='create_or_verify');}
  catch(error){
    if(writeMode!=='create_or_verify'||(error as NodeJS.ErrnoException).code!=='EEXIST')throw error;
    if(hash(await readCreatedOutput(root,entry.name,fileLimit,sha256))!==sha256)throw new Error('已有同名交付文件的摘要不同。');
  }
  const artifact={path,sha256};
  const common={ref:file.ref,threadId:round.threadId,turnId:round.turnId,source:file.source,artifact,...(entry.render?{render:entry.render}:{})};
  const delivery={...common,name:entry.name,mediaType:file.mediaType,sizeBytes:bytes.length,
    ...(selection?.dimensions&&!entry.render?{dimensions:selection.dimensions}:{}),
    ...(selection?.inspection?{inspection:selection.inspection}:{}),...(selection?.declaredSource?{declaredSource:selection.declaredSource,
      sourceEvidence:selection.sourceEvidence}:{}),
    ...(file.sourceName?{sourceName:file.sourceName}:{}),...(file.itemId?{itemId:file.itemId}:{})};
  const image=file.itemId?{...common,skill:nativeImageSkill,itemId:file.itemId,promptSha256:round.promptSha256}:undefined;
  return {delivery,image};
}
export function nativeSessionProof(history:Round[],files:Awaited<ReturnType<typeof exportNativeFile>>['delivery'][]) {
  const last=history[history.length-1];
  // These are provider events observed during the session. An ordinary processed file never acquires an itemId.
  const imageEvents=history.flatMap(r=>r.files.flatMap(f=>f.itemId?[{threadId:r.threadId,turnId:r.turnId,itemId:f.itemId,ref:f.ref,sha256:f.sha256}]:[]));
  return {threadId:last.threadId,turnId:last.turnId,textSha256:last.textSha256,files,...(imageEvents.length?{imageEvents}:{})};
}
