import type { DataSource } from 'typeorm';

import { blocked } from '../autonomy/access.js';
import { OperationalLogger } from '../observability/operational-logger.js';
import type { TaskActivityService } from '../observability/task-activity.service.js';
import { reconcileLostAttempts } from './task-liveness.service.js';
import { TaskSessionService } from './task-session.service.js';
import { TaskOrchestrationService } from './task-orchestration.service.js';
import { TaskSchedulerService } from './task-scheduler.service.js';

/** Restarts only work whose lease was never confirmed by a result callback. */
export class TaskRecoveryService {
  /** New requests can be accepted while the previous control-plane process is being reconciled. */
  private readonly startupCutoff = new Date();

  public constructor(
    private readonly dataSource: DataSource, private readonly scheduler: TaskSchedulerService,
    private readonly sessions: TaskSessionService, private readonly orchestration?: TaskOrchestrationService,
    private readonly activities?: Pick<TaskActivityService, 'append'>,
  ) {}

  public async recoverInterrupted(): Promise<void> {
    await reconcileLostAttempts({ db: this.dataSource, sessions: this.sessions, activities: this.activities, logger: new OperationalLogger(),
      stopInstance: id => this.scheduler.stopInstance(id) }, Date.now());
    // A crash may happen after claiming a node but before its lease is inserted.
    await this.dataSource.query(`
      UPDATE task_nodes n SET state='pending', updated_at=now() FROM task_plans p JOIN tasks t ON p.task_id=t.id
      WHERE n.plan_id=p.id AND n.state='leasing' AND date_trunc('milliseconds',n.updated_at) <= $1::timestamptz
      AND t.state IN ('planned','running','awaiting_user_input')
      AND p.version=coalesce(t.current_plan_version,(SELECT max(version) FROM task_plans WHERE task_id=t.id))
      AND NOT EXISTS(SELECT 1 FROM task_attempts a WHERE a.task_node_id=n.id AND a.state IN ('leased','stopping'))
    `, [this.startupCutoff]);
    const tasks = await this.dataSource.query<{id:string;interactionId:string|null}[]>(`SELECT t.id,q.id AS "interactionId" FROM tasks t
      LEFT JOIN task_interactions q ON q.task_id=t.id AND q.state='answered'
      WHERE t.state IN ('planned','running') OR (t.state='awaiting_user_input' AND q.id IS NOT NULL)
      ORDER BY t.created_at,q.answered_at`);
    for (const task of tasks) {
      if (task.interactionId) await this.scheduler.resumeInteraction(task.id,task.interactionId);
      else await this.scheduler.advance(task.id);
    }
    const planning = await this.dataSource.query<{ id: string }[]>(`SELECT t.id FROM tasks t LEFT JOIN console_tokens c ON c.id=t.owner_token_id
      WHERE t.state IN ('received','planning') AND (t.execution_mode='standard' OR (c.id IS NOT NULL AND (${blocked}) IS NULL))
      ORDER BY t.created_at`);
    for (const task of planning) this.orchestration?.enqueue(task.id);
  }
}
