import { basename, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { EntityManager } from 'typeorm';
import { parse } from 'yaml';
import { declarationBytes, installedUpgradePrefix, packageTree } from './installed-package-files.js';
import type { RegisteredPackage } from './installed-upgrade-contract.js';

type Identity = { agentId: string; version: string };
type Damage = { valid: false; damaged?: Identity };

/** Bind the entire copied package to both its independent path and its registered identity. Ordinary installed packages retain their discovery semantics. */
export async function checkInstalledPublication(db: EntityManager, path: string, expected?: Identity, reviewed = false,
  declaration?: Record<string, unknown>): Promise<{ valid: true } | Damage | undefined> {
  const canonical = resolve(path);
  const rows = await db.query<Array<Identity & { manifest: RegisteredPackage }>>(`SELECT agent_id AS "agentId",version,manifest FROM agent_versions
    WHERE (manifest ? 'installedUpgrade' OR manifest ? 'installedSourceDigest') AND (manifest->>'packagePath'=$1 OR (agent_id=$2 AND version=$3))`, [canonical, expected?.agentId ?? null, expected?.version ?? null]);
  if (!rows.length) return basename(canonical).startsWith(installedUpgradePrefix) || declaration?.installedUpgrade || declaration?.installedSourceDigest ? { valid: false } : undefined;
  const match = rows.find(row => row.manifest.packagePath === canonical);
  if (rows.length === 1 && match && (!expected || (match.agentId === expected.agentId && match.version === expected.version))) {
    try {
      const { installedUpgrade, installedSourceDigest, ...registered } = match.manifest;
      const bytes = await declarationBytes(canonical);
      const disk = { ...parse(bytes.manifest.toString('utf8')), packagePath: canonical,
        inputSchema: JSON.parse(bytes.input.toString('utf8')), resultSchema: JSON.parse(bytes.output.toString('utf8')) };
      const { installedUpgrade: supplied, installedSourceDigest: suppliedDigest, ...incoming } = declaration ?? {};
      if (isDeepStrictEqual(disk, registered) && (!declaration || isDeepStrictEqual(incoming, registered)) &&
          (!supplied || isDeepStrictEqual(supplied, installedUpgrade)) && (!suppliedDigest || suppliedDigest === installedSourceDigest) &&
          (await packageTree(canonical)).packageDigest === (installedUpgrade?.packageDigest ?? installedSourceDigest))
        return { valid: true };
    } catch { /* Mark the authentic recorded directory damaged, never an unrelated directory claiming its identity. */ }
  }
  const damaged = match ?? (reviewed ? rows[0] : undefined);
  return { valid: false, ...(damaged && { damaged: { agentId: damaged.agentId, version: damaged.version } }) };
}
