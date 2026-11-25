import { isDeepStrictEqual } from 'node:util';
import { Value } from '@sinclair/typebox/value';
import type { Action, Job, Reply } from './sdk.js';
import { hash, fileName } from './files.js';
import { Generated, object, type Example, type GeneratedAgency, type IsolatedTurn, type AssertionReport, type Progress } from './types.js';
import { checkContract, executableSnapshot } from './package.js';
import { dockerTurn } from './isolation.js';
import { checkedAction, selectedResources } from './turn.js';
import { capabilityParameters } from './capability-contracts.js';

function pointer(path:string) {
  if (!path.startsWith('/') || /~(?![01])/.test(path) || path.length>300) throw new Error('自动断言路径必须是 JSON Pointer。');
  return path.slice(1).split('/').map(p=>p.replaceAll('~1','/').replaceAll('~0','~'));
}
function valueAt(action:Action,path:string) {
  let value:unknown = action;
  for (const part of pointer(path)) {
    if (value===null || typeof value!=='object' || !Object.hasOwn(value,part)) return undefined;
    value=(value as Record<string,unknown>)[part];
  }
  return value;
}
function decisionSummary(action:Action):string {
  let detail:string;
  switch (action.kind) {
    case 'fail': detail=action.message; break;
    case 'user': detail=action.question; break;
    case 'capability': detail=action.capability+'（'+action.reason+'）'; break;
    case 'mcp': detail=action.id; break;
    case 'model': detail='等待模型回复'; break;
    case 'finish': detail='制品 '+((action.artifacts??[]).map(f=>f.name).join('、') || '无'); break;
  }
  return action.kind+'（'+detail.replace(/\s+/g,' ').slice(0,240)+'）';
}
function fixtureReply(kind:string,value:unknown,action?:Action):Reply {
  if (kind==='user' && object(value)) return {kind,value};
  if (kind==='model' && typeof value==='string') return {kind,text:value};
  if (kind==='mcp' && object(value) && ['real','simulated','unverified'].includes(String(value.mode))) {
    return {kind,id:action?.kind==='mcp'?action.id:'fixture',mode:value.mode as 'real'|'simulated'|'unverified',value:value.value};
  }
  if (kind==='capability' && object(value) && ['succeeded','denied','failed'].includes(String(value.status)) && object(value.output)) {
    return {kind,capability:action?.kind==='capability'?action.capability:'fixture',status:value.status as 'succeeded'|'denied'|'failed',
      output:value.output,evidence:Array.isArray(value.evidence)?value.evidence:[],risks:Array.isArray(value.risks)?value.risks.map(String):[],artifacts:[]};
  }
  throw new Error('自动用例的预设回执类型或内容无效。');
}
export function validateExamples(generated:GeneratedAgency) {
  const examples=generated.cases;
  if (!examples.some(t=>t.required) || new Set(examples.map(t=>t.name)).size!==examples.length)
    throw new Error('自动用例必须包含必需项，并使用不同名称。');
  for (const list of [generated.inputFields,generated.resultFields]) {
    if (new Set(list.map(f=>f.name)).size!==list.length || list.some(f=>['constructor','prototype','__proto__'].includes(f.name)))
      throw new Error('业务 Schema 字段重复或无效。');
  }
  for (const test of examples) {
    const input=JSON.parse(test.inputJson);
    if (!object(input) || typeof input.brief!=='string' || !input.brief.trim()) throw new Error('自动用例必须带有用户委托 brief。');
    const names=test.files.map(file=>fileName(file.name));
    if (new Set(names).size!==names.length) throw new Error('同一用例中的样例文件名重复。');
    for (const reply of test.replies) fixtureReply(reply.kind,JSON.parse(reply.valueJson));
    for (const check of test.expect) { pointer(check.path); JSON.parse(check.valueJson); }
    if (test.required && !test.expect.some(check=>/^\/(?:output\/|artifacts\/|question(?:\/|$)|title(?:\/|$)|message(?:\/|$)|capability$|input\/|prompt$|id$|files\/)/.test(check.path)))
      throw new Error('必需用例至少需要一项实际交付内容、输入或交互断言。');
  }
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
async function runExample(test:Example,snapshot:Awaited<ReturnType<typeof executableSnapshot>>,isolated:IsolatedTurn,signal?:AbortSignal) {
  const files = test.files.map(f=>({...f,path:'input/'+f.name,sha256:hash(f.content),encoding:'utf8' as const}));
  const resources = selectedResources(snapshot.resources,snapshot.config.capabilities,snapshot.capabilityCatalog,snapshot.config.datasetIds);
  const job:Job = {input:JSON.parse(test.inputJson),files,resources,state:null,reply:null,trial:true};
  checkContract(snapshot.inputSchema,job.input,'样例输入');
  let action:Action;
  for (let turn=0;;turn++) {
    signal?.throwIfAborted();
    action = checkedAction(await isolated({image:snapshot.image,code:snapshot.code,job,signal}));
    if (action.kind==='finish') checkContract(snapshot.resultSchema,action.output,'业务输出');
    if (action.kind==='capability') {
      const requested=action.capability;
      if (resources.catalog.some(entry=>entry.capability===requested)) capabilityParameters(action,resources);
    }
    if (turn===test.replies.length) break;
    const expected=test.replies[turn];
    if (action.kind!==expected.kind) throw new Error('第 '+(turn+1)+' 步预期 '+expected.kind+'，实际决策 '+decisionSummary(action)+'。');
    const tool=action.kind==='mcp'?action.id:undefined;
    if (tool!==undefined && resources.mcpTools.filter(t=>t.id===tool || t.id+'@'+t.version===tool).length!==1
      || action.kind==='capability' && !resources.capabilities.includes(action.capability)) throw new Error('自动用例调用未选资源。');
    job.state='state' in action ? action.state??null : null;
    job.reply=fixtureReply(expected.kind,JSON.parse(expected.valueJson),action);
  }
  for (const check of test.expect) {
    const actual=valueAt(action,check.path), wanted:unknown=JSON.parse(check.valueJson);
    if (!matches(check.operator,actual,wanted)) {
      const observed=actual===undefined?'字段缺失':String(JSON.stringify(actual)).slice(0,220);
      throw new Error(check.path+' 验证失败。实际决策 '+decisionSummary(action)+'。预期 '+check.operator+' '+JSON.stringify(wanted).slice(0,220)+'，实际 '+observed+'。');
    }
  }
}
export async function runAssertions(input:{packagePath:string;expectedDigest:string;workspacePath:string;signal?:AbortSignal;onProgress?:Progress;isolated?:IsolatedTurn}):Promise<AssertionReport[]> {
  const snapshot=await executableSnapshot(input.packagePath,input.expectedDigest);
  const reports:AssertionReport[]=[];
  for (const test of snapshot.cases) {
    input.signal?.throwIfAborted();
    await input.onProgress?.('验证自动用例 '+test.name);
    try {
      await runExample(test,snapshot,input.isolated??dockerTurn,input.signal);
      reports.push({name:test.name,required:test.required,passed:true,message:'通过 '+test.expect.length+' 项断言'+(test.replies.length?'（使用用例预设回执）。':'。')});
    } catch(error) {
      input.signal?.throwIfAborted();
      reports.push({name:test.name,required:test.required,passed:false,message:(error instanceof Error?error.message:'验证失败。').slice(0,1_000)});
    }
  }
  return reports;
}
