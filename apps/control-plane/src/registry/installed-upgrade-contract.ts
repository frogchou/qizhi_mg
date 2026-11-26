import { BadRequestException, ConflictException } from '@nestjs/common';
import { Value } from '@sinclair/typebox/value';
import { lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parse, stringify } from 'yaml';
import { AgentManifestSchema, type AgentManifest } from '../../../../packages/agent-protocol/src/index.js';
import { readRegular } from '../../../../packages/assembled-agent/src/files.js';
import { readManagedProfile } from '../../../../packages/managed-text/src/profile.js';
import { assertSupportedCapabilitySchemas } from '../planning/capability-schema.js';
import { declarationBytes, declarationHashes, packageChanged, registeredDirectory, sha256 } from './installed-package-files.js';
import { managedProfileReference, type ReleaseRequest } from './managed-release.js';

export type UpgradeProvenance = { baseVersion: string; requestDigest: string; sourceDigest: string; packageDigest: string };
export type RegisteredPackage = AgentManifest & {
  packagePath: string; inputSchema: Record<string, unknown>; resultSchema: Record<string, unknown>;
  installedUpgrade?: UpgradeProvenance; installedSourceDigest?: string; discoveredSourceDigest?: string; packageDigest?: string;
};

function textField(value: unknown, max: number, label: string, allowEmpty = false) {
  if (typeof value !== 'string' || value.length > max || value.includes('\0') || (!allowEmpty && !value.trim()))
    throw new BadRequestException(`无效的${label}。`);
  return value;
}

const versionTag = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const upgradeKeys = new Set(['intent', 'agentId', 'baseVersion', 'version', 'displayName', 'capabilities', 'instructions']);

export function upgradeRequest(body: ReleaseRequest) {
  if (body.intent !== 'upgrade' || Object.keys(body).some(key => !upgradeKeys.has(key)))
    throw new BadRequestException('版本升级只接受原版本、版本号、名称、能力说明及写作职责。');
  const agentId = textField(body.agentId, 160, '智能体标识');
  const baseVersion = textField(body.baseVersion, 160, '原版本号');
  const version = textField(body.version, 160, '新版本号');
  if (!versionTag.test(baseVersion) || !versionTag.test(version)) throw new BadRequestException('版本号无效。');
  const displayName = textField(body.displayName, 200, '显示名称');
  if (!Array.isArray(body.capabilities) || !body.capabilities.length) throw new BadRequestException('请保留此版本的全部能力。');
  const capabilities = body.capabilities.map(cap => {
    if (!cap || typeof cap !== 'object' || Object.keys(cap).some(k => k !== 'name' && k !== 'description'))
      throw new BadRequestException('能力只接受已登记的标识与说明。');
    return { name: textField(cap.name, 160, '能力标识'), description: textField(cap.description, 2_000, '能力说明', true) };
  }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  if (new Set(capabilities.map(cap => cap.name)).size !== capabilities.length) throw new BadRequestException('能力标识重复。');
  const instructions = body.instructions === undefined ? undefined : textField(body.instructions, 8_000, '写作职责');
  const requested = { agentId, baseVersion, version, displayName, capabilities, instructions };
  return { ...requested, requestDigest: sha256(JSON.stringify(requested)) };
}
export type InstalledUpgradeRequest = ReturnType<typeof upgradeRequest>;

const publicName = /^[\p{L}\p{N}_][\p{L}\p{N}_.-]{0,159}$/u;
function fieldNames(schema: Record<string, unknown>) {
  const fields = schema.properties;
  return fields && typeof fields === 'object' && !Array.isArray(fields)
    ? Object.keys(fields).filter(name => publicName.test(name)).slice(0, 128) : [];
}

function inside(dir: string, path: string) {
  const local = relative(dir, path);
  return local !== '..' && !local.startsWith('..' + sep) && !isAbsolute(local);
}

async function checkLocalEntrypoints(dir: string, manifest: AgentManifest) {
  for (const args of [manifest.entryCommand!, manifest.selfCheckCommand!.trim().split(/\s+/)]) {
    for (const [index,arg] of args.entries()) {
      if (arg.startsWith('-') || !(index === 0 && /[\\/]/.test(arg) || /\.(?:[cm]?[jt]s|py|sh|ps1|exe)$/i.test(arg))) continue;
      const path = resolve(dir,arg);
      if (!inside(dir,path)) {
        if (inside(dirname(dir),path)) throw packageChanged(); // A sibling agent's implementation cannot stand in for this package.
        continue; // Installed platform launchers and shared runtimes retain their declared paths.
      }
      const file = await lstat(path);
      if (!file.isFile() || file.nlink !== 1 || relative(path, await realpath(path))) throw packageChanged();
    }
  }
}

/** Compare live declarations to the registration, before returning any editable text or copying files. */
export async function readInstalledSource(root: string, snapshot: RegisteredPackage, id: string, version: string) {
  try {
    const dir = await registeredDirectory(root, snapshot.packagePath);
    const bytes = await declarationBytes(dir);
    const manifest: unknown = parse(bytes.manifest.toString('utf8'));
    const { packagePath: _path, inputSchema, resultSchema, packageDigest, installedUpgrade, installedSourceDigest, discoveredSourceDigest, ...registered } = snapshot;
    if (packageDigest || !Value.Check(AgentManifestSchema, manifest) || !isDeepStrictEqual(manifest, registered) ||
        manifest.agentId !== id || manifest.version !== version || !manifest.entryCommand?.length || !manifest.selfCheckCommand?.trim() ||
        !isDeepStrictEqual(JSON.parse(bytes.input.toString('utf8')), inputSchema) || !isDeepStrictEqual(JSON.parse(bytes.output.toString('utf8')), resultSchema)) throw packageChanged();
    assertSupportedCapabilitySchemas(inputSchema, resultSchema);
    await checkLocalEntrypoints(dir, manifest);
    const capabilities = manifest.capabilities.map(({ name, description, effect }) => ({ name, description: description ?? '', ...(effect && { effect }) }));
    const resources = manifest.resources ?? {};
    if (new Set(capabilities.map(c => c.name)).size !== capabilities.length || capabilities.some(c => !publicName.test(c.name) || c.name === 'platform.assembly.trial') ||
        Object.values(resources).some(ids => ids.some(name => !publicName.test(name)))) throw packageChanged();
    const checked = declarationHashes(bytes);
    const reference = managedProfileReference(dir, manifest);
    let writing;
    if (reference) {
      const profileBytes = await readRegular(dir, 'profile.json', 64 * 1024);
      const { profile } = await readManagedProfile(reference.path, reference.hash);
      if (!isDeepStrictEqual(profile, JSON.parse(profileBytes.toString('utf8'))) || !isDeepStrictEqual(profile.resources ?? {}, resources)) throw packageChanged();
      for (const id of profile.resources?.skills ?? []) {
        const file = `skills/${id}/SKILL.md`;
        const hash = sha256(await readRegular(dir,file,48 * 1024));
        if (profile.locks?.skills[id] !== hash) throw packageChanged();
        checked.set(file,hash);
      }
      checked.set('profile.json', sha256(profileBytes));
      writing = { profile, bytes: profileBytes };
    }
    return { dir, manifest, checked, writing, installedUpgrade, sourceDigest: installedSourceDigest ?? discoveredSourceDigest, inputSchema, resultSchema,
      public: { kind: writing ? 'writing' as const : 'package' as const, agentId: id, version, displayName: manifest.displayName,
        runtime: manifest.runtime ?? 'unknown', capabilities, resources, inputFields: fieldNames(inputSchema), outputFields: fieldNames(resultSchema),
        ...(writing && { instructions: writing.profile.instructions }) } };
  } catch { throw packageChanged(); }
}
type InstalledSource = Awaited<ReturnType<typeof readInstalledSource>>;

/** Package-local absolute arguments must follow the new directory. Relative imports and shared platform commands keep their meaning. */
function relocateArgument(arg: string, from: string, to: string): string {
  const original = resolve(from,arg);
  if (!inside(from, original)) return arg;
  const local = relative(from, original);
  if (isAbsolute(arg)) return join(to, local);
  if (resolve(to, arg) !== join(to, local)) return join(to, local);
  return arg;
}

export function prepareUpgrade(source: InstalledSource, request: InstalledUpgradeRequest, destination: string) {
  const descriptions = new Map(request.capabilities.map(cap => [cap.name, cap.description]));
  if (descriptions.size !== source.manifest.capabilities.length || source.manifest.capabilities.some(cap => !descriptions.has(cap.name)))
    throw new BadRequestException('能力标识须与所选原版本完全一致。');
  if (request.instructions !== undefined && !source.writing) throw new BadRequestException('此安装包的工作流程由程序实现。');
  const move = (arg: string) => relocateArgument(arg, source.dir, destination);
  const manifest: AgentManifest = { ...source.manifest, version: request.version, displayName: request.displayName,
    capabilities: source.manifest.capabilities.map(cap => {
      const description = descriptions.get(cap.name)!;
      return !description && cap.description === undefined ? { ...cap } : { ...cap, description };
    }), entryCommand: source.manifest.entryCommand!.map(move), selfCheckCommand: source.manifest.selfCheckCommand!.replace(/\S+/g, move) };
  const replacements = new Map<string, Buffer>();
  if (source.writing) {
    const { profile, bytes } = source.writing;
    const next = request.instructions === undefined || request.instructions === profile.instructions ? bytes : Buffer.from(JSON.stringify({ ...profile, instructions: request.instructions }));
    const hash = sha256(next);
    const ref = managedProfileReference(source.dir, source.manifest)!;
    manifest.entryCommand = [...manifest.entryCommand!.slice(0, 3), hash];
    manifest.selfCheckCommand = (ref.hash ? manifest.selfCheckCommand!.slice(0, -(ref.hash.length + 1)) : manifest.selfCheckCommand) + ' ' + hash;
    replacements.set('profile.json', next);
  }
  if (!Value.Check(AgentManifestSchema, manifest)) throw new ConflictException('升级后的声明超出协议限制。');
  replacements.set('agent.yaml', Buffer.from(stringify(manifest)));
  return { manifest, replacements };
}
