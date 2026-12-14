import { lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

function quoted(path: string) {
  if (!isAbsolute(path) || /[:\x00-\x1f\x7f]/.test(path)) throw new Error('无法安全装载此路径。');
  return '"' + path.replace(/\\/g,'\\\\').replace(/"/g,'\\"').replace(/%/g,'%%') + '"';
}

const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const nodeLayout = new RegExp('^((?:(transactions/' + uuid + ')/tasks/|\\.feishu-orders/)?' + uuid +
  ')/(?:revisions/[1-9]\\d*/)?nodes/[^/]+$', 'i');

async function readonlyMount(path: string, directory: boolean): Promise<string[]> {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!info) return []; // Older orders may predate some metadata files.
  if (!(directory ? info.isDirectory() : info.isFile() && info.nlink === 1) || await realpath(path) !== path)
    throw new Error('工单文件或快照目录与授权路径不符。');
  return ['--property=BindReadOnlyPaths=' + quoted(path)];
}

/** The order layout determines the mount points; callers cannot request extra host paths. */
export async function workspaceMounts(workingDirectory?: string, workerUid?: string, personalArchive = false): Promise<string[]> {
  const root = resolve(process.env.MG_WORKSPACE_ROOT || '/home/middleground/data/workspaces');
  const runtime = resolve(process.env.MG_INSTANCE_RUNTIME_ROOT || '/home/middleground/data/runtime/instances');
  const hidden = new Set([runtime, join(dirname(root),'uploads'), join(dirname(root),'knowledge-systems.json')]);
  if (process.env.MG_KNOWLEDGE_FILE) hidden.add(resolve(process.env.MG_KNOWLEDGE_FILE));
  const mounts: string[] = [];
  const node = workingDirectory && resolve(workingDirectory);
  if (node && (node === root || node.startsWith(root + sep))) {
    const layout = nodeLayout.exec(relative(root,node).split(sep).join('/'));
    if (!layout || await realpath(node) !== node) throw new Error('节点工作目录与工单不符。');
    if (!workerUid || !/^[1-9]\d*$/.test(workerUid)) throw new Error('执行工单须使用非 root 的执行账号。');
    const task = join(root,layout[1]);
    mounts.push('--property=TemporaryFileSystem=' + quoted(root) + ':ro',
      '--property=BindPaths=' + quoted(node));
    mounts.push(...await readonlyMount(join(task,'task.json'),false),
      ...await readonlyMount(join(task,'state.json'),false),
      ...await readonlyMount(join(task,'shared-snapshot'),true));
    // Only an explicitly granted, never-shared transaction may expose its raw archive.
    // Shared jobs retrieve approved records and artifacts via the live lease instead.
    if (layout[2] && personalArchive === true) {
      const transaction = join(root,layout[2]);
      mounts.push(...await readonlyMount(join(transaction,'memory'),true),
        ...await readonlyMount(join(transaction,'results'),true));
    }
  } else {
    hidden.add(root);
  }
  mounts.push('--property=InaccessiblePaths=' + [...hidden].map(p=>'-' + quoted(p)).join(' '));
  return mounts;
}
