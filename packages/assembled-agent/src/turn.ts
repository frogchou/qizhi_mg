import { Type, type TSchema } from '@sinclair/typebox';
import type { Action, Job } from './sdk.js';
import { artifactBudget, boundedJson, checkpointBudget, contentBytes, fileName } from './files.js';
import { object, type AssemblyResources } from './types.js';
import { checkContract } from './business-contracts.js';

const obj={additionalProperties:false};
const data=Type.Record(Type.String(),Type.Unknown());
const text=(maxLength:number)=>Type.String({minLength:1,maxLength});
const state=Type.Optional(Type.Unknown());
const fields={name:text(180),content:Type.String({maxLength:4*1024*1024}),encoding:Type.Optional(Type.Union([Type.Literal('utf8'),Type.Literal('base64')]))};
const dimension=Type.Integer({minimum:64,maximum:4096});
const render=Type.Object({width:dimension,height:dimension,caption:Type.Optional(Type.Object({
  text:Type.String({minLength:1,pattern:'\\S'}),font:Type.Literal('kai'),
  position:Type.Optional(Type.Union([Type.Literal('left'),Type.Literal('right'),Type.Literal('bottom')])),
},obj))},obj);
const runtimeExport=Type.Object({ref:text(160),name:text(180),render:Type.Optional(render)},obj);
const ActionSchema=Type.Union([
  Type.Object({kind:Type.Literal('finish'),output:data,artifacts:Type.Optional(Type.Array(Type.Object(fields,obj),{maxItems:32})),
    runtimeArtifacts:Type.Optional(Type.Array(runtimeExport,{maxItems:32})),
    risks:Type.Optional(Type.Array(text(1_000),{maxItems:32}))},obj),
  Type.Object({kind:Type.Literal('fail'),message:text(2_000)},obj),
  Type.Object({kind:Type.Literal('user'),question:text(4_000),title:Type.Optional(text(200)),state},obj),
  Type.Object({kind:Type.Literal('model'),prompt:text(256_000),state},obj),
  Type.Object({kind:Type.Literal('runtime'),skill:Type.Literal('codex.imagegen'),prompt:Type.String({minLength:1,maxLength:32_000,pattern:'\\S'}),state},obj),
  Type.Object({kind:Type.Literal('mcp'),id:text(160),input:data,state},obj),
  Type.Object({kind:Type.Literal('capability'),capability:text(160),reason:text(1_000),input:data,state,
    files:Type.Optional(Type.Array(Type.Object({...fields,target:Type.String({pattern:'^[A-Za-z][A-Za-z0-9_.-]{0,159}$'})},obj),{minItems:1,maxItems:8}))},obj),
]);
export function checkedAction(value:unknown,resultSchema:TSchema,nativeSession=false):Action {
  const decision=object(value)?ActionSchema.anyOf.find(schema=>schema.properties.kind.const===value.kind):undefined;
  checkContract(decision??ActionSchema,value,'候选业务决定');
  const action=value as Action;
  if ('input' in action) boundedJson(action.input,256*1024,'调用参数');
  if ('state' in action) boundedJson(action.state??null,checkpointBudget/2,'业务检查点');
  if (action.kind==='finish') {
    boundedJson(action.output,512*1024,'结构化结果');
    checkContract(resultSchema,action.output,'业务输出');
  }
  const files=action.kind==='finish' ? action.artifacts??[] : action.kind==='capability' ? action.files??[] : [];
  let size=0;
  const unique=new Set<string>();
  const references=action.kind==='finish'?action.runtimeArtifacts??[]:[];
  if (files.length+references.length>32) throw new Error('每个决定最多交付 32 个制品。');
  for (const f of [...files,...references]) {
    const name=fileName(f.name).normalize('NFC').toLowerCase();
    if (unique.has(name)) throw new Error('候选返回了重复的制品名。');
    unique.add(name);
  }
  for (const entry of references) {
    if ((!nativeSession || entry.render) && !/\.png$/i.test(entry.name)) throw new Error('原生图像制品需要使用 .png 文件名。');
    if (entry.render && entry.render.width*entry.render.height>8_000_000) throw new Error('原生图像导出超过 800 万像素。');
    if (entry.render?.caption && [...entry.render.caption.text].length>1200) throw new Error('原生图像题字超过 1200 字。');
  }
  for (const f of files) {
    size+=contentBytes(f).length;
    if (size>artifactBudget) throw new Error('制品数据超出上限。');
  }
  return action;
}
export function selectedResources(locked:AssemblyResources,capabilities:string[],catalog:Job['resources']['catalog'],datasetIds:string[],nativeSkills?:string[]):Job['resources'] {
  return {skills:locked.skills.map(({id,version,content,files})=>({id,version,content,...(files?.length?{files}:{})})),
    mcpTools:locked.mcpTools.map(({id,version,effect})=>({id,version,effect})),capabilities,datasetIds,
    ...(nativeSkills?{nativeSkills:nativeSkills.filter(skill=>skill==='codex.imagegen')}:{}),
    catalog:catalog.filter(entry=>capabilities.includes(entry.capability))};
}
