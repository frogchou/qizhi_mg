import { afterEach, describe, expect, it, vi } from 'vitest';
import { configuredWorkerUid, SystemdSupervisor } from '../../apps/node-manager/src/supervisor/systemd.supervisor';

afterEach(() => vi.unstubAllEnvs());

describe('SystemdSupervisor', () => {
  it('starts the approved command with its job parameters and can stop the same transient unit', async () => {
    const run = vi.fn().mockResolvedValue(undefined);
    const supervisor = new SystemdSupervisor({ run });
    const args = ['agent', 'one argument with spaces', '$USERNAME'];
    await expect(supervisor.start({instanceId:'one', workingDirectory:'/data/nodes/one', environmentFile:'/run/mg/one.env', command:args}))
      .resolves.toEqual({instanceId:'one',unitName:'mg-agent-one'});
    expect(run.mock.calls[0][1]).toEqual(expect.arrayContaining(['--unit=mg-agent-one','--working-directory=/data/nodes/one','--property=EnvironmentFile=/run/mg/one.env']));
    expect(run.mock.calls[0][1].slice(-args.length)).toEqual(['agent','one argument with spaces','$$USERNAME']);
    await supervisor.stop('one');
    expect(run).toHaveBeenLastCalledWith('systemctl',['stop','mg-agent-one']);
  });

  it('launches jobs and self-checks through the same OS login even with legacy staging settings', async () => {
    vi.stubEnv('MG_NATIVE_TASK_LAUNCHER','systemd');
    vi.stubEnv('MG_NODE_WORKER_VIEW_ROOT','/obsolete/view');
    const run = vi.fn().mockResolvedValue(undefined);
    const supervisor = new SystemdSupervisor({run},'1001');
    await supervisor.start({instanceId:'one',workingDirectory:'/data/one',environmentFile:'/run/one.env',command:['agent']});
    await supervisor.selfCheck({agentId:'two',version:'1.0.0',packagePath:'/data/two',command:['agent','--self-check']});
    for (const [,args] of run.mock.calls) {
      expect(args).toContain('--uid=1001');
      expect(args).toContainEqual(expect.stringMatching(/worker-login\.cjs$/));
      expect(args.join(' ')).not.toMatch(/PrivateMounts|BindPaths|BindReadOnlyPaths|TemporaryFileSystem|qizhi-native-view|UnsetEnvironment=CODEX_HOME/);
    }
  });

  it('validates explicitly selected ordinary OS accounts', () => {
    expect(configuredWorkerUid(undefined)).toBeUndefined();
    expect(configuredWorkerUid('qizhi-worker',()=> '1001')).toBe('1001');
    expect(()=>configuredWorkerUid('test-alias',()=> '0')).toThrow(/非 root/);
    expect(()=>configuredWorkerUid('missing',()=>{throw new Error('unknown');})).toThrow(/找不到/);
    expect(()=>configuredWorkerUid('--uid=0')).toThrow(/名称/);
  });

  it('probes only the fixed capability entry point under the same login', async () => {
    const run = vi.fn().mockResolvedValue('{"available":true}\n');
    const supervisor = new SystemdSupervisor({ run }, '1001');
    await expect(supervisor.probeNative('runtime')).resolves.toEqual({ available:true });
    expect(run.mock.calls[0][1]).toEqual(expect.arrayContaining(['--uid=1001','--wait','--collect','--pipe','--quiet']));
    expect(run.mock.calls[0][1].slice(-2)).toEqual([expect.stringMatching(/probe-native\.ts$/),'runtime']);
    await expect(supervisor.probeNative('bad' as 'runtime')).rejects.toThrow();
    expect(run).toHaveBeenCalledTimes(1);
    run.mockResolvedValue('unrelated output');
    await expect(supervisor.probeNative('image')).rejects.toThrow();
  });
});
