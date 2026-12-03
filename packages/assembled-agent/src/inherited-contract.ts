import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { isDeepStrictEqual } from 'node:util';
import { candidateContracts } from './business-contracts.js';
import { hash } from './files.js';
import { Generated, object, type Example, type GeneratedAgency, type PreviousCandidate } from './types.js';

const digest=Type.String({pattern:'^[a-f0-9]{64}$'}),exact={additionalProperties:false} as const;
const plan=Type.Object({version:Type.Literal(1),inputSchemaSha256:digest,resultSchemaSha256:digest,casesSha256:digest,
  nativeInstructionsSha256:Type.Union([digest,Type.Null()]),nativeEdits:Type.Array(Type.Object({
    before:Type.String({minLength:1,maxLength:16_000}),after:Type.String({maxLength:16_000})},exact),{maxItems:16}),
  additionalCases:Type.Array(Generated.properties.cases.items,{maxItems:16})},exact);
export type InheritedContractPlan=Static<typeof plan>;
const reject=(reason:string):never=>{throw new Error('沿用封存契约：'+reason);};
export function checkedInheritedContract(value:unknown) {
  if(!Value.Check(plan,value)||Buffer.byteLength(JSON.stringify(value))>256*1024)return reject('清单的摘要、修改或新增工单格式无效。');
  if(value.additionalCases.some(c=>!c.required||c.expect.some(a=>a.basis||a.advisory)))return reject('新增工单必须是未经预设审查结论的必需验收。');
  return value;
}
function publicFields(schema:unknown,builtins:string[]=[]) {
  if(!object(schema)||!object(schema.properties))return reject('所选前版缺少可发现的字段契约。');
  return Object.entries(schema.properties).filter(([name])=>!builtins.includes(name)).map(([name,field])=>{
    if(!object(field)||typeof field.description!=='string')return reject('所选前版的公开字段不能逐字沿用。');
    return {name,description:field.description,schemaJson:JSON.stringify(field)};
  });
}
function editedHandoff(text:string,edits:InheritedContractPlan['nativeEdits']) {
  const positions=edits.map(({before,after})=>{
    const start=text.indexOf(before);
    if(start<0||text.indexOf(before,start+1)!==-1)return reject('交接修改的原文在所选前版中必须唯一。');
    return {start,end:start+before.length,after};
  }).sort((a,b)=>a.start-b.start);
  let end=0,out='';
  for(const p of positions){
    if(p.start<end)return reject('交接修改位置重叠。');
    out+=text.slice(end,p.start)+p.after;end=p.end;
  }
  return out+text.slice(end);
}
export function inheritedContract(value:InheritedContractPlan,previous:PreviousCandidate|undefined,native:boolean) {
  const p=checkedInheritedContract(value);
  if(!previous?.packageDigest||!previous.inputSchema||!previous.resultSchema||
    hash(previous.inputSchema)!==p.inputSchemaSha256||hash(previous.resultSchema)!==p.resultSchemaSha256||
    hash(previous.cases)!==p.casesSha256||(previous.nativeInstructions===undefined?null:hash(previous.nativeInstructions))!==p.nativeInstructionsSha256)
    return reject('公开接口、原生说明或工单摘要与所选封存前版不符。');
  const old:unknown=JSON.parse(previous.cases);
  if(!Value.Check(Generated.properties.cases,old))return reject('所选前版的工单不能可靠读取。');
  const names=[...old,...p.additionalCases].map(t=>t.name);
  if(new Set(names).size!==names.length||names.length>32)return reject('既有工单和新增工单须分别命名，合计不超过 32 条。');
  if(native!==(previous.nativeInstructions!==undefined)||!native&&p.nativeEdits.length)return reject('前后版本的原生交接模式不同，请显式生成新契约。');
  const inputSchema:unknown=JSON.parse(previous.inputSchema),resultSchema:unknown=JSON.parse(previous.resultSchema);
  const inputFields=publicFields(inputSchema,['brief','referenceMaterials']),resultFields=publicFields(resultSchema);
  const roundTrip=candidateContracts({source:'',inputFields,resultFields,cases:[]});
  if(!isDeepStrictEqual(roundTrip,{inputSchema,resultSchema}))return reject('当前 SDK 无法无损沿用所选公开契约。');
  const nativeInstructions=native?editedHandoff(previous.nativeInstructions!,p.nativeEdits):undefined;
  if(native&&(!nativeInstructions?.trim()||nativeInstructions.length>16_000))return reject('修改后的原生说明缺失或超出长度。');
  return {old,metadata:{inputFields,resultFields,cases:structuredClone(p.additionalCases),...(native?{nativeInstructions}:{})}};
}
/** Every original public fixture must survive. Only a separately authenticated receipt migration can change its contents. */
export function protectedContractCases(old:Example[],baseline:Example[],migrations:{name:string;original:Example;afterSha256:string}[]) {
  const withPlan=new Map(migrations.map(row=>[row.name,row]));
  const result=old.map(test=>{
    const current=baseline.find(b=>b.name===test.name),change=withPlan.get(test.name);
    if(change&&(!current||!isDeepStrictEqual(test,change.original)||hash(JSON.stringify(current))!==change.afterSha256))
      return reject('回执迁移与所选前版的原工单不匹配。');
    if(!change&&current&&!isDeepStrictEqual(current,test))return reject('回归基线与所选原工单不同，须列明显式迁移。');
    return current??test;
  });
  if(migrations.some(row=>!old.some(t=>t.name===row.name)))return reject('迁移引用了所选前版以外的工单。');
  return [...result,...baseline.filter(b=>!old.some(t=>t.name===b.name))];
}
export function checkContractAdditions(candidate:GeneratedAgency,additions:Example[]) {
  for(const target of additions){
    const actual=candidate.cases.find(c=>c.name===target.name);
    if(!actual?.required||!target.expect.every(w=>actual.expect.some(a=>!a.advisory&&a.path===w.path&&a.operator===w.operator&&a.valueJson===w.valueJson))||
      !actual.expect.some(a=>!a.advisory&&!['/kind','/output/status'].includes(a.path)))return reject('新增工单未保留全部已审核的实质业务断言：'+target.name);
  }
}
