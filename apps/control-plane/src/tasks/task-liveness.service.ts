import type { DataSource } from 'typeorm';

import type { TaskActivityInput } from '../observability/task-activity.service.js';
import { OperationalLogger } from '../observability/operational-logger.js';
import type { NodeManagerLauncher, TaskSchedulerService } from './task-scheduler.service.js';
import type { TaskSessionService } from './task-session.service.js';

type ActivityAppender = { append(input: TaskActivityInput): Promise<unknown> };
type LivenessConfig = { startupGraceMs?: number; heartbeatTimeoutMs?: number; sweepIntervalMs?: number };
type Attempt = {
  attemptId: string; taskId: string; nodeId: string; nodeKey: string; instanceId: string;
  attemptNumber: number; state: 'leased' | 'stopping'; lastHeartbeatAt: string | null; leaseExpiresAt: string;
};
type Supervisor = {
  db: DataSource; sessions: TaskSessionService; stopInstance(instanceId: string): Promise<void>;
  logger: OperationalLogger; activities?: ActivityAppender;
};
const activeTaskStates = "('planned','running','awaiting_user_input')";

/** An expired lease follows the same stop-before-retry path on startup and during normal supervision. */
export async function reconcileLostAttempts(
  supervisor: Supervisor,
  now: number,
  timeouts?: { startupGraceMs: number; heartbeatTimeoutMs: number },
): Promise<Set<string>> {
  const { db, sessions, activities, logger } = supervisor;
  // Keep the timestamp text at PostgreSQL precision for the compare-and-swap.
  const candidates = await db.query<Attempt[]>(`
    SELECT a.id AS "attemptId", p.task_id AS "taskId", n.id AS "nodeId", n.node_key AS "nodeKey",
      a.instance_id AS "instanceId", a.attempt_number AS "attemptNumber", a.state,
      a.last_heartbeat_at::text AS "lastHeartbeatAt", a.lease_expires_at::text AS "leaseExpiresAt"
    FROM task_attempts a JOIN task_nodes n ON n.id=a.task_node_id JOIN task_plans p ON p.id=n.plan_id
    JOIN tasks t ON t.id=p.task_id
    WHERE t.state IN ${activeTaskStates} AND (a.state='stopping' OR (a.state='leased' AND (
      a.lease_expires_at <= $1::timestamptz OR a.last_heartbeat_at < $2::timestamptz OR
      (a.last_heartbeat_at IS NULL AND a.created_at < $3::timestamptz))))
  `, [new Date(now), timeouts ? new Date(now - timeouts.heartbeatTimeoutMs) : null,
    timeouts ? new Date(now - timeouts.startupGraceMs) : null]);
  const resumeTasks = new Set<string>();
  for (const attempt of candidates) {
    const detail = { nodeKey: attempt.nodeKey, nodeId: attempt.nodeId, instanceId: attempt.instanceId, attemptNumber: attempt.attemptNumber };
    try {
      if (attempt.state === 'leased') {
        const [, changed] = await db.query(`
          UPDATE task_attempts a SET state='stopping', updated_at=now()
          WHERE a.id=$1 AND a.task_node_id=$2 AND a.instance_id=$3 AND a.state='leased'
          AND a.last_heartbeat_at IS NOT DISTINCT FROM $4::timestamptz AND a.lease_expires_at=$5::timestamptz
          AND EXISTS(SELECT 1 FROM tasks t WHERE t.id=$6 AND t.state IN ${activeTaskStates})
        `, [attempt.attemptId, attempt.nodeId, attempt.instanceId, attempt.lastHeartbeatAt, attempt.leaseExpiresAt, attempt.taskId]);
        if (changed !== 1) continue;
      }

      try { await supervisor.stopInstance(attempt.instanceId); }
      catch {
        // The revoked lease remains visible to the next sweep, startup recovery and operator cancellation.
        const message = `节点 ${attempt.nodeKey} 的旧实例尚未确认停止，中台将重试停止，当前节点等待中。`;
        const prior = await db.query(`SELECT 1 FROM task_activity_events WHERE task_id=$1 AND kind='agent_liveness_stop_pending'
          AND detail->>'instanceId'=$2 LIMIT 1`, [attempt.taskId, attempt.instanceId]);
        if (!prior.length) {
          await sessions.append(attempt.taskId, { kind: 'agent_liveness_stop_pending', message, detail });
          await activities?.append({ taskId: attempt.taskId, kind: 'agent_liveness_stop_pending', state: 'stopping', message, detail, source: 'control_plane' });
        }
        logger.warn('task_liveness', 'instance_stop_pending', { taskId: attempt.taskId, ...detail });
        continue;
      }

      const retry = await completeInterruption(db, attempt);
      if (retry === undefined) continue;
      resumeTasks.add(attempt.taskId);
      const reason = Date.parse(attempt.leaseExpiresAt) <= now ? '租约过期' : attempt.lastHeartbeatAt ? '心跳超时' : '启动后未收到首次心跳';
      const message = `节点 ${attempt.nodeKey} ${reason}，已确认旧实例停止。${retry ? '节点已进入重试队列。' : '本阶段的重试次数已用尽，节点已失败。'}`;
      await sessions.append(attempt.taskId, { kind: 'agent_liveness_lost', message, detail: { ...detail, retry } });
      await activities?.append({ taskId: attempt.taskId, kind: 'agent_liveness_lost', state: retry ? 'interrupted' : 'failed', message,
        detail: { ...detail, retry, lastHeartbeatAt: attempt.lastHeartbeatAt }, source: 'control_plane' });
      logger.warn('task_liveness', 'agent_liveness_lost', { taskId: attempt.taskId, ...detail, detail: { retry, reason } });
    } catch (error) {
      logger.error('task_liveness', 'attempt_reconciliation_failed', { taskId: attempt.taskId, nodeId: attempt.nodeId,
        instanceId: attempt.instanceId, detail: { message: publicMessage(error) } });
    }
  }
  return resumeTasks;
}

/** Only the latest attempt of the active plan can spend a retry or change its node. */
async function completeInterruption(db: DataSource, attempt: Attempt): Promise<boolean | undefined> {
  return db.transaction(async manager => {
    const [owner] = await manager.query<Array<{ eligible: boolean }>>(`
      SELECT (t.state IN ${activeTaskStates} AND n.state IN ('leasing','running') AND
        p.version=coalesce(t.current_plan_version,(SELECT max(version) FROM task_plans WHERE task_id=t.id))) AS eligible
      FROM task_nodes n JOIN task_plans p ON p.id=n.plan_id JOIN tasks t ON t.id=p.task_id
      WHERE n.id=$1 AND t.id=$2 FOR UPDATE OF t,n
    `, [attempt.nodeId, attempt.taskId]);
    const [latest] = await manager.query<Array<{id:string}>>(
      'SELECT id FROM task_attempts WHERE task_node_id=$1 ORDER BY attempt_number DESC LIMIT 1', [attempt.nodeId]);
    const eligible = owner?.eligible && latest?.id === attempt.attemptId;
    const [, changed] = await manager.query(`UPDATE task_attempts SET state=$2,updated_at=now()
      WHERE id=$1 AND task_node_id=$3 AND instance_id=$4 AND state='stopping'`,
    [attempt.attemptId, eligible ? 'interrupted' : 'cancelled', attempt.nodeId, attempt.instanceId]);
    if (changed !== 1 || !eligible) return undefined;
    const [{ count }] = await manager.query<Array<{count:number}>>(`
      SELECT count(*)::int AS count FROM task_attempts a WHERE a.task_node_id=$1 AND a.state='interrupted'
      AND a.attempt_number>coalesce((SELECT max(attempt_number) FROM task_attempts WHERE task_node_id=$1 AND state='yielded'),0)
    `, [attempt.nodeId]);
    const retry = count < 2;
    await manager.query(`UPDATE task_nodes SET state=$2, updated_at=now(),
      output=CASE WHEN $2='failed' THEN '{"error":"agent_liveness_timeout"}'::jsonb ELSE output END WHERE id=$1`,
    [attempt.nodeId, retry ? 'pending' : 'failed']);
    return retry;
  });
}

export class TaskLivenessService {
  private timer: NodeJS.Timeout | undefined;
  private sweeping = false;
  private readonly timeouts: { startupGraceMs: number; heartbeatTimeoutMs: number };
  private readonly sweepIntervalMs: number;
  private readonly supervisor: Supervisor;

  public constructor(
    db: DataSource, private readonly scheduler: TaskSchedulerService, nodeManager: NodeManagerLauncher,
    sessions: TaskSessionService, activities: ActivityAppender, private readonly logger: OperationalLogger = new OperationalLogger(),
    config: LivenessConfig = {},
  ) {
    this.timeouts = { startupGraceMs: config.startupGraceMs ?? 20_000, heartbeatTimeoutMs: config.heartbeatTimeoutMs ?? 45_000 };
    this.sweepIntervalMs = config.sweepIntervalMs ?? 5_000;
    this.supervisor = { db, sessions, activities, logger,
      stopInstance: scheduler.stopInstance?.bind(scheduler) ?? nodeManager.stopInstance.bind(nodeManager) };
  }

  public start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.sweep(), this.sweepIntervalMs);
    this.timer.unref();
    void this.sweep();
  }
  public stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
  public async sweep(now = Date.now()): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      const tasks = await reconcileLostAttempts(this.supervisor, now, this.timeouts);
      for (const taskId of tasks) await this.scheduler.advance(taskId);
    } catch (error) {
      this.logger.error('task_liveness', 'sweep_failed', { detail: { message: publicMessage(error) } });
    } finally { this.sweeping = false; }
  }
}

function publicMessage(error: unknown): string { return (error instanceof Error ? error.message : 'unknown error').replace(/\s+/g, ' ').slice(0, 1000); }
