import { BadRequestException, CanActivate, ConflictException, ExecutionContext, ForbiddenException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { EntityManager } from 'typeorm';
import { matchesHash } from '../config/auth.guard.js';

export type Body = Record<string, unknown>;
export type Chat = { appId: string; tenantKey: string; chatId: string; chatType: 'p2p' | 'group'; openId: string };
export type Sql = Pick<EntityManager, 'query'>;

export function record(value: unknown): Body {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BadRequestException('请求格式无效。');
  return value as Body;
}
export function str(value: unknown, field: string, max = 256): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) {
    throw new BadRequestException(`无效的 ${field}。`);
  }
  return value;
}
export function id(value: unknown, field: string) {
  const s = str(value, field);
  if (/\s/.test(s)) throw new BadRequestException(`无效的 ${field}。`);
  return s;
}
export function ids(value: unknown, field: string, max = 128): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max) throw new BadRequestException(`无效的 ${field}。`);
  const list = value.map(k => id(k, field));
  if (new Set(list).size !== list.length) throw new BadRequestException(`重复的 ${field}。`);
  return list;
}
export function revision(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new BadRequestException('修订编号无效。');
  return value;
}
export function eventDate(value: unknown) {
  const s = str(value,'occurredAt');
  if (!/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(s) || !Number.isFinite(Date.parse(s))) {
    throw new BadRequestException('事件时间须为带时区的日期时间。');
  }
  return new Date(s);
}
export function digest(s: string) { return createHash('sha256').update(s).digest('hex'); }
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.entries(value).filter(([,v]) => v !== undefined)
    .sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0).map(([k,v]) => JSON.stringify(k) + ':' + canonical(v)).join(',') + '}';
  return JSON.stringify(value);
}
export function tenant(body: Body) {
  if (!process.env.MG_FEISHU_APP_ID || !process.env.MG_FEISHU_TENANT_KEY ||
      body.appId !== process.env.MG_FEISHU_APP_ID || body.tenantKey !== process.env.MG_FEISHU_TENANT_KEY) {
    throw new ForbiddenException('服务凭证不属于此应用或租户。');
  }
  return {appId:body.appId as string, tenantKey:body.tenantKey as string};
}
export function chatScope(body: Body): Chat {
  const scope = tenant(body);
  if (body.chatType !== 'p2p' && body.chatType !== 'group') throw new BadRequestException('会话类型无效。');
  return {...scope, chatId:id(body.chatId,'chatId'), chatType:body.chatType, openId:id(body.openId,'openId')};
}
export function chatKey(c: Chat) { return [c.appId,c.tenantKey,c.chatId]; }
export function uploadSubject(c: Chat, target: string, privateRef?: string) {
  const prefix = privateRef ? 'feishu-private:' : 'feishu:';
  return prefix + digest(canonical([...chatKey(c),c.chatType,c.openId,target,...(privateRef ? [privateRef] : [])]));
}

@Injectable()
export class FeishuServiceGuard implements CanActivate {
  canActivate(context: ExecutionContext) {
    const token = context.switchToHttp().getRequest<{headers:{authorization?:string}}>().headers.authorization?.match(/^Bearer ([^\s]+)$/i)?.[1];
    const expected = process.env.MG_INTAKE_SERVICE_TOKEN_SHA256;
    if (!token || !expected || !/^[a-f0-9]{64}$/i.test(expected) || !matchesHash(token, expected)) {
      throw new UnauthorizedException('渠道凭证无效。');
    }
    return true;
  }
}
export async function lock(db: Sql, key: unknown[]) {
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [canonical(key)]);
}
export async function binding(db: Sql, c: Chat, occurredAt?: Date) {
  const [row] = await db.query<{id:string;bindingId:string}[]>(`SELECT t.id,b.binding_id AS "bindingId"
    FROM feishu_bindings b JOIN console_tokens t ON t.id=b.token_id
    WHERE b.app_id=$1 AND b.tenant_key=$2 AND b.open_id=$3 AND t.enabled AND t.role='user'
    AND (t.expires_at IS NULL OR t.expires_at>clock_timestamp()) AND ($4::timestamptz IS NULL OR b.bound_at <= $4)
    FOR SHARE OF b,t`,[c.appId,c.tenantKey,c.openId,occurredAt ?? null]);
  return row;
}
export async function group(db: Sql, c: Chat) {
  if (c.chatType !== 'group') return undefined;
  const [row] = await db.query<{transaction_id:string;active:boolean}[]>(`SELECT transaction_id,active FROM feishu_groups
    WHERE app_id=$1 AND tenant_key=$2 AND chat_id=$3 FOR SHARE`, chatKey(c));
  if (!row?.active) throw new ForbiddenException('机器人未加入此群或群已停用。');
  return row.transaction_id;
}
export type Origin = {task_id:string;owner_token_id:string;binding_id:string|null;open_id:string;state:string;revision_number:number;transaction_id:string|null;authorized_dataset_ids:string[]|null};
export async function origin(db: Sql, c: Chat, taskId: string, ownerRequired = false, occurredAt?: Date) {
  // Enforce the speaker and the original chat separately. Group membership grants access only to this public projection.
  const [row] = await db.query<Origin[]>(`SELECT o.task_id,o.open_id,o.owner_token_id,o.binding_id,t.state,t.revision_number,t.transaction_id,t.authorized_dataset_ids
    FROM feishu_origins o JOIN tasks t ON t.id=o.task_id AND t.owner_token_id=o.owner_token_id AND t.source_system='feishu'
    WHERE o.app_id=$1 AND o.tenant_key=$2 AND o.chat_id=$3 AND o.chat_type=$4 AND t.id=$5 FOR SHARE OF t,o`,
    [...chatKey(c),c.chatType,taskId]);
  if (!row) throw new NotFoundException('此会话中没有该工单。');
  const transactionId = await group(db,c);
  if ((transactionId ?? null) !== row.transaction_id) throw new NotFoundException('工单不属于此会话。');
  const owner = await binding(db,{...c,openId:row.open_id},occurredAt);
  if (!owner || owner.id !== row.owner_token_id || owner.bindingId !== row.binding_id ||
      ((ownerRequired || c.chatType === 'p2p') && row.open_id !== c.openId)) {
    throw new ForbiddenException('该操作需要仍然有效的原发起人绑定。');
  }
  return row;
}
export class Command<T> {
  private readonly params: string[];
  private readonly hash: string;
  private readonly legacyHash?: string;
  constructor(c: Chat, operation: string, key: string, request: unknown, legacyRequest?: unknown) {
    this.params = [...chatKey(c),operation,key];
    this.hash = digest(canonical([c.chatType,c.openId,request]));
    if (legacyRequest) this.legacyHash = digest(canonical([c.chatType,c.openId,legacyRequest]));
  }
  async prior(db: Sql): Promise<T|undefined> {
    await lock(db,['command',...this.params]);
    const [row] = await db.query<{request_hash:string;result:T}[]>(`SELECT request_hash,result FROM feishu_commands
      WHERE app_id=$1 AND tenant_key=$2 AND chat_id=$3 AND operation=$4 AND operation_key=$5`,this.params);
    if (row && row.request_hash !== this.hash && row.request_hash !== this.legacyHash) throw new ConflictException('同一操作键已用于其他请求。');
    return row?.result;
  }
  async save(db: Sql, result: T) {
    await db.query(`INSERT INTO feishu_commands(app_id,tenant_key,chat_id,operation,operation_key,request_hash,result)
      VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)`,[...this.params,this.hash,JSON.stringify(result)]);
  }
}
