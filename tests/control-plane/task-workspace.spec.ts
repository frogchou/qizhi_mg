import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TaskWorkspaceService } from '../../apps/control-plane/src/tasks/task-workspace.service';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

async function workspace(): Promise<{ service: TaskWorkspaceService; root: string }> {
  const root = await mkdtemp(join(tmpdir(), 'mg-task-workspace-'));
  roots.push(root);
  return { root, service: new TaskWorkspaceService({ root }) };
}

describe('TaskWorkspaceService', () => {
  it('creates the complete task directory with safe task metadata and initial state', async () => {
    const { service } = await workspace();
    const task = await service.create({ id: 'task-438c', goal: '制作438c项目介绍PPT', acceptanceMode: 'platform_auto' });

    await expect(readFile(join(task.root, 'task.json'), 'utf8')).resolves.toContain('制作438c项目介绍PPT');
    await expect(readFile(join(task.root, 'state.json'), 'utf8')).resolves.toContain('received');
    expect(await readdir(task.root)).toEqual(expect.arrayContaining(['plans', 'session', 'nodes', 'artifacts', 'quality']));
    expect(task.root).toContain('task-438c');
  });

  it('creates node envelopes only below the selected task directory', async () => {
    const { service } = await workspace();
    await service.create({ id: 'task-438c', goal: '制作438c项目介绍PPT', acceptanceMode: 'platform_auto' });

    const node = await service.createNodeWorkspace('task-438c', 'retrieve-milestones');
    const envelopePath = await service.writeNodeEnvelope('task-438c', 'retrieve-milestones', { taskId: 'task-438c', node: 'retrieve-milestones' });

    expect(node).toContain(join('task-438c', 'nodes', 'retrieve-milestones'));
    await expect(readFile(envelopePath, 'utf8')).resolves.toContain('retrieve-milestones');
  });

  it('rejects task and artifact paths that escape the task root', async () => {
    const { service } = await workspace();
    await service.create({ id: 'task-438c', goal: '制作438c项目介绍PPT', acceptanceMode: 'platform_auto' });

    await expect(service.createNodeWorkspace('task-438c', '../outside')).rejects.toThrow(/segment|contain/i);
    await expect(service.resolveTaskPath('task-438c', '../another-task/result.json')).rejects.toThrow(/contain/i);
    await expect(service.resolveTaskPath('task-438c', '/etc/passwd')).rejects.toThrow(/relative|contain/i);
  });

  it('publishes directory purposes and only the note and memory interfaces present on this order', async () => {
    const { service } = await workspace();
    await service.create({ id:'order', goal:'整理会议纪要', acceptanceMode:'platform_auto' });
    for (const kind of ['standalone','assembly_trial','transaction'] as const) {
      const inTransaction = kind === 'transaction';
      const path = await service.createNodeWorkspace('order',kind);
      const context = inTransaction
        ? {kind, transactionId:'meeting', memoryPath:'input/transaction-memory.json', workNotes:true}
        : {kind, workNotes:false};
      await service.writeNodeEnvelope('order',kind,{},0,context,inTransaction);
      const guide = JSON.parse(await readFile(join(path,'input','work-order-context.json'),'utf8'));
      expect(guide.directories.inputs.path).toBe('input/');
      expect(guide.directories.outputs.path).toBe('outputs/');
      expect(guide.leaseOperations.includes('work-notes/append')).toBe(inTransaction);
      expect(guide.leaseOperations.includes('transaction-memory/list')).toBe(inTransaction);
      expect(guide.memoryPath).toBe(inTransaction ? context.memoryPath : undefined);
      expect(guide.hostPaths.node).toBe(path);
      expect(guide.hostPaths.outputs).toBe(join(path,'outputs'));
      expect(guide.hostPaths.transactionMemory).toBe(inTransaction ? join(service.transactionRoot('meeting'),'memory') : undefined);
    }
  });

  it('keeps the raw transaction archive out of a shared node guide', async () => {
    const {service} = await workspace();
    await service.create({id:'order',goal:'开发',acceptanceMode:'platform_auto'});
    const path = await service.writeNodeEnvelope('order','work',{},0,{
      kind:'transaction',transactionId:'shared',memoryPath:'input/transaction-memory.json',workNotes:true,
    });
    const guide = JSON.parse(await readFile(join(path,'..','input','work-order-context.json'),'utf8'));
    expect(guide.hostPaths).not.toHaveProperty('transaction');
    expect(guide.hostPaths).not.toHaveProperty('transactionIndex');
    expect(guide.hostPaths).not.toHaveProperty('transactionMemory');
    expect(guide.hostPaths).not.toHaveProperty('transactionResults');
    expect(guide.hostPaths.transactionMemorySnapshot).toBe(join(path,'..','input','transaction-memory.json'));
    expect(guide.notes).toContain('保存在本单');
    expect(guide.sharing).toContain('正式记忆');
  });

  it('keeps original node IDs and resolves the same mapped directory for envelopes, retry and revisions', async () => {
    const { service, root } = await workspace();
    const task = { id: 'order', goal: 'fixture', acceptanceMode: 'platform_auto' };
    vi.stubEnv('MG_WORKSPACE_ENCODE_NODE_KEYS', '1');
    try {
      await service.create(task);
      vi.stubEnv('MG_WORKSPACE_ENCODE_NODE_KEYS', '');
      const key = '核对 "说明"\n和引号';
      const node = await service.createNodeWorkspace(task.id, key);
      expect(basename(node)).toMatch(/^~mg-node-[0-9a-f]{64}$/);
      expect(await service.writeNodeEnvelope(task.id, key, {key})).toBe(join(node, 'envelope.json'));
      expect(JSON.parse(await readFile(join(node,'envelope.json'),'utf8')).key).toBe(key);
      const afterRestart = new TaskWorkspaceService({root});
      expect(await afterRestart.createNodeWorkspace(task.id, key)).toBe(node);
      expect(await afterRestart.createNodeWorkspace(task.id, key, 2)).toBe(join(root,task.id,'revisions','2','nodes',basename(node)));
      expect(await afterRestart.createNodeWorkspace(task.id, basename(node))).not.toBe(node);
      for (const readable of ['中文 节点', 'call-abc']) {
        expect(await afterRestart.createNodeWorkspace(task.id, readable)).toBe(join(root,task.id,'nodes',readable));
      }
    } finally { vi.unstubAllEnvs(); }
  });

  it('resolves stored Feishu orders after restart without moving historical folders',async()=>{
    const {root}=await workspace(), id='old-order';
    const stored={transaction_id:'group',source_system:'feishu',workspace_path:join(root,'.feishu-orders',id)};
    const db={query:vi.fn().mockResolvedValue([stored])};
    const restarted=new TaskWorkspaceService({root,db});
    expect(await restarted.resolveTaskRoot(id)).toBe(stored.workspace_path);
    stored.workspace_path=join(root,id);
    expect(await restarted.resolveTaskRoot(id)).toBe(stored.workspace_path);
    stored.workspace_path=join(root,'unrelated');
    await expect(restarted.resolveTaskRoot(id)).rejects.toThrow('已登记');
  });

  it('keeps pre-existing task directories when a worker view is subsequently configured', async () => {
    const { service, root } = await workspace();
    vi.stubEnv('MG_WORKSPACE_ENCODE_NODE_KEYS', '');
    try {
      const task = await service.create({ id: 'legacy', goal: 'fixture', acceptanceMode: 'platform_auto' });
      const key = "old's name";
      const original = await service.createNodeWorkspace(task.taskId, key);
      vi.stubEnv('MG_WORKSPACE_ENCODE_NODE_KEYS', '1');
      expect(await new TaskWorkspaceService({root}).createNodeWorkspace(task.taskId, key)).toBe(original);
      expect(basename(original)).toBe(key);
    } finally { vi.unstubAllEnvs(); }
  });
});
