import { BadRequestException, Inject, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { DataSource } from 'typeorm';
import { saveTokenEmail } from '../email/bindings.js';
import { CONTROL_PLANE_DATA_SOURCE } from '../registry/registry.service.js';
import { requireParticipant } from '../transactions/participants.js';
import { taskVisibility } from './task-visibility.js';

export const ADMIN_TOKEN_HASH = Symbol('ADMIN_TOKEN_HASH');
export type ConsoleToken = {
  id: string; role: 'admin' | 'user'; name: string; purpose: string;
  expiresAt: Date | null; enabled: boolean; datasetIds: string[]; status: 'active' | 'expired' | 'disabled'; email?: string | null;
};
const fields = `id, role, name, purpose, expires_at AS "expiresAt", enabled, dataset_ids AS "datasetIds",
  CASE WHEN NOT enabled THEN 'disabled' WHEN expires_at <= now() THEN 'expired' ELSE 'active' END AS status`;
function digest(secret: string) { return createHash('sha256').update(secret).digest('hex'); }

function settings(body: Record<string,unknown>) {
  if (!body || typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > 100 ||
      typeof body.purpose !== 'string' || /\u0000/.test(body.name + body.purpose) || body.purpose.length > 500 || typeof body.enabled !== 'boolean')
    throw new BadRequestException('请检查使用者名称、用途和启用状态。');
  if (body.expiresAt !== null && (typeof body.expiresAt !== 'string' ||
      !/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(body.expiresAt) || !Number.isFinite(Date.parse(body.expiresAt))))
    throw new BadRequestException('有效期须为带时区的日期时间。');
  if (!Array.isArray(body.datasetIds) || body.datasetIds.length > 4096 || body.datasetIds.some(id =>
      typeof id !== 'string' || id.startsWith('system:') || !/^[A-Za-z0-9_-]+(?::[A-Za-z0-9_-]+)?$/.test(id) || id.length > 160))
    throw new BadRequestException('请选择具体知识库。');
  return [body.name.trim(), body.purpose.trim(), typeof body.expiresAt === 'string' ? new Date(body.expiresAt) : null, body.enabled, [...new Set(body.datasetIds)]];
}

@Injectable()
export class ConsoleTokens {
  private readonly changes = new EventEmitter().setMaxListeners(0);
  constructor(@Inject(CONTROL_PLANE_DATA_SOURCE) private db: DataSource,
              @Inject(ADMIN_TOKEN_HASH) private adminHash: string) {}

  async authenticate(header?: string): Promise<ConsoleToken> {
    const secret = header?.match(/^Bearer (.+)$/i)?.[1];
    if (!secret) throw new UnauthorizedException('请输入访问令牌。');
    const hash = digest(secret);
    const bootstrap = hash === this.adminHash.toLowerCase();
    const [token] = await this.db.query<ConsoleToken[]>(`SELECT ${fields} FROM console_tokens WHERE ${bootstrap ? 'id=$1' : 'secret_hash=$1'}`, [bootstrap ? 'bootstrap-admin' : hash]);
    return this.active(token);
  }

  async byId(id: string) {
    // Match the database clock used by HTTP authentication, even when SSE runs on a different host.
    const started = performance.now();
    const [row] = await this.db.query<Array<ConsoleToken & {checkedAt:Date}>>(
      `SELECT ${fields},now() AS "checkedAt" FROM console_tokens WHERE id=$1`, [id]);
    const token = this.active(row);
    return {...token,deadline:token.expiresAt ? started + token.expiresAt.getTime() - row.checkedAt.getTime() : null};
  }
  private active(token?: ConsoleToken) {
    if (token?.status !== 'active') throw new UnauthorizedException('令牌无效、已停用或已到期。');
    return token;
  }
  async checkTask(token: ConsoleToken, taskId: string, access: {sharedDownload?:boolean; write?:boolean} = {}) {
    const [task] = await this.db.query(`SELECT t.transaction_id,tx.owner_kind,tx.test_candidate_id FROM tasks t
      LEFT JOIN factory_transactions tx ON tx.id=t.transaction_id
      WHERE t.id=$1 AND ${taskVisibility(token,'$2',access.sharedDownload)}`, [taskId, token.id]);
    if (!task) throw new NotFoundException('工单不存在。');
    // Former participants retain their own private history but cannot resume work here.
    if (access.write && task.owner_kind === 'personal' && !task.test_candidate_id)
      await requireParticipant(this.db,task.transaction_id,token.id);
  }
  async checkTransaction(token: ConsoleToken, id: string, readOnly = false) {
    if (readOnly && token.role === 'admin') {
      const [trial] = await this.db.query(`SELECT 1 FROM factory_transactions WHERE owner_kind='personal'
        AND id::text=lower($1) AND test_candidate_id IS NOT NULL`,[id]);
      if (trial) return;
    }
    await requireParticipant(this.db,id,token.id);
  }
  list(): Promise<ConsoleToken[]> {
    return this.db.query(`SELECT ${fields},(SELECT address FROM email_bindings b WHERE b.token_id=t.id) AS email
      FROM console_tokens t ORDER BY created_at, id`);
  }
  async create(body: Record<string,unknown>) {
    const values = settings(body);
    if (body.role !== 'user' && body.role !== 'admin') throw new BadRequestException('未知令牌角色。');
    const secret = 'mg_' + randomBytes(32).toString('base64url');
    return this.db.transaction(async db => {
      const [token] = await db.query<ConsoleToken[]>(`INSERT INTO console_tokens (name,purpose,expires_at,enabled,dataset_ids,id,role,secret_hash)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${fields}`, [...values,randomUUID(),body.role,digest(secret)]);
      token.email = await saveTokenEmail(db, token, body.email);
      return { token, secret };
    });
  }
  async update(id: string, body: Record<string,unknown>) {
    const values = settings(body);
    // A CTE gives TypeORM a normal result set for RETURNING.
    const token = await this.db.transaction(async db => {
      const [updated] = await db.query<ConsoleToken[]>(`WITH updated AS (UPDATE console_tokens SET name=$1,purpose=$2,expires_at=$3,
        enabled=$4,dataset_ids=$5 WHERE id=$6 RETURNING *) SELECT ${fields} FROM updated`, [...values,id]);
      if (!updated) throw new NotFoundException('令牌不存在。');
      // A full token form may echo its old address while disabling or expiring the credential.
      updated.email = await saveTokenEmail(db, updated, updated.status === 'active' ? body.email : null);
      return updated;
    });
    this.changes.emit(id);
    return token;
  }
  watch(token: ConsoleToken & {deadline:number|null}, close: () => void) {
    let timer: NodeJS.Timeout | undefined;
    const schedule = () => {
      if (token.deadline === null) return;
      const remaining = token.deadline - performance.now();
      if (remaining <= 0) close();
      else timer = setTimeout(schedule, Math.min(remaining, 2147483647));
    };
    this.changes.once(token.id, close);
    schedule();
    return () => { clearTimeout(timer); this.changes.off(token.id, close); };
  }
}
