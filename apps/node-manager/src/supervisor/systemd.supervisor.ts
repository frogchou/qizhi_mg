import { execFileSync, spawn } from 'node:child_process';

import type { InstanceLaunchSpec, ProcessSupervisor, SelfCheckSupervisor, StartedInstance } from './supervisor.js';
import { WorkerViews } from './worker-views.js';

export interface CommandRunner { run(command: string, args: string[]): Promise<void>; }

/** Resolve the deployment's local account once. Work orders cannot change the service identity. */
export function configuredWorkerUid(user: string | undefined, lookup = (name: string) =>
  execFileSync('/usr/bin/id', ['-u', '--', name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()): string | undefined {
  if (!user) return;
  if (!/^[a-zA-Z_][a-zA-Z0-9_.-]*\$?$/.test(user) || user.length > 64) {
    throw new Error('MG_NODE_WORKER_USER 必须是本机已有的普通服务账号名称。');
  }
  let uid: string;
  try {
    uid = lookup(user);
  } catch {
    throw new Error('找不到 MG_NODE_WORKER_USER 指定的系统账号。');
  }
  if (!/^[1-9][0-9]*$/.test(uid) || Number(uid) >= 4294967295) {
    throw new Error('MG_NODE_WORKER_USER 需要非 root 服务账号。');
  }
  return uid;
}

export class SystemdSupervisor implements ProcessSupervisor, SelfCheckSupervisor {
  public constructor(private readonly runner: CommandRunner = { run: runCommand }, private readonly workerUid?: string,
    private readonly views = WorkerViews.configured(workerUid, process.env)) {}

  private identityOptions(unit: string): string[] {
    // The scheduler can supply its own CODEX_HOME in EnvironmentFile. A selected worker uses its own login.
    if (!this.workerUid) return [];
    const options = [`--uid=${this.workerUid}`, '--property=UnsetEnvironment=CODEX_HOME'];
    if (process.env.MG_NATIVE_TASK_LAUNCHER === 'systemd') {
      const staging = `qizhi-native-view@${unit}.service`;
      options.push(
        '--setenv=MG_NATIVE_TASK_LAUNCHER=systemd',
        '--property=Requires=' + staging,
        '--property=After=' + staging,
        '--property=PrivateMounts=yes',
        '--property=PrivatePIDs=yes',
        '--property=NoNewPrivileges=yes',
        `--property=BindPaths=/run/qizhi-native-private/${unit}.service:/run/qizhi-native-session`,
      );
    }
    return options;
  }

  public async start(spec: InstanceLaunchSpec): Promise<StartedInstance> {
    const unitName = unitFor(spec.instanceId);
    if (spec.command.length === 0) throw new Error('Agent command must not be empty.');
    await this.runner.run('systemd-run', [
      this.workerUid ? '--service-type=exec' : '--no-block',
      ...this.identityOptions(unitName),
      ...(await this.views?.options(spec.packagePath, spec.workingDirectory) ?? []),
      `--unit=${unitName}`,
      `--working-directory=${spec.workingDirectory}`,
      `--property=EnvironmentFile=${spec.environmentFile}`,
      ...spec.command,
    ]);
    return { instanceId: spec.instanceId, unitName };
  }

  public async stop(instanceId: string): Promise<void> {
    await this.runner.run('systemctl', ['stop', unitFor(instanceId)]);
  }

  public async selfCheck(spec: { agentId: string; version: string; packagePath: string; command: string[] }): Promise<void> {
    const suffix = `${spec.agentId}-${spec.version}`.replace(/[^A-Za-z0-9-]/g, '-');
    const unit = `mg-self-check-${suffix}`;
    await this.runner.run('systemd-run', ['--wait', '--collect', ...this.identityOptions(unit), ...(await this.views?.options(spec.packagePath) ?? []),
      `--unit=${unit}`, `--working-directory=${spec.packagePath}`, ...spec.command]);
  }
}

export function unitFor(instanceId: string): string {
  if (!/^[A-Za-z0-9-]{1,120}$/.test(instanceId)) throw new Error('Instance ID contains unsupported characters.');
  return `mg-agent-${instanceId}`;
}

function runCommand(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'ignore' });
    child.once('error', reject);
    child.once('exit', (code) => {
      // systemctl stop returns EXIT_NOTINSTALLED (5) for an unloaded transient unit.
      if (code === 0 || (command === 'systemctl' && args[0] === 'stop' && code === 5)) resolve();
      else reject(new Error(`${command} exited with code ${code ?? 'unknown'}.`));
    });
  });
}
