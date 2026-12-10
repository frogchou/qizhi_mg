import { createHash } from 'node:crypto';

export const assetPrefix = 'skill-assets/';
export const maxAssetFiles = 512;
export const maxAssetBytes = 128 * 1024 * 1024;
export const maxCandidateBytes = 144 * 1024 * 1024;

export const maxCandidateArchiveBytes = 145 * 1024 * 1024;

export type AssetEntry = {path:string; sizeBytes:number; sha256:string};

function invalid(): never { throw new Error('随包资源清单中的路径、摘要、文件数量或大小无效。'); }
const reservedName = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;
const shortName = /^[^ .~]{1,6}~[1-9]\d*(?:\.[^ .]{1,3})?$/i;

export function checkedAssetPath(path:unknown) {
  if (typeof path !== 'string' || !path.startsWith(assetPrefix)) invalid();
  const relative = path.slice(assetPrefix.length), parts = relative.split('/');
  if (relative.length > 512 || parts.length > 16 || /[\\<>:"|?*\x00-\x1f\x7f]/.test(relative) ||
      Buffer.from(relative).toString('utf8') !== relative || parts.some(p => !p || p === '.' || p === '..' ||
        p.trim() !== p || p.endsWith('.') || Buffer.byteLength(p) > 200 || reservedName.test(p) || shortName.test(p))) invalid();
  return path;
}

export function assetManifest(build: {skillAssets?:unknown}): AssetEntry[] {
  const rows = build.skillAssets;
  if (rows === undefined) return [];
  if (!Array.isArray(rows) || rows.length > maxAssetFiles) invalid();
  const paths = new Map<string,{path:string; file:boolean}>();
  let total = 0;
  for (const row of rows) {
    if (!row || Object.keys(row).length !== 3 || typeof row.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(row.sha256) ||
        !Number.isSafeInteger(row.sizeBytes) || row.sizeBytes < 0 || (total += row.sizeBytes) > maxAssetBytes) invalid();
    const parts = checkedAssetPath(row.path).split('/');
    let path = parts[0];
    for (let i = 1; i < parts.length; i++) {
      path += '/' + parts[i];
      const key = path.normalize('NFC').toLowerCase(), file = i === parts.length - 1, previous = paths.get(key);
      if (previous && (previous.path !== path || file || previous.file)) invalid();
      paths.set(key,{path,file});
    }
  }
  return rows;
}

/** Hash the original bytes. Path order is independent of the upload or directory traversal order. */
export function describeAssets(assets:ReadonlyMap<string,Buffer>):AssetEntry[] {
  if (assets.size > maxAssetFiles) invalid();
  let total = 0;
  const rows:AssetEntry[] = [];
  for (const [path, bytes] of assets) {
    if (!Buffer.isBuffer(bytes) || (total += bytes.length) > maxAssetBytes) invalid();
    rows.push({path, sizeBytes:bytes.length, sha256:createHash('sha256').update(bytes).digest('hex')});
  }
  rows.sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return assetManifest({skillAssets:rows});
}
