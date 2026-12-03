import { Type, type Static } from '@sinclair/typebox';
import type { Job } from './sdk.js';
import { maxSkillBase64Length, maxSkillFiles } from '../../codex-runtime/src/assembly-resources-skill.js';
import type { AssemblyPlatformLimitError } from '../../codex-runtime/src/image-limits.js';
import { Policies } from './acceptance-policy.js';
import { maxScripts, maxScriptBytes, type PackageScript } from './script-files.js';

const obj = {additionalProperties:false} as const;
const text = (maxLength: number) => Type.String({minLength:1,maxLength});
const names = Type.Array(text(240),{maxItems:128,uniqueItems:true});
export const Config = Type.Object({
  agentId:Type.String({maxLength:96,pattern:'^(?!mg-)[a-z][a-z0-9]*(?:-[a-z0-9]+)*$',description:'稳定的英文小写机器标识，如 inventory-check。mg- 是保留前缀。'}),
  displayName:Type.String({minLength:1,maxLength:160,description:'面向用户的中文名称。'}),
  version:Type.String({pattern:'^(0|[1-9][0-9]{0,8})\\.(0|[1-9][0-9]{0,8})\\.(0|[1-9][0-9]{0,8})$',description:'三段十进制版本号，如 1.0.0。'}),
  capability:Type.String({maxLength:160,pattern:'^(?!platform\\.)[a-z][a-z0-9_]*(?:\\.[a-z][a-z0-9_]*)+$',
    description:'供规划器发现的英文小写点分机器标识，如 enterprise.quote.reconcile 或 enterprise.inventory.compare。不得填写中文或句子。'}),
  description:text(16_000), workflow:text(40_000),
  bundledScriptPaths:Type.Optional(Type.Array(text(200),{maxItems:maxScripts,uniqueItems:true,description:'用户明确要求随包交付的脚本文件路径，每项形如 scripts/count.py；无此要求时为空数组。'})),
  workOrderScriptPaths:Type.Optional(Type.Array(text(200),{maxItems:maxScripts,uniqueItems:true,description:'工作步骤明确要求运行的内置脚本，取自 bundledScriptPaths；仅随包交付供阅读或下载时填空数组。'})),
  criteria:Type.Array(text(1600),{maxItems:128,uniqueItems:true}),
  acceptanceModel:Type.Optional(Type.Literal('package_expectations')),
  criterionPolicies:Type.Optional(Policies),
  skills:names,mcpTools:names,datasetIds:names,capabilities:names,
  useRuntimeNative:Type.Optional(Type.Boolean({description:'启用后，每份工单先由受授权的运行时原生会话处理。'})),
  nativeSkills:Type.Optional(Type.Array(Type.String({pattern:'^codex\\.imagegen$',enum:['codex.imagegen']}),{uniqueItems:true,maxItems:1})),
},obj);
export type AssemblyConfig = Static<typeof Config>;
export function packageExpectations(config:Pick<AssemblyConfig,'criteria'|'description'>):string[] {
  return config.criteria.length?config.criteria:[config.description];
}
const pin = {id:Type.String({pattern:'^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'}),version:text(120),
  digest:Type.String({pattern:'^[a-f0-9]{64}$'})};
const publicSchema = Type.Record(Type.String(),Type.Unknown());
const skillFile = Type.Object({path:text(512),sha256:Type.String({pattern:'^[a-f0-9]{64}$'}),
  contentBase64:Type.String({maxLength:maxSkillBase64Length})},obj);
const ToolPin = Type.Object({...pin,toolId:text(160),effect:Type.Union([Type.Literal('read'),Type.Literal('simulate'),Type.Literal('external_write')]),
  simulationToolId:Type.Optional(text(160)),description:Type.Optional(text(1000)),destination:Type.Optional(text(300)),
  inputSchema:Type.Optional(publicSchema),outputSchema:Type.Optional(publicSchema)},obj);
export const ResourceLock = Type.Object({
  skills:Type.Array(Type.Object({...pin,content:text(196_608),files:Type.Optional(Type.Array(skillFile,{maxItems:maxSkillFiles}))},obj),{maxItems:32}),
  mcpTools:Type.Array(ToolPin,{maxItems:32}),
},obj);
export type AssemblyResources = Static<typeof ResourceLock>;
export const ResourceReferencesSchema = Type.Object({
  format:Type.Literal('platform-resource-refs/v1'),
  skills:Type.Array(Type.Object(pin,obj),{maxItems:16}),
  mcpTools:Type.Array(Type.Object(pin,obj),{maxItems:16}),
},obj);
export type ResourceReferences = Static<typeof ResourceReferencesSchema>;
const fieldHeader = {name:text(64),description:text(500)};
const field = Type.Union([
  Type.Object({type:Type.Union(['string','integer','number','boolean','object','strings'].map(v=>Type.Literal(v))),...fieldHeader},obj),
  Type.Object({schemaJson:text(16_000),...fieldHeader},obj),
]);
const testFile = Type.Object({name:text(180),content:Type.String({maxLength:64_000})},obj);
const testReply = Type.Object({kind:Type.Union(['model','mcp','user','capability','runtime','native','append_work_note','list_work_notes',
  'list_transaction_files','list_transaction_memory','read_transaction_file','list_work_files','read_work_file','write_work_file'].map(v=>Type.Literal(v))),valueJson:text(64_000)},obj);
const assertion = Type.Object({path:text(300),operator:Type.Union([Type.Literal('equals'),Type.Literal('contains'),Type.Literal('artifact')]),valueJson:text(64_000),
  basis:Type.Optional(Type.Object({source:text(240),quote:text(1600)},obj)),advisory:Type.Optional(text(600))},obj);
const testCase = Type.Object({name:text(180),required:Type.Boolean(),inputJson:text(32_000),
  origin:Type.Optional(Type.Object({kind:Type.Union([Type.Literal('version'),Type.Literal('inherited'),Type.Literal('trial')]),
    version:Type.Optional(text(48)),candidateId:Type.Optional(text(100)),runId:Type.Optional(text(100))},obj)),
  expectations:Type.Optional(Type.Array(text(16_000),{maxItems:128,uniqueItems:true})),
  files:Type.Array(testFile,{maxItems:12}),replies:Type.Array(testReply,{maxItems:12}),expect:Type.Array(assertion,{minItems:1,maxItems:24})},obj);
export const Generated = Type.Object({source:text(100_000),inputFields:Type.Array(field,{maxItems:32}),resultFields:Type.Array(field,{maxItems:32}),
  scripts:Type.Optional(Type.Array(Type.Object({path:text(200),content:text(maxScriptBytes)},obj),{maxItems:maxScripts})),
  cases:Type.Array(testCase,{minItems:1,maxItems:32})},obj);
export type GeneratedAgency = Static<typeof Generated> & {nativeInstructions?:string};
export type Example = Static<typeof testCase>;
export type IsolatedTurn = (request:{image:string;code:string;job:Job;signal?:AbortSignal})=>Promise<unknown>;
export type Progress = (message:string)=>void | Promise<void>;
export type PlatformLimit = Pick<AssemblyPlatformLimitError,'code'|'limit'|'details'>;
export type AssertionReport = {name:string;required:boolean;passed:boolean;message:string;diagnostic?:string;
  category?:'platform'|'expectation';expectations?:string[];origin?:Example['origin'];
  observationSha256?:string;platformLimit?:PlatformLimit;fixedRequests?:FixedRequestObservation[]};
export type FixedRequestObservation={token:string;provider:string;inputSha256:string;replySha256?:string;replyMode?:string};
/** Native permissions of a sealed regression source, including cases inherited from an older version. */
export type RegressionRuntime = {nativeSkills:string[];caseGrants:Record<string,string[]>;criteria?:string[]};
export type PreviousCandidate = {source:string;nativeInstructions?:string;cases:string;inputSchema?:string;resultSchema?:string;assertions:unknown;findings:unknown;feedback:string;
  scripts?:PackageScript[];
  version?:string;packageDigest?:string;runId?:string;repairHint?:string;inspection?:{label:string;input?:unknown;expected?:unknown;actual?:unknown}[]};
export type ResourceReceipt = {resource:string;provider?:string;effect:'read'|'simulate'|'external_write';mode:'real'|'simulated'|'unverified';result?:unknown;reason?:string;
  confirmation?:{title:string;question:string}};
export type ResourceBroker = {
  resolve?():Promise<unknown>;
  check():Promise<void>;
  invoke(request:{token:string;requestKey:string;input:Record<string,unknown>}):Promise<ResourceReceipt>;
};
export function object(value:unknown):value is Record<string,unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
