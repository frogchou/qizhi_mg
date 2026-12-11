import { afterEach, describe, expect, it, vi } from 'vitest';

import { ControlService } from '../../apps/node-manager/src/control/control.service';
import * as packages from '../../packages/assembled-agent/src/package.js';

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('node manager control service', () => {
  it('passes the node Docker endpoint to sealed jobs, trials and self-checks', async () => {
    vi.spyOn(packages,'verifyCandidate').mockResolvedValue(undefined);
    vi.stubEnv('MG_ASSEMBLY_DOCKER_HOST','unix:///run/assembly.sock');
    vi.stubEnv('MG_ASSEMBLY_IMAGE','sha256:'+'4'.repeat(64));
    const candidateId='11111111-1111-1111-1111-111111111111', digest='1'.repeat(64);
    const record={agentId:'registered',version:'1',status:'ready',packagePath:'/data/package',packageDigest:digest,entryCommand:['agent']};
    const start=vi.fn().mockResolvedValue({unitName:'unit'}), selfCheck=vi.fn();
    const catalog={find:vi.fn().mockResolvedValue(record),upsertReady:vi.fn()};
    const service=new ControlService({catalog,supervisor:{start,stop:vi.fn()},selfCheckSupervisor:{selfCheck},
      selfCheckCatalog:{inspectSelfCheck:vi.fn().mockResolvedValue({...record,command:[]})}});
    const request={instanceId:'one',agentId:'registered',version:'1',workspacePath:'/data/order',environmentFile:'/data/env',envelopePath:'/data/envelope'};
    await service.startInstance(request);
    await service.startInstance({...request,agentId:'mg-assembly-trial',version:'1.0.0',trial:{candidateId,packageDigest:digest}});
    await service.requestSelfCheck(record);
    const oldWireRequest={...request,workspacePath:'/data/.feishu-orders/task/nodes/film',isolatedTaskId:'private-order'};
    await service.startInstance(oldWireRequest);
    expect(start.mock.calls[2][0].command).toEqual(start.mock.calls[0][0].command);
    expect(start.mock.calls[2][0]).not.toHaveProperty('isolatedTaskId');
    expect(start).toHaveBeenCalledTimes(3);
    for (const [spec] of [...start.mock.calls,...selfCheck.mock.calls]) expect(spec.command).toContain('MG_ASSEMBLY_DOCKER_HOST=unix:///run/assembly.sock');
    catalog.find.mockResolvedValue({...record,packageDigest:undefined});
    await service.startInstance(request);
    expect(start.mock.calls[3][0].command).toEqual(['agent']);
  });
  it('refuses unapproved versions and starts only a ready package entry point', async () => {
    const start = vi.fn().mockResolvedValue({ instanceId: 'instance-1', unitName: 'mg-agent-instance-1' });
    const catalog = { find: vi.fn().mockResolvedValue({ status: 'pending_review', entryCommand: ['tsx', 'src/main.ts'] }), upsertReady: vi.fn() };
    const service = new ControlService({
      catalog,
      supervisor: { start, stop: vi.fn() },
    });
    await expect(service.startInstance({ instanceId: 'instance-1', agentId: 'ragflow-knowledge', version: '1.0.0', workspacePath: '/tmp/work', environmentFile: '/tmp/env', envelopePath: '/tmp/work/envelope.json' })).rejects.toThrow(/ready/i);

    catalog.find = vi.fn().mockResolvedValue({ status: 'ready', entryCommand: ['tsx', 'src/main.ts'] });
    await service.startInstance({ instanceId: 'instance-1', agentId: 'ragflow-knowledge', version: '1.0.0', workspacePath: '/tmp/work', environmentFile: '/tmp/env', envelopePath: '/tmp/work/envelope.json', command: ['rm', '-rf', '/'] } as never);
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ command: ['tsx', 'src/main.ts'], workingDirectory: '/tmp/work' }));
  });

  it('upserts only ready versions into the launch catalog', async () => {
    const upsertReady = vi.fn().mockResolvedValue(undefined);
    const service = new ControlService({ catalog: { find: vi.fn(), upsertReady }, supervisor: { start: vi.fn(), stop: vi.fn() } });

    await service.syncReadyVersion({ agentId: 'ppt-maker', version: '1.0.1', packagePath: '/agents/ppt-maker', entryCommand: ['tsx', 'src/main.ts'] });

    expect(upsertReady).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'ppt-maker', version: '1.0.1' }));
  });

  it('only dispatches the two fixed native capability probes',async () => {
    const probeNative = vi.fn().mockResolvedValue({available:true});
    const service = new ControlService({catalog:{find:vi.fn(),upsertReady:vi.fn()},supervisor:{start:vi.fn(),stop:vi.fn()},
      nativeProbeSupervisor:{probeNative}});
    await expect(service.probeNative('image')).resolves.toEqual({available:true});
    await expect(service.probeNative('custom-command')).rejects.toThrow();
    expect(probeNative.mock.calls).toEqual([['image']]);
  });

  it('runs a self-check only when the static manifest matches the approved identity', async () => {
    const selfCheck = vi.fn().mockResolvedValue(undefined);
    const service = new ControlService({
      catalog: { find: vi.fn(), upsertReady: vi.fn() }, supervisor: { start: vi.fn(), stop: vi.fn() },
      selfCheckCatalog: { inspectSelfCheck: vi.fn().mockResolvedValue({ agentId: 'ragflow-knowledge', version: '1.0.0', packagePath: '/agents/ragflow-knowledge', command: ['tsx', 'src/self-check.ts'] }) },
      selfCheckSupervisor: { selfCheck },
    });
    await service.requestSelfCheck({ agentId: 'ragflow-knowledge', version: '1.0.0', packagePath: '/agents/ragflow-knowledge' });
    expect(selfCheck).toHaveBeenCalledWith(expect.objectContaining({ command: ['tsx', 'src/self-check.ts'] }));
  });
});
