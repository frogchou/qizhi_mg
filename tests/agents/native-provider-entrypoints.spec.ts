import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { parse } from 'yaml';
import type { AgentEvent, AgentTerminalResult, TaskEnvelope } from '../../packages/agent-protocol/src/index';

const execute = promisify(execFile);

it('boots each new native entry point with its lease, persists the result and calls back with the same artifacts or evidence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mg-native-'));
  const reported = new Map<string, AgentTerminalResult>();
  const events: AgentEvent[] = [];
  const observed: string[] = [];
  const service = createServer(async (req, res) => {
    let body = '';
    for await (const block of req) body += block.toString();
    const url = new URL(req.url!, 'http://localhost');
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname === '/api/v1/datasets' && url.searchParams.get('id') === 'A') {
      observed.push('catalog:A');
      return res.end(JSON.stringify({ code: 0, data: [{ id: 'A', name: '服务改进' }] }));
    }
    if (url.pathname === '/api/v1/retrieval' && JSON.parse(body).dataset_ids.join(',') === 'A') {
      observed.push('retrieve:A');
      return res.end(JSON.stringify({ code: 0, data: { chunks: [{ id: 'c1', dataset_id: 'A', document_id: 'd1', content: '服务回访已完成。' }] } }));
    }
    if (url.pathname === '/events') events.push(JSON.parse(body));
    else if (url.pathname === '/result') {
      const { result, leaseToken } = JSON.parse(body);
      if (leaseToken === 'native-provider-test-lease-token') reported.set(result.instanceId, result);
    } else res.statusCode = 404;
    res.end('{}');
  });
  try {
    service.listen(0, '127.0.0.1');
    await once(service, 'listening');
    const url = 'http://127.0.0.1:' + (service.address() as AddressInfo).port;
    // No inherited enterprise credentials are passed to a child process.
    const hostEnv: NodeJS.ProcessEnv = {};
    for (const key of ['PATH', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'LOCALAPPDATA']) {
      if (process.env[key]) hostEnv[key] = process.env[key];
    }
    const packages = ['knowledge-datasets-v1', 'ragflow-knowledge-v1.1.0', 'document-publisher-v1'];
    for (const pkg of packages) {
      const cwd = resolve('agents', pkg);
      const manifest = parse(await readFile(join(cwd, 'agent.yaml'), 'utf8'));
      await execute(process.execPath, [require.resolve('tsx/cli'), manifest.selfCheckCommand.split(' ')[1]], { cwd, env: hostEnv, timeout: 10_000, windowsHide: true });
      const workspace = join(root, pkg);
      await mkdir(join(workspace, 'input'), { recursive: true });
      const envelope: TaskEnvelope = {
        protocolVersion: 'v1', taskId: 'native-providers', taskNodeId: pkg, instanceId: pkg,
        attemptNumber: 1, leaseToken: 'native-provider-test-lease-token', taskRoot: root, nodeWorkspacePath: workspace, workspacePath: workspace,
        callback: { url: url + '/events' }, resultCallback: { url: url + '/result' }, input: {},
      };
      const runtimeEnv = { ...hostEnv, MG_TASK_ENVELOPE_PATH: join(workspace, 'envelope.json') };
      if (pkg === 'document-publisher-v1') {
        const path = 'input/articleFiles-from-writer-article.md';
        const article = '# 已复核的月报\n\n服务回访已完成。';
        await writeFile(join(workspace, path), article);
        envelope.input = { articleFiles: [path] };
        envelope.artifactInputs = [{ target: 'articleFiles', path, sha256: createHash('sha256').update(article).digest('hex') }];
      } else {
        Object.assign(runtimeEnv, { RAGFLOW_BASE_URL: url, RAGFLOW_API_KEY: 'local-test', RAGFLOW_DATASET_IDS: 'A' });
        if (pkg === 'ragflow-knowledge-v1.1.0') envelope.input = { query: '回访', datasetIds: ['A'] };
      }
      await writeFile(runtimeEnv.MG_TASK_ENVELOPE_PATH, JSON.stringify(envelope));
      await execute(process.execPath, [require.resolve('tsx/cli'), ...manifest.entryCommand.slice(1)], { cwd, env: runtimeEnv, timeout: 10_000, windowsHide: true });
      const saved = JSON.parse(await readFile(join(workspace, 'result.json'), 'utf8'));
      expect(saved.status).toBe('succeeded');
      expect(saved).toEqual(reported.get(pkg));
      expect(events.filter(event => event.instanceId === pkg).map(event => event.type)).toEqual(expect.arrayContaining(['heartbeat', 'started', 'progress', 'checkpoint', 'completed']));
    }
    expect(observed).toEqual(['catalog:A', 'retrieve:A']);
    expect(reported.get(packages[0])?.output.datasets).toEqual([{ id: 'A', name: '服务改进' }]);
    expect(reported.get(packages[1])?.evidence[0].source).toBe('ragflow:d1:c1');
    expect(reported.get(packages[2])?.output.published).toBe(false);
    expect(reported.get(packages[2])?.artifacts).toHaveLength(2);
  } finally {
    service.closeAllConnections();
    if (service.listening) await new Promise<void>(done => service.close(() => done()));
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
