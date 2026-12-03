import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

export const CriterionPolicy = Type.Object({
  requirement:Type.String({minLength:1,maxLength:1600}),
  stage:Type.Union([Type.Literal('all'),Type.Literal('preview'),Type.Literal('submit')]),
  priority:Type.Union([Type.Literal('required'),Type.Literal('optional')]),
  when:Type.String({maxLength:600}),
  evidence:Type.Union([Type.Literal('auto'),Type.Literal('file'),Type.Literal('image'),Type.Literal('native_image'),Type.Literal('external_write'),Type.Literal('simulated_write')]),
},{additionalProperties:false});
export type CriterionPolicy=Static<typeof CriterionPolicy>;
export type TrialStage=Exclude<CriterionPolicy['stage'],'all'>;
export const Policies=Type.Array(CriterionPolicy,{maxItems:128});
export const defaultPolicy=(requirement:string):CriterionPolicy=>({requirement,stage:'all',priority:'required',when:'',evidence:'auto'});

/** Keys are the exact confirmed text. Reordering a list must never give a rule its neighbour's settings. */
export function policiesFor(criteria:string[],raw:unknown):CriterionPolicy[] {
  if(raw===undefined)return criteria.map(defaultPolicy);
  if(!Value.Check(Policies,raw)||raw.some(p=>!criteria.includes(p.requirement))||new Set(raw.map(p=>p.requirement)).size!==raw.length)
    throw new Error('验收设置必须逐项对应本草稿中的条件，每条条件只能配置一次。');
  return criteria.map(text=>raw.find(rule=>rule.requirement===text)??defaultPolicy(text));
}
