import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkerViews } from '../../apps/node-manager/src/supervisor/worker-views';

const fs = vi.hoisted(() => ({ stat: vi.fn(), realpath: vi.fn() }));
vi.mock('node:fs/promises', () => fs);

const cfg = {
  MG_NODE_WORKER_VIEW_ROOT: '/views', MG_NODE_WORKER_DATA_ROOT: '/data',
  MG_WORKSPACE_ROOT: '/data/orders', MG_ASSEMBLY_ROOT: '/data/assembly', MG_AGENT_PACKAGE_ROOT: '/data/agents',
};
const views = WorkerViews.configured('1000', cfg)!;
const candidate = '/data/assembly/candidates/pkg';

beforeEach(() => {
  fs.realpath.mockImplementation(async (path: string) => path);
  fs.stat.mockImplementation(async (path: string) => ({
    dev: 7n, ino: 15n, uid: path.startsWith('/views/') ? 1000n : 0n,
    isFile: () => path.endsWith('/task.json'), isDirectory: () => !path.endsWith('/task.json'),
  }));
});

describe('worker bind mounts', () => {
  it.each([
    ['order', 'nodes/中文 : 节点'],
    ['transactions/t/tasks/order', 'revisions/3/nodes/~mg-node-012345'],
  ])('exposes just the assigned node and the read-only order metadata for %s', async (order, node) => {
    const work = '/data/orders/' + order;
    const mapped = '/views/workspaces/' + order;
    const options = await views.options(candidate, work + '/' + node);
    expect(options.filter(x => x.startsWith('--property=Bind'))).toEqual([
      '--property=BindReadOnlyPaths="/views/candidates/pkg":"/data/assembly/candidates/pkg"',
      '--property=BindReadOnlyPaths="' + mapped + '/task.json":"' + work + '/task.json"',
      '--property=BindPaths="' + mapped + '/' + node + '":"' + work + '/' + node + '"',
    ]);
    expect(options.join(' ')).not.toMatch(/MG_NATIVE_(?:NETWORK|ALLOWED|LAN)/);
  });

  it('binds only the selected package for self-check', async () => {
    const opts = await views.options('/data/agents/release');
    expect(opts.filter(x => x.startsWith('--property=Bind'))).toEqual([
      '--property=BindReadOnlyPaths="/views/agents/release":"/data/agents/release"',
    ]);
  });

  it('rejects metadata redirected away from the selected order', async () => {
    fs.realpath.mockImplementation(async (path: string) => path.endsWith('/task.json') ? '/different/task.json' : path);
    await expect(views.options(candidate, '/data/orders/one/nodes/work')).rejects.toThrow(/映射/);
  });

  it.each(['/data/other/../orders/one/nodes/work','/data/orders/transactions/nodes/job',
    '/data/orders/one/nodes/bad"name', '/data/orders/one/nodes/bad\nname'])(
    'rejects unrepresentable or out-of-layout workspace %j', async path => {
      await expect(views.options(candidate, path)).rejects.toThrow();
    });
});
