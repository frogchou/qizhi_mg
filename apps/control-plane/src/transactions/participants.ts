import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import type { Person, TransactionScope } from './types.js';

type Reader = Pick<EntityManager,'query'>;
export type ProjectAccess = {owner:Person;scope:TransactionScope;version:number;status:'active'|'completed'};
export type AudiencePatch = {scope?:unknown;memberIds?:unknown;transferTo?:unknown;version?:unknown;confirmSharing?:unknown};

export async function requireParticipant(db:Reader,id:string,actor?:string) {
  const [row] = await db.query(`SELECT 1 FROM factory_transactions p
    WHERE p.id::text=lower($1) AND transaction_participant(p,$2)`,[id,actor??null]);
  if (!row) throw new NotFoundException('事务不存在。');
}

export function requireOwner(project:ProjectAccess, actor:string) {
  if (project.owner?.id!==actor) throw new ForbiddenException('只有事务负责人可以执行此操作。');
}

export function requireConfirmation(body:unknown) {
  if ((body as AudiencePatch|null)?.confirmSharing!==true)
    throw new BadRequestException('请确认向事务成员共享的内容。');
}

export function audience(body:AudiencePatch,owner:string) {
  const scope = body.scope===undefined ? 'personal' : body.scope;
  if (scope!=='personal' && scope!=='organization' && scope!=='members')
    throw new BadRequestException('请选择仅自己、指定成员或组织全员。');
  const ids = body.memberIds===undefined ? [] : body.memberIds;
  if (!Array.isArray(ids) || ids.some(i=>typeof i!=='string'||!i||i.includes('\0')||i.length>128)
      || (scope!=='members' && ids.length) || ids.includes(owner) || new Set(ids).size!==ids.length)
    throw new BadRequestException('请检查参与人名单，负责人已自动加入。');
  return {scope,ids:ids as string[]};
}

export async function activePeople(db:Reader,ids?:string[]): Promise<Person[]> {
  const users = await db.query<Person[]>(`SELECT id,name FROM console_tokens
    WHERE enabled AND (expires_at IS NULL OR expires_at>clock_timestamp())
    ${ids?'AND id=ANY($1::text[])':''} ORDER BY name,id ${ids?'FOR SHARE':''}`,ids?[ids]:[]);
  if (ids && users.length!==ids.length) throw new BadRequestException('成员不存在、已停用或已过期。');
  return users;
}

export async function members(db:Reader,id:string):Promise<Person[]> {
  return db.query(`SELECT c.id,c.name FROM transaction_members m JOIN console_tokens c ON c.id=m.token_id
    WHERE m.transaction_id=$1 ORDER BY c.name,c.id`,[id]);
}
export async function addMembers(db:EntityManager,id:string,ids:string[]) {
  if (!ids.length) return;
  await activePeople(db,ids);
  await db.query('INSERT INTO transaction_members(transaction_id,token_id) SELECT $1,unnest($2::text[])',[id,ids]);
}

// The caller holds the project lock. Keep the owner out of the explicit participant list.
export async function changeAudience(db:EntityManager,id:string,current:ProjectAccess,patch:AudiencePatch) {
  if (patch.version!==current.version) throw new ConflictException('成员或负责人已变更，请刷新后再操作。');
  const existing=(await members(db,id)).map(person=>person.id);
  const owner=current.owner.id;
  if (patch.transferTo!==undefined) {
    const to=patch.transferTo;
    if (patch.scope!==undefined || patch.memberIds!==undefined || typeof to!=='string'||to.includes('\0')||to.length>128||to===owner ||
        current.scope==='personal'|| (current.scope==='members' && !existing.includes(to)))
      throw new BadRequestException('请选择另一名现有参与人接任负责人。');
    const [target]=await activePeople(db,[to]);
    if (current.scope==='members')
      await db.query('UPDATE transaction_members SET token_id=$3 WHERE transaction_id=$1 AND token_id=$2',[id,to,owner]);
    await db.query('UPDATE factory_transactions SET owner_token_id=$2, access_version=access_version+1 WHERE id=$1',[id,to]);
    return {kind:'owner_changed',summary:'负责人已移交给'+target.name,snapshot:{from:owner,to}};
  }
  if (patch.scope===undefined || (patch.scope==='members' && patch.memberIds===undefined))
    throw new BadRequestException('请提供参与范围和完整成员名单。');
  const {scope,ids}=audience(patch,owner);
  const added=ids.filter(token=>!existing.includes(token));
  const removed=existing.filter(token=>!ids.includes(token));
  if ((scope==='organization' && current.scope!=='organization') || added.length) requireConfirmation(patch);
  // Never let a running job outlive its workspace isolation or lose its operator.
  if (scope!==current.scope || removed.length) {
    const [busy]=await db.query(`SELECT 1 FROM tasks WHERE transaction_id=$1
      AND state NOT IN ('accepted','failed','planning_failed','cancelled')
      AND ($2::boolean OR owner_token_id=ANY($3::text[])) LIMIT 1`,[id,scope!==current.scope,removed]);
    if (busy) throw new ConflictException('受影响的工单尚未结束，请先完成或停止工单。');
  }
  await db.query('DELETE FROM transaction_members WHERE transaction_id=$1 AND token_id=ANY($2::text[])',[id,removed]);
  await addMembers(db,id,added);
  await db.query(`UPDATE factory_transactions SET scope=$2, ever_shared=ever_shared OR $2<>'personal',
    access_version=access_version+1 WHERE id=$1`,[id,scope]);
  const label = scope==='members' ? '指定成员（含负责人共'+(ids.length+1)+'人）' : scope==='personal'?'仅自己':'组织全员';
  return {kind:'audience_changed',summary:'参与范围已更新为'+label,snapshot:{from:current.scope,scope,added,removed}};
}
