import { it, expect, vi } from 'vitest';
import { KnowledgeController } from '../../apps/control-plane/src/knowledge/controllers.js';
import { activeTaskLease } from '../../apps/control-plane/src/internal/active-task-lease.js';
import { assemblyScopes } from '../../apps/control-plane/src/assembly/scopes.js';
vi.mock('../../apps/control-plane/src/internal/active-task-lease.js', () => ({ activeTaskLease: vi.fn() }));
vi.mock('../../apps/control-plane/src/assembly/scopes.js', async (load) => ({
  ...(await load<object>()),
  assemblyScopes: vi.fn(),
}));
it('requires a current native lease and intersects ancestors with the authoritative order', async () => {
  const call = vi.fn().mockResolvedValue({ items: [] });
  const db = { manager: {}, query: vi.fn().mockResolvedValue([{ ids: [] }]) };
  const api = new KnowledgeController(db as any, { knowledge: { call } } as any);
  const body = { leaseToken: 'abc', tool: 'knowledge_search', args: { datasetId: 'a', query: 'test' } };
  const lease = vi.mocked(activeTaskLease),
    scopes = vi.mocked(assemblyScopes);
  lease.mockRejectedValueOnce(Error('expired')).mockResolvedValue({ nodeId: 'node', taskId: 'task' } as any);
  await expect(api.invoke('i', body)).rejects.toThrow('expired');
  scopes.mockResolvedValueOnce([]);
  await expect(api.invoke('i', body)).rejects.toThrow();
  expect(call).not.toHaveBeenCalled();
  scopes.mockResolvedValue([
    { current: true, config: { datasetIds: [], useRuntimeNative: true } },
    { current: false, config: { datasetIds: ['a'], useRuntimeNative: true } },
  ] as any);
  await api.invoke('i', body);
  expect(call).toHaveBeenCalledWith(body.tool, body.args, [['a'], []]);
  db.query.mockResolvedValue([{ ids: null }]);
  await api.invoke('i', body);
  expect(call).toHaveBeenLastCalledWith(body.tool, body.args, [['a']]);
  lease.mockResolvedValueOnce({ nodeId: 'node', taskId: 'task' } as any).mockRejectedValueOnce(Error('stopped'));
  await expect(api.invoke('i', body)).rejects.toThrow('stopped');
});

it.each(['feishu','qizhi_desktop'])('stops a %s knowledge response when the owner loses access during retrieval',async(source)=>{
  vi.mocked(activeTaskLease).mockResolvedValue({nodeId:'node',taskId:'order'} as any);
  vi.mocked(assemblyScopes).mockResolvedValue([{current:true,config:{datasetIds:['a','b'],useRuntimeNative:true}}] as any);
  const query = vi.fn().mockResolvedValueOnce([{source,role:'user',ids:['a','b'],personal:['a']}])
    .mockResolvedValueOnce([{source,role:'user',ids:['a','b'],personal:[]}])
    .mockResolvedValue([{source,role:'user',ids:['a','b'],personal:null}]);
  const call = vi.fn().mockResolvedValue({privateResult:'withdrawn'});
  const controller = new KnowledgeController({manager:{},query} as any,{knowledge:{call}} as any);
  const body = {leaseToken:'lease',tool:'knowledge_search',args:{datasetId:'a',query:'test'}};
  await expect(controller.invoke('instance',body)).rejects.toThrow('授权已变更');
  expect(call).toHaveBeenCalledWith(body.tool,body.args,[['a','b'],['a']]);
  await expect(controller.invoke('instance',body)).rejects.toThrow('授权已失效');
  expect(call).toHaveBeenCalledTimes(1);
});
