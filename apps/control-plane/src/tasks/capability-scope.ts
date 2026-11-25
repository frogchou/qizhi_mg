import { BadRequestException } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import type { ReadyCapability } from '../../../../packages/agent-protocol/src/index.js';
import { CapabilityCatalogService } from '../planning/capability-catalog.service.js';

export const maxTaskCalls = 24;
export const maxCallDepth = 4;
export type TaskAuthorization = {authorizedCapabilities?: string[]; authorizedDatasetIds?: string[]};

export function parseAuthorization(input: {authorizedCapabilities?:unknown; authorizedDatasetIds?:unknown}): TaskAuthorization {
  function names(value: unknown, label: string): string[] | undefined {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.length > 128 || value.some(id => typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(id)) || new Set(value).size !== value.length)
      throw new BadRequestException(`${label} 需要是最多 128 个不重复的有效标识。`);
    return value as string[];
  }
  return {authorizedCapabilities:names(input.authorizedCapabilities,'授权能力'), authorizedDatasetIds:names(input.authorizedDatasetIds,'知识库范围')};
}

export async function authorizeIntake(db: DataSource, scope: TaskAuthorization) {
  const ready = await new CapabilityCatalogService(db).listReady();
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
