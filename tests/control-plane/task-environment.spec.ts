import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { TaskSchedulerService } from '../../apps/control-plane/src/tasks/task-scheduler.service';

it('encodes only scoped job parameters and leaves account selection to the worker', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mg-scheduler-env-'));
  vi.stubEnv('CODEX_HOME', '/control-plane/codex');
  vi.stubEnv('MG_NATIVE_CODEX_VENDOR', '/control-plane/vendor');
  vi.stubEnv('MG_ASSEMBLY_DOCKER_HOST', 'unix:///run/control-plane-only.sock');
  try {
    const scheduler = new TaskSchedulerService(null!, null!, null!, null!, {
      workspaceRoot:root, runtimeRoot:root, callbackBaseUrl:'http://localhost',
      environment:{ DATABASE_URL:'control-only', HOME:'/control', RAGFLOW_DATASET_IDS:'east,west',
        RAGFLOW_API_KEY:'key="value"\\\nsecond line', RAGFLOW_BASE_URL:'https://knowledge.invalid' },
    });
    const write = async (id: string, ragflow: boolean) => {
      const file = await scheduler['writeEnvironmentFile'](id, '/data/envelope', ragflow, ['east'], undefined, true);
      const body = await readFile(file, 'utf8');
      const [, quoted] = /^MG_NODE_JOB_ENVIRONMENT=(.*)\n$/.exec(body)!;
      return JSON.parse(JSON.parse(quoted));
    };
    const plain = { MG_TASK_ENVELOPE_PATH:'/data/envelope', MG_ASSEMBLY_RUNTIME_NATIVE:'1' };
    expect(await write('plain', false)).toEqual(plain);
    expect(await write('knowledge', true)).toEqual({ ...plain, RAGFLOW_BASE_URL:'https://knowledge.invalid',
      RAGFLOW_API_KEY:'key="value"\\\nsecond line', RAGFLOW_DATASET_IDS:'east' });
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive:true, force:true });
  }
});
