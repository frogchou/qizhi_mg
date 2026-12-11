import { ForbiddenException } from '@nestjs/common';
import type { DataSource } from 'typeorm';

interface ScopeRow {
  source: string;
  ids: string[] | null;
  personal: string[] | null;
}

/** A Feishu order may keep only datasets still available to its original active owner. */
export async function taskDatasetScope(db: Pick<DataSource, 'query'>, taskId: string) {
  const [row] = await db.query<ScopeRow[]>(`SELECT t.source_system AS source,t.authorized_dataset_ids AS ids,u.dataset_ids AS personal
    FROM tasks t LEFT JOIN console_tokens u ON t.source_system='feishu' AND u.id=t.owner_token_id AND u.role='user'
      AND u.enabled AND (u.expires_at IS NULL OR u.expires_at>clock_timestamp())
    WHERE t.id=$1`, [taskId]);
  if (!row) throw new ForbiddenException('工单授权不可用。');
  if (row.source !== 'feishu') return {feishu: false, ids: row.ids};
  if (!row.personal) throw new ForbiddenException('工单发起人的个人授权已失效。');
  const personal = new Set(row.personal);
  return {feishu: true, ids: (row.ids ?? []).filter(id => personal.has(id))};
}
