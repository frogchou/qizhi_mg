import type {DataSource,EntityManager} from 'typeorm';

// Check again at dispatch, even if the notification has already been queued.
// A lost dataset grant blocks the result body. A failure notice contains no data.
export async function canDeliverScheduled(db:DataSource|EntityManager,runId:string,
  channel:'email'|'feishu',binding:string|null){
  const [allowed]=await db.query(`SELECT 1 FROM schedule_runs r JOIN order_schedules s ON s.id=r.schedule_id
    JOIN tasks t ON t.id=r.task_id AND t.owner_token_id=s.owner_id AND t.source_system='scheduled'
    JOIN console_tokens c ON c.id=s.owner_id AND c.role='user' AND c.enabled
    WHERE r.id=$1 AND r.${channel}_binding=$2 AND (c.expires_at IS NULL OR c.expires_at>clock_timestamp())
      AND (t.state IN ('failed','planning_failed','cancelled') OR
        (t.state='accepted' AND t.authorized_dataset_ids <@ c.dataset_ids))
    FOR SHARE OF c`,[runId,binding]);
  return !!allowed;
}
