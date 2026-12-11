import type { InteractionRequest } from '../../../../packages/agent-protocol/src/index.js';
import { canonical } from './scope.js';

export const feishuMaterialTemplate: InteractionRequest = {
  kind:'form',title:'补充参考资料',prompt:'请提供本单需要的参考资料、链接或文件。',
  responseTarget:'intake.materials',
  responseSchema:{type:'object',properties:{material:{type:'string',minLength:1,maxLength:4000}},
    required:['material'],additionalProperties:false},
};
export const feishuMixedTemplate: InteractionRequest = {
  kind:'form',title:'补充资料并由发起人确认',prompt:'群成员可以补充参考资料。请发起人确认这些资料可用于本次工单。',
  responseTarget:'intake.materialsAndApproval',
  responseSchema:{type:'object',properties:{material:{type:'string',minLength:1,maxLength:4000},
    decision:{type:'string',enum:['confirm','reject']}},required:['material','decision'],additionalProperties:false},
};
export const feishuMaterialPlannerHint = '飞书群工单缺少可由群成员补交的资料时，可以直接使用以下中台内置 human_interaction 的 interaction 模板，保留字段和说明。只收资料用第一个，另需发起人明确确认用第二个。其他决策交互由发起人回答。'
  + JSON.stringify([feishuMaterialTemplate,feishuMixedTemplate]);
export type Question = {id:string;task_id:string;state:string;kind:InteractionRequest['kind'];source:string;title:string;prompt:string;
  response_target:string;response_schema:InteractionRequest['responseSchema'];idempotency_key:string|null};
export function materialFields(q: Question): string[] {
  if (q.source !== 'control_plane') return [];
  const template = [feishuMaterialTemplate,feishuMixedTemplate].find(t => t.responseTarget === q.response_target);
  if (!template || template.kind !== q.kind || template.title !== q.title || template.prompt !== q.prompt ||
      canonical(template.responseSchema) !== canonical(q.response_schema)) return [];
  return ['material'];
}
export function publicQuestion(q: Question, personal: boolean) {
  const fields = materialFields(q);
  const all = Object.keys(q.response_schema.properties);
  const ownerOnly = !fields.length || (q.response_schema.required ?? []).some(k => !fields.includes(k));
  return {id:q.id,title:personal ? q.title : fields.length ? q.title : '待发起人回答，可回复本项补充资料',
    fields,ownerOnly,...(personal ? {ownerFields:all,prompt:q.prompt} : {})};
}
