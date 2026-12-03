import { ConflictException } from '@nestjs/common';
import type { AssemblyConfig, AssemblyResources } from '../../../../packages/assembled-agent/src/types.js';
import type { AssemblyService } from '../assembly/assembly.service.js';
import type { AssemblyResourcesService } from '../assembly/resources.service.js';
import { fingerprint } from '../assembly/rules.js';

export async function checkPlatformPackageResources(pkg:{config:AssemblyConfig;resources:AssemblyResources},resources:AssemblyResourcesService,assembly:AssemblyService) {
  const {config}=pkg;
  const locked=await resources.lock(config);
  if (fingerprint(locked)!==fingerprint(pkg.resources)) throw new ConflictException('封包依赖的资源与本中台已登记的版本不一致。');
  if (!config.datasetIds.length && !config.capabilities.length && !config.nativeSkills?.length && !config.useRuntimeNative) return;
  const options=await assembly.options();
  if (config.datasetIds.some(id=>!options.datasets.some(item=>item.id===id)) ||
    config.capabilities.some(id=>!options.capabilities.some(item=>item.id===id)) ||
    config.nativeSkills?.some(id=>!options.nativeSkills.some(item=>item.id===id && item.available)) ||
    config.useRuntimeNative && !options.runtimeNative.available) throw new ConflictException('本中台未提供该封包指定的知识库、能力或原生运行时。');
}
