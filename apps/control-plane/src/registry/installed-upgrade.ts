import { ConflictException, NotFoundException } from '@nestjs/common';
import { lstat, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { DataSource, EntityManager } from 'typeorm';
import { lockedIdentity, registryAudit } from './agent-retirement.js';
import { installedUpgradePrefix, packageChanged, packageTree, registeredDirectory } from './installed-package-files.js';
import { prepareUpgrade, readInstalledSource, upgradeRequest, type RegisteredPackage } from './installed-upgrade-contract.js';
import { declaredPackage, managedProfileReference, newer, packageKey, type ReleaseRequest } from './managed-release.js';
import { nextReleaseVersion } from './next-release-version.js';
import { registerPending } from './pending-version.js';
import { PublicationMismatch, verifiedPublication } from './published-package.js';
import type { NodeManagerClient } from './registry.service.js';

type Version = { version: string; status: string; manifest: RegisteredPackage };
const retired = (status: string) => status === 'deleted' || status === 'deleting';

async function history(db: EntityManager, id: string, version: string, lock: boolean) {
  if (lock) await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,914))', [id]);
  const identity = lock ? await lockedIdentity(db, id) : (await db.query('SELECT lifecycle FROM agents WHERE id=$1', [id]))[0];
  if (!identity) throw new NotFoundException('未找到该智能体。');
  if (identity.lifecycle !== 'active') throw new ConflictException('该智能体已删除或正在删除。');
  const versions = await db.query<Version[]>('SELECT version,status,manifest FROM agent_versions WHERE agent_id=$1', [id]);
  const base = versions.find(row => row.version === version);
  if (!base) throw new NotFoundException('未找到所选原版本。');
  if (retired(base.status)) throw new ConflictException('原版本已删除或正在删除。');
  const [assembly] = await db.query('SELECT 1 FROM assembly_releases WHERE agent_id=$1 LIMIT 1', [id]);
  if (assembly || base.manifest.packageDigest || id === 'mg-assembly-trial') throw new ConflictException('该版本属于装配生产线，请从装配候选创建升级。');
  return { versions, base };
}

async function stagedPackages(root: string, id: string, base: string, history: Version[]) {
  const items: Array<{ packageName: string; version: string; displayName: string }> = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const name = entry.name;
    if (!entry.isDirectory() || !packageKey.test(name) || name.startsWith(installedUpgradePrefix) || name.startsWith('mg-assembled-')) continue;
    try {
      const { dir, manifest } = await declaredPackage(root, name);
      if (manifest.agentId !== id || !newer(manifest.version, base) || managedProfileReference(dir, manifest)) continue;
      if (history.some(row => row.version === manifest.version
        ? row.status !== 'pending_review' || resolve(row.manifest.packagePath) !== dir : !newer(manifest.version, row.version))) continue;
      items.push({ packageName: name, version: manifest.version, displayName: manifest.displayName });
    } catch { /* Other directories, incomplete installations and retired packages are not selectable. */ }
  }
  return items.sort((a, b) => newer(a.version, b.version) ? -1 : newer(b.version, a.version) ? 1 : a.packageName.localeCompare(b.packageName));
}

export async function installedUpgradeEditor(db: DataSource, nodes: NodeManagerClient, root: string, id: string, version: string) {
  const { base, versions } = await history(db.manager, id, version, false);
  const path = await registeredDirectory(root,base.manifest.packagePath);
  await verifiedPublication(db.manager, nodes, path, { agentId: id, version }, false, base.manifest);
  const source = await readInstalledSource(root, base.manifest, id, version);
  if (!source.installedUpgrade && !base.manifest.installedSourceDigest) {
    const tree = await packageTree(source.dir);
    if (source.sourceDigest && source.sourceDigest !== tree.packageDigest) throw packageChanged();
  }
  return { ...source.public, nextVersion: nextReleaseVersion(versions.map(row => row.version)),
    availablePackages: await stagedPackages(root, id, version, versions) };
}

/** The database commit makes the exclusively allocated directory discoverable. Interrupted writes have no registration or launch authority. */
export async function publishInstalledUpgrade(db: DataSource, nodes: NodeManagerClient, root: string, body: ReleaseRequest) {
  const request = upgradeRequest(body);
  const { agentId, version, baseVersion, requestDigest } = request;
  const packageRoot = await realpath(root);
  let prepared: { path: string; dev: number; ino: number } | undefined;
  try {
    const result = await db.transaction(async tx => {
      const { base, versions } = await history(tx, agentId, baseVersion, true);
      const existing = versions.find(row => row.version === version);
      if (existing && (retired(existing.status) || existing.manifest.installedUpgrade?.requestDigest !== requestDigest))
        throw new ConflictException('该版本号已由其他发布或历史版本占用。');
      if (!existing && versions.some(row => !newer(version, row.version))) throw new ConflictException('新版本号须严格高于该智能体的全部历史版本。');
      const selected = existing ?? base;
      const selectedDir = await registeredDirectory(root,selected.manifest.packagePath);
      try { await verifiedPublication(tx,nodes,selectedDir,{ agentId, version:selected.version },false,selected.manifest); }
      catch (error) {
        if (error instanceof PublicationMismatch) return error; // Commit any quarantine before reporting the rejection.
        throw error;
      }
      if (existing) return { agentId, version, status: existing.status };
      const source = await readInstalledSource(root, base.manifest, agentId, baseVersion);
      const dir = await mkdtemp(join(packageRoot, installedUpgradePrefix));
      const meta = await lstat(dir);
      prepared = { path: dir, ino: meta.ino, dev: meta.dev };
      const { manifest, replacements } = prepareUpgrade(source, request, dir);
      const { sourceDigest, packageDigest } = await packageTree(source.dir, { directory: dir, replacements, checked: source.checked });
      const pinnedSource = source.installedUpgrade?.packageDigest ?? source.sourceDigest;
      if (pinnedSource && pinnedSource !== sourceDigest) throw packageChanged();
      if ((await packageTree(dir)).packageDigest !== packageDigest) throw packageChanged();
      const installedUpgrade = { baseVersion, requestDigest, sourceDigest, packageDigest };
      const snapshot = { ...manifest, packagePath: dir, inputSchema: source.inputSchema, resultSchema: source.resultSchema, installedUpgrade };
      await registerPending(tx, 'admin', snapshot);
      if (!pinnedSource) await tx.query("UPDATE agent_versions SET manifest=jsonb_set(manifest,'{discoveredSourceDigest}',to_jsonb($3::text)) WHERE agent_id=$1 AND version=$2", [agentId,baseVersion,sourceDigest]);
      await registryAudit(tx, 'admin', 'agent.package_upgraded', { agentId, version, ...installedUpgrade });
      return { agentId, version, status: 'pending_review' };
    });
    if (result instanceof PublicationMismatch) throw result;
    return result;
  } catch (error) {
    // A lost commit acknowledgement must never delete an already registered release. A later exact retry recovers its status.
    if (prepared) {
      const own = prepared;
      try {
        const bound = await db.query("SELECT 1 FROM agent_versions WHERE manifest->>'packagePath'=$1 LIMIT 1", [own.path]);
        const meta = await lstat(own.path);
        if (!bound.length && meta.isDirectory() && meta.dev === own.dev && meta.ino === own.ino && await realpath(own.path) === own.path)
          await rm(own.path, { recursive: true, force: true });
      } catch { /* Unregistered directories in the reserved namespace cannot be launched. */ }
    }
    throw error;
  }
}
