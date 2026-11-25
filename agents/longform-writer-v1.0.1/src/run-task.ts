import { mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { AgentEvent, AgentResult, TaskEnvelope } from '../../../packages/agent-protocol/src/index.js';
import { createEvent, type AgentReporter } from '../../../packages/agent-runtime/src/index.js';
import type { CodexRunner, CodexRuntimeStatus } from '../../../packages/codex-runtime/src/index.js';
import { compatibleProgress, digest, lastProgress, portablePath, progressDirectory, readCheckpoint, saveProgress } from './checkpoints.js';
import { applyCorrections, finishChapter, repairPrompt, reviewChapter, unresolvedChapter, type ChapterReview } from './chapter-review.js';
import { article, chapterPrompt, cleanOutline, outlinePrompt } from './editorial.js';
import { applyReply, boundSources, makeRequest } from './sources.js';
import { DecisionSchema, OutlineSchema, validate, type Chapter, type ReadRequest, type Source, type State } from './types.js';

export const writerResources = { packageRoot: resolve(__dirname, '..'), skills: ['editorial'] };
type Next = { chapter: Chapter } | { request: ReadRequest };
class RuntimeUnavailable extends Error {}

export async function runTask(envelope: TaskEnvelope, reporter: AgentReporter, codex: CodexRunner): Promise<AgentResult> {
  const brief = envelope.input.brief;
  if (typeof brief !== 'string' || !brief.trim() || brief.length > 20000 ||
      Object.keys(envelope.input).some((key) => !['brief', 'referenceMaterials'].includes(key))) {
    throw new Error('请提供有效的写作委托 brief，最长 20000 字符。');
  }
  let sequence = 1;
  const publish = (type: AgentEvent['type'], detail: Record<string, unknown>) => reporter.report(createEvent(envelope, sequence++, type, detail));
  const identity = { protocolVersion: 'v1' as const, taskId: envelope.taskId, taskNodeId: envelope.taskNodeId, instanceId: envelope.instanceId };
  await publish('started', { capability: 'document.longform.write', runtime: 'codex' });
  const root = await realpath(envelope.workspacePath);
  const bound = await boundSources(envelope);
  const scope = digest(JSON.stringify([1, envelope.taskId, envelope.taskNodeId, brief,
    bound.map((s) => [s.evidence.source, s.evidence.title, digest(s.evidence.excerpt)]),
  ]));
  const resumed = envelope.capabilityResume;
  let transferred: State | undefined;
  if (resumed) {
    transferred = await readCheckpoint(root, resumed.checkpoint, scope);
    applyReply(transferred, resumed, bound.length);
    await publish('progress', { stage: '资料请求已返回', capability: resumed.capability, status: resumed.result.status, completedChapters: transferred.chapters.length });
  }
  const phaseKey = digest(JSON.stringify([scope, resumed?.checkpoint.sha256, resumed?.result, envelope.delegation]));
  const directory = await progressDirectory(root, phaseKey);
  const runDirectory = await mkdtemp(join(root, 'writer-run-'));
  const saved = await lastProgress(root, directory, scope) ?? (transferred && await compatibleProgress(root, transferred));
  let invocation = 0;

  async function invoke(name: 'outline' | 'chapter' | 'repair', prompt: string): Promise<unknown> {
      let lastOutputAt = 0;
      const request = {
        workspacePath: join(runDirectory, 'codex-' + ++invocation), outputSchemaPath: join(writerResources.packageRoot, 'schemas', name + '.json'),
        researchMode: 'synthesis' as const, resources: writerResources,
        prompt,
        onOutput: async () => {
          // Model output may contain private source text. Publish bounded status only.
          if (Date.now() - lastOutputAt < 10000) return;
          lastOutputAt = Date.now();
          await publish('output', { stream: 'stdout', text: name === 'outline' ? '正在组织文章大纲。' : '正在写作并核对本章引文。' });
        },
        onStatus: (status: CodexRuntimeStatus) => publish('heartbeat', { runtime: 'codex', stage: name, ...status }),
      };
      let raw: string;
      try { raw = (await codex.run(request)).lastMessage; }
      catch { throw new RuntimeUnavailable('Codex 未能完成本次写作，已保存的章节可在下次尝试中恢复。'); }
      if (Buffer.byteLength(raw) > 1024 * 1024) throw new Error('单次写作回复超过 1 MiB，需要缩短本章与引文。');
      try { return JSON.parse(raw); }
      catch { throw new Error('写作回复不是可解析的 JSON。'); }
  }

  async function plan() {
    const prompt = outlinePrompt(brief as string, bound);
    let issue = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return cleanOutline(validate(OutlineSchema, await invoke('outline', issue + '\n' + prompt), '文章大纲'));
      } catch (error) {
        if (error instanceof RuntimeUnavailable) throw error;
        issue = (error as Error).message;
        if (!attempt) await publish('progress', { stage: '重新核对文章大纲', part: 'outline', issue });
      }
    }
    throw new Error('两次回复均未形成有效大纲。' + issue);
  }

  async function nextChapter(work: State, sources: Source[], prompt: string): Promise<Next> {
    let draft: ChapterReview | undefined;
    let issue = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        if (draft) {
          applyCorrections(draft, await invoke('repair', repairPrompt(draft, prompt)), sources, work);
          return { chapter: finishChapter(draft, sources, work) };
        }
        const raw = await invoke('chapter', issue ? '请修正上一版。' + issue + '\n' + prompt : prompt);
        if (raw && typeof raw === 'object' && 'action' in raw && raw.action === 'write') {
          draft = reviewChapter(raw, sources, work);
          const rejected = draft.slots.filter(slot => slot.problem);
          if (!rejected.length || attempt) return { chapter: finishChapter(draft, sources, work) };
          issue = rejected.map(slot => `第 ${slot.index} 段：${slot.problem}`).join(' ').slice(0, 600);
        } else {
          return { request: makeRequest(validate(DecisionSchema, raw, '资料决策'), work, envelope) };
        }
      } catch (error) {
        issue = (error as Error).message;
        if (error instanceof RuntimeUnavailable && !draft) throw error;
      }
      if (!attempt) await publish('progress', { stage: '正在重新核对写作回复', part: draft ? 'repair' : 'chapter', issue });
    }
    if (draft) return { chapter: finishChapter(draft, sources, work) };
    return { chapter: unresolvedChapter(work, issue) };
  }

  let state = saved ?? transferred;
  if (!state) {
    await publish('progress', { stage: '规划文章结构', referenceCount: bound.length });
    state = { version: 1, scope, outline: await plan(),
      chapters: [], datasets: [], retrieved: [], reads: [] };
    await saveProgress(root, directory, state);
  }
  const work = state;
  if (saved) await publish('progress', { stage: '恢复已保存章节', completedChapters: work.chapters.length });
  while (work.chapters.length < work.outline.chapters.length) {
    let pending = work.reads.at(-1);
    if (pending?.status !== 'waiting') {
      const current = work.outline.chapters[work.chapters.length];
      await publish('progress', { stage: '核对资料与撰写章节', chapter: work.chapters.length + 1, chapterCount: work.outline.chapters.length, heading: current.heading });
      const sources = [...bound, ...work.retrieved];
      const next = await nextChapter(work, sources, chapterPrompt(brief, work, sources, envelope));
      if ('chapter' in next) {
        work.chapters.push(next.chapter);
        const checkpoint = await saveProgress(root, directory, work);
        await publish('checkpoint', { stage: '章节已保存', completedChapters: work.chapters.length, workspaceRelativePath: checkpoint.workspaceRelativePath, sha256: checkpoint.sha256 });
        continue;
      }
      pending = { request: next.request, status: 'waiting', observation: '', sourceIds: [] };
      work.reads.push(pending);
    }
    const checkpoint = await saveProgress(root, directory, work);
    await publish('checkpoint', { stage: '等待资料服务', requestKey: pending.request.requestKey, capability: pending.request.capability, completedChapters: work.chapters.length, sha256: checkpoint.sha256 });
    return { ...identity, status: 'needs_capability', request: pending.request, checkpoint };
  }

  const result = article(work, [...bound, ...work.retrieved]);
  const file = join(runDirectory, 'article.md');
  await writeFile(file, result.answer, { flag: 'wx', mode: 0o600 });
  const bytes = await readFile(file);
  if (!bytes.equals(Buffer.from(result.answer, 'utf8'))) throw new Error('长文工件与最终正文不一致。');
  const artifact = { path: portablePath(root, file), sha256: digest(bytes) };
  await publish('completed', { status: 'succeeded', chapterCount: work.chapters.length, coverage: result.output.coverage, artifact: artifact.path });
  return { ...identity, status: 'succeeded', output: { ...result.output, deliveryArtifactPaths: [artifact.path] },
    evidence: result.evidence, risks: result.risks, artifacts: [artifact] };
}
