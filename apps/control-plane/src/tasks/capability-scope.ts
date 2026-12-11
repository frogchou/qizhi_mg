import { BadRequestException, ConflictException } from '@nestjs/common';
import type { DataSource, EntityManager } from 'typeorm';
import type { ReadyCapability } from '../../../../packages/agent-protocol/src/index.js';
import { CapabilityCatalogService } from '../planning/capability-catalog.service.js';
import { resourceId, resourceVersion } from '../../../../packages/codex-runtime/src/assembly-resources.js';
const toolToken=new RegExp(resourceId.slice(0,-1)+'@'+resourceVersion.slice(1));

export const maxTaskCalls = 24;
export const maxCallDepth = 4;
export type TaskAuthorization = {authorizedCapabilities?: string[]; authorizedDatasetIds?: string[]; authorizedMcpTools?: string[]};

export function parseAuthorization(input: {authorizedCapabilities?:unknown; authorizedDatasetIds?:unknown; authorizedMcpTools?:unknown}): TaskAuthorization {
  function names(value: unknown, label: string): string[] | undefined {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.length > 128 || value.some(id => typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(id)) || new Set(value).size !== value.length)
      throw new BadRequestException(`${label} 需要是最多 128 个不重复的有效标识。`);
    return value as string[];
  }
  const mcp=input.authorizedMcpTools;
  if(mcp!==undefined && (!Array.isArray(mcp)||mcp.length>128||new Set(mcp).size!==mcp.length||
      mcp.some(v=>typeof v!=='string'||v.length>129||!toolToken.test(v))))
    throw new BadRequestException('MCP 授权必须明确指定工具及版本。');
  return {authorizedCapabilities:names(input.authorizedCapabilities,'授权能力'), authorizedDatasetIds:names(input.authorizedDatasetIds,'知识库范围'),...(mcp?{authorizedMcpTools:mcp as string[]}:{})};
}

export async function lockAuthorizedPins(manager:EntityManager,versions:Record<string,string>,tools:string[]=[]) {
  const expected=[...new Set(Object.values(versions))].sort();
  if(expected.length) {
    const rows=await manager.query("SELECT id FROM agent_versions WHERE id=ANY($1::text[]) AND status='ready' ORDER BY id FOR SHARE",[expected]);
    if(rows.length!==expected.length) throw new ConflictException('授权的能力版本已变化，请刷新目录。');
  }
  if(tools.length) {
    const rows=await manager.query("SELECT id FROM assembly_resource_versions WHERE kind='mcp' AND state='active' AND definition->'provider'->>'effect'='external_write' AND (id||'@'||version)=ANY($1::text[]) ORDER BY id,version FOR SHARE",[tools]);
    if(rows.length!==tools.length) throw new ConflictException('所选 MCP 工具当前不可用。');
  }
}

export async function authorizeIntake(db: Pick<DataSource,'query'>, scope: TaskAuthorization, privateOrder=false) {
  const ready = await new CapabilityCatalogService(db).listReady(undefined,privateOrder);
  const allowed = scope.authorizedCapabilities;
  if (allowed?.some(name => !ready.some(c => c.capability === name))) throw new BadRequestException('授权范围含未就绪的能力，请刷新能力目录。');
  const eligible = ready.filter(c => allowed ? allowed.includes(c.capability) : c.effect==='read');
  const grants = allowed ?? [...new Set(eligible.map(c=>c.capability))].slice(0,128);
  const versions = Object.fromEntries(grants.map(name=>{
    const c=eligible.find(item=>item.capability===name)!;
    return [name,c.agentId+'@'+c.version];
  }));
  return {grants,versions};
}

export function planningCatalog(ready:ReadyCapability[], authorized?: string[] | null) {
  return ready.filter(c => authorized ? authorized.includes(c.capability) : c.effect !== 'external_write');
}
