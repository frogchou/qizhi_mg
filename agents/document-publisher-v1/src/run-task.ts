import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, realpath, rename, rm } from 'node:fs/promises';
import { join, relative } from 'node:path';
import type { AgentTerminalResult, TaskEnvelope } from '../../../packages/agent-protocol/src/index.js';
import { createEvent, type AgentReporter } from '../../../packages/agent-runtime/src/index.js';
import { readArticles, resolveWorkspace, sha256 } from './articles.js';
import { renderPreview } from './preview.js';

const previewName = 'simulated-publication-preview.html';
const receiptName = 'simulated-publication-receipt.json';
const mode = 'SIMULATED';

export async function runTask(envelope: TaskEnvelope, reporter: AgentReporter): Promise<AgentTerminalResult> {
  await reporter.report(createEvent(envelope, 1, 'started', { capability: 'document.publish.simulate', mode }));
  if (Object.keys(envelope.input).some(key => !['articleFiles', 'title', 'destination'].includes(key))) {
    throw new Error('模拟发布只接受绑定文件 articleFiles 和可选的 title、destination。');
  }
  const suppliedTitle = singleLine(envelope.input.title, 'title', 200);
  const destination = singleLine(envelope.input.destination, 'destination', 160) ?? 'local-preview';
  const root = await resolveWorkspace(envelope);
  await reporter.report(createEvent(envelope, 2, 'progress', { stage: 'validating_bound_articles', mode }));
  const articles = await readArticles(root, envelope);
  const documents = articles.map(article => article.text);
  const firstHeading = documents[0].match(/^ {0,3}#[ \t]+([^\n]+)$/m)?.[1].trim();
  const title = suppliedTitle ?? (firstHeading || '文章');
  const sourceSha256s = articles.map(article => article.sha256);
  const documentSha256 = sha256(JSON.stringify([title, sourceSha256s]));
  // Receipt identity uses publication inputs only. Retries get fresh leases and keep identical artifacts.
  const receiptId = 'sim-' + sha256(JSON.stringify(['document.publish.simulate/v1', envelope.taskId, documentSha256, destination]));
  const previewPath = receiptId + '/' + previewName;
  const receiptPath = receiptId + '/' + receiptName;
  const preview = renderPreview(title, destination, receiptId, documents);
  const previewSha256 = sha256(preview);
  const receipt = {
    mode, published: false, receiptId, taskId: envelope.taskId, destination, title,
    documentSha256, sourceSha256s, previewPath, previewSha256,
  };
  const receiptText = JSON.stringify(receipt, null, 2) + '\n';
  // A superseded attempt with different publication inputs cannot overwrite this pair.
  const directory = join(root, receiptId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await lstat(directory)).isDirectory() || relative(directory, await realpath(directory))) throw new Error('模拟发布回执目录不能经过链接。');
  await writeArtifact(directory, previewName, preview);
  await writeArtifact(directory, receiptName, receiptText);
  await reporter.report(createEvent(envelope, 3, 'checkpoint', { stage: 'preview_and_receipt_ready', receiptId, mode }));
  const summary = `已生成 ${articles.length} 份文章材料的本地排版预览和模拟发布回执（SIMULATED）。`;
  const appendix = ['标题　' + title, '模拟目的地　' + destination, ...documents].join('\n\n');
  // A longer literal fence keeps user-supplied HTML, links and code inert in Markdown-only consumers.
  let fenceLength = 3;
  for (const [tildes] of appendix.matchAll(/~{3,}/g)) fenceLength = Math.max(fenceLength, tildes.length + 1);
  const fence = '~'.repeat(fenceLength);
  const answer = [
    '# 模拟发布（SIMULATED）', summary, '模拟回执号　' + receiptId,
    '## 文章正文', fence + 'text\n' + appendix + '\n' + fence,
  ].join('\n\n');
  const result: AgentTerminalResult = {
    protocolVersion: 'v1', taskId: envelope.taskId, taskNodeId: envelope.taskNodeId, instanceId: envelope.instanceId,
    status: 'succeeded', output: {
      answer, summary, mode, published: false, receiptId, documentSha256, destination,
      deliveryArtifactPaths: [previewPath, receiptPath],
    },
    evidence: [], risks: [], artifacts: [{ path: previewPath, sha256: previewSha256 }, { path: receiptPath, sha256: sha256(receiptText) }],
  };
  await reporter.report(createEvent(envelope, 4, 'completed', { status: result.status, receiptId, mode }));
  return result;
}

function singleLine(value: unknown, field: string, limit: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim() || value.length > limit || /[\x00-\x1f\x7f\u2028\u2029]/.test(value)) {
    throw new Error(`模拟发布的 ${field} 必须是最多 ${limit} 个字符的单行文本。`);
  }
  return value.trim();
}

async function writeArtifact(root: string, name: string, content: string): Promise<void> {
  // Both destination names are package constants. Rename replaces a prior entry without following its links.
  const temp = join(root, '.simulation-' + randomUUID() + '.tmp');
  const file = await open(temp, 'wx', 0o600);
  try {
    try { await file.writeFile(content, 'utf8'); }
    finally { await file.close(); }
    await rename(temp, join(root, name));
  } finally { await rm(temp, { force: true }); }
}
