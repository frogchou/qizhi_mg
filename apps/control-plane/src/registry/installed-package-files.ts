import { ConflictException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { canonicalDirectory, readRegular } from '../../../../packages/assembled-agent/src/files.js';

// Only the control plane can create a registry entry for a directory in this namespace.
export const installedUpgradePrefix = 'mg-upgrade-';
export const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
export const packageChanged = () => new ConflictException('安装包的文件、权限或登记声明已变化，请核对所选版本的独立安装目录。');

export async function registeredDirectory(root: string, path: unknown) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw packageChanged();
  try {
    const base = await realpath(root);
    const name = basename(path);
    if (!name || name.startsWith('.') || (dirname(path) !== base && dirname(path) !== resolve(root))) throw packageChanged();
    return await canonicalDirectory(join(base, name));
  } catch { throw packageChanged(); }
}

export async function declarationBytes(dir: string) {
  const [manifest, input, output] = await Promise.all([
    readRegular(dir, 'agent.yaml', 2 * 1024 * 1024),
    readRegular(dir, 'schemas/input.schema.json', 8 * 1024 * 1024),
    readRegular(dir, 'schemas/result.schema.json', 8 * 1024 * 1024),
  ]);
  return { manifest, input, output };
}

export function declarationHashes(bytes: Awaited<ReturnType<typeof declarationBytes>>) {
  return new Map([['agent.yaml', sha256(bytes.manifest)], ['schemas/input.schema.json', sha256(bytes.input)], ['schemas/result.schema.json', sha256(bytes.output)]]);
}

type FileCopy = { directory: string; replacements: ReadonlyMap<string, Buffer>; checked: ReadonlyMap<string, string> };

/** Hash every relative path, POSIX permission and byte. Stream binaries and preserve executable bits and empty directories. */
export async function packageTree(source: string, copy?: FileCopy, checked = copy?.checked) {
  const sourceHash = createHash('sha256');
  const outputHash = createHash('sha256');
  const remaining = new Set(checked?.keys());
  async function visit(name: string): Promise<void> {
    const path = join(source, name);
    const target = copy && join(copy.directory, name);
    const meta = await lstat(path);
    const mode = meta.mode & 0o777;
    if (relative(path, await realpath(path))) throw packageChanged();
    if (meta.isDirectory()) {
      const record = JSON.stringify(['dir', name, mode]) + '\n';
      sourceHash.update(record);
      outputHash.update(record);
      if (target && name) await mkdir(target, { mode: 0o700 });
      const entries = (await readdir(path)).sort();
      for (const entry of entries) {
        if (/[\\/:\x00-\x1f]/.test(entry)) throw packageChanged();
        await visit(name ? name + '/' + entry : entry);
      }
      const after = await lstat(path);
      if (!after.isDirectory() || after.ino !== meta.ino || after.dev !== meta.dev || after.ctimeMs !== meta.ctimeMs) throw packageChanged();
      if (target) await chmod(target, mode);
      return;
    }
    if (!meta.isFile() || meta.nlink !== 1) throw packageChanged();
    const input = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const replacement = copy?.replacements.get(name);
    const content = createHash('sha256');
    try {
      const opened = await input.stat();
      if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== meta.ino || opened.dev !== meta.dev || opened.ctimeMs !== meta.ctimeMs) throw packageChanged();
      const output = target ? await open(target, 'wx', 0o600) : undefined;
      try {
        for await (const bytes of input.createReadStream({ autoClose: false })) {
          content.update(bytes);
          if (output && !replacement) await output.writeFile(bytes);
        }
        if (output) {
          if (replacement) await output.writeFile(replacement);
          await output.chmod(mode);
        }
      } finally { await output?.close(); }
      const after = await input.stat();
      if (after.nlink !== 1 || after.ctimeMs !== opened.ctimeMs || after.size !== opened.size || relative(path, await realpath(path))) throw packageChanged();
    } finally { await input.close(); }
    const digest = content.digest('hex');
    const expected = checked?.get(name);
    if (expected && expected !== digest) throw packageChanged();
    remaining.delete(name);
    sourceHash.update(JSON.stringify(['file', name, mode, digest]) + '\n');
    outputHash.update(JSON.stringify(['file', name, mode, replacement ? sha256(replacement) : digest]) + '\n');
  }
  try {
    await canonicalDirectory(source);
    if (copy) await canonicalDirectory(copy.directory);
    await visit('');
    if (remaining.size) throw packageChanged();
    return { sourceDigest: sourceHash.digest('hex'), packageDigest: outputHash.digest('hex') };
  } catch { throw packageChanged(); }
}
