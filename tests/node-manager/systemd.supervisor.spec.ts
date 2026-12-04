import { describe, expect, it, vi } from 'vitest';

import { configuredWorkerUid, SystemdSupervisor } from '../../apps/node-manager/src/supervisor/systemd.supervisor';

describe('SystemdSupervisor', () => {
  it('starts an instance in a deterministic transient unit with its own workspace', async () => {
    const run = vi.fn().mockResolvedValue(undefined);
    const supervisor = new SystemdSupervisor({ run });

    const started = await supervisor.start({ instanceId: 'instance-1', workingDirectory: '/home/middleground/data/workspaces/task-1', environmentFile: '/run/mg/instance-1.env', command: ['tsx', 'src/main.ts'] });

    expect(started).toEqual({ instanceId: 'instance-1', unitName: 'mg-agent-instance-1' });
    expect(run).toHaveBeenCalledWith('systemd-run', expect.arrayContaining(['--unit=mg-agent-instance-1', '--working-directory=/home/middleground/data/workspaces/task-1', '--property=EnvironmentFile=/run/mg/instance-1.env', 'tsx', 'src/main.ts']));
  });

  it('stops idempotently using the same deterministic unit name', async () => {
    const run = vi.fn().mockResolvedValue(undefined);
    const supervisor = new SystemdSupervisor({ run });
    await supervisor.stop('instance-1');
    expect(run).toHaveBeenCalledWith('systemctl', ['stop', 'mg-agent-instance-1']);
  });

  it('uses the deployment identity for jobs and self-checks',async()=>{
    const run=vi.fn().mockResolvedValue(undefined);
    const uid=configuredWorkerUid('qizhi-worker',()=> '1001');
    const supervisor=new SystemdSupervisor({run},uid);
    await supervisor.start({instanceId:'one',workingDirectory:'/tmp/one',environmentFile:'/run/test.env',command:['agent']});
    await supervisor.selfCheck({agentId:'one',version:'1.0.0',packagePath:'/tmp/one',command:['agent','--self-check']});
    for (const call of run.mock.calls) {
      expect(call[1]).toEqual(expect.arrayContaining(['--uid=1001', '--property=UnsetEnvironment=CODEX_HOME']));
    }
    expect(configuredWorkerUid(undefined)).toBeUndefined();
    expect(()=>configuredWorkerUid('test-alias',()=> '0')).toThrow(/非 root/);
    expect(()=>configuredWorkerUid('missing',()=>{throw new Error('unknown');})).toThrow(/找不到/);
    expect(()=>configuredWorkerUid('--uid=0')).toThrow(/名称/);
  });
});
