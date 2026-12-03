import { BadRequestException, ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { quoteToolId } from '../../../../packages/codex-runtime/src/quote-tool.js';
import type { EntityManager } from 'typeorm';
import {
  inspectAssemblyProvider, loadAssemblyProviders, providerOption, resourceId, resourceVersion,
  resourceToken, skillLimit, stableJson, storeSkillBundle, type AssemblyProviders, type McpEffect, type ProviderDefinition,
} from '../../../../packages/codex-runtime/src/assembly-resources.js';
import { InvalidSkillBundle, maxSkillBase64Length, maxSkillFiles, type StoredSkillFile } from '../../../../packages/codex-runtime/src/assembly-resources-skill.js';
import { boundedText, digest } from '../../../../packages/codex-runtime/src/writing-resources.js';

export type ResourceKind='skill'|'mcp';
export type ResourceState='active'|'unlisted'|'disabled';
type Definition={
  source:'installed'|'uploaded'; provider?:ProviderDefinition; simulation?:ProviderDefinition;
  bodyDigest?:string; files?:readonly StoredSkillFile[];
};
export type ResourceRow={kind:ResourceKind;id:string;version:string;label:string;description:string;digest:string;state:ResourceState;definition:Definition};
export function toolVersionDigest(id:string,version:string,definition:Definition) {
  return digest(stableJson({kind:'mcp',id,version,provider:definition.provider,simulation:definition.simulation}));
}
const id=Type.String({pattern:resourceId}), version=Type.String({pattern:resourceVersion,maxLength:64});
const effect=Type.Union([Type.Literal('read'),Type.Literal('simulate'),Type.Literal('external_write')]);
const metadata={id,version,label:Type.String({minLength:1,maxLength:160}),description:Type.String({minLength:1,maxLength:1000})};
const skillFile=Type.Object({path:Type.String({minLength:1,maxLength:512}),contentBase64:Type.String({maxLength:maxSkillBase64Length})},
  {additionalProperties:false});
const registration=Type.Union([
  Type.Object({...metadata,kind:Type.Literal('skill'),content:Type.String({minLength:1,maxLength:skillLimit}),
    files:Type.Optional(Type.Array(skillFile,{maxItems:maxSkillFiles}))},{additionalProperties:false}),
  Type.Object({...metadata,kind:Type.Literal('mcp'),toolId:id,effect:Type.Optional(effect),simulationToolId:Type.Optional(id)},{additionalProperties:false}),
]);
const selector = Type.String({pattern:resourceId.slice(0,-1)+'@'+resourceVersion.slice(1),maxLength:129});
export const selection = Type.Array(selector,{uniqueItems:true,maxItems:16});
export const rawSelection = Type.Object({skills:selection,mcpTools:selection});
export type NewResource = Static<typeof registration>;
export function parseResource(body:unknown):NewResource {
  if (!Value.Check(registration,body) || body.id.trim()!==body.id || body.version.trim()!==body.version ||
      !body.label.trim() || !body.description.trim() || body.label.includes('\0') || body.description.includes('\0'))
    throw new BadRequestException('资源需要有效类型、标识、版本、名称、用途，以及技能正文或已安装的工具标识。');
  return body;
}
export function checkState(kind:string,idValue:string,versionValue:string,state:unknown):asserts state is ResourceState {
  if (!['skill','mcp'].includes(kind) || !Value.Check(id,idValue) || !Value.Check(version,versionValue) || typeof state!=='string' || !['active','unlisted','disabled'].includes(state))
    throw new BadRequestException('资源版本或启停状态无效。');
}
export function publicResource(row:ResourceRow) {
  const {kind,id,version,label,description,digest,state}=row;
  const p=row.definition.provider;
  return {kind,id,version,token:resourceToken(row),label,description,digest,state,runtimes:['native','codex'],
    ...(kind==='skill' && {fileCount:row.definition.files?.length ?? 0}),
    ...(p && {toolId:p.id,effect:p.effect,destination:p.destination,inputSchema:p.inputSchema,outputSchema:p.outputSchema}),
    ...(row.definition.simulation && {simulationToolId:row.definition.simulation.id})};
}
export async function catalog() {
  try { return await loadAssemblyProviders(); }
  catch { throw new ServiceUnavailableException('无法读取服务端安装的 Skill/MCP 目录。'); }
}
async function reviewedProvider(installed:AssemblyProviders,id:string,effect?:McpEffect) {
  const p=installed.providers.get(id);
  if (!p || (effect && effect!==p.effect)) throw new BadRequestException('所选 MCP 工具或执行效果与已安装配置不符。');
  try { return await inspectAssemblyProvider(p); }
  catch { throw new BadRequestException('已安装 MCP 的工具声明或完整性检查失败。'); }
}
export async function prepareRow(input:NewResource,root:string,installed:AssemblyProviders,source:Definition['source']='uploaded'):Promise<ResourceRow> {
  const {kind,id,version,label,description}=input;
  if (input.kind==='skill') {
    try {
      const {digest,...files}=await storeSkillBundle(root,input.content,input.files);
      return {kind,id,version,label,description,digest,state:'active',definition:{source,...files}};
    } catch (error) {
      if(error instanceof InvalidSkillBundle)throw new BadRequestException(error.message);
      throw error;
    }
  }
  const provider=await reviewedProvider(installed,input.toolId,input.effect);
  if (input.simulationToolId && provider.effect!=='external_write') throw new BadRequestException('模拟适配器用于外部写入工具。');
  const simulation=input.simulationToolId ? await reviewedProvider(installed,input.simulationToolId,'simulate') : undefined;
  const definition:Definition={source:'installed',provider,...(simulation && {simulation})};
  return {kind,id,version,label,description,state:'active',definition,digest:toolVersionDigest(id,version,definition)};
}
export async function addVersion(manager:EntityManager,row:ResourceRow,seed=false) {
  const params=[row.kind,row.id,row.version,row.label,row.description,row.digest,JSON.stringify(row.definition)];
  const [added]=await manager.query<ResourceRow[]>(`INSERT INTO assembly_resource_versions(kind,id,version,label,description,digest,state,definition)
    VALUES ($1,$2,$3,$4,$5,$6,'active',$7::jsonb) ON CONFLICT (kind,id,version) DO NOTHING RETURNING *`,params);
  if (added) {
    await manager.query('INSERT INTO audit_events(actor,action,payload) VALUES ($1,$2,$3::jsonb)',
      [seed?'system':'admin','assembly.resource_registered',JSON.stringify({kind:row.kind,token:resourceToken(row),digest:row.digest})]);
    return added;
  }
  const [existing]=await manager.query<ResourceRow[]>('SELECT * FROM assembly_resource_versions WHERE kind=$1 AND id=$2 AND version=$3',params.slice(0,3));
  if (!seed && (existing.digest!==row.digest || existing.label!==row.label || existing.description!==row.description))
    throw new ConflictException('此资源版本已登记，更新内容请使用新版本号。');
  return existing;
}

/** Import the installed read-only catalog once per ID. Unavailable upstreams stay visible in the provider picker. */
export async function seedResources(manager:EntityManager,root:string,installed:AssemblyProviders) {
  const rows=await manager.query<{id:string;kind:ResourceKind}[]>("SELECT id,kind FROM assembly_resource_versions WHERE version='1.0.0'");
  const present=new Set(rows.map(row=>row.kind+'/'+row.id)), unavailable=new Set<string>();
  for (const entry of installed.skills.values()) {
    if (present.has('skill/'+entry.id)) continue;
    let content:string;
    try { content=await boundedText(entry.file,skillLimit); } catch { continue; }
    const row=await prepareRow({kind:'skill',id:entry.id,label:entry.label,description:entry.description,version:'1.0.0',content},root,installed,'installed');
    await manager.transaction(tx=>addVersion(tx,row,true));
  }
  for (const toolId of installed.seededTools) {
    if (present.has('mcp/'+toolId)) continue;
    const entry=installed.providers.get(toolId)!;
    let row:ResourceRow;
    try { row=await prepareRow({kind:'mcp',id:entry.id,label:entry.label,description:entry.description,version:'1.0.0',toolId,
      ...(toolId===quoteToolId?{simulationToolId:'assembly.simulate_receipt'}:{})},root,installed); }
    catch(error) { if (!(error instanceof BadRequestException)) throw error; unavailable.add(toolId);continue; }
    await manager.transaction(tx=>addVersion(tx,row,true));
  }
  return [...installed.providers.values()].map(p=>({...providerOption(p),available:!unavailable.has(p.id)}));
}
