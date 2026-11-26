import { BadRequestException, ConflictException } from '@nestjs/common';
import { Value } from '@sinclair/typebox/value';
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parse, stringify } from 'yaml';
import { AgentManifestSchema, AgentResourcesSchema, type AgentManifest } from '../../../../packages/agent-protocol/src/index.js';
import { digest, freezeWritingResources, loadWritingCatalog, selected, type WritingCatalog } from '../../../../packages/codex-runtime/src/writing-resources.js';
import { readManagedProfile } from '../../../../packages/managed-text/src/profile.js';
import { readRegular } from '../../../../packages/assembled-agent/src/files.js';
import { registeredDirectory } from './installed-package-files.js';

export const packageKey = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,120}$/;
export type ReleaseRequest = {
  intent: 'create' | 'upgrade';
  template?: 'codex-text';
  packageName?: string;
  agentId?: string;
  version?: string;
  baseVersion?: string;
  displayName?: string;
  capabilities?: Array<{ name: string; description: string }>;
  description?: string;
  instructions?: string;
  resources?: AgentManifest['resources'];
};
export function versionParts(version: string): number[] {
  if (!/^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/.test(version))
    throw new BadRequestException('版本号需为 X.Y.Z');
  return version.split('.').map(Number);
}
export function newer(version: string, previous: string): boolean {
  // Package declarations can include prerelease/build suffixes. Build metadata does not affect precedence.
  const parts = (tag: string) => {
    const [major, minor, patch, prerelease] = tag.split('+', 1)[0]
      .match(/^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/)?.slice(1) ?? [];
    if (!patch) throw new BadRequestException('智能体声明中版本号无效');
    return { core: [major, minor, patch].map(BigInt), pre: prerelease?.split('.') ?? [] };
  };
  const left = parts(version);
  const right = parts(previous);
  for (let i = 0; i < 3; i++) if (left.core[i] !== right.core[i]) return left.core[i] > right.core[i];
  if (!left.pre.length || !right.pre.length) return !left.pre.length && right.pre.length > 0;
  for (let i = 0; i < Math.min(left.pre.length, right.pre.length); i++) {
    const a = left.pre[i], b = right.pre[i];
    if (a === b) continue;
    const an = /^\d+$/.test(a), bn = /^\d+$/.test(b);
    if (an && bn) return BigInt(a) > BigInt(b);
    return an === bn ? a > b : !an;
  }
  return left.pre.length > right.pre.length;
}
export async function declaredPackage(root: string, name: string) {
  if (!packageKey.test(name)) throw new BadRequestException('无效的包目录名称');
  const dir = await realpath(join(root, name));
  if (dir !== join(await realpath(root), name) || dirname(dir) !== (await realpath(root))) throw new BadRequestException('包目录超出已配置的智能体目录');
  const value: unknown = parse((await readRegular(dir,'agent.yaml',2 * 1024 * 1024)).toString('utf8'));
  if (!Value.Check(AgentManifestSchema, value)) throw new BadRequestException('智能体声明无效');
  return { dir, manifest: value };
}
function bounded(value: unknown, max: number, name: string) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || value.includes('\0'))
    throw new BadRequestException(`无效字段：${name}`);
  return value.trim();
}
export function templateDeclaration(request: ReleaseRequest) {
  const id = bounded(request.agentId, 63, 'agentId');
  if (!/^[a-z][a-z0-9-]{1,62}$/.test(id)) throw new BadRequestException('标识仅支持小写字母、数字与连字符');
  const version = bounded(request.version, 24, 'version');
  versionParts(version);
  if (request.resources !== undefined && !Value.Check(AgentResourcesSchema, request.resources))
    throw new BadRequestException('写作资源只接受已登记的标识列表。');
  return {
    agentId: id,
    version,
    displayName: bounded(request.displayName, 100, 'displayName'),
    description: bounded(request.description, 500, 'description'),
    instructions: bounded(request.instructions, 8000, 'instructions'),
    resources: request.resources,
  };
}
const runner = resolve(__dirname, '../../../../packages/managed-text/src/main.ts');
const selfCheck = resolve(__dirname, '../../../../packages/managed-text/src/self-check.ts');
const tsx = resolve(__dirname, '../../../../node_modules/.bin/tsx');

/** Recognize the platform-owned writer, including profiles published before resource locking. */
export function managedProfileReference(dir: string, manifest: AgentManifest) {
  const command = manifest.entryCommand;
  if (command?.[1] !== runner) return undefined;
  const path = join(dir, 'profile.json');
  const hash = command[3];
  const expectedCheck = `${tsx} ${selfCheck}${hash ? ' ' + hash : ''}`;
  if (command[0] !== tsx || command[2] !== path || (command.length !== 3 && !(command.length === 4 && /^[a-f0-9]{64}$/.test(hash))) || manifest.selfCheckCommand !== expectedCheck)
    throw new ConflictException('写作版本的启动声明或配置绑定无效。');
  return { path, hash };
}

export async function publishedTextProfile(root: string, agentId: string, version: string, packagePath?: string) {
  const name = packagePath ? basename(await registeredDirectory(root, packagePath)) : 'qizhi-' + agentId + '-v' + version;
  const { dir, manifest } = await declaredPackage(root, name);
  const ref = managedProfileReference(dir, manifest);
  if (manifest.agentId !== agentId || manifest.version !== version || !ref)
    throw new BadRequestException('该版本不属于写作模板。');
  const { profile } = await readManagedProfile(ref.path, ref.hash);
  return { agentId, version, displayName: manifest.displayName, description: manifest.capabilities[0].description ?? '',
    instructions: profile.instructions, resources: profile.resources ?? {} };
}
export async function publishTextPackage(root: string, draft: ReturnType<typeof templateDeclaration>, installed?: WritingCatalog) {
  const catalog = installed ?? await loadWritingCatalog();
  try {
    selected(draft.resources?.skills, catalog.skills, '技能');
    selected(draft.resources?.mcpTools, catalog.mcpTools, '工具');
  } catch (error) { throw new BadRequestException((error as Error).message); }
  // The operator supplies text and named resources. Platform code owns both executable entry points.
  const base = await realpath(root),
    packageName = `qizhi-${draft.agentId}-v${draft.version}`;
  const destination = join(base, packageName);
  const staging = await mkdtemp(join(base, '.release-'));
  const manifest: AgentManifest = {
    protocolVersion: 'v1',
    protocolFeatures: ['capability_calls', 'verified_files'],
    agentId: draft.agentId,
    version: draft.version,
    displayName: draft.displayName,
    runtime: 'codex',
    entryCommand: [tsx, runner, join(destination, 'profile.json')],
    selfCheckCommand: tsx + ' ' + selfCheck,
    ...(draft.resources ? { resources: draft.resources } : {}),
    capabilities: [
      { name: `enterprise.${draft.agentId.replaceAll('-', '_')}.write`, description: draft.description, effect: 'compose' },
    ],
  };
  const schema = (name: string) => ({
    type: 'object',
    additionalProperties: false,
    required: [name],
    properties: { [name]: { type: 'string', minLength: 1 }, ...(name==='brief'?{
      referenceMaterials:{type:'array',items:{type:'string'},description:'显式绑定的 UTF-8 文本、Markdown 等资料路径。二进制文档请选择支持相应格式的能力。'}
    }:{}) },
  });
  try {
    const locks = await freezeWritingResources(staging, draft.resources ?? {}, catalog);
    const profile = JSON.stringify({ instructions: draft.instructions, resources: draft.resources ?? {}, locks });
    const hash = digest(profile);
    manifest.entryCommand!.push(hash);
    manifest.selfCheckCommand += ' ' + hash;
    await mkdir(join(staging, 'schemas'));
    await Promise.all([
      writeFile(join(staging, 'agent.yaml'), stringify(manifest)),
      writeFile(join(staging, 'profile.json'), profile),
      writeFile(join(staging, 'schemas/input.schema.json'), JSON.stringify(schema('brief'))),
      writeFile(join(staging, 'schemas/result.schema.json'), JSON.stringify(schema('text'))),
    ]);
    await rename(staging, destination);
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code === 'ENOTEMPTY' ||
      (error as NodeJS.ErrnoException).code === 'EEXIST'
    )
      throw new ConflictException('该版本的发布目录已存在');
    throw error;
  } finally {
    // Only this invocation's own mkdtemp directory. A published release is preserved even if registration must be retried.
    await rm(staging, { recursive: true, force: true });
  }
  return packageName;
}
