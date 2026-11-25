import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { Value } from '@sinclair/typebox/value';
import { describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { AgentManifestSchema, AgentResultSchema, type AgentResult, type TaskEnvelope } from '../../packages/agent-protocol/src/index.js';
import type { CodexRunner } from '../../packages/codex-runtime/src/index.js';
import { toTypeBoxSchema } from '../../apps/control-plane/src/planning/capability-schema.js';
import { runTask } from '../../agents/longform-writer-v1/src/run-task.js';

const packageRoot = resolve('agents/longform-writer-v1');
const retrieve = 'knowledge.retrieve';
const catalog = 'knowledge.datasets.list';
const fullGrant = {
  capabilities: [catalog, retrieve], remainingCalls: 5,
  catalog: [{ capability: retrieve, inputSchema: { type: 'object', properties: { query: { type: 'string' }, datasetIds: { type: 'array' } } } }],
};
const outline = { title: '服务手册', chapters: [
  { heading: '适用场景', focus: '说明谁在什么时候使用。' },
  { heading: '保留期限', focus: '给出当前版本的保留条款。' },
] };
const localText = '值班同事使用交接单登记未处理的问题。';
const oldText = '2024 年版规定保留 7 天。现行条款见青桐附录。';
const newText = '青桐附录 2025 年修订稿规定保留 30 天，尚未注明生效日期。';
const ref = (sourceId: string, quote: string) => ({ sourceId, quote });
const paragraph = (kind: string, text: string, citations: unknown[] = []) => ({ kind, text, citations });
const write = (paragraphs: unknown[], gaps: string[] = []) => ({ action: 'write', reason: '', query: '', datasetIds: [], paragraphs, gaps });
const ask = (action: string, reason: string, query = '', datasetIds: string[] = []) => ({ action, reason, query, datasetIds, paragraphs: [], gaps: [] });
const supportedChapter = write([paragraph('fact', '值班同事用交接单登记遗留问题。', [ref('S1', localText)])]);
const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');

async function fixture(withMaterial = false): Promise<TaskEnvelope> {
  const workspacePath = await mkdtemp(join(tmpdir(), 'writer-test-'));
  const file = 'input/task-inputs/handovers.md';
  if (withMaterial) {
    await mkdir(dirname(join(workspacePath, file)), { recursive: true });
    await writeFile(join(workspacePath, file), localText);
  }
  return {
    protocolVersion: 'v1', taskId: 'writing-task', taskNodeId: 'writing-node', instanceId: 'instance-1', attemptNumber: 1,
    leaseToken: 'a-frozen-task-lease-with-32-characters', callback: { url: 'http://127.0.0.1/events' },
    workspacePath, input: { brief: '为值班人员撰写服务手册。', ...(withMaterial ? { referenceMaterials: [file] } : {}) },
    taskInputs: withMaterial ? [{ id: 'private-input-A', displayName: '交接制度.md', sourceType: 'uploaded_file', mediaType: 'text/markdown', path: file, sizeBytes: Buffer.byteLength(localText), sha256: hash(localText) }] : [],
  };
}
type Callback = (prompt: string) => unknown;
function scripted(...turns: Array<unknown | Callback>): CodexRunner {
  let index = 0;
  return { run: vi.fn(async (input) => {
    expect(input.researchMode).toBe('synthesis');
    expect(input.resources).toEqual({ packageRoot, skills: ['editorial'] });
    await input.onStatus?.({ state: 'running', elapsedMs: 40, outputReceived: true });
    expect(index, 'unexpected extra Codex call').toBeLessThan(turns.length);
    const value = turns[index++];
    return { lastMessage: JSON.stringify(typeof value === 'function' ? value(input.prompt) : value) };
  }) };
}

type Returned = NonNullable<TaskEnvelope['capabilityResume']>['result'];
type Waiting = Extract<AgentResult, { status: 'needs_capability' }>;
const reply = (values: Partial<Returned> = {}): Returned => ({ status: 'succeeded', output: {}, evidence: [], risks: [], artifacts: [], ...values });
function waiting(result: AgentResult): Waiting {
  expect(Value.Check(AgentResultSchema, result)).toBe(true);
  if (result.status !== 'needs_capability') throw new Error('expected a capability request');
  return result;
}
function finished(result: AgentResult) {
  expect(Value.Check(AgentResultSchema, result)).toBe(true);
  if (result.status !== 'succeeded') throw new Error('expected an article');
  return result;
}
function resume(task: TaskEnvelope, pending: Waiting, result: Returned): TaskEnvelope {
  return {
    ...task, attemptNumber: task.attemptNumber + 1, instanceId: 'instance-' + (task.attemptNumber + 1),
    delegation: task.delegation && { ...task.delegation, remainingCalls: Math.max(0, task.delegation.remainingCalls - 1) },
    capabilityResume: { requestKey: pending.request.requestKey, capability: pending.request.capability, checkpoint: pending.checkpoint, result },
  };
}

describe('evidence-grounded long-form writer', () => {
  it('resumes in another workspace, follows a lead from a prior retrieval, and preserves the chapter already written', async () => {
    const reporter = { report: vi.fn(async () => {}) };
    let task = { ...await fixture(true), delegation: fullGrant } as TaskEnvelope;
    const first = waiting(await runTask(task, reporter, scripted(outline, supportedChapter, ask('catalog', '查明哪个资料集收录保留条款'))));
    expect(first.request).toMatchObject({ capability: catalog, input: {} });

    const fresh = await fixture(true);
    await mkdir(join(fresh.workspacePath, 'checkpoints'));
    await writeFile(join(fresh.workspacePath, 'checkpoints/sealed.json'), await readFile(join(task.workspacePath, first.checkpoint.workspaceRelativePath)));
    first.checkpoint.workspaceRelativePath = 'checkpoints/sealed.json';
    task = resume({ ...task, workspacePath: fresh.workspacePath }, first, reply({ output: { datasets: [{ id: 'library-A', name: '值班规范' }] } }));
    const q1 = waiting(await runTask(task, reporter, scripted((prompt: string) => {
      expect(prompt).toContain('值班规范');
      expect(prompt).toContain('值班同事用交接单登记遗留问题。');
      return ask('retrieve', '查阅正式规范的留存要求', '保留期限 正式规范', ['library-A']);
    })));
    expect(q1.request.input).toEqual({ query: '保留期限 正式规范', datasetIds: ['library-A'] });
    task = resume(task, q1, reply({ evidence: [{ source: 'ragflow:document-X:chunk-01', datasetId: 'library-A', documentId: 'document-X', title: '旧版', excerpt: oldText }] }));
    const q2 = waiting(await runTask(task, reporter, scripted((prompt: string) => {
      expect(prompt).toContain(oldText);
      return ask('retrieve', '核对旧版提到的附录', '青桐附录 生效时间 当前版', ['library-A']);
    })));
    expect(q2.request.input.query).toContain('青桐附录');
    task = resume(task, q2, reply({ evidence: [{ source: 'ragflow:document-Y:chunk-09', datasetId: 'library-A', documentId: 'document-Y', title: '修订稿', excerpt: newText }] }));
    const final = finished(await runTask(task, reporter, scripted(write([
      paragraph('conflict', '2024 年版写明 7 天，2025 年修订稿给出 30 天，但生效日待确认。', [ref('S2', oldText), ref('S3', newText)]),
    ], ['请制度负责人提供已签发版本与生效日期。']))));
    expect(final.output).toMatchObject({ coverage: 'partial', chapterCount: 2, gaps: ['请制度负责人提供已签发版本与生效日期。'] });
    expect(final.output.answer).toContain('值班同事用交接单登记遗留问题。');
    expect(final.output.answer).toContain('30 天');
    for (const id of ['private-input-A', 'document-X', 'document-Y', 'library-A']) expect(final.output.answer).toContain(id);
    expect(final.evidence.map((e) => e.excerpt)).toEqual([localText, oldText, newText]);
    const file = final.artifacts[0];
    expect(basename(file.path)).toBe('article.md');
    const bytes = await readFile(join(task.workspacePath, file.path));
    expect(bytes.toString()).toBe(final.output.answer);
    expect(hash(bytes)).toBe(file.sha256);
    expect(reporter.report).toHaveBeenCalledWith(expect.objectContaining({ type: 'heartbeat' }));
    expect(reporter.report).toHaveBeenCalledWith(expect.objectContaining({ type: 'checkpoint' }));
    const outputSchema = toTypeBoxSchema(JSON.parse(await readFile(join(packageRoot, 'schemas/result.schema.json'), 'utf8')));
    expect(Value.Check(outputSchema, final.output)).toBe(true);
  });

  it('restores the last completed chapter after an interrupted Codex call', async () => {
    const task = await fixture(true);
    const reporter = { report: vi.fn() };
    await expect(runTask(task, reporter, scripted(outline, supportedChapter, () => { throw new Error('interrupted'); }))).rejects.toThrow();
    const resumeRunner = scripted((prompt: string) => {
      expect(prompt).toContain('值班同事用交接单登记遗留问题。');
      return write([], ['请提供保留条款原文。']);
    });
    const final = finished(await runTask({ ...task, attemptNumber: 2, instanceId: 'retry-2' }, reporter, resumeRunner));
    expect(final.output.answer).toContain('请提供保留条款原文。');
    expect(resumeRunner.run).toHaveBeenCalledTimes(1);
  });

  it('handles absent authorization, an empty hit list and denial without inventing facts', async () => {
    const short = { ...outline, chapters: [outline.chapters[1]] };
    for (const status of ['absent', 'empty', 'denied'] as const) {
      let task = await fixture();
      const reporter = { report: vi.fn() };
      const missing = write([], ['请提供制度名称、已批准的留存期限及其生效日期。']);
      let final: AgentResult;
      if (status === 'absent') {
        final = await runTask(task, reporter, scripted(short, missing));
      } else {
        task = { ...task, delegation: { capabilities: [retrieve], remainingCalls: 1 } };
        const request = waiting(await runTask(task, reporter, scripted(short, ask('retrieve', '查找留存依据', '留存制度'))));
        task = resume(task, request, reply({ status: status === 'denied' ? 'denied' : 'succeeded', risks: status === 'empty' ? ['no_evidence'] : [] }));
        final = await runTask(task, reporter, scripted(missing));
      }
      const result = finished(final);
      expect(result.output.coverage).toBe('insufficient');
      expect(result.evidence).toEqual([]);
      expect(result.output.answer).toContain('已批准的留存期限');
      expect(result.risks.length).toBeGreaterThan(0);
    }
  });

  it('repairs a selector against a legacy retrieval contract and stops repeated equivalent searches', async () => {
    const short = { ...outline, chapters: [outline.chapters[1]] };
    const reporter = { report: vi.fn() };
    let task: TaskEnvelope = { ...await fixture(), delegation: {
      ...fullGrant, catalog: [{ capability: retrieve, inputSchema: { type: 'object', properties: { query: { type: 'string' } } } }],
    } };
    const list = waiting(await runTask(task, reporter, scripted(short, ask('catalog', '先查看可用资料'))));
    task = resume(task, list, reply({ output: { datasets: [{ id: 'dataset-A', name: '值班制度' }] } }));
    const search = waiting(await runTask(task, reporter, scripted(
      ask('retrieve', '查找留存条款', 'Keep policy', ['dataset-A']),
      (prompt: string) => { expect(prompt).toContain('当前检索合同不支持'); return ask('retrieve', '查找留存条款', 'Keep policy'); },
    )));
    expect(search.request.input).toEqual({ query: 'Keep policy' });
    task = resume(task, search, reply());
    const done = finished(await runTask(task, reporter, scripted(
      ask('retrieve', '再次查找', 'KEEP   policy！'),
      (prompt: string) => {
        expect(prompt).toContain('已在相同范围查过');
        return write([], ['请提供有效的留存制度原文。']);
      },
    )));
    expect(done.output.coverage).toBe('insufficient');
    expect(done.output.answer).toContain('有效的留存制度原文');
  });

  it('drops unverified quotes or metrics after a repair and preserves the information gap', async () => {
    const task = await fixture(true);
    const short = { ...outline, chapters: [outline.chapters[1]] };
    const codex = scripted(short,
      write([paragraph('fact', '声称有 85 个客户。', [ref('S15', '虚构客户名单')])]),
      write([paragraph('fact', '声称有 85 个客户。', [ref('S1', localText)])]),
    );
    const final = finished(await runTask(task, { report: vi.fn() }, codex));
    expect(codex.run).toHaveBeenCalledTimes(3);
    expect(final.output.coverage).toBe('insufficient');
    expect(final.output.answer).not.toContain('85');
    expect(final.output.answer).not.toContain('虚构客户名单');
    expect(final.evidence).toEqual([]);
    expect(final.output.answer).toContain('保留条款');
  });

  it('reuses the same pending request after an interrupted callback and treats a failed child as a gap', async () => {
    const task: TaskEnvelope = { ...await fixture(), delegation: { capabilities: [retrieve], remainingCalls: 1 } };
    const short = { ...outline, chapters: [outline.chapters[0]] };
    const reporter = { report: vi.fn() };
    const first = waiting(await runTask(task, reporter, scripted(short, ask('retrieve', '查询交接制度', '值班交接适用范围'))));
    const replay = waiting(await runTask({ ...task, attemptNumber: 2, instanceId: 'retry' }, reporter, scripted()));
    expect(replay.request).toEqual(first.request);
    expect(replay.checkpoint.sha256).toBe(first.checkpoint.sha256);
    const final = finished(await runTask(resume(task, replay, reply({ status: 'failed' })), reporter, scripted((prompt: string) => {
      expect(prompt).toContain('资料服务未完成');
      return write([], ['仍需值班制度原文。']);
    })));
    expect(final.output.coverage).toBe('insufficient');
  });

  it('repairs malformed output once and fails visibly when the model never returns a document structure', async () => {
    const task = await fixture(true);
    const bad: CodexRunner = { run: vi.fn(async () => ({ lastMessage: '已完成' })) };
    await expect(runTask(task, { report: vi.fn() }, bad)).rejects.toThrow(/写作结构/);
    expect(bad.run).toHaveBeenCalledTimes(2);
  });

  it('rejects altered and mismatched checkpoints before sending evidence to Codex', async () => {
    let task = { ...await fixture(), delegation: fullGrant } as TaskEnvelope;
    const reporter = { report: vi.fn() };
    const request = waiting(await runTask(task, reporter, scripted(outline, ask('catalog', '查看可用目录'))));
    task = resume(task, request, reply({ output: { datasets: [] } }));
    const codex = scripted();
    const badKey = { ...task, capabilityResume: { ...task.capabilityResume!, requestKey: 'wrong' } };
    await expect(runTask(badKey, reporter, codex)).rejects.toThrow(/请求|request/i);
    await writeFile(join(task.workspacePath, request.checkpoint.workspaceRelativePath), '{}');
    await expect(runTask(task, reporter, codex)).rejects.toThrow(/校验|checksum|digest/i);
    expect(codex.run).not.toHaveBeenCalled();
  });

  it('validates byte integrity of bound artifacts and declares the actual reviewed resources', async () => {
    const task = await fixture();
    const path = 'input/prior.md';
    await mkdir(join(task.workspacePath, 'input'));
    await writeFile(join(task.workspacePath, path), localText);
    task.input.referenceMaterials = [path];
    const codex = scripted();
    await expect(runTask(task, { report: vi.fn() }, codex)).rejects.toThrow(/授权|绑定/);
    task.artifactInputs = [{ target: 'referenceMaterials', path, sha256: hash('different') }];
    await expect(runTask(task, { report: vi.fn() }, codex)).rejects.toThrow(/校验/);
    expect(codex.run).not.toHaveBeenCalled();
    const manifest = parse(await readFile(join(packageRoot, 'agent.yaml'), 'utf8'));
    expect(Value.Check(AgentManifestSchema, manifest)).toBe(true);
    expect(manifest.resources).toEqual({ skills: ['editorial'], preferredCapabilities: [catalog, retrieve] });
  });
});
