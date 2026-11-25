import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Value } from '@sinclair/typebox/value';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';

import { runTask as listDatasets } from '../../agents/knowledge-datasets-v1/src/run-task';
import { performSelfCheck as checkCatalog } from '../../agents/knowledge-datasets-v1/src/self-check';
import { runTask as retrieve } from '../../agents/ragflow-knowledge-v1.1.0/src/run-task';
import { performSelfCheck as checkRetrieval } from '../../agents/ragflow-knowledge-v1.1.0/src/self-check';
import { toTypeBoxSchema } from '../../apps/control-plane/src/planning/capability-schema';
import { AgentManifestSchema, AgentResultSchema, type AgentEvent, type TaskEnvelope } from '../../packages/agent-protocol/src/index';
import { RagflowClient, readScopedRagflowConfig } from '../../packages/ragflow-client/src/index';

const base = 'https://ragflow.example.invalid';
const key = 'unit-test-only';
const task: TaskEnvelope = {
  protocolVersion: 'v1', taskId: 'task', taskNodeId: 'node', instanceId: 'attempt', attemptNumber: 1,
  leaseToken: 'unit-test-lease-with-24-characters', workspacePath: '/task/node',
  input: {}, callback: { url: 'http://localhost/events' },
};
const reporter = { report: async (_event: AgentEvent) => {} };
const reply = (data: unknown) => new Response(JSON.stringify({ code: 0, data }), { status: 200 });
const makeClient = (fetch: typeof globalThis.fetch) => new RagflowClient({ baseUrl: base, apiKey: key, fetch });
const schema = async (pkg: string, name: string) => toTypeBoxSchema(JSON.parse(await readFile(resolve('agents', pkg, 'schemas', name + '.schema.json'), 'utf8')));

afterEach(() => { vi.unstubAllGlobals(); });

describe('knowledge.datasets.list', () => {
  it('queries each authorized ID individually and exposes only matching catalog metadata', async () => {
    const requested: string[] = [];
    const privateRow = { id: 'other', name: 'private-name', description: 'private-description' };
    const client = makeClient(async (url, init) => {
      const endpoint = new URL(String(url));
      expect(endpoint.pathname).toBe('/api/v1/datasets');
      expect(init?.method ?? 'GET').toBe('GET');
      expect(init?.redirect).toBe('error');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + key);
      const id = endpoint.searchParams.get('id')!;
      requested.push(id);
      return reply(id === 'missing' ? [] : [privateRow, { id, name: '公开指南', description: '客户服务流程', api_key: 'hidden' }]);
    });
    const events: AgentEvent[] = [];
    const result = await listDatasets(task, { report: async event => { events.push(event); } }, client, ['allowed', 'allowed', 'missing']);
    expect(requested).toEqual(['allowed', 'missing']);
    expect(result.output.datasets).toEqual([{ id: 'allowed', name: '公开指南', description: '客户服务流程' }]);
    expect(result.output.answer).toContain('公开指南');
    expect(JSON.stringify([result, events])).not.toMatch(/private-name|private-description|hidden|unit-test-only/);
    expect(events.map(event => event.type)).toEqual(['started', 'progress', 'checkpoint', 'completed']);
    expect(Value.Check(await schema('knowledge-datasets-v1', 'result'), result.output)).toBe(true);
    expect(Value.Check(AgentResultSchema, result)).toBe(true);
  });

  it('returns an empty catalog without a network request for zero grants and rejects input-supplied scope', async () => {
    const reads = vi.fn(async () => reply([{ id: 'other', name: 'private-name' }]));
    const client = makeClient(reads);
    const result = await listDatasets(task, reporter, client, []);
    expect(result.output.datasets).toEqual([]);
    expect(result.output.answer).toContain('授权');
    await expect(listDatasets({ ...task, input: { datasetIds: ['other'] } }, reporter, client, ['allowed'])).rejects.toThrow();
    expect(reads).not.toHaveBeenCalled();
  });

  it('does not return an empty success or an upstream diagnostic after a directory failure', async () => {
    const client = makeClient(async () => new Response(JSON.stringify({ code: 102, message: 'upstream-sensitive-details' })));
    await expect(listDatasets(task, reporter, client, ['allowed'])).rejects.toThrow(/RAGFlow/);
    await expect(listDatasets(task, reporter, client, ['allowed'])).rejects.not.toThrow('upstream-sensitive-details');
  });
});

describe('knowledge.retrieve 1.1.0', () => {
  it('searches only the selected subset and preserves real, in-scope chunk provenance', async () => {
    const queries: unknown[] = [];
    const client = makeClient(async (url, init) => {
      expect(String(url)).toBe(base + '/api/v1/retrieval');
      expect(init?.method).toBe('POST');
      expect(init?.redirect).toBe('error');
      const body = JSON.parse(String(init?.body));
      queries.push([body.question, body.dataset_ids]);
      return reply({ chunks: [
        { id: 'c1', document_id: 'd1', dataset_id: 'allowed-B', document_keyword: '报表.pdf', content: '截至三月收到 42 次反馈。', similarity: 0.91 },
        { id: 'other', document_id: 'd2', dataset_id: 'allowed-A', content: 'private off-selection excerpt' },
        { id: 'unattributed', document_id: 'd3', content: 'private unattributed excerpt' },
        { document_id: 'd4', dataset_id: 'allowed-B', content: 'uncitable chunk without an ID' },
      ] });
    });
    const events: AgentEvent[] = [];
    const result = await retrieve({ ...task, input: { query: '反馈次数', datasetIds: ['allowed-B'] } }, { report: async event => { events.push(event); } }, client, ['allowed-A', 'allowed-B']);
    expect(queries).toEqual([['反馈次数', ['allowed-B']]]);
    expect(result.evidence).toEqual([{ source: 'ragflow:d1:c1', datasetId: 'allowed-B', documentId: 'd1', title: '报表.pdf', excerpt: '截至三月收到 42 次反馈。', similarity: 0.91 }]);
    expect(result.output).toMatchObject({ datasetIds: ['allowed-B'], query: '反馈次数', evidenceCount: 1, matchedCount: 1, omittedCount: 0, truncatedEvidenceIndexes: [], gap: false });
    expect(result.output.answer).toContain('42 次反馈');
    expect(result.output.answer).toContain('ragflow:d1:c1');
    expect(JSON.stringify([result, events])).not.toMatch(/private|uncitable/);
    expect(events.map(event => event.type)).toEqual(['started', 'progress', 'checkpoint', 'completed']);
    expect(Value.Check(AgentResultSchema, result)).toBe(true);
    expect(Value.Check(await schema('ragflow-knowledge-v1.1.0', 'result'), result.output)).toBe(true);
  });

  it('searches each granted ID separately by default and labels a genuine zero-hit response as an evidence gap', async () => {
    const queries: string[][] = [];
    const client = makeClient(async (_url, init) => {
      queries.push(JSON.parse(String(init?.body)).dataset_ids);
      return reply({ chunks: [], total: 0 });
    });
    const result = await retrieve({ ...task, input: { query: '问题' } }, reporter, client, ['A', 'B', 'A']);
    expect(queries).toEqual([['A'], ['B']]);
    expect(result).toMatchObject({ status: 'succeeded', output: { gap: true, evidenceCount: 0, matchedCount: 0, omittedCount: 0 }, evidence: [], risks: ['no_evidence'] });
    expect(result.output.answer).toContain('证据缺口');
  });

  it('cuts an oversized quotation at a complete Unicode character and labels it outside the original text', async () => {
    const prefix = '字'.repeat(2729) + '🧭'; // 8191 UTF-8 bytes; the next character needs four.
    const content = prefix + '🧭末段';
    const client = makeClient(async () => reply({ chunks: [
      { dataset_id: 'A', document_id: 'doc', id: 'chunk', content },
      { dataset_id: 'A', document_id: 'doc', id: 'short', content: '短摘录。' },
    ] }));
    const result = await retrieve({ ...task, input: { query: '摘录' } }, reporter, client, ['A']);
    expect(result.evidence[0]).toEqual({ datasetId: 'A', documentId: 'doc', source: 'ragflow:doc:chunk', excerpt: prefix });
    expect(result.output).toMatchObject({ matchedCount: 2, evidenceCount: 2, omittedCount: 0, truncatedEvidenceIndexes: [1] });
    expect(result.output.answer).toContain('1. doc（截短摘录）');
    expect(result.output.answer).not.toContain('2. doc（截短摘录）');
    expect(result.risks).toEqual(['evidence_truncated']);
  });

  it('keeps every dataset represented and bounds the entire encoded callback across large escaped multilingual pages', async () => {
    const datasetIds = Array.from({ length: 64 }, (_, index) => `dataset-${index}`);
    const content = '双引号"、反斜杠\\、换行\n、控制字符\u0001和指南针🧭。'.repeat(230);
    const client = makeClient(async (_url, init) => {
      const datasetId = JSON.parse(String(init?.body)).dataset_ids[0];
      return reply({ chunks: Array.from({ length: 6 }, (_, rank) => ({
        dataset_id: datasetId, document_id: 'doc-' + datasetId, document_keyword: '报告“正文”.pdf',
        id: `chunk-${rank}`, content,
      })) });
    });
    const result = await retrieve({ ...task, input: { query: '实际引文及出处' } }, reporter, client, datasetIds);
    expect(Buffer.byteLength(JSON.stringify({ leaseToken: task.leaseToken, result }))).toBeLessThanOrEqual(768 * 1024);
    expect(result.output.matchedCount).toBe(64 * 6);
    expect(result.output.evidenceCount).toBe(result.evidence.length);
    expect(result.output.omittedCount).toBe(64 * 6 - result.evidence.length);
    expect(Number(result.output.omittedCount)).toBeGreaterThan(0);
    expect(result.output.truncatedEvidenceIndexes).toEqual(result.evidence.map((_, index) => index + 1));
    expect(result.evidence.slice(0, 64).map(item => item.datasetId)).toEqual(datasetIds);
    for (const item of result.evidence) {
      expect(Buffer.byteLength(item.excerpt)).toBeLessThanOrEqual(8 * 1024);
      expect(item.excerpt.length).toBeGreaterThan(0);
      expect(item.excerpt).not.toMatch(/[\uD800-\uDBFF]$/u);
      expect(content.startsWith(item.excerpt)).toBe(true);
      expect(result.output.answer).toContain(item.source);
    }
    expect(result.output.answer).toContain(`另有 ${result.output.omittedCount} 条因回执字节限制省略`);
    expect(result.risks).toEqual(['evidence_truncated', 'evidence_omitted']);
    expect(Value.Check(await schema('ragflow-knowledge-v1.1.0', 'result'), result.output)).toBe(true);
    expect(Value.Check(AgentResultSchema, result)).toBe(true);
  });

  it('distinguishes a match with an unreturnably large source identifier from a real zero-hit search', async () => {
    const client = makeClient(async () => reply({ chunks: [
      { dataset_id: 'A', document_id: 'doc', id: '片'.repeat(150_000), content: '找到的原文。' },
    ] }));
    const result = await retrieve({ ...task, input: { query: '问题' } }, reporter, client, ['A']);
    expect(result).toMatchObject({
      evidence: [], risks: ['evidence_omitted'],
      output: { evidenceCount: 0, matchedCount: 1, omittedCount: 1, truncatedEvidenceIndexes: [], gap: true },
    });
    expect(result.output.answer).toContain('命中 1 条');
    expect(Buffer.byteLength(JSON.stringify({ leaseToken: task.leaseToken, result }))).toBeLessThanOrEqual(768 * 1024);
  });

  it('rejects a query that cannot fit with its identifiers before issuing any request', async () => {
    const reads = vi.fn(async () => reply({ chunks: [] }));
    await expect(retrieve({ ...task, input: { query: '问'.repeat(140_000) } }, reporter, makeClient(reads), ['A'])).rejects.toThrow(/缩短查询/);
    expect(reads).not.toHaveBeenCalled();
  });

  it('rejects unauthorized, mixed or malformed selection before making any request', async () => {
    const reads = vi.fn(async () => reply({ chunks: [] }));
    const client = makeClient(reads);
    for (const datasetIds of [['private'], ['A', 'private'], [], null, 'A', [' '], [42]]) {
      await expect(retrieve({ ...task, input: { query: '条件', datasetIds } }, reporter, client, ['A', 'B'])).rejects.toThrow();
    }
    await expect(retrieve({ ...task, input: { query: '条件' } }, reporter, client, [])).rejects.toThrow();
    expect(reads).not.toHaveBeenCalled();
  });

  it('distinguishes an unsuccessful or malformed upstream response from a successful empty search', async () => {
    for (const response of [{ code: 102, message: 'secret-diagnostic' }, { code: 0, data: {} }]) {
      const client = makeClient(async () => new Response(JSON.stringify(response)));
      await expect(retrieve({ ...task, input: { query: '条件' } }, reporter, client, ['A'])).rejects.toThrow(/RAGFlow/);
      await expect(retrieve({ ...task, input: { query: '条件' } }, reporter, client, ['A'])).rejects.not.toThrow('secret-diagnostic');
    }
  });
});

describe('read-only knowledge package contracts', () => {
  it('loads the allowlist exclusively from the runtime environment and runs self-checks without enterprise access', async () => {
    vi.stubGlobal('fetch', () => { throw new Error('unexpected enterprise access'); });
    expect(readScopedRagflowConfig({ RAGFLOW_BASE_URL: base, RAGFLOW_API_KEY: key, RAGFLOW_DATASET_IDS: ' A, B,A, ' }).datasetIds).toEqual(['A', 'B']);
    expect(readScopedRagflowConfig({ RAGFLOW_BASE_URL: base, RAGFLOW_API_KEY: key }).datasetIds).toEqual([]);
    expect(() => readScopedRagflowConfig({ RAGFLOW_BASE_URL: base })).toThrow(/RAGFLOW_API_KEY/);
    expect(() => readScopedRagflowConfig({ RAGFLOW_BASE_URL: 'file:///tmp/store', RAGFLOW_API_KEY: key })).toThrow(/RAGFLOW_BASE_URL/);
    await expect(Promise.resolve(checkCatalog())).resolves.toEqual({ ok: true });
    await expect(Promise.resolve(checkRetrieval())).resolves.toEqual({ ok: true });
  });

  it.each([
    ['knowledge-datasets-v1', 'knowledge-datasets', '1.0.0', 'knowledge.datasets.list', {}],
    ['ragflow-knowledge-v1.1.0', 'ragflow-knowledge', '1.1.0', 'knowledge.retrieve', { query: '报告', datasetIds: ['A'] }],
  ] as const)('exposes discoverable native packages and usable input and result schemas for %s', async (pkg, agentId, version, capability, input) => {
    const manifest = parse(await readFile(resolve('agents', pkg, 'agent.yaml'), 'utf8'));
    expect(Value.Check(AgentManifestSchema, manifest)).toBe(true);
    expect(manifest).toMatchObject({ agentId, version, runtime: 'native', resources: { connections: ['ragflow'] }, capabilities: [{ name: capability, effect: 'read' }] });
    expect(Value.Check(await schema(pkg, 'input'), input)).toBe(true);
    expect(Value.Check(await schema(pkg, 'input'), { ...input, unrelated: true })).toBe(false);
    await expect(schema(pkg, 'result')).resolves.toBeDefined();
  });
});
