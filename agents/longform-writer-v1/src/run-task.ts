import { mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Static, TSchema } from '@sinclair/typebox';
import type { AgentEvent, AgentResult, TaskEnvelope } from '../../../packages/agent-protocol/src/index.js';
import { createEvent, type AgentReporter } from '../../../packages/agent-runtime/src/index.js';
import type { CodexRunner, CodexRuntimeStatus } from '../../../packages/codex-runtime/src/index.js';
import { digest, lastProgress, portablePath, progressDirectory, readCheckpoint, saveProgress } from './checkpoints.js';
import { article, ChapterSizeError, chapterPrompt, cleanOutline, missingChapter, outlinePrompt, verifiedChapter } from './editorial.js';
import { applyReply, boundSources, makeRequest } from './sources.js';
import { DecisionSchema, OutlineSchema, validate, type Chapter, type ReadRequest, type State } from './types.js';

export const writerResources = { packageRoot: resolve(__dirname, '..'), skills: ['editorial'] };
type Next = { chapter: Chapter } | { request: ReadRequest };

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
  const saved = await lastProgress(root, directory, scope);
  let invocation = 0;

  async function generate<T extends TSchema, R>(name: string, schema: T, prompt: string, convert: (parsed: Static<T>) => R, onUnsupported?: () => R): Promise<R> {
    let instruction = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      let lastOutputAt = 0;
      const request = {
        workspacePath: join(runDirectory, 'codex-' + ++invocation), outputSchemaPath: join(writerResources.packageRoot, 'schemas', name + '.json'),
        researchMode: 'synthesis' as const, resources: writerResources,
        prompt: instruction ? instruction + '\n' + prompt : prompt,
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
      catch { throw new Error('Codex 未能完成本次写作，已保存的章节可在下次尝试中恢复。'); }
      let validStructure = false;
      try {
        const value = validate(schema, JSON.parse(raw), '写作回复');
        validStructure = true;
        return convert(value);
      } catch (error) {
        if (attempt === 1) {
          if (error instanceof ChapterSizeError) throw error;
          if (validStructure && onUnsupported) return onUnsupported();
          throw new Error('Codex 两次返回了无法使用的写作结构。');
        }
        // JSON parse errors may include private model output. Only our own validation text goes back.
        const reason = error instanceof SyntaxError ? '请返回可解析的 JSON。' : (error as Error).message;
        instruction = '上一版校验未通过。' + reason + ' 请修正后完整返回，无法核实的事项写入 gaps。';
        await publish('progress', { stage: '正在重新核对写作回复', part: name });
      }
    }
    throw new Error('未取得写作回复。');
  }

  let state = saved ?? transferred;
  if (!state) {
    await publish('progress', { stage: '规划文章结构', referenceCount: bound.length });
    state = { version: 1, scope, outline: await generate('outline', OutlineSchema, outlinePrompt(brief, bound), cleanOutline),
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
      const next = await generate<typeof DecisionSchema, Next>('chapter', DecisionSchema, chapterPrompt(brief, work, sources, envelope), (decision) =>
        decision.action === 'write' ? { chapter: verifiedChapter(decision, sources, work) } : { request: makeRequest(decision, work, envelope) },
        () => ({ chapter: missingChapter(work) }));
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
