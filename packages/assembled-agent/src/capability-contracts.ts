import { Value } from '@sinclair/typebox/value';
import { toTypeBoxSchema } from '../../../apps/control-plane/src/planning/capability-schema.js';
import { boundedJson } from './files.js';
import type { Action, Job } from './sdk.js';
import { object } from './types.js';

type Contract = Job['resources']['catalog'][number];
type Call = Extract<Action,{kind:'capability'}>;

export function publicCapabilityCatalog(raw:unknown,names:string[]):Contract[] {
  if (!Array.isArray(raw)) return [];
  const result:Contract[]=[];
  for (const item of raw) {
    if (!object(item)) continue;
    const capability=item.capability??item.name??item.id;
    if (typeof capability!=='string' || !names.includes(capability) || result.some(c=>c.capability===capability)) continue;
    result.push({capability,...(typeof item.description==='string'?{description:item.description}:{}),
      ...(typeof item.effect==='string'?{effect:item.effect}:{}),...(object(item.inputSchema)?{inputSchema:item.inputSchema}:{}),
      ...(object(item.resultSchema)?{resultSchema:item.resultSchema}:{})});
  }
  // Persist complete contracts. A clipped JSON Schema would change which input the platform accepts.
  return JSON.parse(boundedJson(result,1024*1024,'所选业务能力的公开契约'));
}

/** Planning serializes TypeBox unions from the registry's scalar enum declarations as anyOf containing literals. */
function registrySchema(value:unknown):unknown {
  if (!object(value)) return value;
  if (Array.isArray(value.anyOf) && value.anyOf.length && value.anyOf.every(s=>object(s)&&Object.hasOwn(s,'const'))) {
    return {...value,enum:value.anyOf.map(s=>(s as {const:unknown}).const)};
  }
  if (object(value.properties)) return {...value,properties:Object.fromEntries(Object.entries(value.properties).map(([key,entry])=>[key,registrySchema(entry)]))};
  if (value.type==='array') return {...value,items:registrySchema(value.items)};
  return value;
}

export function capabilityParameters(action:Call,resources:Job['resources']) {
  if (!resources.capabilities.includes(action.capability)) throw new Error('capability '+action.capability+' 未同时获得版本与当前工单授权。');
  const params={...action.input};
  if (action.capability==='knowledge.retrieve') {
    if (!resources.datasetIds.length || params.datasetIds!==undefined && (!Array.isArray(params.datasetIds)
      || !params.datasetIds.length || !params.datasetIds.every(id=>resources.datasetIds.includes(id))))
      throw new Error('知识检索超出工单与版本共同选定的数据集。');
    params.datasetIds??=[...resources.datasetIds];
  }
  const materialized=structuredClone(params);
  for (const file of action.files??[]) {
    const raw=params[file.target];
    if (!Object.hasOwn(params,file.target) || !Array.isArray(raw) || raw.length!==0) throw new Error('文件绑定 /'+file.target+' 必须是显式空数组。');
    // Matches the scheduler's validated view. It will bind an actual verified file at dispatch.
    (materialized[file.target] as string[]).push('input/verified-file');
  }
  const contract=resources.catalog.find(c=>c.capability===action.capability);
  if (contract?.inputSchema) {
    const schema=toTypeBoxSchema(registrySchema(contract.inputSchema));
    if (!Value.Check(schema,materialized)) {
      const error=Value.Errors(schema,materialized).First();
      throw new Error('capability '+action.capability+' 的输入不符合业务契约 '+(error?.path || '/')+'。'+(error?.message??''));
    }
  }
  return params;
}
