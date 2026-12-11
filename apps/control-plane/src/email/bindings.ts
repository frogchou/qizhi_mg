import { BadRequestException, ConflictException, ForbiddenException, HttpException, HttpStatus, Inject, Injectable } from '@nestjs/common';
import { randomInt, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { DataSource, EntityManager } from 'typeorm';
import { mailboxAddress } from '../../../../packages/email-address.js';
import type { ConsoleToken } from '../config/console-tokens.js';
import { serviceAccount } from './mail-queue.js';
import { CONTROL_PLANE_DATA_SOURCE } from '../registry/registry.service.js';

type Sql = Pick<EntityManager, 'query'>;
type Binding = { id: string; tokenId: string; address: string };
type VerificationMail = { id: string; to: string; code: string };
type Verification = { id: string; action: 'bind' | 'unbind'; address: string; expiresAt: Date; resendAt: Date };
type BindingStatus = { serviceAddress: string; binding?: Pick<Binding, 'id' | 'address'>; pending?: Verification };
const codeHash = promisify<string, string, number, Buffer>(scrypt);

/** Canonical bare mailbox used by both console enrollment and authenticated inbound mail. */
export function emailAddress(raw: unknown): string {
  const address = typeof raw === 'string' && raw.length <= 320 ? mailboxAddress(raw.replace(/^ +| +$/g, '')) : undefined;
  if (!address) throw new BadRequestException('请输入完整的邮箱地址。');
  return address;
}

function personalAddress(raw: unknown): string {
  const address = emailAddress(raw);
  if (address.toLowerCase() === serviceAccount()) throw new BadRequestException('这是接入大厅的专用邮箱，请填写你用于发工单的个人邮箱。');
  return address;
}

const activeUser = `t.role='user' AND t.enabled AND (t.expires_at IS NULL OR t.expires_at>clock_timestamp())`;
export async function resolveEmailBinding(db: Sql, address: string, receivedAt?: Date): Promise<Binding | undefined> {
  const [row] = await db.query<Binding[]>(`SELECT b.id,b.token_id AS "tokenId",b.address FROM email_bindings b
    JOIN console_tokens t ON t.id=b.token_id WHERE b.address=$1 AND ${activeUser}
    AND ($2::timestamptz IS NULL OR (b.created_at<=$2 AND (t.expires_at IS NULL OR t.expires_at>$2)))`,
    [emailAddress(address), receivedAt ?? null]);
  return row;
}

async function currentBinding(db: Sql, tokenId: string): Promise<Binding | undefined> {
  const [row] = await db.query<Binding[]>(`SELECT id,token_id AS "tokenId",address FROM email_bindings WHERE token_id=$1`, [tokenId]);
  return row;
}
async function lockAddress(db: Sql, address: string) {
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['email-binding:' + address]);
}
async function assertAvailable(db: Sql, tokenId: string, address: string) {
  const [other] = await db.query('SELECT 1 FROM email_bindings WHERE address=$1 AND token_id<>$2', [address, tokenId]);
  if (other) throw new ConflictException('此邮箱已绑定其他用户。');
}
async function closeVerifications(db: Sql, tokenId: string, assignedAddress: string | null = null) {
  // Assigning an address permanently cancels competing codes, including after a subsequent unbind.
  await db.query(`WITH revoked AS (
    SELECT v.id FROM email_verifications v JOIN console_tokens t ON t.id=v.token_id
    WHERE v.closed_at IS NULL AND (v.token_id=$1 OR (v.address=$2 AND v.expires_at>clock_timestamp() AND ${activeUser}))
    ORDER BY v.id FOR UPDATE OF v
  ) UPDATE email_verifications SET closed_at=clock_timestamp(),delivery_code=NULL WHERE id IN (SELECT id FROM revoked)`,
  [tokenId, assignedAddress]);
}

/** Runs in the transaction holding the console token row lock. Omission preserves the current address. */
export async function saveTokenEmail(db: Sql, token: Pick<ConsoleToken, 'id' | 'role' | 'status'>, value: unknown) {
  const current = await currentBinding(db, token.id);
  if (value === undefined) return current?.address ?? null;
  const address = value === null ? null : personalAddress(value);
  if (address !== null) {
    if (token.role !== 'user' || token.status !== 'active') throw new BadRequestException('只有有效的个人用户令牌可以登记邮箱。');
    await lockAddress(db, address);
    await assertAvailable(db, token.id, address);
  }
  if ((current?.address ?? null) !== address) {
    if (current) await db.query('DELETE FROM email_bindings WHERE id=$1', [current.id]);
    if (address) await db.query('INSERT INTO email_bindings(token_id,address) VALUES($1,$2)', [token.id, address]);
  }
  await closeVerifications(db, token.id, address);
  return address;
}

const verificationJoins = `FROM email_verifications v JOIN console_tokens t ON t.id=v.token_id
  LEFT JOIN email_bindings b ON b.token_id=v.token_id`;
const currentVerification = `v.closed_at IS NULL AND v.expires_at>clock_timestamp() AND ${activeUser}
  AND v.original_binding_id IS NOT DISTINCT FROM b.id
  AND NOT EXISTS (SELECT 1 FROM email_bindings other WHERE other.address=v.address AND other.token_id<>v.token_id)`;
const verificationFields = `v.id,v.address,v.action,v.expires_at AS "expiresAt",v.created_at+interval '1 minute' AS "resendAt"`;

async function lockActiveUser(db: Sql, user: ConsoleToken) {
  if (user.role !== 'user') throw new ForbiddenException('请使用个人用户令牌绑定邮箱。');
  const [row] = await db.query(`SELECT id FROM console_tokens t WHERE id=$1 AND ${activeUser} FOR UPDATE`, [user.id]);
  if (!row) throw new ForbiddenException('个人令牌已停用或到期。');
}
async function status(db: Sql, tokenId: string): Promise<BindingStatus> {
  const binding = await currentBinding(db, tokenId);
  const [pending] = await db.query<Verification[]>(`SELECT ${verificationFields} ${verificationJoins}
    WHERE v.token_id=$1 AND ${currentVerification}`, [tokenId]);
  const serviceAddress = (process.env.MG_EMAIL_ACCOUNT || 'qizhiagent@163.com').trim();
  return { serviceAddress, ...(binding && { binding: { id: binding.id, address: binding.address } }), ...(pending && { pending }) };
}

@Injectable()
export class EmailBindings {
  constructor(@Inject(CONTROL_PLANE_DATA_SOURCE) private readonly db: DataSource) {}

  get(user: ConsoleToken) {
    return this.db.transaction(async db => {
      await lockActiveUser(db, user);
      return status(db, user.id);
    });
  }

  issue(user: ConsoleToken, body: { action?: unknown; address?: unknown } | undefined) {
    const action = body?.action;
    if (action !== 'bind' && action !== 'unbind') throw new BadRequestException('请选择绑定或解绑邮箱。');
    return this.db.transaction(async db => {
      await lockActiveUser(db, user);
      const binding = await currentBinding(db, user.id);
      const address = action === 'bind' ? personalAddress(body?.address) : binding?.address;
      if (!address) throw new ConflictException('当前没有绑定邮箱。');
      if (action === 'bind' && binding?.address === address) throw new ConflictException('此邮箱已绑定当前用户。');
      if (action === 'unbind' && body?.address !== undefined && emailAddress(body.address) !== address) {
        throw new BadRequestException('解绑验证码须发送到当前绑定的邮箱。');
      }
      await lockAddress(db, address);
      await assertAvailable(db, user.id, address);
      const [limit] = await db.query(`SELECT 1 FROM email_verifications WHERE created_at>clock_timestamp()-interval '1 hour'
        AND (token_id=$1 OR address=$2) HAVING bool_or(created_at>clock_timestamp()-interval '1 minute')
        OR count(*) FILTER (WHERE token_id=$1)>=6 OR count(*) FILTER (WHERE address=$2)>=6`, [user.id, address]);
      if (limit) throw new HttpException('验证码请求过于频繁。请稍后再试。', HttpStatus.TOO_MANY_REQUESTS);
      await closeVerifications(db, user.id);
      const id = randomUUID();
      const code = randomInt(1_000_000).toString().padStart(6, '0');
      await db.query(`INSERT INTO email_verifications(id,token_id,original_binding_id,action,address,code_hash,delivery_code,expires_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,clock_timestamp()+interval '10 minutes')`,
        [id, user.id, binding?.id ?? null, action, address, await codeHash(code, id, 32), code]);
      return status(db, user.id);
    });
  }

  async confirm(user: ConsoleToken, body: { id?: unknown; code?: unknown } | undefined) {
    const id = body?.id, code = body?.code;
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id) || typeof code !== 'string' || !/^\d{6}$/.test(code)) {
      throw new BadRequestException('请输入邮件中的六位验证码。');
    }
    const next = await this.db.transaction(async db => {
      await lockActiveUser(db, user);
      const [row] = await db.query<Array<Verification & { code_hash: Buffer }>>(`SELECT ${verificationFields},v.code_hash ${verificationJoins}
        WHERE v.id::text=$1 AND v.token_id=$2 AND v.sent_at IS NOT NULL AND ${currentVerification}`, [id, user.id]);
      if (!row) throw new ConflictException('验证码不可用，请重新申请。');
      if (!timingSafeEqual(row.code_hash, await codeHash(code, id, 32))) {
        await db.query(`UPDATE email_verifications SET attempts=attempts+1,
          closed_at=CASE WHEN attempts>=4 THEN clock_timestamp() ELSE closed_at END WHERE id=$1 AND closed_at IS NULL`, [id]);
        return undefined; // Commit the failed attempt before reporting it to the caller.
      }
      await lockAddress(db, row.address);
      const [valid] = await db.query(`SELECT 1 ${verificationJoins} WHERE v.id=$1 AND ${currentVerification}`, [id]);
      if (!valid) throw new ConflictException('验证码不可用，请重新申请。');
      await saveTokenEmail(db, user, row.action === 'unbind' ? null : row.address);
      return status(db, user.id);
    });
    if (!next) throw new BadRequestException('验证码不正确或已失效。');
    return next;
  }

  async nextVerification(): Promise<VerificationMail | undefined> {
    const [row] = await this.db.query<VerificationMail[]>(`WITH expire AS (
      UPDATE email_verifications SET closed_at=clock_timestamp(),delivery_code=NULL
      WHERE closed_at IS NULL AND expires_at<=clock_timestamp() AND created_at>=clock_timestamp()-interval '1 hour'
    ), prune AS (
      DELETE FROM email_verifications WHERE created_at<clock_timestamp()-interval '1 hour'
    ), candidate AS (
      SELECT v.id ${verificationJoins} WHERE ${currentVerification} AND v.delivery_code IS NOT NULL AND v.retry_after<=clock_timestamp()
      ORDER BY v.retry_after,v.id LIMIT 1 FOR UPDATE OF v SKIP LOCKED
    ), leased AS (
      UPDATE email_verifications v SET retry_after=clock_timestamp()+interval '1 minute'
      FROM candidate c WHERE v.id=c.id RETURNING v.id,v.address AS "to",v.delivery_code AS code
    ) SELECT * FROM leased`);
    return row;
  }

  async verificationCurrent(id: string): Promise<VerificationMail | undefined> {
    const [row] = await this.db.query<VerificationMail[]>(`SELECT v.id,v.address AS "to",v.delivery_code AS code ${verificationJoins}
      WHERE v.id::text=$1 AND ${currentVerification} AND v.delivery_code IS NOT NULL`, [id]);
    return row;
  }

  async verificationSent(id: string): Promise<void> {
    await this.db.query(`UPDATE email_verifications SET sent_at=clock_timestamp(),delivery_code=NULL
      WHERE id::text=$1 AND delivery_code IS NOT NULL AND closed_at IS NULL`, [id]);
  }
}
