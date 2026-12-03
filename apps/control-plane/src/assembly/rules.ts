import { BadRequestException, ConflictException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { AssemblyConfig } from '../../../../packages/assembled-agent/src/types.js';
import { checkScriptPaths } from '../../../../packages/assembled-agent/src/script-files.js';

export const trialAgent='mg-assembly-trial';
export const trialCapability='platform.assembly.trial';
export const trialVersion='1.0.0';
export const selections=['skills','mcpTools','datasetIds','capabilities'] as const;
export type DraftConfig=AssemblyConfig;
export function record(input:unknown):Record<string,unknown> {
  if(!input || typeof input!=='object'||Array.isArray(input)) throw new BadRequestException('需要一个对象。');
  return input as Record<string,unknown>;
}
export function field(input:unknown,label:string,max=16000):string {
  if(input===undefined) return '';
  if(typeof input!=='string'||input.length>max) throw new BadRequestException(label+'格式或长度无效。');
  return input.trim();
}
export function required(input:unknown,label:string,max=16000) {
  const result=field(input,label,max);
  if(!result) throw new BadRequestException('请填写'+label+'。');
  return result;
}
export function stringList(input:unknown,label:string,maxLength=240):string[] {
  if(input===undefined) return [];
  if(!Array.isArray(input)||input.length>128) throw new BadRequestException(label+'列表无效。');
  return [...new Set(input.map(value=>required(value,label,maxLength)))];
}
export function normalizeDraft(input:unknown={}):DraftConfig {
  const c=record(input);
  const nativeSkills=stringList(c.nativeSkills,'运行时原生能力');
  if(nativeSkills.some(id=>id!=='codex.imagegen')) throw new BadRequestException('指定的运行时原生能力尚未接入。');
  if(c.useRuntimeNative!==undefined && typeof c.useRuntimeNative!=='boolean')
    throw new BadRequestException('使用运行时原生能力必须为布尔值。');
  const useRuntimeNative=c.useRuntimeNative as boolean|undefined;
  const description=field(c.description,'用途');
  const criteria=stringList(c.criteria,'用户期望',1600);
  const scriptPaths=stringList(c.bundledScriptPaths,'随包脚本',200);
  const invokedPaths=stringList(c.workOrderScriptPaths,'工单调用脚本',200);
  try {checkScriptPaths(scriptPaths);checkScriptPaths(invokedPaths);} catch(error) {throw new BadRequestException((error as Error).message);}
  return {agentId:field(c.agentId,'智能体标识',96),displayName:field(c.displayName,'名称',160),
    version:field(c.version??'1.0.0','版本',48),capability:field(c.capability,'能力标识',160),
    description,workflow:field(c.workflow,'业务流程',40000),criteria,acceptanceModel:'package_expectations',
    ...(scriptPaths.length?{bundledScriptPaths:scriptPaths}:{}),
    ...(invokedPaths.length?{workOrderScriptPaths:invokedPaths}:{}),
    skills:stringList(c.skills,'Skill'),mcpTools:stringList(c.mcpTools,'MCP'),datasetIds:stringList(c.datasetIds,'知识库'),capabilities:stringList(c.capabilities,'委托能力'),
    ...(useRuntimeNative!==undefined?{useRuntimeNative}:nativeSkills.length?{nativeSkills}:{})};
}
export function newDraft(input:unknown={}) {
  const config=normalizeDraft(input);
  return config.useRuntimeNative===undefined&&!config.nativeSkills?.length
    ?normalizeDraft({...config,useRuntimeNative:true}):config;
}
export function editedDraft(input:unknown,previous:DraftConfig) {
  const next=record(input);
  return normalizeDraft({...next,
    ...Object.fromEntries(selections.map(key=>[key,next[key]??previous[key]])),
    criteria:next.criteria??previous.criteria,
    bundledScriptPaths:next.bundledScriptPaths??previous.bundledScriptPaths,
    workOrderScriptPaths:next.workOrderScriptPaths??previous.workOrderScriptPaths,
    useRuntimeNative:next.useRuntimeNative===undefined?previous.useRuntimeNative:next.useRuntimeNative,
    nativeSkills:next.nativeSkills===undefined?previous.nativeSkills:next.nativeSkills});
}
export function requireAssemblyVersion(version:string) {
  if(!/^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/.test(version)) throw new BadRequestException('请指定三段数字版本号。');
}
export function completeConfig(c:DraftConfig) {
  if(!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(c.agentId)||c.agentId.startsWith('mg-')) throw new BadRequestException('智能体标识须使用英文小写和连字符，mg- 为平台保留前缀。');
  requireAssemblyVersion(c.version);
  if(!/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/.test(c.capability)||c.capability.startsWith('platform.')) throw new BadRequestException('能力需使用以点分隔的业务标识。');
  if(!c.displayName||!c.description||!c.workflow) throw new BadRequestException('请补全名称、用途和工作步骤。');
  if(c.capabilities.includes(c.capability)) throw new BadRequestException('智能体不能将自己声明为委托能力。');
}
export function confirmedProposal(existing:DraftConfig,proposal:unknown,upgrading=false) {
  const config=editedDraft({...record(proposal),useRuntimeNative:existing.useRuntimeNative},existing);
  if(upgrading) {
    config.agentId=existing.agentId;
    config.version=existing.version;
  }
  const suggestions=Object.fromEntries(selections.map(k=>[k,config[k]]));
  for(const key of selections) config[key]=existing[key];
  const nativeSkills=[...new Set([...(existing.nativeSkills??[]),...(config.nativeSkills??[])])];
  if(nativeSkills.length) config.nativeSkills=nativeSkills;
  return {config,suggestions};
}
export type Assertion=import('../../../../packages/assembled-agent/src/types.js').AssertionReport;
type TestedRun = {candidateId:string;packageDigest:string;assertions:{required:boolean;passed:boolean}[]};
export function assertTestedSnapshot(c:{id:string;packageDigest:string},run:TestedRun) {
  if(c.id!==run.candidateId||c.packageDigest!==run.packageDigest) throw new ConflictException('试跑记录与所选候选快照不匹配。');
  if(!run.assertions.some(a=>a.required)||run.assertions.some(a=>a.required&&!a.passed)) throw new ConflictException('仍有必需的自动测试未通过。');
}
export function assertPublishable(c:{id:string;packageDigest:string},run:TestedRun & {state:string;accepted:boolean}) {
  assertTestedSnapshot(c,run);
  if(run.state!=='accepted'||!run.accepted) throw new ConflictException('样例工单需完成验收，并由装配者认可此次试跑。');
}
export function intersectDatasets(factory:string[],task:string[]|null,selections:string[][]) {
  return factory.filter(id=>task?.includes(id)&&selections.every(list=>list.includes(id)));
}
export function fingerprint(value:unknown):string {
  return createHash('sha256').update(JSON.stringify(value,(_k,v)=>v && typeof v==='object' && !Array.isArray(v)?Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b))):v)).digest('hex');
}
