import { dirname } from 'node:path';
import { realpath } from 'node:fs/promises';
import { Value } from '@sinclair/typebox/value';
import { AgentResourcesSchema, type AgentManifest } from '../../agent-protocol/src/index.js';
import { boundedText, digest, type ResourceLocks } from '../../codex-runtime/src/writing-resources.js';

export type ManagedProfile = {
  instructions: string;
  resources?: AgentManifest['resources'];
  locks?: ResourceLocks;
};

/** New launches pin profile bytes in the approved entry command. Earlier packages contain only instructions. */
export async function readManagedProfile(path: string, expectedDigest?: string) {
  if (await realpath(path) !== path) throw new Error('写作配置不可经过符号链接。');
  const bytes = await boundedText(path, 64 * 1024);
  if (expectedDigest && digest(bytes) !== expectedDigest) throw new Error('写作配置已偏离发布版本。');
  const profile: ManagedProfile = JSON.parse(bytes);
  if (!profile || typeof profile.instructions !== 'string' || !profile.instructions.trim() || profile.instructions.length > 8000)
    throw new Error('写作职责无效。');
  if (profile.resources !== undefined && (!expectedDigest || !Value.Check(AgentResourcesSchema, profile.resources)
    || !profile.locks?.skills || !profile.locks.mcpTools)) throw new Error('写作资源缺少已审核的版本绑定。');
  return { profile, packageRoot: dirname(path) };
}
