import { execFileSync, spawn } from 'node:child_process';
import { join } from 'node:path';
import { imageBudgetEnvironmentKeys } from '../../../../packages/codex-runtime/src/image-limits.js';

import type { InstanceLaunchSpec, NativeProbeSupervisor, ProcessSupervisor, SelfCheckSupervisor, StartedInstance } from './supervisor.js';
import { feishuWorkspaceView, legacyWorkspaceMask } from './feishu-workspace.js';

export interface CommandRunner { run(command: string, args: string[], captureOutput?: boolean): Promise<string | void>; }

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

export class SystemdSupervisor implements ProcessSupervisor, SelfCheckSupervisor, NativeProbeSupervisor {
  public constructor(private readonly runner: CommandRunner = { run: runCommand }, private readonly workerUid = process.getuid?.().toString()) {}

  private loginUnit(options: string[], command: string[], captureOutput = false, namespace?: {uid:string;gid:string;executable:string}): Promise<string | void> {
    if (!command.length) throw new Error('Agent command must not be empty.');
    const budgets = imageBudgetEnvironmentKeys.flatMap(key => process.env[key] ? [key + '=' + process.env[key]] : []);
    const args = [join(__dirname, 'worker-login.cjs'), ...(namespace?['--feishu-isolated',namespace.executable]:[]),
      ...(budgets.length ? ['/usr/bin/env', ...budgets] : []), ...command];
    return this.runner.run('systemd-run', [
      '--service-type=exec',
      ...(namespace ? ['--uid=0'] : this.workerUid ? ['--uid=' + this.workerUid] : []),
      ...(namespace ? [] : ['--property=EnvironmentFile=-/etc/environment']), ...options,
      // systemd service command lines use a doubled dollar sign for a literal dollar.
      '--', ...(namespace?['/usr/bin/unshare','--mount','--pid','--fork','--mount-proc','--kill-child=SIGKILL','--',
        '/usr/bin/setpriv','--reuid='+namespace.uid,'--regid='+namespace.gid,'--clear-groups','--bounding-set=-all',
        '--inh-caps=-all','--ambient-caps=-all','--no-new-privs','--']:[]), process.execPath, ...args.map(arg => arg.split('$').join('$$')),
    ], captureOutput);
  }

  public async start(spec: InstanceLaunchSpec): Promise<StartedInstance> {
    const unitName = unitFor(spec.instanceId);
    let namespace: {uid:string;gid:string;executable:string}|undefined;
    let mounts: string[];
    if (spec.isolatedTaskId!==undefined) {
      if (!this.workerUid || !/^[1-9]\d*$/.test(this.workerUid)) throw new Error('飞书节点须配置非 root 的工单执行账号。');
      const gid = execFileSync('/usr/bin/id',['-g','--',this.workerUid],{encoding:'utf8'}).trim();
      if (!/^\d+$/.test(gid)) throw new Error('飞书工单执行账号没有有效的系统组。');
      const view = await feishuWorkspaceView(spec,{uid:this.workerUid,gid});
      namespace = {uid:this.workerUid,gid,executable:view.executable};
      mounts = view.options;
    } else mounts = process.platform==='linux' ? [legacyWorkspaceMask(spec)] : [];
    await this.loginUnit([
      `--unit=${unitName}`,
      `--working-directory=${spec.workingDirectory}`,
      `--property=EnvironmentFile=${spec.environmentFile}`,
      ...mounts,
    ], spec.command,false,namespace);
    return { instanceId: spec.instanceId, unitName };
  }

  public async stop(instanceId: string): Promise<void> {
    await this.runner.run('systemctl', ['stop', unitFor(instanceId)]);
  }

  public async selfCheck(spec: { agentId: string; version: string; packagePath: string; command: string[] }): Promise<void> {
    const suffix = `${spec.agentId}-${spec.version}`.replace(/[^A-Za-z0-9-]/g, '-');
    const unit = `mg-self-check-${suffix}`;
    await this.loginUnit(['--wait', '--collect', ...(process.platform==='linux'?[legacyWorkspaceMask()]:[]), `--unit=${unit}`, `--working-directory=${spec.packagePath}`], spec.command);
  }

  public async probeNative(kind: 'runtime' | 'image'): Promise<{ available:boolean; reason?:string }> {
    if (kind !== 'runtime' && kind !== 'image') throw new Error('Unknown node capability.');
    const output = await this.loginUnit(['--wait', '--collect', '--pipe', '--quiet', '--property=RuntimeMaxSec=90s'], [
      process.execPath, join(__dirname, '../../../../node_modules/tsx/dist/cli.mjs'), join(__dirname, 'probe-native.ts'), kind,
    ], true);
    try {
      const reply = JSON.parse((output || '').trimEnd().split('\n').at(-1) || '');
      if (typeof reply?.available === 'boolean' && (reply.reason === undefined || typeof reply.reason === 'string')) {
        return { available:reply.available, ...(reply.reason ? {reason:reply.reason.slice(0, 500)} : {}) };
      }
    } catch { /* The process output may contain account data. Report only a fixed diagnostic. */ }
    throw new Error('节点能力探测未返回有效结果。');
  }
}

export function unitFor(instanceId: string): string {
  if (!/^[A-Za-z0-9-]{1,120}$/.test(instanceId)) throw new Error('Instance ID contains unsupported characters.');
  return `mg-agent-${instanceId}`;
}

function runCommand(command: string, args: string[], captureOutput = false): Promise<string | void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', captureOutput ? 'pipe' : 'ignore', 'ignore'] });
    let output = '';
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      // Only the final probe response line is part of the API.
      output = (output + chunk).slice(-8192);
    });
    child.once('error', reject);
    child.once('close', (code) => {
      // systemctl stop returns EXIT_NOTINSTALLED (5) for an unloaded transient unit.
      if (code === 0 || (command === 'systemctl' && args[0] === 'stop' && code === 5)) resolve(captureOutput ? output : undefined);
      else reject(new Error(`${command} exited with code ${code ?? 'unknown'}.`));
    });
  });
}
