import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { basename, join, relative, resolve, sep, isAbsolute } from 'node:path';
import type { TaskEnvelope } from '../../../packages/agent-protocol/src/index.js';

export const sha256 = (content: string | Buffer) => createHash('sha256').update(content).digest('hex');
const maxArticleBytes = 256 * 1024;
export type Article = { text: string; sha256: string };

export async function resolveWorkspace(envelope: TaskEnvelope): Promise<string> {
  const workspace = resolve(envelope.workspacePath);
  const taskRoot = resolve(envelope.taskRoot ?? workspace);
  const inside = relative(taskRoot, workspace);
  if (inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside)) throw new Error('模拟发布工作目录超出工单范围。');
  const root = await realpath(workspace);
  if ((await lstat(workspace)).isSymbolicLink() || relative(join(await realpath(taskRoot), inside), root)) {
    throw new Error('模拟发布工作目录不能经过符号链接。');
  }
  return root;
}

function inputPath(value: unknown): string {
  if (typeof value !== 'string' || value.length > 2000 || /[:\x00-\x1f\x7f]/.test(value)) throw new Error('模拟发布需要绑定的 input/ 文件路径。');
  const parts = value.split(/[\\/]/);
  if (parts[0] !== 'input' || parts.length < 2 || parts.some(part => !part || part === '.' || part === '..')) {
    throw new Error('模拟发布只接受本节点 input/ 中的相对文件路径。');
  }
  return parts.join('/');
}

export async function readArticles(root: string, envelope: TaskEnvelope): Promise<Article[]> {
  const files = envelope.input.articleFiles;
  if (!Array.isArray(files) || !files.length) throw new Error('模拟发布至少需要一份绑定到 articleFiles 的文章。');
  // A retry may re-materialize the same binding. Preserve the order of the distinct documents.
  const paths = [...new Set(files.map(inputPath))];
  if (paths.length > 30) throw new Error('模拟发布每次最多支持 30 份文章文件。');
  const articles: Article[] = [];
  let remaining = maxArticleBytes;
  for (const path of paths) {
    const upload = envelope.taskInputs?.find(grant => grant.path.replaceAll('\\', '/') === path);
    const artifact = envelope.artifactInputs?.find(grant => grant.target === 'articleFiles' && grant.path.replaceAll('\\', '/') === path);
    if (!upload && !artifact) throw new Error('文章文件缺少本节点的调度授权。');
    const name = upload?.displayName ?? basename(path);
    const mediaType = upload?.mediaType.split(';')[0].toLowerCase();
    if (!/\.(?:md|markdown|txt|text)$/i.test(name) && mediaType !== 'text/plain' && mediaType !== 'text/markdown') {
      throw new Error('模拟发布支持 UTF-8 Markdown 和纯文本文章。');
    }
    const bytes = await readRegularInput(join(root, path), remaining);
    remaining -= bytes.length;
    const digest = sha256(bytes);
    if ((upload && (upload.sizeBytes !== bytes.length || upload.sha256 !== digest)) || (artifact && artifact.sha256 !== digest)) {
      throw new Error('模拟发布的文章大小或 SHA-256 摘要与调度授权不一致。');
    }
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { throw new Error('模拟发布的文章不是有效 UTF-8 文本。'); }
    if (!text.trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) throw new Error('模拟发布的文章为空或含二进制控制字符。');
    articles.push({ text: text.replace(/\r\n?/g, '\n'), sha256: digest });
  }
  return articles;
}

async function readRegularInput(path: string, remaining: number): Promise<Buffer> {
  const metadata = await lstat(path).catch(() => undefined);
  if (!metadata?.isFile() || metadata.nlink !== 1 || relative(path, await realpath(path))) {
    throw new Error('模拟发布需要已材料化的普通文件，文件或父目录不能经过链接。');
  }
  if (metadata.size > remaining) throw new Error('文章正文超过模拟发布的 256 KiB 总量限制。');
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const actual = await handle.stat();
    if (!actual.isFile() || actual.dev !== metadata.dev || actual.ino !== metadata.ino || actual.size !== metadata.size || relative(path, await realpath(path))) {
      throw new Error('模拟发布读取期间文件已变更，请重新绑定文件。');
    }
    // Read the verified size only, even if another process grows the file after stat.
    const bytes = Buffer.alloc(actual.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!read.bytesRead) throw new Error('模拟发布读取期间文件已变更。');
      offset += read.bytesRead;
    }
    if ((await handle.stat()).size !== bytes.length) throw new Error('模拟发布读取期间文件大小已变更。');
    return bytes;
  } finally { await handle.close(); }
}
