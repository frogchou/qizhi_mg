import { realpath, stat } from 'node:fs/promises';
import { posix } from 'node:path';

/** A root-only deployment directory contains three UID-mapped bind mounts. systemd exposes only this job's subdirectories. */
export class WorkerViews {
  private constructor(
    private readonly uid: string,
    private readonly viewRoot: string,
    private readonly dataRoot: string,
    private readonly workspaceRoot: string,
    private readonly candidatesRoot: string,
    private readonly agentsRoot: string,
  ) {}

  static configured(uid: string | undefined, env: NodeJS.ProcessEnv): WorkerViews | undefined {
    const views = env.MG_NODE_WORKER_VIEW_ROOT;
    if (!views) return;
    const data = env.MG_NODE_WORKER_DATA_ROOT, work = env.MG_WORKSPACE_ROOT;
    const assembly = env.MG_ASSEMBLY_ROOT, agents = env.MG_AGENT_PACKAGE_ROOT;
    if (!uid || !safePath(views) || !safePath(data) || !safePath(work) || !safePath(assembly) || !safePath(agents)
      || ![work, assembly, agents].every(root => root.startsWith(data + '/'))
      || views === data || views.startsWith(data + '/') || data.startsWith(views + '/')) {
      throw new Error('工单目录映射需要独立的源目录、系统账号和完整的节点存储配置。');
    }
    return new WorkerViews(uid, views, data, work, posix.join(assembly, 'candidates'), agents);
  }

  async options(packagePath?: string, workspace?: string): Promise<string[]> {
    if (!bindPathSupported(packagePath)) throw new Error('节点缺少受管智能体包路径。');
    const candidate = packagePath.startsWith(this.candidatesRoot + '/');
    const root = candidate ? this.candidatesRoot : this.agentsRoot;
    const name = posix.relative(root, packagePath);
    if (posix.dirname(packagePath) !== root) throw new Error('智能体包不在本节点的版本目录中。');
    const options = [
      '--property=NoNewPrivileges=yes',
      '--property=TemporaryFileSystem=' + this.dataRoot + ':ro',
      '--property=BindReadOnlyPaths=' + await this.bind(candidate ? 'candidates' : 'agents', name, packagePath),
      '--setenv=DOCKER_HOST=unix:///run/user/' + this.uid + '/qizhi-worker-docker.sock',
      '--setenv=MG_NATIVE_BWRAP=system',
    ];
    if (workspace !== undefined) {
      if (!bindPathSupported(workspace) || !workspace.startsWith(this.workspaceRoot + '/')) throw new Error('工单工作区路径无效。');
      const local = posix.relative(this.workspaceRoot, workspace);
      const layout = /^((?:transactions\/[^/]+\/tasks\/)?[^/]+)\/(?:revisions\/[1-9][0-9]*\/)?nodes\/[^/]+$/;
      const order = layout.exec(local)?.[1];
      if (!order || order === 'transactions') throw new Error('工单工作区不属于本节点分工。');
      const metadata = posix.join(order, 'task.json');
      options.push('--property=BindReadOnlyPaths=' + await this.bind('workspaces', metadata, posix.join(this.workspaceRoot, metadata), 'file'));
      options.push('--property=BindPaths=' + await this.bind('workspaces', local, workspace));
    }
    return options;
  }

  private async bind(view: string, local: string, destination: string, kind: 'directory' | 'file' = 'directory'): Promise<string> {
    const source = posix.join(this.viewRoot, view, local);
    const [original, mapped, canonical, mappedCanonical] = await Promise.all([
      stat(destination, { bigint: true }), stat(source, { bigint: true }), realpath(destination), realpath(source),
    ]);
    if (canonical !== destination || mappedCanonical !== source || !(kind === 'file' ? mapped.isFile() : mapped.isDirectory()) ||
      mapped.uid !== BigInt(this.uid) || mapped.dev !== original.dev || mapped.ino !== original.ino) {
      throw new Error('节点的工单文件映射与部署目录或执行账号不符。');
    }
    // systemd-run splits unquoted whitespace and colons, even within an argv entry.
    return '"' + source + '":"' + destination + '"';
  }
}

function safePath(value?: string): value is string {
  return !!value && /^\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+$/.test(value) && value === posix.normalize(value);
}

function bindPathSupported(value?: string): value is string {
  // systemd's executor serializes bind paths a second time. Literal quotes and control
  // bytes do not round-trip there; new mapped tasks use a stable directory name for these keys.
  return !!value && posix.isAbsolute(value) && value === posix.normalize(value)
    && !value.endsWith('/') && !/['"\\\x00-\x1f\x7f]/.test(value);
}
