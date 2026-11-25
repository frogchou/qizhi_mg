import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rename, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { InteractionCheckpoint } from '../../../packages/agent-protocol/src/index.js';
import { StateSchema, validate, type State } from './types.js';

export function digest(value: string | Buffer): string { return createHash('sha256').update(value).digest('hex'); }
export function portablePath(root: string, path: string): string { return relative(root, path).split(sep).join('/'); }

/** Each branch belongs to one node, set of bound bytes, delegation budget and child reply. */
export async function progressDirectory(root: string, key: string): Promise<string> {
  const directory = join(root, 'writer-progress-' + key);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (await realpath(directory) !== directory) throw new Error('写作进度目录超出节点授权。');
  return directory;
}

export async function readCheckpoint(root: string, checkpoint: InteractionCheckpoint, scope: string): Promise<State> {
  const path = checkpoint.workspaceRelativePath;
  if (!path || checkpoint.schemaVersion !== 1 || isAbsolute(path) || win32.isAbsolute(path) || /^[A-Za-z]:/.test(path) || path.split(/[\\/]/).includes('..')) {
    throw new Error('写作检查点路径必须在本节点内。');
  }
  const absolute = resolve(root, path);
  if (!relative(root, absolute) || await realpath(absolute) !== absolute) throw new Error('写作检查点路径未通过校验。');
  const file = await lstat(absolute);
  if (!file.isFile() || file.size > 8 * 1024 * 1024) throw new Error('写作检查点文件无效。');
  const bytes = await readFile(absolute);
  if (digest(bytes) !== checkpoint.sha256) throw new Error('写作检查点内容摘要校验失败。');
  const state = validate(StateSchema, JSON.parse(bytes.toString('utf8')), '写作检查点');
  if (state.scope !== scope || state.chapters.length > state.outline.chapters.length) throw new Error('写作检查点与当前节点或输入资料不匹配。');
  return state;
}

export async function saveProgress(root: string, directory: string, state: State): Promise<InteractionCheckpoint> {
  const bytes = JSON.stringify(state);
  const sha256 = digest(bytes);
  const pending = state.reads.at(-1);
  const waiting = pending?.status === 'waiting';
  // A process may die during a write. Only complete, content-addressed snapshots are discoverable.
  const rank = String(state.chapters.length * 2 + Number(waiting)).padStart(3, '0');
  const path = join(directory, rank + '-' + sha256 + '.json');
  const temp = join(directory, randomUUID() + '.tmp');
  await writeFile(temp, bytes, { flag: 'wx', mode: 0o600 });
  await rename(temp, path);
  return { schemaVersion: 1, resumeKey: waiting ? pending.request.requestKey : 'chapter-' + rank, workspaceRelativePath: portablePath(root, path), sha256 };
}

export async function lastProgress(root: string, directory: string, scope: string): Promise<State | undefined> {
  const files = (await readdir(directory)).filter((file) => /^\d{3}-[a-f0-9]{64}\.json$/.test(file)).sort();
  const last = files.at(-1);
  if (!last) return undefined;
  const sha256 = last.slice(4, -5);
  return readCheckpoint(root, { schemaVersion: 1, resumeKey: 'local-recovery', workspaceRelativePath: portablePath(root, join(directory, last)), sha256 }, scope);
}

/** A changed grant or reordered JSON can produce a new directory key for the same sealed receipt. */
export async function compatibleProgress(root: string, transferred: State): Promise<State | undefined> {
  let best: State | undefined;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^writer-progress-[a-f0-9]{64}$/.test(entry.name)) continue;
    let candidate: State | undefined;
    try { candidate = await lastProgress(root, join(root, entry.name), transferred.scope); }
    catch { continue; } // Another receipt's file is never required to resume this one.
    if (!candidate || candidate.chapters.length <= (best ?? transferred).chapters.length) continue;
    if (isDeepStrictEqual(candidate.outline, transferred.outline)
      && isDeepStrictEqual(candidate.reads, transferred.reads)
      && isDeepStrictEqual(candidate.retrieved, transferred.retrieved)
      && isDeepStrictEqual(candidate.datasets, transferred.datasets)
      && isDeepStrictEqual(candidate.chapters.slice(0, transferred.chapters.length), transferred.chapters)) best = candidate;
  }
  return best;
}
