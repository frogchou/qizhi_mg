import { lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

function quoted(path: string) {
  if (!isAbsolute(path) || /[:\x00-\x1f\x7f]/.test(path)) throw new Error('无法安全装载此路径。');
  return '"' + path.replace(/\\/g,'\\\\').replace(/"/g,'\\"').replace(/%/g,'%%') + '"';
}

/** Every worker gets the normal host login. Limit access to staged credentials and other owners' stored orders. */
export async function workspaceMounts(workingDirectory?: string, workerUid?: string): Promise<string[]> {
  const root = resolve(process.env.MG_WORKSPACE_ROOT || '/home/middleground/data/workspaces');
  const orders = join(root, '.feishu-orders');
  const runtime = resolve(process.env.MG_INSTANCE_RUNTIME_ROOT || '/home/middleground/data/runtime/instances');
  const hidden = new Set([runtime, join(dirname(root), 'uploads'), join(dirname(root), 'knowledge-systems.json')]);
  if (process.env.MG_KNOWLEDGE_FILE) hidden.add(resolve(process.env.MG_KNOWLEDGE_FILE));
  const mounts: string[] = [];
  const node = workingDirectory && resolve(workingDirectory);
  if (node && (node === orders || node.startsWith(orders + sep))) {
    const path = relative(orders,node).split(sep).join('/');
    const match = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/(?:revisions\/[1-9]\d*\/)?nodes\/[^/]+$/i.exec(path);
    if (!match || await realpath(node) !== node) throw new Error('节点工作目录与工单不符。');
    if (!workerUid || !/^[1-9]\d*$/.test(workerUid)) throw new Error('访问个人工单须使用非 root 的执行账号。');
    const snapshot = join(orders, match[1], 'shared-snapshot');
    const info = await lstat(snapshot).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (info && (!info.isDirectory() || await realpath(snapshot) !== snapshot)) {
      throw new Error('工单快照目录与授权路径不符。');
    }
    // The scheduler copies each node's approved inputs and dependencies into its workspace.
    mounts.push('--property=TemporaryFileSystem=' + quoted(root) + ':ro',
      '--property=BindPaths=' + quoted(node));
    if (info) mounts.push('--property=BindReadOnlyPaths=' + quoted(snapshot));
  } else {
    hidden.add(orders);
  }
  mounts.push('--property=InaccessiblePaths=' + [...hidden].map(p => '-' + quoted(p)).join(' '));
  return mounts;
}
