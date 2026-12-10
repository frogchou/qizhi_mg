import {knowledgeTools} from './knowledge-tools.js';
import { basename, isAbsolute, relative, sep } from 'node:path';
import { Value } from '@sinclair/typebox/value';
import { deliveryFileError } from '../../agent-protocol/src/delivery.js';
import { CapabilityRequestSchema, type AgentEvent, type AgentResult, type Evidence, type InteractionCheckpoint, type TaskEnvelope } from '../../agent-protocol/src/index.js';
import type { CodexRunner } from '../../codex-runtime/src/index.js';
import { runNativeImage, type NativeImageEvent } from '../../codex-runtime/src/native-image-session.js';
import { NativeTaskArchiveError, type NativeTaskEvent } from '../../codex-runtime/src/native-task-types.js';
import { leaseBroker } from './broker.js';
import { businessWorkOrderContext, workNoteReply, workNoteTools } from './work-notes.js';
import { runtimeInputQuestionIssue } from './runtime-requirements.js';
import { transactionFileClient } from './transaction-file-client.js';
import { readTransactionAction } from './transaction-actions.js';
import { workFileAction } from './work-file-actions.js';
import { transactionWorkClient } from './transaction-work-client.js';
import { quoteToolId } from '../../codex-runtime/src/quote-tool.js';
import { verifyQuoteOutcome } from './quote-result.js';
import { capabilityParameters } from './capability-contracts.js';
import { atomicWrite, boundedJson, canonicalDirectory, checkpointBudget, contentBytes, encoded, fileBudget, hash, localPath, readRegular } from './files.js';
import { scopedModel, skillContext } from './generator.js';
import { exportNativeImage, nativeDeliveryProblem, nativeImageSkill, requestNativeImage, type ImageReceipt, type NativeImages } from './native-artifacts.js';
import { executableSnapshot } from './package.js';
import { receiptAudit, waitAction, type AuditReceipt, type NativeTaskRunner } from './native-bridge.js';
import { stageReviewFiles, reviewQuestion, exportNativeFile, nativeFileBudget, nativeHandoff, nativeReply, nativeSessionProof, nativeTaskScope, restoreNativeRounds, runNativeRound } from './native-task.js';
import { canonicalNativeExports, exposeHandoff, missingNativeDelivery, selectNativeFinish, type NativeHandoff } from './native-handoff.js';
import { checkContract } from './business-contracts.js';
import type { Action, FileData, Job, Reply } from './sdk.js';
import { checkedAction, selectedResources } from './turn.js';
import { type IsolatedTurn, type ResourceBroker } from './types.js';

type Material={path:string;sha256:string};
type Trace={steps:number;writes:number;evidence:Evidence[];risks:string[];receipts:AuditReceipt[];materials:Material[];nativeImages?:ImageReceipt[];
  nativeRounds?:string[];nativeWaiting?:boolean};
type ResumeState={state:unknown;reply:Reply|null;trace:Trace};
type Snapshot=Awaited<ReturnType<typeof executableSnapshot>>;
export type RunEnvelopeInput={
  packagePath:string;expectedDigest:string;envelope:TaskEnvelope;trial:boolean;signal?:AbortSignal;
  onEvent?:(type:AgentEvent['type'],payload:Record<string,unknown>)=>Promise<void>|void;
  isolated?:IsolatedTurn;runner?:CodexRunner;broker?:ResourceBroker;nativeImage?:typeof runNativeImage;nativeTask?:NativeTaskRunner;
};
type Grant={name:string;path:string;sha256:string;sizeBytes?:number;mediaType?:string;target?:string};
async function grantedFiles(root:string,envelope:TaskEnvelope,returned:Material[]):Promise<FileData[]> {
  const grants:Grant[]=[
    ...(envelope.taskInputs??[]).map(g=>({...g,name:g.displayName})),
    ...(envelope.artifactInputs??[]).map(g=>({...g,name:basename(localPath(g.path))})),
    ...returned.map(g=>({...g,name:basename(localPath(g.path)).replace(/^[a-f0-9-]{36}-/i,'')})),
  ];
  if (grants.length>128) throw new Error('节点的资料授权数量超过上限。');
  const files=new Map<string,FileData>();
  let remaining=fileBudget;
  for (const grant of grants) {
    const path=localPath(grant.path);
    if (!path.startsWith('input/')) throw new Error('仅可读取节点 input/ 中已绑定的文件。');
    const existing=files.get(path);
    if (existing) {
      if (existing.sha256!==grant.sha256) throw new Error('同一文件的授权摘要不一致。');
      continue;
    }
    const bytes=await readRegular(root,path,remaining);
    remaining-=bytes.length;
    if (hash(bytes)!==grant.sha256 || grant.sizeBytes!==undefined && bytes.length!==grant.sizeBytes) throw new Error('输入文件与调度授权的摘要或大小不一致。');
    files.set(path,{path,name:grant.name,sha256:grant.sha256,...encoded(bytes),
      ...(grant.mediaType?{mediaType:grant.mediaType}:{}),...(grant.target?{target:grant.target}:{})});
  }
  return [...files.values()];
}
function permittedResources(snapshot:Snapshot,envelope:TaskEnvelope) {
  const setting:unknown=JSON.parse(process.env.MG_ASSEMBLY_DATASET_IDS || '[]');
  if (!Array.isArray(setting) || !setting.every(s=>typeof s==='string')) throw new Error('节点缺少有效的工单知识库范围。');
  const datasets=snapshot.config.datasetIds.filter(d=>setting.includes(d));
  const capabilities=snapshot.config.capabilities.filter(c=>(envelope.delegation?.remainingCalls??0)>0 && envelope.delegation?.capabilities.includes(c)
    && (datasets.length>0 || !['knowledge.retrieve','knowledge.datasets.list'].includes(c)));
  const live=new Map((envelope.delegation?.catalog??[]).map(entry=>[entry.capability,entry]));
  const frozen=new Map(snapshot.capabilityCatalog.map(entry=>[entry.capability,entry]));
  const catalog=capabilities.flatMap(capability=>{
    const current=live.get(capability), sealed=frozen.get(capability);
    return current || sealed ? [{...sealed,...current,capability}] : [];
  });
  let nativeSkills:string[]|undefined;
  if (snapshot.config.useRuntimeNative || snapshot.config.nativeSkills) {
    const grant:unknown=JSON.parse(process.env.MG_ASSEMBLY_NATIVE_SKILLS || '[]');
    if (!Array.isArray(grant) || !grant.every(s=>typeof s==='string')) throw new Error('节点缺少有效的原生能力授权范围。');
    nativeSkills=(snapshot.config.useRuntimeNative?[nativeImageSkill]:snapshot.config.nativeSkills!).filter(skill=>grant.includes(skill));
  }
  return selectedResources(snapshot.resources,capabilities,catalog,datasets,nativeSkills);
}
function checkpointKey(input:RunEnvelopeInput,kind:string,index:number) {
  return 'assembly-'+hash(JSON.stringify([input.envelope.taskId,input.envelope.taskNodeId,input.expectedDigest,kind,index])).slice(0,40);
}
async function saveState(input:RunEnvelopeInput,root:string,action:Extract<Action,{kind:'user'|'capability'}>,trace:Trace):Promise<InteractionCheckpoint> {
  const key=checkpointKey(input,action.kind,trace.steps);
  const bytes=boundedJson({taskId:input.envelope.taskId,nodeId:input.envelope.taskNodeId,packageDigest:input.expectedDigest,trial:input.trial,
    key,kind:action.kind,capability:action.kind==='capability'?action.capability:null,state:action.state??null,trace},checkpointBudget,'恢复记录');
  const path=await atomicWrite(root,'checkpoints',key+'.json',bytes);
  return {schemaVersion:1,resumeKey:key,workspaceRelativePath:path,sha256:hash(bytes)};
}
async function restore(input:RunEnvelopeInput,root:string):Promise<ResumeState> {
  const {envelope}=input;
  const user=envelope.resume, child=user?undefined:envelope.capabilityResume;
  const checkpoint=user?.checkpoint??child?.checkpoint;
  if (!checkpoint) return {state:null,reply:null,trace:{steps:0,writes:0,evidence:[],risks:[],receipts:[],materials:[]}};
  const path=localPath(checkpoint.workspaceRelativePath);
  if (!/^checkpoints\/[a-zA-Z0-9_-]{1,180}\.(json|checkpoint)$/.test(path)) throw new Error('恢复记录不是本节点的封存检查点。');
  const bytes=await readRegular(root,path,checkpointBudget);
  if (hash(bytes)!==checkpoint.sha256) throw new Error('恢复记录摘要不一致。');
  const saved=JSON.parse(bytes.toString('utf8'));
  if (saved.taskId!==envelope.taskId || saved.nodeId!==envelope.taskNodeId || saved.packageDigest!==input.expectedDigest
    || saved.trial!==input.trial || saved.key!==checkpoint.resumeKey || saved.kind!==(user?'user':'capability')
    || !Number.isInteger(saved.trace?.steps) || saved.key!==checkpointKey(input,saved.kind,saved.trace.steps)) throw new Error('恢复记录与工单、候选或调用轮次不匹配。');
  const trace:Trace=saved.trace;
  trace.materials??=[];
  if (user) {
    const answer=user.answers.find(a=>a.interactionId===user.fromInteractionId);
    if (!answer) throw new Error('缺少本次澄清的用户回答。');
    return {state:saved.state,reply:{kind:'user',value:answer.response},trace};
  }
  if (!child || child.requestKey!==saved.key || child.capability!==saved.capability) throw new Error('能力回执与挂起请求不匹配。');
  if (child.result.status==='succeeded') {
    trace.evidence.push(...child.result.evidence);
    // Preserve granted references across later user/child waits. Always re-read and verify the bytes before exposure.
    const materials=new Map(trace.materials.map(m=>[m.path,m]));
    for (const file of child.result.artifacts) materials.set(file.path,file);
    trace.materials=[...materials.values()];
  }
  trace.risks.push(...child.result.risks);
  return {state:saved.state,reply:{kind:'capability',capability:child.capability,...child.result},trace};
}
async function capabilityResult(input:RunEnvelopeInput,root:string,resources:Job['resources'],action:Extract<Action,{kind:'capability'}>,trace:Trace) {
  const params=capabilityParameters(action,resources);
  const key=checkpointKey(input,action.kind,trace.steps);
  const files:NonNullable<Extract<AgentResult,{status:'needs_capability'}>['request']['files']>=[];
  for (const f of action.files??[]) {
    const data=contentBytes(f);
    files.push({target:f.target,path:await atomicWrite(root,'outgoing/'+key,f.name,data),sha256:hash(data)});
  }
  const request={requestKey:key,capability:action.capability,reason:action.reason,input:params,...(files.length?{files}:{})};
  if (!Value.Check(CapabilityRequestSchema,request)) throw new Error('业务能力调用不符合平台协议。');
  const checkpoint=await saveState(input,root,action,trace);
  return {status:'needs_capability' as const,request,checkpoint};
}
export async function runEnvelope(input:RunEnvelopeInput):Promise<AgentResult> {
  input.signal?.throwIfAborted();
  const {envelope}=input;
  let broker:typeof input.broker;
  const snapshot=await executableSnapshot(input.packagePath,input.expectedDigest,async ()=>{
    broker??=input.broker??leaseBroker(envelope,input.expectedDigest,input.signal);
    if (!broker.resolve) throw new Error('当前工单租约无法解析资源引用。');
    return broker.resolve();
  });
  checkContract(snapshot.inputSchema,envelope.input,'工单输入');
  const root=await canonicalDirectory(envelope.workspacePath);
  if (envelope.taskRoot) {
    const local=relative(await canonicalDirectory(envelope.taskRoot),root);
    if (isAbsolute(local) || local==='..' || local.startsWith('..'+sep)) throw new Error('工作目录超出当前工单。');
  }
  const resources=permittedResources(snapshot,envelope);
  if (resources.skills.length || resources.mcpTools.length) broker??=input.broker??leaseBroker(envelope,input.expectedDigest,input.signal);
  const {state,reply,trace}=await restore(input,root);
  const identity={protocolVersion:'v1' as const,taskId:envelope.taskId,taskNodeId:envelope.taskNodeId,instanceId:envelope.instanceId};
  const failed=(message:string)=>({...identity,status:'failed' as const,output:{message},risks:[...new Set([...trace.risks,message])],evidence:trace.evidence,artifacts:[]});
  const nativeTaskEvent=({stage,message,...ids}:NativeTaskEvent)=>input.onEvent?.('progress',{
    stage:'assembly_runtime',runtime:'codex',mode:'native_session',runtimeStage:stage,message,stageLabel:message,...ids,
  });
  const native=snapshot.config.useRuntimeNative===true;
  const legacyFormats=snapshot.config.acceptanceModel!=='package_expectations';
  if(native && process.env.MG_ASSEMBLY_RUNTIME_NATIVE!=='1'){
    const message='本候选要求运行时原生会话，当前节点缺少该项授权。';
    await nativeTaskEvent({stage:'failed',message});return failed(message);
  }
  await broker?.check();
  const context=businessWorkOrderContext(envelope.workOrderContext);
  const transactionId=context?.kind==='transaction'?context.transactionId:undefined;
  const job:Job={input:envelope.input,files:await grantedFiles(root,envelope,trace.materials),state,reply,trial:input.trial,resources,
    ...(context?{workOrderContext:context}:{})};
  const nativeEvent=({stage,message,...ids}:NativeImageEvent)=>input.onEvent?.('progress',{
    stage:'assembly_runtime',skill:nativeImageSkill,runtimeStage:stage,message,stageLabel:message,...ids,
  });
  const images:NativeImages={root,scope:nativeTaskScope(envelope.taskId,envelope.taskNodeId,input.expectedDigest,input.trial),
    history:trace.nativeImages??=[],signal:input.signal,generate:input.nativeImage??runNativeImage,onEvent:nativeEvent};
  const imageGranted=resources.nativeSkills?.includes(nativeImageSkill)===true;
  let history:Awaited<ReturnType<typeof restoreNativeRounds>>=[];
  let handoff:NativeHandoff|undefined;
  let pending:Extract<Action,{kind:'user'|'capability'}>|undefined;
  if(native){
    try{
      history=await restoreNativeRounds(root,images.scope,trace.nativeRounds??[]);
      if(!imageGranted&&history.some(r=>r.files.some(f=>f.itemId)))throw new Error('已生成图像的当前节点授权已变更。');
      let completedRound=false;
      if(!history.length || trace.nativeWaiting){
        if(trace.steps>=48)throw new Error('本次委托超过 48 个业务步骤。');
        const result=await runNativeRound({root,scope:images.scope,history,config:snapshot.config,instructions:snapshot.nativeInstructions,originalGoal:envelope.originalGoal,packageScripts:snapshot.scripts,skillAssets:snapshot.skillAssets,
          transactionFiles:transactionId?transactionFileClient(envelope,transactionId,input.signal):undefined,
          transactionWork:transactionId&&envelope.workOrderContext?.workFiles?transactionWorkClient(envelope,input.signal):undefined,
          workOrderContext:envelope.workOrderContext,noteTools:[...workNoteTools(envelope,input.signal),...knowledgeTools(envelope,input.signal)],
          job,locked:snapshot.resources,broker,allowImage:imageGranted,signal:input.signal,
          run:input.nativeTask??(await import('../../codex-runtime/src/native-task-session.js')).runNativeTask,
          onEvent:nativeTaskEvent,
          onAudit:audit=>input.onEvent?.('progress',{stage:'assembly_tool',...audit})});
        history.push(result.round);(trace.nativeRounds??=[]).push(result.sha256);
        trace.receipts.push(...result.round.receipts);
        for(const r of result.round.receipts)if(r.mode==='unverified')trace.risks.push('未验证 '+r.resource+'：'+(r.reason??'缺少可验证回执。'));
        trace.nativeWaiting=Boolean(result.round.wait);
        if(result.round.wait)pending=waitAction(result.round.wait,result.inputs,resources);
        else completedRound=true;
      }
      handoff=await nativeHandoff(root,history,job.files.map(f=>f.sha256),legacyFormats);
      job.native=exposeHandoff(nativeReply(history),handoff);
      if(completedRound)job.reply=job.native;
    }catch(error){
      input.signal?.throwIfAborted();
      if (error instanceof NativeTaskArchiveError) {
        const message=error.message.slice(0,800);
        await nativeTaskEvent({stage:'archive_failed',message});
        return {...failed(message),output:{message,failureStage:'artifact_archive',completedText:error.completedText}};
      }
      const message='原生会话未完成：'+(error instanceof Error?error.message:'未取得有效回执。').slice(0,800);
      await nativeTaskEvent({stage:'failed',message});
      return failed(message);
    }
  }
  while (trace.steps<48) {
    input.signal?.throwIfAborted();
    trace.steps++;
    await input.onEvent?.('progress',{stage:'assembly_turn',step:trace.steps,trial:input.trial,datasetIds:resources.datasetIds,stageLabel:'执行业务步骤'});
    boundedJson(job,24*1024*1024,'隔离任务输入');
    const decision=pending??await (input.isolated??snapshot.isolated)({image:snapshot.image,code:snapshot.code,job,signal:input.signal});
    pending=undefined;
    input.signal?.throwIfAborted();
    let action=checkedAction(native?canonicalNativeExports(decision,job.native!.artifacts):decision,snapshot.resultSchema,native,job.native?.artifacts);
    if(native&&action.kind==='finish'){
      try{
        action=selectNativeFinish(action,handoff,legacyFormats,job.native);
        checkedAction(action,snapshot.resultSchema,true);
      }
      catch(error){return failed(error instanceof Error?error.message:'原生会话的成品交接未通过核验。');}
      if(legacyFormats&&missingNativeDelivery(action.output)&&!action.runtimeArtifacts?.length&&!action.artifacts?.length){
        const message=String(action.output.answer??'当前交付缺少已核验的成品。');
        return {...failed(message),output:{...action.output,message}};
      }
    }
    if (action.kind==='fail') return failed(action.message);
    if (action.kind==='finish') {
      const problem=nativeDeliveryProblem(action,snapshot.config.nativeSkills?.includes(nativeImageSkill)===true,imageGranted,native);
      if (problem) {
        if(native)await nativeTaskEvent({stage:'failed',message:problem});
        else await nativeEvent({stage:'failed',message:problem});
        return failed(problem);
      }
      const runtimeArtifacts:Awaited<ReturnType<typeof exportNativeImage>>[]=[],nativeFiles:Awaited<ReturnType<typeof exportNativeFile>>['delivery'][]=[];
      let remaining=native?nativeFileBudget-(action.artifacts??[]).reduce((size,file)=>size+contentBytes(file).length,0):0;
      for (const entry of action.runtimeArtifacts??[]) {
        if(native){
          const result=await exportNativeFile(root,history,entry,remaining,input.signal,handoff?.files.find(f=>f.ref===entry.ref));
          remaining-=result.delivery.sizeBytes;
          nativeFiles.push(result.delivery);
          if(result.image)runtimeArtifacts.push(result.image);
        }else runtimeArtifacts.push(await exportNativeImage(images,entry));
      }
      const artifacts=[];
      for (const file of action.artifacts??[]) {
        const bytes=contentBytes(file);
        artifacts.push({path:await atomicWrite(root,'outputs',file.name,bytes),sha256:hash(bytes)});
      }
      const output={...action.output};
      const quoteTools=snapshot.resources.mcpTools.filter(p=>p.toolId===quoteToolId).map(p=>p.id+'@'+p.version);
      const quoteReviewed=(legacyFormats||quoteTools.length>0)&&verifyQuoteOutcome(output,trace.receipts,input.trial,quoteTools);
      artifacts.push(...(native?nativeFiles:runtimeArtifacts).map(proof=>proof.artifact));
      // Only host-observed receipts can contribute verification metadata.
      delete output.assemblyVerification;
      if (trace.receipts.length || runtimeArtifacts.length || native) output.assemblyVerification={
        ...(native?{nativeSession:nativeSessionProof(history,nativeFiles)}:{}),
        ...(trace.receipts.length?{receipts:trace.receipts}:{}),...(runtimeArtifacts.length?{runtimeArtifacts}:{}),
      };
      // Preserve the host's canonical answer after checking external receipts or recovering a native preview.
      let delivery = action.delivery;
      if (delivery && (quoteReviewed || handoff?.preview && action.output.status === 'preview') && typeof output.answer === 'string') {
        const paths = new Set(delivery.items.flatMap(item => item.kind === 'file' ? [item.path] : []));
        if (handoff?.preview) for (const proof of nativeFiles) paths.add(proof.artifact.path);
        delivery = {version:1, items:[{kind:'text',body:output.answer,format:'markdown'},
          ...Array.from(paths, path => ({kind:'file' as const,path}))]};
      }
      const deliveryError = deliveryFileError(delivery, artifacts.map(file => file.path));
      if (deliveryError) return failed(deliveryError);
      return {...identity,status:'succeeded',output,artifacts,...(delivery ? {delivery} : {}),
        evidence:trace.evidence,risks:[...new Set([...trace.risks,...action.risks??[]])]};
    }
    if (action.kind==='user') {
      const issue=runtimeInputQuestionIssue(action.question);
      if(issue)return failed(issue);
      const checkpoint=await saveState(input,root,action,trace);
      const artifacts=await stageReviewFiles(root,history.at(-1));
      const question=reviewQuestion(action.question,artifacts.length);
      return {...identity,status:'needs_user_input',summary:question,checkpoint,...(artifacts.length?{artifacts}:{}),interaction:{kind:'clarification',title:action.title??'补充工作资料',
        prompt:question,responseTarget:'answer',responseSchema:{type:'object',properties:{answer:{type:'string',minLength:1,maxLength:4_000}},
          required:['answer'],additionalProperties:false}}};
    }
    if (action.kind==='capability') return {...identity,...await capabilityResult(input,root,resources,action,trace)};
    job.state=action.state??null;
    if(action.kind==='list_work_files'||action.kind==='read_work_file'||action.kind==='write_work_file'){
      if(!transactionId||!envelope.workOrderContext?.workFiles)return failed('此工单没有事务工作文件的读写授权。');
      try{
        const client=transactionWorkClient(envelope,input.signal);
        job.reply=await workFileAction(client,action);
      }catch(error){
        input.signal?.throwIfAborted();
        return failed(error instanceof Error?error.message:'事务工作文件读写失败。');
      }
      continue;
    }
    if(action.kind==='list_transaction_files'||action.kind==='read_transaction_file'||action.kind==='list_transaction_memory'){
      if(!transactionId)return failed('当前工单没有绑定事务，无法读取事务归档。');
      try{
        const library=transactionFileClient(envelope,transactionId,input.signal);
        job.reply=await readTransactionAction(library,action);
        boundedJson(job,24*1024*1024,'业务程序本回合的输入与事务回执合计');
      }catch(error){
        input.signal?.throwIfAborted();
        return failed(error instanceof Error?error.message:'读取事务归档失败。');
      }
      continue;
    }
    if(action.kind==='append_work_note'||action.kind==='list_work_notes'){
      const noteTool=workNoteTools(envelope,input.signal).find(t=>t.name===action.kind);
      if(!noteTool)return failed('当前工单没有提供工单笔记接口。');
      const args=action.kind==='append_work_note'?{text:action.text}:{before:action.before};
      const response=await noteTool.invoke(args,checkpointKey(input,action.kind,trace.steps));
      job.reply=workNoteReply(action.kind,response);
      continue;
    }
    if (action.kind==='runtime') {
      if(snapshot.config.useRuntimeNative!==undefined)return failed('新版程序应使用已完成的原生会话回执。当前工作方式未授权单独重复发起生图。');
      if (!imageGranted) {
        const message='当前候选版本与节点租约没有共同授权原生生图。';
        await nativeEvent({stage:'failed',message});
        return failed(message);
      }
      try {
        const artifact=await requestNativeImage(images,action.prompt);
        job.reply={kind:'runtime',skill:action.skill,artifacts:[artifact]};
      } catch (error) {
        input.signal?.throwIfAborted();
        const detail=error instanceof Error?error.message:'未取得工具回执。';
        const message='原生生图未完成：'+detail.slice(0,800);
        await nativeEvent({stage:'failed',message});
        return failed(message);
      }
      continue;
    }
    if (action.kind==='model') {
      if (resources.skills.length) await broker!.check();
      const skills=skillContext(resources.skills).map(s=>'工作技能 '+s.id+'@'+s.version+'\n'+s.content+
        ('files' in s?'\n附件资料 '+JSON.stringify(s.files):''));
      const text=await scopedModel({workspacePath:root,runner:input.runner,signal:input.signal,
        prompt:[...skills,...(context?['工单归属及业务程序可用的中台接口：'+JSON.stringify(context)]:[]),
          '根据以下业务委托处理已授权资料。保留来源、缺项与模拟性质。',action.prompt].join('\n\n'),
        onProgress:message=>input.onEvent?.('heartbeat',{stage:'assembly_model',message})});
      job.reply={kind:'model',text};
      continue;
    }
    const matching=snapshot.resources.mcpTools.filter(t=>action.id===t.id || action.id===t.id+'@'+t.version);
    if (matching.length!==1 || !broker) throw new Error('MCP 工具未被选用或有多个版本，请使用精确的 id@version。');
    const pin=matching[0];
    const write=pin.effect==='external_write';
    const requestKey=checkpointKey(input,write?'write':'tool',write?++trace.writes:trace.steps);
    const receipt=await broker.invoke({token:pin.id+'@'+pin.version,input:action.input,requestKey});
    if(receipt.confirmation){pending={kind:'user',...receipt.confirmation,state:action.state??job.state};continue;}
    if (input.trial && write && receipt.mode==='real') throw new Error('试跑收到了意外的真实写入回执。');
    const audit=receiptAudit(receipt);
    trace.receipts.push(audit);
    if (receipt.mode==='unverified') trace.risks.push('未验证 '+pin.id+'：'+(receipt.reason??'未获得可用的模拟回执。'));
    await input.onEvent?.('progress',{stage:'assembly_tool',...audit});
    job.reply={kind:'mcp',id:pin.id,mode:receipt.mode,value:receipt.result??null,...(receipt.reason?{reason:receipt.reason}:{})};
  }
  throw new Error('本次委托超过 48 个业务步骤。');
}
