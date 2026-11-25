import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { createControlPlaneDataSource } from '../../apps/control-plane/src/database/data-source';
import { TaskLivenessService } from '../../apps/control-plane/src/tasks/task-liveness.service';
import { OperationalLogger } from '../../apps/control-plane/src/observability/operational-logger';
import { TaskSchedulerService, type NodeManagerLauncher } from '../../apps/control-plane/src/tasks/task-scheduler.service';
import { TaskSessionService } from '../../apps/control-plane/src/tasks/task-session.service';
import { TaskWorkspaceService } from '../../apps/control-plane/src/tasks/task-workspace.service';
import { requiredTestDatabaseUrl } from './test-database';

const dataSource = createControlPlaneDataSource(requiredTestDatabaseUrl());
const roots: string[] = [];
beforeAll(async () => { await dataSource.initialize(); });
afterAll(async () => { await dataSource.destroy(); });
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

describe('TaskLivenessService', () => {
  it('stops a no-heartbeat attempt and gives that node exactly one new attempt', async () => {
    const { service, launcher, activities } = await fixture();
    await service.sweep();
    expect(launcher.stopInstance).toHaveBeenCalledWith('instance-live');
    expect(launcher.startInstance).toHaveBeenCalledTimes(1);
    expect(await states()).toEqual(['interrupted', 'leased']);
    expect(activities.append).toHaveBeenCalledWith(expect.objectContaining({ kind: 'agent_liveness_lost', source: 'control_plane' }));
  });

  it('leaves a refreshed heartbeat and an already yielded attempt alone after taking the sweep snapshot', async () => {
    for (const action of ['heartbeat', 'yield']) {
      const { service, launcher } = await fixture(async () => {
        if (action === 'heartbeat') {
          await dataSource.query("UPDATE task_attempts SET last_heartbeat_at=now(),lease_expires_at=now()+interval '5 minutes' WHERE id='attempt-live'");
        } else {
          await dataSource.query("UPDATE task_attempts SET state='yielded' WHERE id='attempt-live'");
          await dataSource.query("INSERT INTO task_attempts(id,task_node_id,instance_id,attempt_number,lease_token,lease_expires_at,state) VALUES('resumed','node-live','resumed-instance',2,'resumed-lease',now()+interval '5 minutes','leased')");
        }
      });
      await service.sweep();
      expect(launcher.stopInstance).not.toHaveBeenCalled();
      expect(launcher.startInstance).not.toHaveBeenCalled();
      expect(await states()).toEqual(action === 'heartbeat' ? ['leased'] : ['yielded', 'leased']);
    }
  });

  it('retains the revoked attempt and retries quiescence before any replacement can start', async () => {
    const { service, launcher, activities } = await fixture();
    vi.mocked(launcher.stopInstance).mockRejectedValueOnce(new Error('manager unavailable'));
    await service.sweep();
    expect(await states()).toEqual(['stopping']);
    expect(launcher.startInstance).not.toHaveBeenCalled();
    expect(activities.append).toHaveBeenCalledWith(expect.objectContaining({ kind: 'agent_liveness_stop_pending' }));
    await service.sweep();
    expect(launcher.stopInstance).toHaveBeenCalledTimes(2);
    expect(launcher.startInstance).toHaveBeenCalledTimes(1);
    expect(await states()).toEqual(['interrupted', 'leased']);
  });

  it('gives a resumed node its retry after a previous phase was interrupted, then fails on a second actual loss', async () => {
    const { service, launcher } = await fixture();
    await dataSource.query("UPDATE task_attempts SET attempt_number=4 WHERE id='attempt-live'");
    for (const [number, state] of [[1,'interrupted'],[2,'yielded'],[3,'yielded']] as const) {
      await dataSource.query("INSERT INTO task_attempts(id,task_node_id,instance_id,attempt_number,lease_token,lease_expires_at,state) VALUES($1,'node-live',$1,$2,'old-lease',now(),$3)", ['attempt-' + number, number, state]);
    }
    await service.sweep();
    expect(await states()).toEqual(['interrupted','yielded','yielded','interrupted','leased']);
    await dataSource.query("UPDATE task_attempts SET created_at=now()-interval '2 minutes' WHERE attempt_number=5");
    await service.sweep();
    expect(launcher.startInstance).toHaveBeenCalledTimes(1);
    expect(await dataSource.query("SELECT state FROM task_nodes WHERE id='node-live'")).toEqual([{state:'failed'}]);
  });
});

async function states(): Promise<string[]> {
  return (await dataSource.query<Array<{state:string}>>("SELECT state FROM task_attempts WHERE task_node_id='node-live' ORDER BY attempt_number")).map(row => row.state);
}

async function fixture(afterSnapshot?: () => Promise<void>) {
    await dataSource.dropDatabase(); await dataSource.runMigrations();
    const root = await mkdtemp(join(tmpdir(), 'mg-liveness-')); roots.push(root);
    const workspaces = new TaskWorkspaceService({ root });
    const task = await workspaces.create({ id: 'task-live', goal: '监督测试', acceptanceMode: 'platform_auto' });
    await dataSource.query(`INSERT INTO tasks (id,goal,acceptance_mode,state,workspace_path) VALUES ('task-live','监督测试','platform_auto','running',$1)`, [task.root]);
    await dataSource.query(`INSERT INTO task_plans (id,task_id,version,plan,state) VALUES ('plan-live','task-live',1,$1::jsonb,'compiled')`, [JSON.stringify(plan())]);
    await dataSource.query(`INSERT INTO task_nodes (id,plan_id,node_key,state,input,capability,agent_id,agent_version,depends_on,workspace_path) VALUES ('node-live','plan-live','retrieve','running','{}','knowledge.retrieve','ragflow-knowledge','1.0.0','[]'::jsonb,$1)`, [join(task.root, 'nodes', 'retrieve')]);
    await dataSource.query(`INSERT INTO task_attempts (id,task_node_id,instance_id,attempt_number,lease_token,lease_expires_at,state,created_at) VALUES ('attempt-live','node-live','instance-live',1,'expired-first-heartbeat-token',now()+interval '5 minutes','leased',now()-interval '2 minutes')`);
    const launcher: NodeManagerLauncher = { startInstance: vi.fn(async (input) => ({ instanceId: input.instanceId, unitName: `mg-agent-${input.instanceId}` })), stopInstance: vi.fn() };
    const scheduler = new TaskSchedulerService(dataSource, workspaces, new TaskSessionService(workspaces), launcher, { workspaceRoot: root, callbackBaseUrl: 'http://127.0.0.1:3010', runtimeRoot: join(root, 'runtime') });
    const activities = { append: vi.fn().mockResolvedValue(undefined) };
    const db = afterSnapshot ? Object.create(dataSource) as typeof dataSource : dataSource;
    if (afterSnapshot) {
      let first = true;
      db.query = async (sql, params) => {
        const result = await dataSource.query(sql, params);
        if (first) { first = false; await afterSnapshot(); }
        return result;
      };
    }
    const service = new TaskLivenessService(db, scheduler, launcher, new TaskSessionService(workspaces), activities, new OperationalLogger({ write: () => undefined }), { startupGraceMs: 1_000, heartbeatTimeoutMs: 1_000 });
    return { service, launcher, activities };
}

function plan() { return { version: 'v1', nodes: [{ id: 'retrieve', type: 'agent_call', capability: 'knowledge.retrieve', agentId: 'ragflow-knowledge', agentVersion: '1.0.0', input: { query: '监督测试' }, workspace: { mode: 'isolated' } }, { id: 'finish', type: 'end', dependsOn: ['retrieve'] }] }; }
