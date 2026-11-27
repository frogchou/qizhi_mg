import { basename, isAbsolute, relative, sep } from 'node:path';
import { Value } from '@sinclair/typebox/value';
import { CapabilityRequestSchema, type AgentEvent, type AgentResult, type Evidence, type InteractionCheckpoint, type TaskEnvelope } from '../../agent-protocol/src/index.js';
import type { CodexRunner } from '../../codex-runtime/src/index.js';
import { runNativeImage, type NativeImageEvent } from '../../codex-runtime/src/native-image-session.js';
import { leaseBroker } from './broker.js';
import { capabilityParameters } from './capability-contracts.js';
import { atomicWrite, boundedJson, canonicalDirectory, checkpointBudget, contentBytes, encoded, fileBudget, hash, localPath, readRegular } from './files.js';
import { scopedModel, skillContext } from './generator.js';
import { exportNativeImage, nativeDeliveryProblem, nativeImageSkill, requestNativeImage, type ImageReceipt, type NativeImages } from './native-artifacts.js';
import { executableSnapshot } from './package.js';
import { reviewNativeExports } from './native-review.js';
import { checkContract } from './business-contracts.js';
import type { Action, FileData, Job, Reply } from './sdk.js';
import { checkedAction, selectedResources } from './turn.js';
import { object, type IsolatedTurn, type ResourceBroker, type ResourceReceipt } from './types.js';

type AuditReceipt=Pick<ResourceReceipt,'resource'|'effect'|'mode'|'provider'|'reason'>;
type Material={path:string;sha256:string};
type Trace={steps:number;writes:number;evidence:Evidence[];risks:string[];receipts:AuditReceipt[];materials:Material[];nativeImages?:ImageReceipt[]};
type ResumeState={state:unknown;reply:Reply|null;trace:Trace};
type Snapshot=Awaited<ReturnType<typeof executableSnapshot>>;
export type RunEnvelopeInput={
  packagePath:string;expectedDigest:string;envelope:TaskEnvelope;trial:boolean;signal?:AbortSignal;
  onEvent?:(type:AgentEvent['type'],payload:Record<string,unknown>)=>Promise<void>|void;
  isolated?:IsolatedTurn;runner?:CodexRunner;broker?:ResourceBroker;nativeImage?:typeof runNativeImage;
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
  if (snapshot.config.nativeSkills) {
    const grant:unknown=JSON.parse(process.env.MG_ASSEMBLY_NATIVE_SKILLS || '[]');
    if (!Array.isArray(grant) || !grant.every(s=>typeof s==='string')) throw new Error('节点缺少有效的原生能力授权范围。');
    nativeSkills=snapshot.config.nativeSkills.filter(skill=>grant.includes(skill));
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
function receiptAudit(receipt:ResourceReceipt):AuditReceipt {
  return {resource:receipt.resource,mode:receipt.mode,effect:receipt.effect,
    ...(receipt.provider?{provider:receipt.provider}:{}),...(receipt.reason?{reason:receipt.reason.slice(0,1_000)}:{})};
}
export async function runEnvelope(input:RunEnvelopeInput):Promise<AgentResult> {
  input.signal?.throwIfAborted();
  const {envelope}=input;
  const snapshot=await executableSnapshot(input.packagePath,input.expectedDigest);
  checkContract(snapshot.inputSchema,envelope.input,'工单输入');
  const root=await canonicalDirectory(envelope.workspacePath);
  if (envelope.taskRoot) {
    const local=relative(await canonicalDirectory(envelope.taskRoot),root);
    if (isAbsolute(local) || local==='..' || local.startsWith('..'+sep)) throw new Error('工作目录超出当前工单。');
  }
  const resources=permittedResources(snapshot,envelope);
  const broker=resources.skills.length || resources.mcpTools.length ? input.broker??leaseBroker(envelope,input.expectedDigest,input.signal) : undefined;
  await broker?.check();
  const {state,reply,trace}=await restore(input,root);
  const job:Job={input:envelope.input,files:await grantedFiles(root,envelope,trace.materials),state,reply,trial:input.trial,resources};
  const identity={protocolVersion:'v1' as const,taskId:envelope.taskId,taskNodeId:envelope.taskNodeId,instanceId:envelope.instanceId};
  const failed=(message:string):AgentResult=>({...identity,status:'failed',output:{message},risks:[...new Set([...trace.risks,message])],evidence:trace.evidence,artifacts:[]});
  const nativeEvent=({stage,message,...ids}:NativeImageEvent)=>input.onEvent?.('progress',{
    stage:'assembly_runtime',skill:nativeImageSkill,runtimeStage:stage,message,stageLabel:message,...ids,
  });
  const images:NativeImages={root,scope:hash(JSON.stringify([envelope.taskId,envelope.taskNodeId,input.expectedDigest,input.trial])),
    history:trace.nativeImages??=[],signal:input.signal,generate:input.nativeImage??runNativeImage,onEvent:nativeEvent};
  const imageGranted=resources.nativeSkills?.includes(nativeImageSkill)===true;
  while (trace.steps<48) {
    input.signal?.throwIfAborted();
    trace.steps++;
    await input.onEvent?.('progress',{stage:'assembly_turn',step:trace.steps,trial:input.trial,datasetIds:resources.datasetIds,stageLabel:'执行业务步骤'});
    boundedJson(job,24*1024*1024,'隔离任务输入');
    const decision=await (input.isolated??snapshot.isolated)({image:snapshot.image,code:snapshot.code,job,signal:input.signal});
    input.signal?.throwIfAborted();
    const action=checkedAction(decision,snapshot.resultSchema);
    if (action.kind==='fail') return failed(action.message);
    if (action.kind==='finish') {
      const problem=nativeDeliveryProblem(action,snapshot.config.nativeSkills?.includes(nativeImageSkill)===true,imageGranted);
      if (problem) {
        await nativeEvent({stage:'failed',message:problem});
        return failed(problem);
      }
      const runtimeArtifacts=[];
      for (const entry of action.runtimeArtifacts??[]) runtimeArtifacts.push(await exportNativeImage(images,entry));
      let preDeliveryReview;
      if(runtimeArtifacts.length) {
        await nativeEvent({stage:'reviewing',message:'智能体正在交付前逐项查看最终成图'});
        preDeliveryReview=await reviewNativeExports({root,exports:runtimeArtifacts,criteria:snapshot.config.criteria,brief:envelope.input.brief,
          runner:input.runner,signal:input.signal,onProgress:message=>input.onEvent?.('heartbeat',{stage:'assembly_image_review',message})});
        const reviewed=preDeliveryReview.status==='reviewed';
        await nativeEvent({stage:reviewed?'reviewed':'review_incomplete',message:reviewed?'智能体已完成成品逐项自审':'已保留成品和需要核对的自审项'});
      }
      const artifacts=[];
      for (const file of action.artifacts??[]) {
        const bytes=contentBytes(file);
        artifacts.push({path:await atomicWrite(root,'outputs',file.name,bytes),sha256:hash(bytes)});
      }
      const output={...action.output};
      artifacts.push(...runtimeArtifacts.map(proof=>proof.artifact));
      // Only host-observed receipts can contribute verification metadata.
      delete output.assemblyVerification;
      if (trace.receipts.length || runtimeArtifacts.length) output.assemblyVerification={
        ...(trace.receipts.length?{receipts:trace.receipts}:{}),...(runtimeArtifacts.length?{runtimeArtifacts,preDeliveryReview}:{}),
      };
      return {...identity,status:'succeeded',output,artifacts,evidence:trace.evidence,risks:[...new Set([...trace.risks,...action.risks??[]])]};
    }
    if (action.kind==='user') {
      const checkpoint=await saveState(input,root,action,trace);
      return {...identity,status:'needs_user_input',summary:action.question,checkpoint,interaction:{kind:'clarification',title:action.title??'补充工作资料',
        prompt:action.question,responseTarget:'answer',responseSchema:{type:'object',properties:{answer:{type:'string',minLength:1,maxLength:4_000}},
          required:['answer'],additionalProperties:false}}};
    }
    if (action.kind==='capability') return {...identity,...await capabilityResult(input,root,resources,action,trace)};
    job.state=action.state??null;
    if (action.kind==='runtime') {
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
        prompt:[...skills,'根据以下业务委托处理已授权资料。保留来源、缺项与模拟性质。',action.prompt].join('\n\n'),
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
    if (input.trial && write && receipt.mode==='real') throw new Error('试跑收到了意外的真实写入回执。');
    const audit=receiptAudit(receipt);
    trace.receipts.push(audit);
    if (receipt.mode==='unverified') trace.risks.push('未验证 '+pin.id+'：'+(receipt.reason??'未获得可用的模拟回执。'));
    await input.onEvent?.('progress',{stage:'assembly_tool',...audit});
    job.reply={kind:'mcp',id:pin.id,mode:receipt.mode,value:receipt.result??null,...(receipt.reason?{reason:receipt.reason}:{})};
  }
  throw new Error('本次委托超过 48 个业务步骤。');
}
