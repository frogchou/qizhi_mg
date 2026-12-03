import { randomUUID } from 'node:crypto';
import { rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { canonicalDirectory, ensureDirectory, hash, localPath, readRegular } from '../../../../packages/assembled-agent/src/files.js';

/** Publish a complete file under a platform-owned root, preserving project names such as .gitignore. */
export async function writeTransactionFile(root: string, relativePath: string, bytes: Buffer) {
  const target = localPath(relativePath);
  const base = await canonicalDirectory(root);
  const parent = dirname(target);
  const directory = parent === '.' ? base : await ensureDirectory(base,parent);
  const temporary = join(directory, '.transaction-' + randomUUID() + '.tmp');
  try {
    await writeFile(temporary, bytes, {flag:'wx', mode:0o600});
    await rename(temporary, join(directory, basename(target)));
  } finally {
    await rm(temporary, {force:true});
  }
}

/** Copy only the source bytes authorized by the accepted result's digest and size. */
export async function copyTransactionFile(sourceRoot: string, sourcePath: string, targetRoot: string, targetPath: string, expected: {sizeBytes:number; sha256:string}) {
  const bytes = await readRegular(await canonicalDirectory(sourceRoot), localPath(sourcePath), expected.sizeBytes);
  if (bytes.length !== expected.sizeBytes || hash(bytes) !== expected.sha256) throw new Error('事务归档文件校验失败。');
  await writeTransactionFile(targetRoot, targetPath, bytes);
}
