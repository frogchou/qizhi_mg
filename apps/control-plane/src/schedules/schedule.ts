import {BadRequestException} from '@nestjs/common';
import {CronExpressionParser} from 'cron-parser';
import type {EntityManager} from 'typeorm';

export type Channel = 'email' | 'feishu';
export type Schedule = {
  id:string; owner_id:string; cron:string; goal:string; channels:Channel[];
  enabled:boolean; next_at:Date; version:number;
};

export function nextTime(cron:string, now:Date) {
  try {
    const fields=cron.split(' ');
    const term=/^(?:\*|\d{1,2}(?:-\d{1,2})?)(?:\/\d{1,2})?$/;
    if (cron.length>120 || fields.length!==5 || fields.some(f=>f.split(',').some(t=>!term.test(t)))) throw Error();
    return CronExpressionParser.parse(cron,{currentDate:now,tz:'Asia/Shanghai'}).next().toDate();
  } catch {
    throw new BadRequestException('请输入有效的五段式 crontab（分 时 日 月 星期），例如 0 10 * * *。');
  }
}

export async function destinations(db:Pick<EntityManager,'query'>, owner:string) {
  const [row] = await db.query<Array<{email:string|null;feishu:string|null;address:string|null}>>(`
    SELECT e.id AS email,e.address,f.binding_id AS feishu FROM console_tokens u
    LEFT JOIN email_bindings e ON e.token_id=u.id
    LEFT JOIN feishu_bindings f ON f.token_id=u.id AND f.app_id=$2 AND f.tenant_key=$3
    WHERE u.id=$1 AND u.role='user' AND u.enabled AND (u.expires_at IS NULL OR u.expires_at>clock_timestamp())
    FOR SHARE OF u`,[owner,process.env.MG_FEISHU_APP_ID??'',process.env.MG_FEISHU_TENANT_KEY??'']);
  return row;
}
