import {expect,it} from 'vitest';
import type {InteractionRequest} from '../../packages/agent-protocol/src/index.js';
import {autonomousAnswer,autonomousNote} from '../../apps/control-plane/src/autonomy/answers.js';

type Properties=InteractionRequest['responseSchema']['properties'];
function question(prompt:string,properties:Properties={answer:{type:'string'}},kind:InteractionRequest['kind']='clarification'):InteractionRequest {
  return {title:'补充工作资料',prompt,kind,responseTarget:'answer',
    responseSchema:{type:'object',properties,required:Object.keys(properties),additionalProperties:false}};
}
const confirmation:Properties={decision:{type:'string',enum:['reject','confirm']}};

it('uses existing resources for preferences without asserting any facts',()=>{
  expect(autonomousAnswer(question('新闻简报重点关注哪些领域？'))).toEqual({response:{answer:autonomousNote}});
  const q=question('请从已授权知识库查找资料，补充受众和风格。',{audience:{type:'string'},style:{type:'string'}},'form');
  expect(autonomousAnswer(q)).toEqual({response:{audience:autonomousNote,style:autonomousNote}});
  expect(autonomousAnswer(question('继续使用已上传的附件整理报告吗？',{material:{type:'string'}})))
    .toEqual({response:{material:autonomousNote}});
  expect(autonomousAnswer(question('是否根据已提供的文件整理一份覆盖科技领域的简报？',confirmation,'confirmation')))
    .toEqual({response:{decision:'confirm'}});
});

it('accepts an ordinary proposal and a unique recommended choice',()=>{
  const q=question('是否继续当前方案？',confirmation,'confirmation');
  q.responseSchema.required=[];
  expect(autonomousAnswer(q)).toEqual({response:{decision:'confirm'}});
  expect(autonomousAnswer(question('分镜方案可以继续吗？',{confirmed:{type:'boolean'}},'confirmation')))
    .toEqual({response:{confirmed:true}});
  expect(autonomousAnswer(question('选择配音方案',{choice:{type:'string',enum:['普通','自然（推荐）']}})))
    .toEqual({response:{choice:'自然（推荐）'}});
});

it('declines requests for facts or new files even when the schema only asks for free text',()=>{
  for(const prompt of ['请上传原始报表。','请提供真实开票金额','附件缺失，请补充原文件后继续。','请提供本单需要的参考资料、链接或文件。',
    '请提供企业名称和统一社会信用代码。','Please attach the missing invoice.','请提供这份合同的签署日期。']){
    expect(autonomousAnswer(question(prompt)),prompt).toEqual({error:'MISSING_INPUT'});
  }
  expect(autonomousAnswer(question('请确认合同金额是否属实？',confirmation,'confirmation'))).toEqual({error:'MISSING_INPUT'});
  expect(autonomousAnswer(question('是否已签收？',confirmation,'confirmation'))).toEqual({error:'MISSING_INPUT'});
  expect(autonomousAnswer(question('请提供真实开票金额',{invoiceTotal:{type:'number'}}))).toEqual({error:'MISSING_INPUT'});
});

it('refuses escalation and effects regardless of the confirmation field, title or recommended value',()=>{
  for(const prompt of ['是否授权对外发布到公众号？','请确认发送邮件给客户','继续付款？','是否继续删除旧记录？','确认将方案同步至外部系统？',
    '请提供验证码','确认继续发 布本方案？','请确认扩展权限','是否允许访问公网？','Do you allow sending this email?','Please authorize a transfer.']){
    expect(autonomousAnswer(question(prompt,confirmation,'confirmation')),prompt).toEqual({error:'AUTHORIZATION_REQUIRED'});
  }
  const q=question('继续使用本方案？',confirmation,'confirmation');
  expect(autonomousAnswer({...q,title:'确认发布语录'})).toEqual({error:'AUTHORIZATION_REQUIRED'});
  expect(autonomousAnswer({...q,responseTarget:'external_write'})).toEqual({error:'AUTHORIZATION_REQUIRED'});
  expect(autonomousAnswer(question('请选择方案',{choice:{type:'string',enum:['保留草稿','发给客户（推荐）']}})))
    .toEqual({error:'AUTHORIZATION_REQUIRED'});
});

it('does not invent mandatory answers or silently submit unrepresentable defaults',()=>{
  const rules:Properties[]=[{choice:{type:'string',enum:['A','B']}},{choice:{type:'string',enum:['A（推荐）','B（推荐）']}},
    {answer:{type:'string',maxLength:3}},{projectId:{type:'string'}},{attachments:{type:'array'}}];
  for(const fields of rules) expect(autonomousAnswer(question('请选择方案',fields))).toEqual({error:'MISSING_INPUT'});
});
