import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Value } from '@sinclair/typebox/value';
import { describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { runTask as oldWriter } from '../../agents/longform-writer-v1/src/run-task.js';
import { applyCorrections, finishChapter, reviewChapter } from '../../agents/longform-writer-v1.0.1/src/chapter-review.js';
import { article } from '../../agents/longform-writer-v1.0.1/src/editorial.js';
import { runTask, writerResources } from '../../agents/longform-writer-v1.0.1/src/run-task.js';
import { performSelfCheck } from '../../agents/longform-writer-v1.0.1/src/self-check.js';
import { StateSchema, type Source, type State } from '../../agents/longform-writer-v1.0.1/src/types.js';
import { AgentManifestSchema, AgentResultSchema, type AgentResult, type TaskEnvelope } from '../../packages/agent-protocol/src/index.js';
import type { CodexRunInput, CodexRunner } from '../../packages/codex-runtime/src/index.js';

const reporter = { report: async () => {} };
const cap = 'knowledge.retrieve';
const brief = '撰写一篇五章的产品实施手册。';
const outline = { title: '实施手册', chapters: ['适用情形', '实施流程', '结果核对', '使用边界', '交付安排'].map(heading => ({ heading, focus: '说明' + heading + '与原文依据。' })) };
const sources: Source[] = Array.from({ length: 38 }, (_, i) => ({
  id: 'S' + (i + 1), evidence: { source: 'ragflow:d:chunk-' + (i + 1), datasetId: 'docs', documentId: 'd', excerpt: `记录的适用值为 ${i + 1} 项。` },
}));
const citation = (i: number) => ({ sourceId: sources[i].id, quote: sources[i].evidence.excerpt });
const fact = (title: string, indexes: number[]) => ({
  kind: 'fact' as const, text: title + '的适用值为 ' + indexes.map(i => i + 1).join('、') + ' 项。',
  citations: indexes.map(citation),
});
const write = (paragraphs: unknown[], gaps: string[] = []) => ({ action: 'write', reason: '', query: '', datasetIds: [], paragraphs, gaps });
const query = (i: number) => ({ action: 'retrieve', reason: '补查当前章的证据', query: '检索第' + i + '个维度的依据', datasetIds: [], paragraphs: [], gaps: [] });
const failure = { kind: 'fact', text: '已保证达成 99999 项交付。', citations: [citation(0)] };
const realCounts = [5, 4, 8, 5, 12];
const fiveParagraphs = realCounts.map((count, i) => {
  const first = realCounts.slice(0, i).reduce((a, b) => a + b, 0);
  return fact(['采购', '发放', '结果', '归档', '适用范围'][i], Array.from({ length: count }, (_, j) => first + j));
});
const state = (): State => ({ version: 1, scope: 'a'.repeat(64), outline, chapters: [], datasets: [], retrieved: sources, reads: [] });
const checksum = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');

type Turn = (input: CodexRunInput) => unknown;
function scripted(...turns: Array<Turn | object>): CodexRunner {
  let index = 0;
  return { run: vi.fn(async input => {
    if (index >= turns.length) throw new Error('Unexpected model invocation');
    const turn = turns[index++];
    return { lastMessage: JSON.stringify(typeof turn === 'function' ? turn(input) : turn) };
  }) };
}
async function envelope(): Promise<TaskEnvelope> {
  return { protocolVersion: 'v1', taskId: 'task', taskNodeId: 'node', instanceId: 'attempt', attemptNumber: 1, leaseToken: 'local-lease-with-more-than-24-letters',
    workspacePath: await mkdtemp(join(tmpdir(), 'writer-release-')), callback: { url: 'http://localhost/events' },
    input: { brief }, delegation: { capabilities: [cap], remainingCalls: 6 } };
}
function done(result: AgentResult) {
  expect(Value.Check(AgentResultSchema, result)).toBe(true);
  if (result.status !== 'succeeded') throw new Error('Expected article');
  return result;
}

describe('longform-writer 1.0.1', () => {
  it('accepts the complete five-paragraph response including all twelve citations in the final paragraph', async () => {
    const work = state();
    const review = reviewChapter(write(fiveParagraphs), sources, work);
    expect(review.slots.map(s => s.problem)).toEqual(Array(5).fill(undefined));
    const chapter = finishChapter(review, sources, work);
    expect(chapter.gaps).toEqual([]);
    expect(chapter.paragraphs.map(p => p.citations.length)).toEqual(realCounts);
    expect(Value.Check(StateSchema, { ...work, chapters: [chapter] })).toBe(true);
    expect(article({ ...work, outline: { ...outline, chapters: [outline.chapters[0]] }, chapters: [chapter] }, sources).evidence).toHaveLength(34);
  });

  it('retains verified siblings, pinpoints bad citations and numbers, and accepts split corrections only at rejected positions', () => {
    const work = state();
    const tooMany = fact('指标', Array.from({ length: 17 }, (_, i) => i));
    const badQuote = { ...fact('档案', [0]), citations: [{ sourceId: 'S1', quote: '资料里没有这句话。' }] };
    const good = fact('采购', [1]);
    const draft = reviewChapter(write([good, tooMany, failure, badQuote]), sources, work);
    expect(draft.slots[1].problem).toMatch(/17.+16/);
    expect(draft.slots[2].problem).toMatch(/数字/);
    expect(draft.slots[3].problem).toMatch(/第 1 条引文与 S1 的原文不符/);
    const left = fact('指标甲', Array.from({ length: 8 }, (_, i) => i));
    const right = fact('指标乙', Array.from({ length: 9 }, (_, i) => i + 8));
    applyCorrections(draft, { repairs: [
      { paragraphIndex: 1, paragraphs: [failure] }, { paragraphIndex: 2, paragraphs: [left, right] },
      { paragraphIndex: 3, paragraphs: [badQuote] },
    ], gaps: ['请提供正式交付承诺。'] }, sources, work);
    const chapter = finishChapter(draft, sources, work);
    expect(chapter.paragraphs).toEqual([good, left, right]);
    expect(chapter.gaps.join(' ')).toMatch(/第 3 段/);
    expect(chapter.gaps.join(' ')).toMatch(/第 4 段/);
    const output = article({ ...work, chapters: [chapter] }, sources);
    expect(output.output.coverage).toBe('partial');
    expect(output.answer).not.toMatch(/99999|资料里没有这句话/);
    expect(output.evidence).toHaveLength(17);
  });

  it('recovers two saved 1.0.0 chapters, thirty-eight sources and six completed calls, then uses those materials for the last three chapters', async () => {
    let task = await envelope();
    let pending = await oldWriter(task, reporter, scripted(outline, query(1)));
    let offset = 0;
    for (let call = 1; call <= 6; call++) {
      if (pending.status !== 'needs_capability') throw new Error('Expected the old pending request');
      const batch = sources.slice(offset, offset + (call <= 2 ? 7 : 6));
      offset += batch.length;
      const checkpoint = { ...pending.checkpoint, workspaceRelativePath: `checkpoints/call-${call}.checkpoint` };
      await mkdir(join(task.workspacePath, 'checkpoints'), { recursive: true });
      await writeFile(join(task.workspacePath, checkpoint.workspaceRelativePath), await readFile(join(task.workspacePath, pending.checkpoint.workspaceRelativePath)));
      task = { ...task, instanceId: 'attempt-' + call, attemptNumber: call + 1, delegation: { capabilities: [cap], remainingCalls: 6 - call },
        capabilityResume: { capability: cap, requestKey: pending.request.requestKey, checkpoint,
          result: { status: 'succeeded', evidence: batch.map(s => s.evidence), output: {}, artifacts: [], risks: [] } } };
      if (call < 6) pending = await oldWriter(task, reporter, scripted(query(call + 1)));
    }
    const first = fact('开篇', [0]), second = fact('流程', [1]);
    await expect(oldWriter(task, reporter, scripted(write([first]), write([second]), () => { throw new Error('interrupted'); }))).rejects.toThrow();
    // The resumed task can see a refreshed capability catalog, while the sealed receipt is identical.
    task = { ...task, instanceId: 'patched', attemptNumber: task.attemptNumber + 1, delegation: { capabilities: [cap], remainingCalls: 0, catalog: [] } };
    const runner = scripted((input: CodexRunInput) => {
      expect(input.resources).toEqual(writerResources);
      const prompt = JSON.parse(input.prompt.split('\n').at(-1)!);
      expect(prompt.chapter.heading).toBe(outline.chapters[2].heading);
      expect(prompt.previousChapters.map((p: { excerpt: string }) => p.excerpt)).toEqual([first.text, second.text]);
      expect(prompt.reads).toHaveLength(6);
      expect(prompt.sources).toHaveLength(38);
      expect(prompt.options.budget).toBe(0);
      expect(input.prompt).toContain('16 条');
      return write([fiveParagraphs[0], failure, failure, failure, failure]);
    }, (input: CodexRunInput) => {
      expect(input.outputSchemaPath).toMatch(/repair\.json$/);
      expect(input.prompt).toContain('第');
      return write(fiveParagraphs); // A full response, as seen on relays that do not enforce the repair schema.
    }, write([fact('边界', [36])]), write([fact('交付', [37])]));
    const result = done(await runTask(task, reporter, runner));
    expect(runner.run).toHaveBeenCalledTimes(4);
    expect(result.output).toMatchObject({ chapterCount: 5, coverage: 'complete', gaps: [] });
    for (const p of [first, second, ...fiveParagraphs]) expect(result.output.answer).toContain(p.text);
    expect(result.output.answer).not.toContain('99999');
    const bytes = await readFile(join(task.workspacePath, result.artifacts[0].path));
    expect(bytes.toString('utf8')).toBe(result.output.answer);
    expect(checksum(bytes)).toBe(result.artifacts[0].sha256);
    expect(Buffer.byteLength(JSON.stringify({ leaseToken: task.leaseToken, result }))).toBeLessThan(1024 * 1024);
    const differentReceipt = structuredClone(task);
    differentReceipt.capabilityResume!.result.evidence[0].excerpt = '同一查询另一次返回的不同原文。';
    let observedChapter: string | undefined;
    await expect(runTask(differentReceipt, reporter, scripted((input: CodexRunInput) => {
      observedChapter = JSON.parse(input.prompt.split('\n').at(-1)!).chapter.heading;
      throw new Error('stop after observing the authorized branch');
    }))).rejects.toThrow();
    expect(observedChapter).toBe(outline.chapters[0].heading);
  });

  it('delivers concrete manual-review gaps when the repair cannot produce supported text and never marks an empty draft complete', async () => {
    const task = await envelope();
    const result = done(await runTask(task, reporter, scripted({ title: '交付', chapters: [outline.chapters[0]] },
      write([failure]), { repairs: [{ paragraphIndex: 1, paragraphs: [failure] }], gaps: [] })));
    expect(result.output.coverage).toBe('insufficient');
    expect(result.output.gaps).toEqual(expect.arrayContaining([expect.stringContaining('第 1 段')]));
    expect(result.output.answer).not.toContain('99999');
    expect(result.evidence).toEqual([]);
    const work = state();
    expect(article({ ...work, chapters: [{ paragraphs: [fact('首章', [0])], gaps: [] }, { paragraphs: [], gaps: [] }] }, sources).output.coverage).toBe('partial');
  });

  it('keeps the single-chapter 20,000-character and 72 KiB limits even when all individual paragraphs are verifiable', () => {
    const work = state();
    const huge = Array.from({ length: 5 }, (_, i) => ({ ...fact('正文', [i]), text: '字'.repeat(4500) }));
    const checked = finishChapter(reviewChapter(write(huge), sources, work), sources, work);
    expect(checked.paragraphs).toHaveLength(4);
    expect(checked.gaps[0]).toMatch(/容量/);
    const heftySources = sources.map((s, i) => ({ ...s, evidence: { ...s.evidence, excerpt: '核'.repeat(1080) + String(i) } }));
    const items = Array.from({ length: 5 }, (_, section) => ({ kind: 'fact', text: '材料中的核验记录。', citations: heftySources.slice(section * 6, section * 6 + 6).map(s => ({ sourceId: s.id, quote: s.evidence.excerpt })) }));
    const bounded = finishChapter(reviewChapter(write(items), heftySources, work), heftySources, work);
    expect(bounded.paragraphs.length).toBeGreaterThan(0);
    expect(bounded.paragraphs.length).toBeLessThan(5);
    expect(bounded.paragraphs.every(p => p.citations.length === 6)).toBe(true);
    const sample = article({ ...work, chapters: [bounded] }, heftySources);
    expect(Buffer.byteLength(JSON.stringify([sample.output, sample.evidence, sample.risks]))).toBeLessThanOrEqual(72 * 1024);
  });

  it('ships its own manifest, model contracts and skill with the same citation limit used by verification', async () => {
    expect(writerResources.packageRoot).toBe(resolve('agents/longform-writer-v1.0.1'));
    const manifest = parse(await readFile(join(writerResources.packageRoot, 'agent.yaml'), 'utf8'));
    expect(Value.Check(AgentManifestSchema, manifest)).toBe(true);
    expect(manifest).toMatchObject({ agentId: 'longform-writer', version: '1.0.1', resources: { skills: ['editorial'] } });
    const model = JSON.parse(await readFile(join(writerResources.packageRoot, 'schemas/chapter.json'), 'utf8'));
    expect(model.properties.paragraphs.items.properties.citations.maxItems).toBe(16);
    const repairs = JSON.parse(await readFile(join(writerResources.packageRoot, 'schemas/repair.json'), 'utf8'));
    expect(repairs.properties.repairs.items.properties.paragraphs.items).toEqual(model.properties.paragraphs.items);
    expect(await performSelfCheck(process.execPath)).toEqual({ ok: true });
  });
});
