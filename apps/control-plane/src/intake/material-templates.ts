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
export type QuestionDetails = Question & {review_files:{id:string;filename:string}[];supplied_fields:string[];expired:boolean};
type QuestionProjection = {id:string;title:string;fields:string[];ownerOnly:boolean;privateOnly?:boolean;ownerFields?:string[];
  prompt?:string;responseSchema?:Question['response_schema'];reviewFiles?:QuestionDetails['review_files'];suppliedFields?:string[]};
export function projectQuestion(q: QuestionDetails, personal: boolean, publicSources: boolean): QuestionProjection {
  const fields = materialFields(q);
  if (!personal && (!fields.length || !publicSources || q.review_files.length)) {
    return {id:q.id,title:'待发起人私下填写，可回复本项补充公开资料',fields:[],ownerOnly:true,privateOnly:true};
  }
  const all = Object.keys(q.response_schema.properties);
  const ownerOnly = !fields.length || (q.response_schema.required ?? []).some(k => !fields.includes(k));
  return {id:q.id,title:q.title,fields,ownerOnly,ownerFields:all,prompt:q.prompt,responseSchema:q.response_schema,
    suppliedFields:q.supplied_fields.filter(key => all.includes(key)),...(personal && q.review_files.length ? {reviewFiles:q.review_files} : {})};
}
