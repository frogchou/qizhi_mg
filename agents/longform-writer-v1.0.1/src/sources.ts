import { isAbsolute, normalize, sep, win32 } from 'node:path';
import type { TaskEnvelope } from '../../../packages/agent-protocol/src/index.js';
import { readReferences } from '../../../packages/managed-text/src/reference-materials.js';
import { digest } from './checkpoints.js';
import { datasetList, maxReads, retrieval, type Decision, type ReadRequest, type Source, type State } from './types.js';

export async function boundSources(envelope: TaskEnvelope): Promise<Source[]> {
  const files = envelope.input.referenceMaterials ?? [];
  if (!Array.isArray(files) || files.length > 30) throw new Error('参考资料必须是至多 30 项的绑定路径列表。');
  const key = (path: string) => normalize(path.replace(/[\\/]/g, sep));
  const seen = new Set<string>();
  const bindings: Array<{ source: string; documentId: string }> = [];
  const locations: string[] = [];
  for (const candidate of files) {
    if (typeof candidate !== 'string' || !candidate.trim() || candidate.length > 2000 || /[\0\r\n]/.test(candidate) ||
        isAbsolute(candidate) || win32.isAbsolute(candidate) || !key(candidate).startsWith('input' + sep) || candidate.split(/[\\/]/).includes('..')) {
      throw new Error('参考资料必须是节点 input 目录中明确授权的相对路径。');
    }
    const path = key(candidate);
    if (seen.has(path)) throw new Error('参考资料包含重复绑定。');
    seen.add(path);
    locations.push(path);
    const input = envelope.taskInputs?.find((item) => key(item.path) === path);
    if (input) { bindings.push({ source: 'task-input:' + input.id, documentId: input.id }); continue; }
    const artifact = envelope.artifactInputs?.find((item) => item.target === 'referenceMaterials' && key(item.path) === path);
    if (!artifact) throw new Error('参考资料缺少当前节点的明确授权绑定。');
    bindings.push({ source: 'artifact:sha256:' + artifact.sha256, documentId: 'bound-' + digest(path).slice(0, 24) });
  }
  // Use the same verified bytes for the digest check and the text passed into synthesis.
  const texts = await readReferences({ ...envelope, input: { ...envelope.input, referenceMaterials: locations } });
  return texts.map((material, i) => ({
    id: 'S' + (i + 1),
    evidence: { ...bindings[i], title: material.name, excerpt: material.text },
  }));
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Only fields in this task's ready retrieval schema can be sent to its chosen provider. */
export function readOptions(envelope: TaskEnvelope, state: State) {
  const grant = envelope.delegation;
  const budget = Math.min(grant?.remainingCalls ?? 0, maxReads - state.reads.length);
  const available = (capability: string) => budget > 0 && !!grant?.capabilities.includes(capability) &&
    !state.reads.some((record) => record.request.capability === capability && record.status === 'denied');
  const canRetrieve = available(retrieval);
  const canList = canRetrieve && budget >= 2 && available(datasetList) && !state.reads.some((record) => record.request.capability === datasetList);
  const schema = grant?.catalog?.find((entry) => entry.capability === retrieval)?.inputSchema;
  return { budget, canList, canRetrieve, acceptsDatasetIds: Object.hasOwn(object(object(schema).properties), 'datasetIds') };
}

function queryKey(query: string, datasetIds: unknown): string {
  const words = query.normalize('NFKC').toLocaleLowerCase().replace(/[\p{Z}\p{P}\s]+/gu, ' ').trim();
  return JSON.stringify([words, Array.isArray(datasetIds) ? [...datasetIds].sort() : []]);
}

export function makeRequest(decision: Decision, state: State, envelope: TaskEnvelope): ReadRequest {
  const options = readOptions(envelope, state);
  const reason = decision.reason.trim();
  if (!reason || decision.paragraphs.length || decision.gaps.length) throw new Error('资料请求须说明本章缺少的依据，尚未成章的段落应留空。');
  let capability: string;
  let input: Record<string, unknown>;
  if (decision.action === 'catalog') {
    if (!options.canList) throw new Error('本轮不能再次查询资料集目录。');
    if (decision.datasetIds.length || decision.query.trim()) throw new Error('资料集目录请求不接受检索词或资料集 ID。');
    capability = datasetList;
    input = {};
  } else {
    if (!options.canRetrieve) throw new Error('本轮没有可用的知识检索授权或调用次数。请根据现有资料写作。');
    const query = decision.query.trim();
    if (!query) throw new Error('知识查询须给出具体的查证问题。');
    const ids = [...new Set(decision.datasetIds)];
    if (ids.length && (!options.acceptsDatasetIds || ids.some((id) => !state.datasets.some((dataset) => dataset.id === id)))) {
      throw new Error('只能选择已返回的资料集 ID，当前检索合同不支持选择时须发送空数组。');
    }
    capability = retrieval;
    input = ids.length ? { query, datasetIds: ids } : { query };
    if (state.reads.some((read) => read.request.capability === retrieval && queryKey(String(read.request.input.query), read.request.input.datasetIds) === queryKey(query, ids))) {
      throw new Error('已在相同范围查过这个问题。请依据线索细化问题或写明尚缺的材料。');
    }
  }
  const requestKey = 'writer-' + (state.reads.length + 1) + '-' + digest(JSON.stringify([state.scope, state.chapters.length, capability, input])).slice(0, 20);
  return { requestKey, capability, input, reason };
}

export function applyReply(state: State, resume: NonNullable<TaskEnvelope['capabilityResume']>, boundCount: number): void {
  const pending = state.reads.at(-1);
  if (!pending || pending.status !== 'waiting' || pending.request.requestKey !== resume.requestKey ||
      pending.request.capability !== resume.capability || resume.checkpoint.resumeKey !== resume.requestKey) {
    throw new Error('写作检查点与返回的能力请求不匹配。');
  }
  const result = resume.result;
  pending.status = result.status;
  if (result.status !== 'succeeded') {
    pending.observation = result.status === 'denied' ? '调用未获授权。' : '资料服务未完成本次调用。';
    return;
  }
  if (resume.capability === datasetList) {
    const datasets = result.output.datasets;
    if (!Array.isArray(datasets)) { pending.observation = '目录未返回可识别的资料集。'; return; }
    for (const value of datasets) {
      const { id, name, description } = object(value);
      if (typeof id !== 'string' || !id.trim() || id.length > 160 || typeof name !== 'string' || !name.trim() || state.datasets.some((d) => d.id === id)) continue;
      state.datasets.push({ id, name: name.slice(0, 255), ...(typeof description === 'string' && description.trim() ? { description: description.slice(0, 1200) } : {}) });
      if (state.datasets.length === 128) break;
    }
    pending.observation = '本次可供选择的资料集数量为 ' + state.datasets.length + '。目录名称不能用作正文依据。';
    return;
  }
  const scope = pending.request.input.datasetIds;
  let characters = state.retrieved.reduce((sum, source) => sum + source.evidence.excerpt.length, 0);
  let omitted = false;
  for (const item of result.evidence) {
    if (Array.isArray(scope) && !scope.includes(item.datasetId)) { omitted = true; continue; }
    if (!item.source.trim() || item.source.length > 2048 || !item.excerpt.trim()) continue;
    const original = item.excerpt.trim();
    const duplicate = state.retrieved.find((s) => s.evidence.source === item.source && s.evidence.datasetId === item.datasetId &&
      s.evidence.documentId === item.documentId && original.startsWith(s.evidence.excerpt));
    if (duplicate) { if (!pending.sourceIds.includes(duplicate.id)) pending.sourceIds.push(duplicate.id); continue; }
    const limit = Math.min(6000, 64000 - characters);
    if (limit < 1 || state.retrieved.length >= 48) { omitted = true; break; }
    const excerpt = original.slice(0, limit);
    omitted ||= excerpt.length < original.length;
    const id = 'S' + (boundCount + state.retrieved.length + 1);
    state.retrieved.push({ id, evidence: { ...item, ...(item.title ? { title: item.title.slice(0, 500) } : {}), excerpt } });
    pending.sourceIds.push(id);
    characters += excerpt.length;
  }
  pending.observation = pending.sourceIds.length ? '本轮有可核验的原文。' : '本轮没有返回可用于正文的原文。';
  if (omitted) pending.observation += ' 部分片段未纳入本章可读范围，请按需要细化查询，引用仅限展示原文。';
}
