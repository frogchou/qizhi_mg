import { ForbiddenException } from '@nestjs/common';
import type { DataSource } from 'typeorm';

interface ScopeRow {
  source: string;
  role: string | null;
  ids: string[] | null;
  personal: string[] | null;
}

/** Personal work orders retain only the datasets still granted to their owner. */
export async function taskDatasetScope(db: Pick<DataSource, 'query'>, taskId: string) {
  const [row] = await db.query<ScopeRow[]>(`SELECT t.source_system AS source,t.authorized_dataset_ids AS ids,u.role,
      CASE WHEN u.role='user' AND u.enabled AND (u.expires_at IS NULL OR u.expires_at>clock_timestamp()) THEN u.dataset_ids END AS personal
    FROM tasks t LEFT JOIN console_tokens u ON u.id=t.owner_token_id
    WHERE t.id=$1`, [taskId]);
  if (!row) throw new ForbiddenException('工单授权不可用。');
  const channel = row.source === 'feishu' || row.source === 'email';
  if (row.role !== 'user' && !channel) return {ownerScoped:false,ids:row.ids};
  if (!row.personal) throw new ForbiddenException('工单发起人的个人授权已失效。');
  const personal = new Set(row.personal);
  // Old desktop orders stored their default as NULL. Legacy channel orders without a scope stay closed.
  const selected = row.ids ?? (channel ? [] : row.personal);
  return {ownerScoped:true, ids:selected.filter(id=>personal.has(id))};
}
