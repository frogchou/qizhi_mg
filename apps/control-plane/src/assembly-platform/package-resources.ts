import { ConflictException } from '@nestjs/common';
import type { AssemblyConfig, AssemblyResources, ResourceReferences } from '../../../../packages/assembled-agent/src/types.js';
import type { AssemblyService } from '../assembly/assembly.service.js';
import type { AssemblyResourcesService } from '../assembly/resources.service.js';
import { fingerprint } from '../assembly/rules.js';

export async function checkPlatformPackageResources(pkg:{config:AssemblyConfig;resources:AssemblyResources|ResourceReferences},resources:AssemblyResourcesService,assembly:AssemblyService) {
  const {config}=pkg;
  if ('format' in pkg.resources) await resources.resolvePins(pkg.resources,true);
  else if (fingerprint(await resources.lock(config))!==fingerprint(pkg.resources))
    throw new ConflictException('封包依赖的资源与本中台已登记的版本不一致。');
  if (!config.datasetIds.length && !config.capabilities.length && !config.nativeSkills?.length && !config.useRuntimeNative) return;
  const options=await assembly.options();
  for(const id of config.datasetIds) if (!options.datasets.some(item=>item.id===id))
    throw new ConflictException('本中台未提供该封包指定的知识库：'+id);
  for(const id of config.capabilities) if (!options.capabilities.some(item=>item.id===id))
    throw new ConflictException('本中台未提供该封包指定的能力：'+id);
  for(const id of config.nativeSkills??[]) if (!options.nativeSkills.some(item=>item.id===id && item.available))
    throw new ConflictException('本中台未提供该封包指定的原生 Skill：'+id);
  if (config.useRuntimeNative && !options.runtimeNative.available) throw new ConflictException('本中台未提供该封包指定的原生运行时。');
}
