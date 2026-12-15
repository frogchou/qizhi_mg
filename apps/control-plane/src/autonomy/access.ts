import type {DataSource,EntityManager} from 'typeorm';

// Use aliases t (task) and c (owner) throughout the scheduler and recovery queries.
export const blocked=`CASE
  WHEN NOT c.enabled OR c.expires_at<=clock_timestamp() THEN 'TOKEN_INACTIVE'
  WHEN c.role='user' AND (t.authorized_dataset_ids IS NULL OR NOT t.authorized_dataset_ids <@ c.dataset_ids) THEN 'ACCESS_REVOKED'
  WHEN t.created_at<=clock_timestamp()-interval '24 hours' THEN 'ORDER_TIMEOUT'
  WHEN t.transaction_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM factory_transactions tx
    WHERE tx.id=t.transaction_id AND transaction_participant(tx,t.owner_token_id)) THEN 'ACCESS_REVOKED'
  END`;

export async function autonomousAccess(db:DataSource|EntityManager,id:string) {
  const [grant]=await db.query(`SELECT 1 FROM tasks t JOIN console_tokens c ON c.id=t.owner_token_id
    WHERE t.id=$1 AND t.execution_mode='fully_autonomous' AND (${blocked}) IS NULL FOR SHARE OF c`,[id]);
  return !!grant;
}
