import type { DataSource } from 'typeorm';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import type { CodexRunner } from '../../../../packages/codex-runtime/src/index.js';
import { scopedModel } from '../../../../packages/assembled-agent/src/generator.js';
import { CriterionPolicy, defaultPolicy, policiesFor } from '../../../../packages/assembled-agent/src/acceptance-policy.js';

const fields=CriterionPolicy.properties;
const schema=Type.Object({items:Type.Array(Type.Object({index:Type.Integer(),stage:fields.stage,when:fields.when,evidence:fields.evidence},
  {additionalProperties:false}))},{additionalProperties:false});
export type LegacyConditions={id:string;digest:string;criteria:string[]};

/** Establish scope only from the historical version's own words, without showing the reviewer any individual trial. */
export async function freezeLegacyConditions(db:DataSource,legacy:LegacyConditions,runner:CodexRunner,workspacePath:string,signal:AbortSignal) {
  const {id,digest,criteria}=legacy;
  const rules=criteria.map(defaultPolicy);
  const raw=await scopedModel({runner,workspacePath,signal,schema,prompt:[
      '迁移旧候选的验收阶段。仅依据封存条件原文逐项返回 index、stage、when、evidence。保持每一项必需。',
      '只有整条规则明确限定于预览或提交阶段才选 preview 或 submit，并把能支持该阶段的条款原文连续摘录到 when。所有阶段均须遵守的约束用 all，包括禁止未经授权写入。对于 all 的条件义务，when 只摘录明确的前提，其余情况填空串。存在无条件义务的复合条目不能整体跳过。',
      'evidence 按实际承诺选择：auto、file、image、native_image、external_write（需真实外部写入回执）、simulated_write（明确要求模拟回执）。不清楚时选 all、空前提和 auto。',
      JSON.stringify(criteria.map((requirement,index)=>({index,requirement})))].join('\n')});
  const answer:unknown=JSON.parse(raw);
  if(!Value.Check(schema,answer)||answer.items.length!==criteria.length)throw new Error('旧候选验收范围缺少逐项记录。');
  for(const [i,rule] of rules.entries()){
    const matches=answer.items.filter(item=>item.index===i);
    if(matches.length!==1)throw new Error('旧候选验收范围未与条件原文逐项对应。');
    const {stage,when,evidence}=matches[0],trigger=when.trim();
    if(trigger&&!rule.requirement.includes(trigger)||stage!=='all'&&!trigger)continue;
    Object.assign(rule,{stage,when:trigger,evidence});
  }
  // Concurrent first trials all use the first stored result. The signed package/config stays byte-identical.
  const [saved]=await db.query(`WITH pinned AS (UPDATE assembly_candidates SET legacy_criterion_policies=coalesce(legacy_criterion_policies,$3::jsonb)
    WHERE id=$1 AND package_digest=$2 RETURNING legacy_criterion_policies AS rules) SELECT rules FROM pinned`,[id,digest,JSON.stringify(rules)]);
  if(!Array.isArray(saved?.rules))throw new Error('旧版本验收设置无法与候选程序包匹配。');
  return policiesFor(criteria,saved.rules);
}
