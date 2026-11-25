import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { Value } from '@sinclair/typebox/value';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';

import { runTask } from '../../agents/document-publisher-v1/src/run-task';
import { performSelfCheck } from '../../agents/document-publisher-v1/src/self-check';
import { toTypeBoxSchema } from '../../apps/control-plane/src/planning/capability-schema';
import { AgentManifestSchema, AgentResultSchema, validateTaskPlan, type AgentEvent, type TaskEnvelope } from '../../packages/agent-protocol/src/index';

const upstreamPath = 'input/articleFiles-from-writer-article.md';
const source = '# 月报\n\n## 进度\n\n已完成 **首批试用**。\n\n- 记录反馈\n- 复核数字';
const tempRoots: string[] = [];
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const reporter = { report: async (_event: AgentEvent) => {} };

async function fixture(body = source) {
  const root = await mkdtemp(join(tmpdir(), 'mg-publisher-'));
  tempRoots.push(root);
  const workspace = join(root, 'node');
  await mkdir(join(workspace, 'input', 'task-inputs'), { recursive: true });
  await writeFile(join(workspace, upstreamPath), body);
  return {
    protocolVersion: 'v1', taskId: 'task-A', taskNodeId: 'node-A', instanceId: 'try-1', attemptNumber: 1,
    leaseToken: 'example-lease-at-least-24-digits', workspacePath: workspace, taskRoot: root, nodeWorkspacePath: workspace,
    input: { articleFiles: [upstreamPath] }, artifactInputs: [{ target: 'articleFiles', path: upstreamPath, sha256: sha(body) }],
    callback: { url: 'http://localhost/events' },
  } satisfies TaskEnvelope;
}

afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(tempRoots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

describe('document.publish.simulate', () => {
  it('formats the bound article, returns its complete text and declares the exact local preview and receipt', async () => {
    const task = await fixture();
    const events: AgentEvent[] = [];
    vi.stubGlobal('fetch', () => { throw new Error('unexpected publication network access'); });
    const result = await runTask(task, { report: async event => { events.push(event); } });

    expect(Value.Check(AgentResultSchema, result)).toBe(true);
    expect(result.status).toBe('succeeded');
    expect(result.output.answer).toContain('复核数字');
    expect(result.output.answer).toContain('SIMULATED');
    expect(result.output.summary).toContain('模拟');
    expect(result.output.deliveryArtifactPaths).toEqual(result.artifacts.map(file => file.path));
    const [previewFile, receiptFile] = result.artifacts;
    expect([basename(previewFile.path), basename(receiptFile.path)]).toEqual(['simulated-publication-preview.html', 'simulated-publication-receipt.json']);
    const preview = await readFile(join(task.workspacePath, previewFile.path), 'utf8');
    const receiptBytes = await readFile(join(task.workspacePath, receiptFile.path), 'utf8');
    expect(result.artifacts).toEqual([
      { path: previewFile.path, sha256: sha(preview) },
      { path: receiptFile.path, sha256: sha(receiptBytes) },
    ]);
    expect(preview).toContain('SIMULATED');
    expect(preview).toMatch(/<h[1-6]>进度<\/h[1-6]>/);
    expect(preview).toContain('<strong>首批试用</strong>');
    expect(preview).toContain('<li>记录反馈</li>');
    expect(JSON.parse(receiptBytes)).toMatchObject({
      mode: 'SIMULATED', published: false, taskId: 'task-A', destination: 'local-preview', title: '月报',
      receiptId: result.output.receiptId, sourceSha256s: [sha(source)], previewSha256: sha(preview),
    });
    expect(events.map(event => event.type)).toEqual(['started', 'progress', 'checkpoint', 'completed']);
    expect(events.map(event => event.sequence)).toEqual([1, 2, 3, 4]);
    expect(events.every(event => event.payload.mode === 'SIMULATED')).toBe(true);
    const schema = toTypeBoxSchema(JSON.parse(await readFile(resolve('agents/document-publisher-v1/schemas/result.schema.json'), 'utf8')));
    expect(Value.Check(schema, result.output)).toBe(true);
  });

  it('renders user HTML, titles, destinations and Markdown images without executable elements or remote loads', async () => {
    const body = '# Check\n\n<img src="https://assets.invalid/photo">\n\n<script>run()</script>\n\n![示意图](https://assets.invalid/tracker)\n\n[跳转](javascript:run)';
    const task = await fixture(body);
    const result = await runTask({ ...task, input: {
      articleFiles: [upstreamPath], title: '<svg onload="run()">', destination: 'QA <iframe src="https://assets.invalid">',
    } }, reporter);
    const preview = await readFile(join(task.workspacePath, result.artifacts[0].path), 'utf8');
    expect(preview).not.toMatch(/<(?:img|svg|iframe|script|object|link|a)\b/i);
    expect(preview).toContain('&lt;script&gt;');
    expect(preview).toContain('示意图');
    expect(preview).toContain("default-src 'none'");
  });

  it('generates repeatable receipts across workspaces and distinct receipts for changed tasks, documents or destinations', async () => {
    const first = await fixture();
    const result = await runTask(first, reporter);
    const attempt = await fixture();
    const retry = { ...attempt, instanceId: 'try-2', taskNodeId: 'node-B', attemptNumber: 2 };
    const repeated = await runTask(retry, reporter);
    expect(repeated.output.receiptId).toBe(result.output.receiptId);
    expect(repeated.artifacts).toEqual(result.artifacts);
    const simultaneous = await Promise.all([runTask(retry, reporter), runTask(retry, reporter)]);
    expect(simultaneous.every(item => item.artifacts[1].sha256 === result.artifacts[1].sha256)).toBe(true);
    const changedTask = await runTask({ ...retry, taskId: 'task-B' }, reporter);
    const changedDestination = await runTask({ ...retry, input: { ...retry.input, destination: '内部简报' } }, reporter);
    const changedContent = await runTask(await fixture(source + '\n勘误'), reporter);
    expect(new Set([result, changedTask, changedDestination, changedContent].map(item => item.output.receiptId)).size).toBe(4);
  });

  it('publishes all distinct bound files in order and checks uploaded bytes against scheduler metadata', async () => {
    const task = await fixture();
    const path = 'input/task-inputs/abc-notes.txt';
    const extra = '第二份材料的正文在这里。';
    await writeFile(join(task.workspacePath, path), extra);
    const envelope: TaskEnvelope = {
      ...task, input: { articleFiles: [upstreamPath, path, upstreamPath] },
      taskInputs: [{ id: 'abc', displayName: '附记.txt', path, sizeBytes: Buffer.byteLength(extra), sha256: sha(extra), sourceType: 'upload', mediaType: 'text/plain' }],
    };
    const result = await runTask(envelope, reporter);
    const answer = String(result.output.answer);
    expect(answer.indexOf('复核数字')).toBeLessThan(answer.indexOf(extra));
    expect(answer.match(/复核数字/g)).toHaveLength(1);
    const receipt = JSON.parse(await readFile(join(task.workspacePath, result.artifacts[1].path), 'utf8'));
    expect(receipt.sourceSha256s).toEqual([sha(source), sha(extra)]);
    await writeFile(join(task.workspacePath, path), '其他文件内容');
    await expect(runTask(envelope, reporter)).rejects.toThrow(/摘要|校验/);
  });

  it('keeps both complete artifact pairs when overlapping executions have different publication inputs', async () => {
    const task = await fixture();
    const results = await Promise.all(['一月简报', '二月简报'].map(destination =>
      runTask({ ...task, input: { ...task.input, destination } }, reporter)));
    for (const result of results) {
      for (const file of result.artifacts) expect(sha(await readFile(join(task.workspacePath, file.path)))).toBe(file.sha256);
    }
  });

  it('rejects literal bodies, missing material, ungranted paths, other binding targets and path traversal', async () => {
    const task = await fixture();
    await writeFile(join(task.workspacePath, 'input', 'unbound.md'), 'private');
    const attempts: TaskEnvelope[] = [
      { ...task, input: { articleFiles: [], draft: source } },
      { ...task, input: { articleFiles: [] } },
      { ...task, input: { articleFiles: [source] } },
      { ...task, input: { articleFiles: [join(task.workspacePath, upstreamPath)] } },
      { ...task, input: { articleFiles: ['C:\\elsewhere\\article.md'] } },
      { ...task, input: { articleFiles: ['input/../article.md'] } },
      { ...task, input: { articleFiles: ['input/unbound.md'] } },
      { ...task, artifactInputs: [{ ...task.artifactInputs[0], target: 'referenceMaterials' }] },
      { ...task, artifactInputs: [] },
      { ...task, artifactInputs: [{ ...task.artifactInputs[0], sha256: sha('different article') }] },
    ];
    for (const envelope of attempts) await expect(runTask(envelope, reporter)).rejects.toThrow();
    expect(await readdir(task.workspacePath)).toEqual(['input']);
  });

  it('rejects an authorized path that traverses a directory symlink even when the content checksum matches', async () => {
    const task = await fixture();
    const outside = join(task.taskRoot, 'other-node');
    await mkdir(outside);
    await writeFile(join(outside, 'article.md'), source);
    await symlink(outside, join(task.workspacePath, 'input', 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
    const path = 'input/alias/article.md';
    const envelope = { ...task, input: { articleFiles: [path] }, artifactInputs: [{ target: 'articleFiles', path, sha256: sha(source) }] };
    await expect(runTask(envelope, reporter)).rejects.toThrow(/链接|普通文件/);
  });

  it.each([
    ['empty', Buffer.from(' \n\t')],
    ['invalid UTF-8', Buffer.from([0xc3, 0x28])],
    ['binary', Buffer.from([0x61, 0])],
    ['over the total limit', Buffer.alloc(256 * 1024 + 1, 0x61)],
  ] as const)('rejects a bound article that is %s without issuing a simulated receipt', async (_issue, bytes) => {
    const task = await fixture();
    await writeFile(join(task.workspacePath, upstreamPath), bytes);
    task.artifactInputs[0].sha256 = sha(bytes);
    await expect(runTask(task, reporter)).rejects.toThrow(/文章/);
    expect(await readdir(task.workspacePath)).toEqual(['input']);
  });

  it('can preserve all input text containing many fence-like lines within the supported byte limit', async () => {
    const article = '~~~~~\n' + '~\n'.repeat(130_000) + '最后一行';
    const result = await runTask(await fixture(article), reporter);
    expect(result.output.answer).toContain('~~~~~~text\n');
    expect(result.output.answer).toContain(article);
  });

  it('allows a reviewed plan to supply the required article solely through an upload binding', async () => {
    const root = resolve('agents/document-publisher-v1');
    const manifest = parse(await readFile(join(root, 'agent.yaml'), 'utf8'));
    expect(Value.Check(AgentManifestSchema, manifest)).toBe(true);
    expect(manifest.capabilities[0]).toMatchObject({ name: 'document.publish.simulate', effect: 'simulate' });
    expect(manifest.resources?.connections ?? []).toEqual([]);
    const inputSchema = toTypeBoxSchema(JSON.parse(await readFile(join(root, 'schemas/input.schema.json'), 'utf8')));
    const resultSchema = toTypeBoxSchema(JSON.parse(await readFile(join(root, 'schemas/result.schema.json'), 'utf8')));
    expect(Value.Check(inputSchema, { articleFiles: [], draft: source })).toBe(false);
    const capability = manifest.capabilities[0].name;
    const catalog = [{ agentId: manifest.agentId, version: manifest.version, capability, inputSchema, resultSchema }];
    expect(() => validateTaskPlan({ version: 'v1', nodes: [
      { id: 'preview', type: 'agent_call', capability, input: { articleFiles: [] }, taskInputBindings: [{ target: 'articleFiles', inputId: 'upload', format: 'task_input_paths' }], workspace: { mode: 'isolated' } },
      { id: 'end', type: 'end', dependsOn: ['preview'] },
    ] }, catalog)).not.toThrow();
    await expect(Promise.resolve(performSelfCheck())).resolves.toEqual({ ok: true });
  });
});
