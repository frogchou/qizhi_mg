import { appendFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, isAbsolute, relative, resolve, join, sep } from 'node:path';
import type { DataSource } from 'typeorm';
import { atomicWrite, canonicalDirectory, ensureDirectory } from '../../../../packages/assembled-agent/src/files.js';
import type { TaskEnvelope } from '../../../../packages/agent-protocol/src/index.js';
import { nodeWorkspaceGuide, type WorkOrderContext } from './work-order-context.js';

export type TaskWorkspace = {
  taskId: string;
  root: string;
  plansPath: string;
  sessionPath: string;
  nodesPath: string;
  artifactsPath: string;
  qualityPath: string;
};

export type TaskWorkspaceInput = { id: string; goal: string; acceptanceMode: string; transactionId?: string };
type WorkspaceDatabase = Pick<DataSource, 'query'>;

/** Owns the safe, durable on-disk layout for one control-plane task. */
export class TaskWorkspaceService {
  private readonly root: string;

  private readonly db?: WorkspaceDatabase;
  public constructor(input: { root: string; db?: WorkspaceDatabase }) {
    this.root = resolve(input.root);
    this.db = input.db;
  }

  public transactionRoot(transactionId: string): string {
    return join(this.root, 'transactions', safeSegment(transactionId));
  }

  public async create(task: TaskWorkspaceInput): Promise<TaskWorkspace> {
    const workspace = this.describe(task.id, task.transactionId);
    if (task.transactionId) {
      const transaction = await canonicalDirectory(this.transactionRoot(task.transactionId));
      await ensureDirectory(transaction, 'tasks');
    } else {
      await mkdir(this.root, {recursive:true});
    }
    await mkdir(workspace.root, {mode:0o700});
    try {
      await this.initializeWorkspace(workspace, task);
      return workspace;
    } catch (error) {
      await this.removeTaskWorkspace(task.id, task.transactionId);
      throw error;
    }
  }

  private async initializeWorkspace(workspace: TaskWorkspace, task: TaskWorkspaceInput) {
    await Promise.all([
      mkdir(workspace.plansPath, { recursive: true }),
      mkdir(workspace.sessionPath, { recursive: true }),
      mkdir(workspace.nodesPath, { recursive: true }),
      mkdir(workspace.artifactsPath, { recursive: true }),
      mkdir(workspace.qualityPath, { recursive: true }),
      ...(task.transactionId ? [] : [mkdir(join(workspace.sessionPath, 'memory'), { recursive: true })]),
      mkdir(join(workspace.root, 'interactions'), { recursive: true }),
    ]);
    await this.writeJson(join(workspace.root, 'task.json'), {
      id: task.id,
      ...(process.env.MG_WORKSPACE_ENCODE_NODE_KEYS === '1' ? { nodeDirectoryLayout: 'systemd-v1' } : {}),
      ...(task.transactionId ? { transactionId: task.transactionId } : {}),
      goal: task.goal,
      acceptanceMode: task.acceptanceMode,
      createdAt: new Date().toISOString(),
    });
    await this.writeJson(join(workspace.root, 'state.json'), { taskId: task.id, state: 'received', updatedAt: new Date().toISOString() });
  }

  public taskRoot(taskId: string, transactionId?: string): string {
    if (['transactions','.feishu-orders'].includes(safeSegment(taskId).toLowerCase())) throw new Error('Reserved task identifier.');
    return transactionId ? join(this.transactionRoot(transactionId), 'tasks', taskId) : join(this.root, taskId);
  }

  /** Reconstruct the platform-owned path using the persisted relationship, including after restart. */
  public async resolveTaskRoot(taskId: string, db = this.db): Promise<string> {
    const [task] = db ? await db.query<{transaction_id:string|null;source_system:string|null;workspace_path:string}[]>(
      'SELECT transaction_id,source_system,workspace_path FROM tasks WHERE id=$1', [taskId]) : [];
    if (task?.source_system === 'feishu' || task?.source_system === 'email') {
      // Group context comes from the frozen snapshot inside the order. Keep previously stored orders readable.
      const root = this.taskRoot(taskId);
      const legacy = join(this.root,'.feishu-orders',taskId);
      if (task.source_system === 'feishu' && task.workspace_path === legacy) return legacy;
      if (task.workspace_path !== root) throw new Error('工单工作目录与已登记的位置不符。');
      return root;
    }
    return this.taskRoot(taskId, task?.transaction_id ?? undefined);
  }

  /** Removes only the freshly-created workspace for an aborted task creation. */
  public async removeTaskWorkspace(taskId: string, transactionId?: string): Promise<void> {
    if (transactionId) await canonicalDirectory(join(this.transactionRoot(transactionId),'tasks'));
    await rm(this.taskRoot(taskId, transactionId), { recursive: true, force: true });
  }

  public async createNodeWorkspace(taskId: string, nodeKey: string, revisionNumber=0): Promise<string> {
    const path = await nodeWorkspacePath(await this.resolveTaskRoot(taskId), nodeKey, revisionNumber);
    await mkdir(path, { recursive: true });
    return path;
  }

  /** Creates the immutable parent directory for one archived node-output revision. */
  public async createArtifactRevisionDirectory(taskId: string, nodeId: string, revision: number): Promise<string> {
    if (!Number.isInteger(revision) || revision < 1) throw new Error('Artifact revision must be a positive integer.');
    const path = await this.resolveTaskPath(taskId, join('artifacts', 'nodes', safeSegment(nodeId), `revision-${revision}`));
    await mkdir(path, { recursive: true });
    return path;
  }

  public async writeNodeEnvelope(taskId: string, nodeKey: string, envelope: unknown, revisionNumber=0, guideContext?: WorkOrderContext, personalArchive=false): Promise<string> {
    const root=await this.createNodeWorkspace(taskId,nodeKey,revisionNumber);
    const message=envelope as Partial<TaskEnvelope>;
    if (guideContext) {
      const guide = nodeWorkspaceGuide(guideContext, message, guideContext.memoryPath, personalArchive);
      const transaction = personalArchive && guideContext.kind === 'transaction' && guideContext.transactionId
        ? this.transactionRoot(guideContext.transactionId) : undefined;
      const hostPaths = {
        task: await this.resolveTaskRoot(taskId),
        node: root, inputs: join(root,'input'), outputs: join(root,'outputs'),
        files: guide.inputs.map(file => ({name:file.name, path:resolve(root,file.path)})),
        ...(guide.memoryPath ? {transactionMemorySnapshot:resolve(root,guide.memoryPath)} : {}),
        ...(transaction ? {transaction, transactionMemory:join(transaction,'memory'),
          transactionIndex:join(transaction,'memory','transaction.json'), transactionResults:join(transaction,'results')} : {}),
      };
      await atomicWrite(root, 'input', 'work-order-context.json', JSON.stringify({...guide,hostPaths}, null, 2));
    }
    const path = join(root,'envelope.json');
    await this.writeJson(path, envelope);
    return path;
  }

  public async writeInteractionRequest(taskId: string, interactionId: string, request: Record<string, unknown>): Promise<string> {
    const directory = await this.interactionDirectory(taskId, interactionId);
    const path = join(directory, 'request.json');
    await this.writeJson(path, request);
    return path;
  }

  public async appendInteractionMessage(taskId: string, interactionId: string, message: Record<string, unknown>): Promise<string> {
    const directory = await this.interactionDirectory(taskId, interactionId);
    const path = join(directory, 'messages.jsonl');
    await appendFile(path, `${JSON.stringify(message)}\n`, { encoding: 'utf8', mode: 0o600 });
    return path;
  }

  public async writeInteractionAnswer(taskId: string, interactionId: string, answer: Record<string, unknown>, db?: WorkspaceDatabase): Promise<string> {
    const root = await this.resolveTaskRoot(taskId,db);
    const directory = 'interactions/' + safeSegment(interactionId);
    await atomicWrite(root,directory,'answer.json',JSON.stringify(answer,null,2)+'\n');
    return join(root,directory,'answer.json');
  }

  /** Seals verified checkpoint bytes beneath their node, preserving no agent-controlled path. */
  public async writeNodeCheckpoint(taskId: string, nodeKey: string, resumeKey: string, checkpoint: Buffer, revisionNumber=0): Promise<{ workspaceRelativePath: string; sha256: string }> {
    const nodeWorkspace = await this.createNodeWorkspace(taskId, nodeKey,revisionNumber);
    const directory = join(nodeWorkspace, 'checkpoints');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, `${safeSegment(resumeKey)}.checkpoint`);
    const temporary = path+'.'+randomUUID()+'.tmp';
    await writeFile(temporary, checkpoint, { mode: 0o600,flag:'wx' });
    await rename(temporary,path);
    return { workspaceRelativePath: relative(nodeWorkspace, path).split(sep).join('/'), sha256: createHash('sha256').update(checkpoint).digest('hex') };
  }

  /** Writes a versioned local input made from an already archived prior delivery. */
  public async writeNodeReworkInput(taskId: string, nodeKey: string, fileName: string, content: string | Buffer, revisionNumber=0): Promise<string> {
    const nodeWorkspace = await this.createNodeWorkspace(taskId, nodeKey,revisionNumber);
    const path = join(nodeWorkspace, 'input', safeSegment(fileName));
    await mkdir(join(nodeWorkspace, 'input'), { recursive: true });
    await writeFile(path, content);
    return relative(nodeWorkspace, path);
  }

  /** Removes only named, mutable node outputs before a human-requested rework. */
  public async clearNodeReworkOutputs(taskId: string, nodeKey: string, outputPaths: readonly string[], revisionNumber=0): Promise<void> {
    const nodeWorkspace = await this.createNodeWorkspace(taskId, nodeKey,revisionNumber);
    await Promise.all(outputPaths.map(async (outputPath) => {
      const target = resolveNodeOutput(nodeWorkspace, outputPath);
      await rm(target, { recursive: true, force: true });
    }));
  }

  public async writeReworkSnapshot(taskId: string, cycle: number, snapshot: Record<string, unknown>, revisionNumber=0): Promise<string> {
    if (!Number.isInteger(cycle) || cycle < 1) throw new Error('Rework cycle must be a positive integer.');
    const path = await this.resolveTaskPath(taskId, join('session','rework',...(revisionNumber?[String(revisionNumber)]:[]),`${cycle}.json`));
    await mkdir(dirname(path), { recursive: true });
    await this.writeJson(path, snapshot);
    return path;
  }

  public async resolveTaskPath(taskId: string, taskRelativePath: string, db?: WorkspaceDatabase): Promise<string> {
    if (!taskRelativePath || isAbsolute(taskRelativePath)) throw new Error('Task path must be a contained relative path.');
    const root = await this.resolveTaskRoot(taskId, db);
    const candidate = resolve(root, taskRelativePath);
    if (relative(root, candidate).startsWith('..') || isAbsolute(relative(root, candidate))) throw new Error('Task path must remain contained in the task root.');
    return candidate;
  }

  private describe(taskId: string, transactionId?: string): TaskWorkspace {
    const root = this.taskRoot(taskId, transactionId);
    return {
      taskId,
      root,
      plansPath: join(root, 'plans'),
      sessionPath: join(root, 'session'),
      nodesPath: join(root, 'nodes'),
      artifactsPath: join(root, 'artifacts'),
      qualityPath: join(root, 'quality'),
    };
  }

  private async interactionDirectory(taskId: string, interactionId: string): Promise<string> {
    const path = await this.resolveTaskPath(taskId, join('interactions', safeSegment(interactionId)));
    await mkdir(path, { recursive: true, mode: 0o700 });
    return path;
  }

  private async writeJson(path: string, value: unknown): Promise<void> {
    await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  }
}

/** Keeps persisted work orders on their original layout, including after changing the node configuration. */
export async function nodeWorkspacePath(taskRoot: string, nodeKey: string, revisionNumber: number): Promise<string> {
  if (!Number.isSafeInteger(revisionNumber) || revisionNumber < 0) throw new Error('Invalid task revision number.');
  let name = safeSegment(nodeKey);
  const prefix = '~mg-node-';
  if (name.startsWith(prefix) || /['"\x00-\x1f\x7f]/.test(name) || Buffer.byteLength(name) > 255) {
    const metadata = await readFile(join(taskRoot, 'task.json'), 'utf8').catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return '{}'; // Legacy workspaces may predate task.json.
      throw err;
    });
    if (JSON.parse(metadata).nodeDirectoryLayout === 'systemd-v1') {
      name = prefix + createHash('sha256').update(name, 'utf16le').digest('hex');
    }
  }
  return join(taskRoot, ...(revisionNumber ? ['revisions', String(revisionNumber)] : []), 'nodes', name);
}

function safeSegment(value: string): string {
  if (!value || value === '.' || value === '..' || value.includes('/') || value.includes('\\')) throw new Error('Task path segment is invalid.');
  return value;
}

function resolveNodeOutput(nodeWorkspace: string, outputPath: string): string {
  if (!outputPath || isAbsolute(outputPath)) throw new Error('Node output path must be a contained relative path.');
  const target = resolve(nodeWorkspace, outputPath);
  const path = relative(nodeWorkspace, target);
  if (!path || path.startsWith('..') || isAbsolute(path)) throw new Error('Node output path must remain contained in the node workspace.');
  return target;
}
