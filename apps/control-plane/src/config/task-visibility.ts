import type { ConsoleToken } from './console-tokens.js';

export type TaskViewer = Pick<ConsoleToken, 'id' | 'role'>;

/** Private execution data follows the initiator, regardless of transaction membership.
 * The caller aliases tasks as t and supplies the parameter for the authenticated account. */
export function taskVisibility(viewer: TaskViewer, account: string, sharedDownload = false) {
  const own = 't.owner_token_id=' + account;
  if (viewer.role !== 'admin' && !sharedDownload) return own;
  const trial = viewer.role === 'admin'
    ? ' OR EXISTS (SELECT 1 FROM factory_transactions tx WHERE tx.id=t.transaction_id AND tx.test_candidate_id IS NOT NULL)'
    : '';
  // Scheduled files are private to the owner and admins, even with a known download URL.
  const excluded = viewer.role === 'admin' ? "'feishu','email'" : "'feishu','email','scheduled'";
  return `(${own} OR (coalesce(t.source_system,'') NOT IN (${excluded}) AND NOT EXISTS (SELECT 1 FROM api_gateway_orders g WHERE g.task_id=t.id) AND (t.transaction_id IS NULL${trial})))`;
}
