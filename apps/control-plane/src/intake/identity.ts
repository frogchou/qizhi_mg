import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import type { ConsoleToken } from '../config/console-tokens.js';
import { CONTROL_PLANE_DATA_SOURCE } from '../registry/registry.service.js';
import { chatKey, digest, lock, str, type Body, type Chat, type Sql } from './scope.js';

function consoleTenant() {
  const {MG_FEISHU_APP_ID:appId,MG_FEISHU_TENANT_KEY:tenantKey} = process.env;
  if (!appId || !tenantKey) throw new ServiceUnavailableException('飞书绑定尚未配置。');
  return [appId,tenantKey];
}
async function activeUser(db: Sql, token: ConsoleToken) {
  if (token.role !== 'user') throw new ForbiddenException('请使用个人用户令牌绑定飞书。');
  const [row] = await db.query(`SELECT id FROM console_tokens WHERE id=$1 AND role='user' AND enabled
    AND (expires_at IS NULL OR expires_at>clock_timestamp()) FOR UPDATE`,[token.id]);
  if (!row) throw new ForbiddenException('个人令牌已停用或到期。');
}

@Injectable()
export class FeishuIdentity {
  constructor(@Inject(CONTROL_PLANE_DATA_SOURCE) private readonly db: DataSource) {}
  async get(token: ConsoleToken) {
    if (token.role !== 'user') throw new ForbiddenException('请使用个人用户令牌绑定飞书。');
    const params = [...consoleTenant(),token.id];
    const [binding] = await this.db.query(`SELECT open_id AS "openId",tenant_key AS "tenantKey" FROM feishu_bindings
      WHERE app_id=$1 AND tenant_key=$2 AND token_id=$3`,params);
    const [pending] = await this.db.query(`SELECT id,open_id AS "openId",tenant_key AS "tenantKey",expires_at AS "expiresAt" FROM feishu_pairings
      WHERE app_id=$1 AND tenant_key=$2 AND token_id=$3 AND expires_at>clock_timestamp()`,params);
    return {...(binding ? {binding} : {}), ...(pending ? {pending:{id:pending.id,expiresAt:pending.expiresAt,...(pending.openId ? {openId:pending.openId,tenantKey:pending.tenantKey} : {})}} : {})};
  }
  async issue(token: ConsoleToken) {
    const scope = consoleTenant();
    return this.db.transaction(async db => {
      await activeUser(db,token);
      const [existing] = await db.query('SELECT 1 FROM feishu_bindings WHERE app_id=$1 AND tenant_key=$2 AND token_id=$3',[...scope,token.id]);
      if (existing) throw new ConflictException('请先解绑当前飞书身份。');
      const code = 'QZ-' + randomBytes(6).toString('hex').toUpperCase();
      const [row] = await db.query(`INSERT INTO feishu_pairings(id,app_id,tenant_key,token_id,code_hash,expires_at)
        VALUES($1,$2,$3,$4,$5,clock_timestamp()+interval '10 minutes') ON CONFLICT(app_id,tenant_key,token_id)
        DO UPDATE SET id=EXCLUDED.id,code_hash=EXCLUDED.code_hash,expires_at=EXCLUDED.expires_at,open_id=NULL,dm_chat_id=NULL
        RETURNING id,expires_at AS "expiresAt"`,[randomUUID(),...scope,token.id,digest(code)]);
      return {...row, code};
    });
  }
  async claim(c: Chat, body: Body) {
    if (c.chatType !== 'p2p') throw new ForbiddenException('请在机器人单聊中提交配对码。');
    const code = typeof body.code === 'string' ? body.code.trim().toUpperCase() : undefined;
    const hash = code && /^QZ-[0-9A-F]{12}$/.test(code) ? digest(code) : body.codeDigest;
    if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw new BadRequestException('配对码格式无效。');
    const [row] = await this.db.query(`WITH claimed AS (
      UPDATE feishu_pairings p SET open_id=$4,dm_chat_id=$5 FROM console_tokens t WHERE p.app_id=$1 AND p.tenant_key=$2
      AND p.code_hash=$3 AND p.token_id=t.id AND t.role='user' AND t.enabled AND (t.expires_at IS NULL OR t.expires_at>clock_timestamp())
      AND p.expires_at>clock_timestamp() AND (p.open_id IS NULL OR p.open_id=$4)
      AND (p.dm_chat_id IS NULL OR p.dm_chat_id=$5) RETURNING p.id)
      SELECT id FROM claimed`,[c.appId,c.tenantKey,hash,c.openId,c.chatId]);
    if (!row) throw new ConflictException('配对码不可用，请在栖知重新生成。');
    return {claimed:true};
  }
  async confirm(token: ConsoleToken, value: unknown) {
    const id = str(value,'id');
    const scope = consoleTenant();
    return this.db.transaction(async db => {
      await activeUser(db,token);
      const [pending] = await db.query(`SELECT open_id,dm_chat_id FROM feishu_pairings WHERE id::text=$1 AND app_id=$2 AND tenant_key=$3
        AND token_id=$4 AND expires_at>clock_timestamp() FOR UPDATE`,[id,...scope,token.id]);
      if (!pending?.open_id) throw new ConflictException('尚无可确认的飞书身份。');
      const [bound] = await db.query(`INSERT INTO feishu_bindings(app_id,tenant_key,open_id,token_id,dm_chat_id)
        VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING open_id AS "openId",tenant_key AS "tenantKey"`,
        [...scope,pending.open_id,token.id,pending.dm_chat_id]);
      if (!bound) throw new ConflictException('此飞书身份或栖知身份已绑定。');
      await db.query('DELETE FROM feishu_pairings WHERE id=$1',[id]);
      return {binding:bound};
    });
  }
  async unbind(token: ConsoleToken) {
    const params = [...consoleTenant(),token.id];
    return this.db.transaction(async db => {
      await activeUser(db,token);
      await db.query('DELETE FROM feishu_pairings WHERE app_id=$1 AND tenant_key=$2 AND token_id=$3',params);
      await db.query('DELETE FROM feishu_bindings WHERE app_id=$1 AND tenant_key=$2 AND token_id=$3',params);
      return {};
    });
  }

  async groupEvent(c: Chat, body: Body) {
    if (c.chatType !== 'group') throw new BadRequestException('群事件只能用于群会话。');
    const event = body.event;
    const stamp = str(body.occurredAt,'occurredAt');
    if (!['seen','join','leave'].includes(String(event)) || !/^.{10}T.*(?:Z|[+-]\d\d:\d\d)$/.test(stamp) || !Number.isFinite(Date.parse(stamp))) {
      throw new BadRequestException('群事件及其时间无效。');
    }
    const at = new Date(stamp);
    const name = body.displayName === undefined ? undefined : str(body.displayName,'displayName',200);
    return this.db.transaction(async db => {
      const key = chatKey(c);
      await lock(db,['group',...key]);
      const [current] = await db.query(`SELECT transaction_id AS "transactionId",active,membership_at AS "membershipAt" FROM feishu_groups
        WHERE app_id=$1 AND tenant_key=$2 AND chat_id=$3 FOR UPDATE`,key);
      if (!current) {
        const transactionId = randomUUID();
        await db.query(`INSERT INTO factory_transactions(id,name,description,directories,owner_kind)
          VALUES($1,$2,'飞书群事务','[]','channel_group')`,[transactionId,name ?? '飞书群 ' + c.chatId]);
        await db.query(`INSERT INTO feishu_groups(app_id,tenant_key,chat_id,transaction_id,active,membership_at)
          VALUES($1,$2,$3,$4,$5,$6)`,[...key,transactionId,event !== 'leave',event === 'seen' ? null : at]);
        return {transactionId,active:event !== 'leave'};
      }
      let active = current.active as boolean;
      if (event !== 'seen' && (!current.membershipAt || at > current.membershipAt ||
        (at.getTime() === new Date(current.membershipAt).getTime() && event === 'leave'))) {
        active = event === 'join';
        await db.query('UPDATE feishu_groups SET active=$4,membership_at=$5 WHERE app_id=$1 AND tenant_key=$2 AND chat_id=$3',[...key,active,at]);
      }
      if (name && active && (!current.membershipAt || at >= current.membershipAt)) {
        await db.query('UPDATE factory_transactions SET name=$2,updated_at=now() WHERE id=$1 AND name<>$2',[current.transactionId,name]);
      }
      return {transactionId:current.transactionId as string,active};
    });
  }
}
