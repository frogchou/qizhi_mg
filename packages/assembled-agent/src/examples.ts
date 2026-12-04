import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import { Value } from '@sinclair/typebox/value';
import type { Action, Job, NativeReply, Reply } from './sdk.js';
import { collectedFileName, contentBytes, encoded, hash, fileName } from './files.js';
import { Generated, object, type Example, type GeneratedAgency, type IsolatedTurn, type AssertionReport, type FixedRequestObservation, type Progress } from './types.js';
import { stableJson } from '../../codex-runtime/src/assembly-resources.js';
import { executableSnapshot } from './package.js';
import { checkContract, checksPublicDelivery, pointerParts } from './business-contracts.js';
import { checkedAction, selectedResources } from './turn.js';
import { capabilityParameters } from './capability-contracts.js';
import { artifactFingerprint, artifactSpec, verifyArtifact } from './artifact-assertions.js';
import { sameWorkOrder } from './regression-migration.js';
import { mismatch } from './generation-feedback.js';
import { nativeDeliveryProblem, nativeExportBytes, nativeImageSkill } from './native-artifacts.js';
import { canonicalNativeExports, exposeHandoff, inspectNativeHandoff, selectNativeFinish, type NativeHandoff } from './native-handoff.js';
import { AssemblyPlatformLimitError } from '../../codex-runtime/src/image-limits.js';
import { businessWorkOrderContext, workNoteReply } from './work-notes.js';
import { isTransactionKind, transactionFixtureReply } from './transaction-actions.js';
import { isWorkFileKind, workFileFixtureReply } from './work-file-actions.js';
import { transactionWorkPath } from '../../agent-protocol/src/transaction-work-files.js';

// Every offline case receives the same 1×1 grey PNG. Its opaque ref is unique to this fixture reply.
const fixturePng=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNYsGABAAPEAeGUtBWxAAAAAElFTkSuQmCC','base64');
const fixturePngSha256=hash(fixturePng);
class AssertionMismatch extends Error {
  constructor(message:string,readonly diagnostic:string,readonly observationSha256:string){super(message);}
}
type FixtureFile={name:string;mediaType:string;bytes:Buffer};
function nativeFixture(value:unknown,issued=new Map<string,FixtureFile>()):NativeReply {
  if(!object(value)||typeof value.text!=='string'||Object.keys(value).some(k=>!['text','files'].includes(k))||
    value.files!==undefined&&(!Array.isArray(value.files)||value.files.length>32))throw new Error('原生会话用例需要 text 及可选的 files。');
  const taken=new Set<string>();
  const artifacts=(Array.isArray(value.files)?value.files:[]).map((f:unknown,index:number)=>{
    if(!object(f)||typeof f.name!=='string')throw new Error('原生用例文件缺少名称。');
    const name=collectedFileName(f.name,taken,index+1),image=f.nativeImage===true;
    const mediaType=f.mediaType??(image?'image/png':undefined);
    if(typeof mediaType!=='string'||image&&(mediaType!=='image/png'||!name.toLowerCase().endsWith('.png')||f.content!==undefined)||
      !image&&typeof f.content!=='string'||f.encoding!==undefined&&f.encoding!=='base64'&&f.encoding!=='utf8')
      throw new Error('原生用例文件的类型或字节声明无效。');
    const bytes=image?fixturePng:contentBytes({name,content:f.content as string,encoding:f.encoding as 'utf8'|'base64'|undefined});
    const ref='native-'+randomUUID();
    issued.set(ref,{name,mediaType,bytes});
    return {name,mediaType,ref,sha256:hash(bytes),...(name!==f.name?{sourceName:f.name}:{}),...(image?{nativeImage:true as const}:{})};
  });
  if(!value.text.trim()&&!artifacts.length)throw new Error('原生会话用例至少需要实际回复或文件。');
  return {kind:'native',text:value.text,artifacts};
}
/** Pin the old input and reply protocol. Only protected cases explicitly marked at sealing may use the adapter. */
export const nativeCaseKey=(test:Example)=>hash(JSON.stringify([test.name,test.inputJson,test.files,test.replies]));
function entryReplies(test:Example,legacyKeys:ReadonlySet<string>,originalGrants?:string[]) {
  if(test.replies[0]?.kind==='native')return test.replies;
  if(!legacyKeys.has(nativeCaseKey(test)))throw new Error('原生会话用例须以 kind=native 的入口回执开始。');
  const [first,...rest]=test.replies;
  if(first?.kind==='model')return [{kind:'native',valueJson:JSON.stringify({text:JSON.parse(first.valueJson)})},...rest];
  if(first?.kind==='runtime')return [{kind:'native',valueJson:JSON.stringify({text:'',files:[{name:'source.png',nativeImage:true}]})},...rest];
  // An older order with no native response must run from its actual initial state.
  // The fallback below reproduces already sealed packages that predate the recorded grants.
  if(originalGrants!==undefined)return test.replies;
  return [{kind:'native',valueJson:JSON.stringify({text:'已读取本次委托和资料。'})},...test.replies];
}

function valueAt(action:Action,path:string) {
  let value:unknown = action;
  for (const part of pointerParts(path)) {
    if (value===null || typeof value!=='object' || !Object.hasOwn(value,part)) return undefined;
    value=(value as Record<string,unknown>)[part];
  }
  return value;
}
const actionLabels:Record<Action['kind'],string>={fail:'程序报告失败',user:'程序向用户提问',capability:'程序请求业务能力',
  append_work_note:'程序保存工单笔记',list_work_notes:'程序读取工单笔记',
  list_transaction_files:'程序查询事务文件',list_transaction_memory:'程序读取事务记忆',read_transaction_file:'程序读取事务文件',
  list_work_files:'程序列出事务工作文件',read_work_file:'程序读取事务工作文件',write_work_file:'程序保存事务工作文件变更',
  mcp:'程序请求 MCP 工具',runtime:'程序请求原生工具',model:'程序请求模型回复',finish:'程序提交结果'};
function decisionSummary(action:Action,human=false):string {
  let detail:string;
  switch (action.kind) {
    case 'fail': detail=action.message; break;
    case 'user': detail=action.question; break;
    case 'capability': detail=action.capability+'（'+action.reason+'）'; break;
    case 'mcp': detail=action.id; break;
    case 'runtime': detail=action.skill; break;
    case 'model': detail='等待模型回复'; break;
    case 'append_work_note': detail='等待笔记保存回执'; break;
    case 'list_work_notes': detail='等待笔记分页回执'; break;
    case 'list_transaction_files':
    case 'list_transaction_memory': detail='等待事务索引分页回执'; break;
    case 'read_transaction_file': detail=action.fileId; break;
    case 'list_work_files': detail='等待读取事务工作文件列表'; break;
    case 'read_work_file':
    case 'write_work_file': detail=action.path; break;
    case 'finish': detail='制品 '+([...(action.artifacts??[]),...(action.runtimeArtifacts??[])].map(f=>f.name).join('、') || '无'); break;
  }
  return (human?actionLabels[action.kind]:action.kind)+'（'+detail.replace(/\s+/g,' ').slice(0,240)+'）';
}
function fixtureReply(kind:string,value:unknown,action?:Action,pinnedToolId?:string):Reply {
  if(isTransactionKind(kind))return transactionFixtureReply(kind,value,action);
  if(isWorkFileKind(kind))return workFileFixtureReply(kind,value,action);
  if(kind==='append_work_note'||kind==='list_work_notes'){
    const reply=workNoteReply(kind,value);
    if(action?.kind==='append_work_note'&&reply.kind==='append_work_note'&&reply.note.text!==action.text.trim())
      throw new Error('固定用例的笔记保存回执与程序实际提交的笔记内容不一致。');
    return reply;
  }
  if (kind==='native')return nativeFixture(value);
  if (kind==='user' && object(value)) return {kind,value};
  if (kind==='model' && typeof value==='string') return {kind,text:value};
  if (kind==='runtime' && object(value) && value.skill===nativeImageSkill && Object.keys(value).length===1)
    return {kind,skill:nativeImageSkill,artifacts:[{ref:'image-'+randomUUID(),name:'source.png',mediaType:'image/png',sha256:fixturePngSha256}]};
  if (kind==='mcp' && object(value) && ['real','simulated','unverified'].includes(String(value.mode))) {
    if(value.resource!==undefined&&(typeof value.resource!=='string'||action&&action.kind==='mcp'&&value.resource!==action.id))
      throw new Error('测试预设的具名回执与实际请求工具不匹配。');
    if(value.expectedInput!==undefined&&(!object(value.expectedInput)||action?.kind==='mcp'&&!isDeepStrictEqual(action.input,value.expectedInput)))
      throw new Error('实际工具参数与此预设回执绑定的业务字段不符。');
    return {kind,id:value.resource!==undefined&&pinnedToolId?pinnedToolId:action?.kind==='mcp'?action.id:'fixture',mode:value.mode as 'real'|'simulated'|'unverified',value:value.value,
      ...(typeof value.reason==='string'?{reason:value.reason}:{})};
  }
  if (kind==='capability' && object(value) && ['succeeded','denied','failed'].includes(String(value.status)) && object(value.output)) {
    return {kind,capability:action?.kind==='capability'?action.capability:'fixture',status:value.status as 'succeeded'|'denied'|'failed',
      output:value.output,evidence:Array.isArray(value.evidence)?value.evidence:[],risks:Array.isArray(value.risks)?value.risks.map(String):[],artifacts:[]};
  }
  throw new Error('自动用例的预设回执类型或内容无效。');
}
const missingNativeCase='原生生图版本至少需要一个必需成功用例，使用预设 runtime 回执并核验该引用导出的 PNG 名称、排版或实际字节。';
function checksNativeExport(test:Example,action?:Extract<Action,{kind:'finish'}>) {
  if (!test.required || !test.replies.some(reply=>reply.kind==='runtime')) return false;
  const exported=action?.runtimeArtifacts?.length??0;
  const ordinary=(action?.artifacts?.length??0)-exported;
  return test.expect.some(check=>{
    if(check.advisory)return false;
    const recipe=/^\/runtimeArtifacts\/(\d+)\/(?:name|render(?:\/(?:width|height|caption(?:\/(?:text|font|position))?))?)$/.exec(check.path);
    if (recipe) return !action || Number(recipe[1])<exported;
    const file=/^\/artifacts\/(\d+)(\/name)?$/.exec(check.path);
    if (!file || (!file[2] && check.operator!=='artifact')) return false;
    return !action || (Number(file[1])>=ordinary && Number(file[1])<ordinary+exported);
  });
}
export function hasObservableAssertion(test:Example) {
  return test.expect.some(a=>!a.advisory&&(checksPublicDelivery(a.path)||/^\/(?:output\/|artifacts\/|runtimeArtifacts\/|question(?:\/|$)|title(?:\/|$)|message(?:\/|$)|capability$|input\/|prompt$|skill$|id$|files\/)/.test(a.path)));
}
function checksFinishedDelivery(test:Example) {
  return test.expect.some(a=>!a.advisory&&(checksPublicDelivery(a.path)||/^\/(?:output|artifacts|runtimeArtifacts)\//.test(a.path)));
}
export function validateExamples(generated:GeneratedAgency,nativeSkills?:string[],nativeSession=false,legacyKeys:ReadonlySet<string>=new Set(),legacyGrants?:Record<string,string[]>) {
  const examples=generated.cases;
  if (!examples.some(t=>t.required) || new Set(examples.map(t=>t.name)).size!==examples.length)
    throw new Error('自动用例必须包含必需项，并使用不同名称。');
  const hasDelivery=examples.some(t=>t.required&&hasObservableAssertion(t));
  for (const test of examples) {
    if(nativeSession){
      const replies=entryReplies(test,legacyKeys,legacyGrants?.[nativeCaseKey(test)]);
      const hasEntry=replies[0]?.kind==='native';
      if(replies.slice(hasEntry?1:0).some(r=>['native','runtime'].includes(r.kind)))throw new Error('新版原生会话在入口提供已完成的回执。');
      if(hasEntry) nativeFixture(JSON.parse(replies[0].valueJson));
    }else if(test.replies.some(r=>r.kind==='native'))throw new Error('只有启用运行时原生会话的版本可以使用原生入口回执。');
    const names=test.files.map(file=>fileName(file.name));
    if (new Set(names).size!==names.length) throw new Error('同一用例中的样例文件名重复。');
    for (const reply of test.replies) fixtureReply(reply.kind,JSON.parse(reply.valueJson));
    for (const check of test.expect) if(check.operator==='artifact') artifactSpec(check.path,JSON.parse(check.valueJson));
    // A resumed turn can assert a concrete checkpoint alongside other required tests that exercise delivery.
    if (test.required && !hasObservableAssertion(test)) {
      const checkpoint=hasDelivery&&test.replies.length>0&&test.expect.some(a=>{
        const expected=JSON.parse(a.valueJson);
        return !a.advisory&&/^\/state\/[^/]+/.test(a.path)&&expected!=null&&expected!==''&&
          (typeof expected!=='object'||Object.keys(expected).length>0);
      });
      if(!checkpoint) throw new Error('必需用例「'+test.name+'」至少需要一项实际交付内容、输入或交互断言；多轮用例也可核对具体检查点，整组须有可观察的交付。');
    }
  }
  if (nativeSkills?.includes(nativeImageSkill) && !examples.some(test=>checksNativeExport(test))) throw new Error(missingNativeCase);
  if(nativeSession&&!examples.some(test=>test.required&&checksFinishedDelivery(test)))
    throw new Error('原生会话至少需要一个必需用例核验实际交付的文字、业务值或文件。');
}
export function requiredBaseline(raw?:string):Example[] {
  if (raw===undefined) return [];
  if (typeof raw!=='string' || Buffer.byteLength(raw)>5*1024*1024) throw new Error('已验证基线的用例数据无效或过大。');
  const entries:unknown=JSON.parse(raw);
  if (Array.isArray(entries) && entries.length>32) throw new Error('每个候选最多封存 32 个自动用例。');
  if (!Value.Check(Generated.properties.cases,entries)) throw new Error('已验证基线的用例格式不匹配。');
  const protectedCases=entries.filter(test=>test.required);
  if (!protectedCases.length || new Set(protectedCases.map(t=>t.name)).size!==protectedCases.length) throw new Error('基线没有有效的必需用例列表。');
  return protectedCases;
}
function matches(operator:'equals'|'contains',actual:unknown,wanted:unknown) {
  if (operator==='equals') return isDeepStrictEqual(actual,wanted);
  if (typeof actual==='string' && typeof wanted==='string') return wanted.length>0 && actual.includes(wanted);
  return Array.isArray(actual) && actual.some(v=>isDeepStrictEqual(v,wanted));
}
function sameFixture(before:Example,after:Example):boolean {
  const inputs=(test:Example)=>[JSON.parse(test.inputJson),test.files,test.replies.map(r=>[r.kind,JSON.parse(r.valueJson)])];
  try {return isDeepStrictEqual(inputs(before),inputs(after));} catch {return false;}
}
/** Approved fixed fixtures and expectations come from the server's earlier successful snapshot, never the model. */
export function inheritCases(protectedCases:Example[],proposed:Example[]):Example[] {
  if (!protectedCases.length) return proposed;
  const byName=new Map(proposed.map(test=>[test.name,test]));
  if (byName.size!==proposed.length) throw new Error('自动用例名称重复。');
  const inherited=protectedCases.map(original=>{
    const suggestion=byName.get(original.name);
    byName.delete(original.name);
    if (!suggestion || !sameFixture(original,suggestion)) return original;
    const expect=[...original.expect];
    for (const addition of suggestion.expect) {
      const wanted=JSON.parse(addition.valueJson);
      const compatible=expect.filter(check=>check.path===addition.path).every(prior=>{
        const existing=JSON.parse(prior.valueJson);
        if (prior.operator===addition.operator && isDeepStrictEqual(existing,wanted)) return false;
        if (addition.operator==='artifact'||prior.operator==='artifact') return addition.operator===prior.operator;
        if (prior.operator==='equals') return matches(addition.operator,existing,wanted);
        return addition.operator!=='equals' || matches(prior.operator,wanted,existing);
      });
      if (compatible) expect.push(addition);
    }
    if (expect.length>24) throw new Error('用例 '+original.name+' 超过 24 条断言。请把额外覆盖放入一个新用例。');
    return {...original,expect};
  });
  if (inherited.length+byName.size>32) throw new Error('继承的必需用例和新用例合计超过 32 个。请合并重复的新用例，保留已验证基线。');
  return [...inherited,...byName.values()];
}
async function runExample(test:Example,snapshot:Awaited<ReturnType<typeof executableSnapshot>>,isolated:IsolatedTurn,signal?:AbortSignal,traceRequests=false) {
  const fixedRequests:FixedRequestObservation[]=[];
  const files = test.files.map(f=>({...f,path:'input/'+f.name,sha256:hash(f.content),encoding:'utf8' as const}));
  const native=snapshot.config.useRuntimeNative===true;
  const historicalGrants=native?snapshot.legacyCaseGrants?.[nativeCaseKey(test)]:undefined;
  const resources = selectedResources(snapshot.resources,snapshot.config.capabilities,snapshot.capabilityCatalog,snapshot.config.datasetIds,native?historicalGrants??[nativeImageSkill]:snapshot.config.nativeSkills);
  // Fixed cases never dispatch a tool. An explicitly named formal receipt can exercise the formal business branch offline.
  const formalFixture=test.replies.some(r=>{
    if(r.kind!=='mcp')return false;
    const value:unknown=JSON.parse(r.valueJson);
    return object(value)&&value.fixtureMode==='formal'&&value.mode==='real'&&object(value.expectedInput)&&
      resources.mcpTools.some(t=>t.id+'@'+t.version===value.resource&&t.effect==='external_write');
  });
  const usesWorkNotes=test.replies.some(r=>r.kind==='append_work_note'||r.kind==='list_work_notes');
  const usesWorkFiles=test.replies.some(r=>isWorkFileKind(r.kind));
  const context=usesWorkFiles||test.replies.some(r=>isTransactionKind(r.kind))?businessWorkOrderContext({kind:'transaction',transactionId:'00000000-0000-4000-8000-000000000001',workNotes:true,
    ...(usesWorkFiles?{workFiles:{path:transactionWorkPath,access:'read-write' as const}}:{})}):
    usesWorkNotes?businessWorkOrderContext({kind:'assembly_trial',workNotes:true}):undefined;
  const job:Job = {input:JSON.parse(test.inputJson),files,resources,state:null,reply:null,trial:!formalFixture,
    ...(context?{workOrderContext:context}:{})};
  const issuedRefs=new Map<string,FixtureFile>();
  const nativeSelected=!native&&resources.nativeSkills?.includes(nativeImageSkill)===true;
  const replies=native?entryReplies(test,snapshot.nativeLegacyCases,historicalGrants):test.replies;
  const hasEntry=native&&replies[0]?.kind==='native';
  let handoff:NativeHandoff|undefined;
  if(hasEntry){
    const reply=nativeFixture(JSON.parse(replies[0].valueJson),issuedRefs);
    handoff=await inspectNativeHandoff(reply.text,reply.artifacts,reply.artifacts,async f=>issuedRefs.get(f.ref)!.bytes,files.map(f=>f.sha256));
    job.reply=job.native=exposeHandoff(reply,handoff);
  }
  checkContract(snapshot.inputSchema,job.input,'样例输入');
  let action:Action;
  for (let turn=hasEntry?1:0;;turn++) {
    signal?.throwIfAborted();
    const decision=await isolated({image:snapshot.image,code:snapshot.code,job,signal});
    action=checkedAction(job.native?canonicalNativeExports(decision,job.native.artifacts):decision,snapshot.resultSchema,native,job.native?.artifacts);
    if (action.kind==='runtime' && !nativeSelected) throw new Error('自动用例调用了未选用的原生生图能力。');
    if (action.kind==='capability') {
      const requested=action.capability;
      if (resources.catalog.some(entry=>entry.capability===requested)) capabilityParameters(action,resources);
    }
    if (turn===replies.length){
      if(traceRequests&&action.kind==='mcp'){
        const token=action.id,pin=snapshot.resources.mcpTools.find(t=>t.id+'@'+t.version===token);
        if(pin)fixedRequests.push({token,provider:pin.toolId,inputSha256:hash(stableJson(action.input))});
      }
      break;
    }
    const expected=replies[turn];
    if (action.kind!==expected.kind) throw new Error('第 '+(turn+1)+' 步预期 '+expected.kind+'，实际决策 '+decisionSummary(action)+'。');
    const tool=action.kind==='mcp'?action.id:undefined;
    if (tool!==undefined && resources.mcpTools.filter(t=>t.id===tool || t.id+'@'+t.version===tool).length!==1
      || action.kind==='capability' && !resources.capabilities.includes(action.capability)) throw new Error('自动用例调用未选资源。');
    job.state='state' in action ? action.state??null : null;
    const pinnedTool=tool===undefined?undefined:snapshot.resources.mcpTools.find(t=>t.id===tool||t.id+'@'+t.version===tool);
    job.reply=fixtureReply(expected.kind,JSON.parse(expected.valueJson),action,pinnedTool?.id);
    if(traceRequests&&action.kind==='mcp'&&job.reply.kind==='mcp'&&pinnedTool)fixedRequests.push({token:action.id,provider:pinnedTool.toolId,
      inputSha256:hash(stableJson(action.input)),replyMode:job.reply.mode,replySha256:hash(expected.valueJson)});
    if (job.reply.kind==='runtime') issuedRefs.set(job.reply.artifacts[0].ref,{name:'source.png',mediaType:'image/png',bytes:fixturePng});
  }
  if (action.kind==='finish') {
    if(native){
      action=selectNativeFinish(action,handoff,true,job.native);
      checkedAction(action,snapshot.resultSchema,true);
    }
    const output={...action.output};
    delete output.assemblyVerification;
    action={...action,output};
    const problem=nativeDeliveryProblem(action,nativeSelected,nativeSelected,native);
    if (problem) throw new Error(problem);
    if (action.runtimeArtifacts?.length) {
      const artifacts=[...(action.artifacts??[])];
      for (const entry of action.runtimeArtifacts) {
        const file=issuedRefs.get(entry.ref);
        if (!file) throw new Error('自动用例缺少此原生文件引用的预设回执。');
        if(extname(entry.name).toLowerCase()!==extname(file.name).toLowerCase()||entry.render&&file.mediaType!=='image/png')
          throw new Error('自动用例导出格式与签发的文件不匹配。');
        const bytes=await nativeExportBytes(file.bytes,entry.render,signal);
        artifacts.push({name:entry.name,...encoded(bytes)});
      }
      action={...action,artifacts};
    }
  }
  const problems:string[]=[],technical:string[]=[],observations:unknown[]=[],advisories:string[]=[];
  for (const check of test.expect) {
    const actual=valueAt(action,check.path), wanted:unknown=JSON.parse(check.valueJson);
    if(check.operator==='artifact'){
      try{verifyArtifact(action.kind==='finish'?action.artifacts?.[Number(check.path.split('/')[2])]:undefined,check.path,wanted);}
      catch(error){if(!check.advisory)throw error;advisories.push((error as Error).message);}
      continue;
    }
    if (!matches(check.operator,actual,wanted)) {
      if(check.advisory){advisories.push(mismatch(check.path,check.operator,wanted,actual));continue;}
      problems.push(mismatch(check.path,check.operator,wanted,actual));
      technical.push(check.path+' '+check.operator+' '+check.valueJson.slice(0,240)+'，实际值 '+(JSON.stringify(actual)??'字段缺失').slice(0,240));
      observations.push({path:check.path,operator:check.operator,wanted,actual});
    }
  }
  if(problems.length)throw new AssertionMismatch((action.kind==='finish'?'':decisionSummary(action,true)+'。')+problems.join(' '),
    decisionSummary(action)+'。'+technical.join('\n'),hash(JSON.stringify([action.kind==='finish'?action.kind:decisionSummary(action),observations])));
  return {action,advisories,fixedRequests};
}
export async function runAssertions(input:{packagePath:string;expectedDigest:string;workspacePath:string;signal?:AbortSignal;onProgress?:Progress;isolated?:IsolatedTurn;traceFixedRequests?:boolean;
  resolveResources?:import('./package.js').ResolveResources}):Promise<AssertionReport[]> {
  const snapshot=await executableSnapshot(input.packagePath,input.expectedDigest,input.resolveResources);
  const reports:AssertionReport[]=[];
  const current=snapshot.config.acceptanceModel==='package_expectations';
  if(current) reports.push({category:'platform',name:'智能体包平台规范',required:true,passed:true,
    message:'已核对程序包摘要、入口所用的 SDK 与执行环境、资源绑定及输入输出接口。'});
  const pairs=snapshot.comparisons,targets=new Set(pairs.map(p=>p.name));
  const results=new Map<string,ReturnType<typeof artifactFingerprint>[]>();
  const nativeCases=new Set<string>();
  for (const test of snapshot.cases) {
    const mapping=test.expectations?.length?{category:'expectation' as const,expectations:test.expectations,...(test.origin&&{origin:test.origin})}:
      current?{category:'platform' as const}:{};
    input.signal?.throwIfAborted();
    await input.onProgress?.('验证自动用例 '+test.name);
    try {
      const {action,advisories,fixedRequests}=await runExample(test,snapshot,input.isolated??snapshot.isolated,input.signal,input.traceFixedRequests);
      const historical=Boolean(snapshot.legacyCaseGrants?.[nativeCaseKey(test)]);
      const hadEntry=!historical||['model','runtime','native'].includes(test.replies[0]?.kind);
      if (action.kind==='finish' && (checksNativeExport(test,action)||snapshot.config.useRuntimeNative&&hadEntry&&test.required&&
        checksFinishedDelivery(test))) nativeCases.add(test.name);
      if(pairs.length&&test.required&&action.kind==='finish'&&action.artifacts?.length){
        const indices=new Set(test.expect.filter(a=>!a.advisory&&a.operator==='artifact').map(a=>Number(a.path.split('/')[2])));
        if(!indices.size)indices.add(0);
        const fingerprints=[];
        for(const index of indices){
          const file=action.artifacts[index];
          if(!file)continue;
          try{fingerprints.push(artifactFingerprint(file));}catch(error){if(targets.has(test.name))throw error;}
        }
        if(fingerprints.length)results.set(test.name,fingerprints);
      }
      const fixture=historical?'（按历史用例的运行时授权和已记录回执验证）。':snapshot.config.useRuntimeNative?'（使用预设原生会话回复与固定文件）。':test.replies.some(reply=>reply.kind==='runtime')?'（使用固定 PNG 与预设原生回执）。'
        :test.replies.length?'（使用用例预设回执）。':'。';
      reports.push({...mapping,name:test.name,required:test.required,passed:test.required||!advisories.length,message:'通过 '+(test.expect.length-advisories.length)+' 项断言'+fixture+
        (advisories.length?' 参考检查：'+advisories.join(' ').slice(0,680):''),...(input.traceFixedRequests&&fixedRequests.length?{fixedRequests}:{})});
    } catch(error) {
      input.signal?.throwIfAborted();
      reports.push({...mapping,name:test.name,required:test.required,passed:false,message:(error instanceof Error?error.message:'验证失败。').slice(0,1_000),
        ...(error instanceof AssertionMismatch?{diagnostic:error.diagnostic.slice(0,8000),observationSha256:error.observationSha256}:{}),
        ...(error instanceof AssemblyPlatformLimitError?{platformLimit:{code:error.code,limit:error.limit,details:error.details}}:{})});
    }
  }
  for(const {name,peer} of pairs){
    const report=reports.find(r=>r.name===name),original=snapshot.cases.find(c=>c.name===name),files=results.get(name);
    if(!report?.passed)continue;
    if(!original||!files?.length){report.passed=false;report.message='迁移回归未收到可以核验的真实交付文件。';continue;}
    const candidates=snapshot.cases.filter(c=>c.required&&results.has(c.name)&&!sameWorkOrder(c,original));
    candidates.sort((a,b)=>Number(b.name===peer)-Number(a.name===peer));
    for(const file of files){
      // Determine the peer by the work orders and their actual delivery format, before comparing the content.
      const comparable=candidates.map(c=>({name:c.name,file:results.get(c.name)!.find(f=>f.format===file.format&&f.geometry===file.geometry)})).find(c=>c.file);
      if(!comparable){report.passed=false;report.message='缺少另一条独立必需工单在相同规格下的实际文件交付（'+[file.format,file.geometry].filter(Boolean).join(' ')+ '）。';break;}
      if(comparable.file!.digest===file.digest){
        report.passed=false;report.message='迁移回归对照「'+comparable.name+'」未通过。两个不同工单须交付不同的实际文件内容，PNG 对照解码后的像素。';break;
      }
      report.message+=' 已核对与「'+comparable.name+'」的实际交付差异。';
    }
  }
  if (snapshot.config.nativeSkills?.includes(nativeImageSkill) && !reports.some(report=>report.passed && nativeCases.has(report.name)))
    reports.push({...(current?{category:'platform' as const}:{}),name:'平台原生图像交付验证',required:true,passed:false,message:missingNativeCase});
  if(snapshot.config.useRuntimeNative&&!nativeCases.size)
    reports.push({...(current?{category:'platform' as const}:{}),name:'原生会话交付验证',required:true,passed:false,message:'缺少已通过的必需原生回复或文件交付用例。'});
  return reports;
}
