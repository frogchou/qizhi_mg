import { it, expect, vi } from 'vitest';
import { KnowledgeHub } from '../../apps/control-plane/src/knowledge/hub.js';
import { knowledgeTools } from '../../packages/assembled-agent/src/knowledge-tools.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

it('discovers all pages, isolates systems and scopes, and keeps credentials on the server', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-'));
  const file = join(dir, 'systems.json');
  const fetcher = vi.fn(async (url: URL, init: RequestInit) => {
    expect(init.redirect).toBe('error');
    if (url.hostname === 'unreachable') throw Error('private');
    const page = Number(url.searchParams.get('page'));
    const data = url.pathname.endsWith('/datasets')
      ? page === 1
        ? Array.from({ length: 100 }, (_, i) => ({ id: 'db' + i, name: '库' + i }))
        : [{ id: 'last', name: '末页' }]
      : { chunks: [{ id: 'c', dataset_id: 'last', document_id: 'd', content: '原文', docnm_kwd: '文件' }] };
    return Response.json({ code: 0, data });
  });
  const primary = { baseUrl: 'http://primary', apiKey: 'primary-secret' };
  try {
    const hub = new KnowledgeHub(file, primary, fetcher as unknown as typeof fetch);
    expect((await hub.snapshot()).items).toHaveLength(101);
    const config = {
      action: 'save',
      id: 'second',
      name: '分部',
      provider: 'ragflow',
      baseUrl: 'https://other',
      apiKey: 'another-secret',
    };
    expect(JSON.stringify(await hub.manage(config))).not.toContain('secret');
    const reloaded = new KnowledgeHub(file, primary, fetcher as unknown as typeof fetch);
    expect((await reloaded.snapshot()).items).toHaveLength(202);
    const scope = [['second:last', 'last'], ['second:last']];
    expect(
      await reloaded.call('knowledge_datasets_list', {}, [['system:second'], ['last', 'second:last']]),
    ).toMatchObject({ items: [{ id: 'second:last' }] });
    expect(await reloaded.call('knowledge_datasets_list', {}, scope)).toMatchObject({
      items: [{ id: 'second:last' }],
    });
    expect(await reloaded.call('knowledge_systems_list', {}, [[]])).toMatchObject({ items: [] });
    await expect(reloaded.call('knowledge_search', { datasetId: 'last', query: '查询' }, scope)).rejects.toThrow();
    await expect(
      reloaded.call('knowledge_search', { datasetId: 'second:last', query: ' ', url: 'http://evil' }, scope),
    ).rejects.toThrow();
    expect(
      await reloaded.call('knowledge_search', { datasetId: 'second:last', query: '查询' }, scope),
    ).toMatchObject({ items: [{ chunkId: 'c', documentId: 'd', datasetId: 'second:last', text: '原文' }] });
    expect(fetcher.mock.calls.at(-1)?.[1].body).toContain('"dataset_ids":["last"]');
    await expect(reloaded.manage({ ...config, baseUrl: 'http://otherhost', apiKey: '' })).rejects.toThrow();
    const partial = new KnowledgeHub(
      file,
      { ...primary, baseUrl: 'http://unreachable' },
      fetcher as unknown as typeof fetch,
    );
    expect((await partial.snapshot()).items).toHaveLength(101);
    expect((await partial.snapshot()).systems.map((s) => s.status)).toEqual(['unavailable', 'connected']);
    await reloaded.manage({ action: 'disable', id: 'second' });
    expect((await reloaded.snapshot()).items).toHaveLength(101);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
it('registers tools only for enabled native tasks and uses the lease callback', async () => {
  const envelope: any = {
    instanceId: 'i',
    callback: { url: 'http://middle/internal/v1/instances/i/events' },
    leaseToken: 'lease',
  };
  expect(knowledgeTools(envelope)).toEqual([]);
  const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ items: [] }));
  try {
    const tools = knowledgeTools({ ...envelope, knowledgeTools: true });
    await tools.find((t) => t.name === 'knowledge_search')!.invoke({ datasetId: 'db', query: '问题' }, '1');
    expect(String(fetcher.mock.calls[0][0])).toEqual('http://middle/internal/v1/instances/i/knowledge');
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toMatchObject({
      leaseToken: 'lease',
      tool: 'knowledge_search',
      args: { query: '问题' },
    });
  } finally {
    fetcher.mockRestore();
  }
});

it('answers a connection failure without aborting the native task or exposing remote error bodies', async () => {
  const envelope: any = {
    instanceId: 'i',
    callback: { url: 'http://middle/internal/v1/instances/i/events' },
    knowledgeTools: true,
    leaseToken: 'lease',
  };
  const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('private-error', { status: 503 }));
  try {
    const result = await knowledgeTools(envelope)[0].invoke({}, '1');
    expect(result).toMatchObject({ ok: false, retryable: true });
    expect(JSON.stringify(result)).not.toContain('private-error');
  } finally {
    fetcher.mockRestore();
  }
});
it('distinguishes total outage from empty results', async () => {
  const hub = new KnowledgeHub(
    join(tmpdir(), 'absent-kb-config-' + Date.now()),
    { apiKey: 'fixture', baseUrl: 'https://primary' },
    async () => {
      throw Error('private');
    },
  );
  expect(await hub.call('knowledge_systems_list', {}, [])).toMatchObject({ items: [{ status: 'unavailable' }] });
  await expect(hub.call('knowledge_datasets_list', {}, [])).rejects.toThrow('知识库连接失败');
});
