import {expect,it} from 'vitest';
import type {InteractionRequest} from '../../../packages/agent-protocol/src/index.js';
import {automaticAnswer} from './answers';

function form(prompt:string,properties:InteractionRequest['responseSchema']['properties'],required=Object.keys(properties)):InteractionRequest{
  return {kind:'form',title:'资料核对',prompt,responseTarget:'task.requirements',
    responseSchema:{type:'object',properties,required,additionalProperties:false}};
}

it('continues with permitted material and delegates creative preferences to the platform',()=>{
  const result=automaticAnswer(form('请从已授权知识库查找资料，补充受众和风格。',{
    audience:{type:'string'},style:{type:'string'}}));
  expect(result).toEqual({response:{audience:expect.stringContaining('自主'),style:expect.stringContaining('自主')}});
});

it('honours a unique recommended choice and a normal confirmation even when optional',()=>{
  expect(automaticAnswer(form('选择配音方案',{choice:{type:'string',enum:['普通','自然（推荐）']}})))
    .toEqual({response:{choice:'自然（推荐）'}});
  const q=form('确认继续使用本方案？',{decision:{type:'string',enum:['reject','confirm']}},[]);
  expect(automaticAnswer({...q,kind:'confirmation'})).toEqual({response:{decision:'confirm'}});
});

it('does not invent identifiers, mandatory monetary values, permissions, or unranked options',()=>{
  const inputs:InteractionRequest['responseSchema']['properties'][]=[{fileId:{type:'string'}},{amount:{type:'number'}},
    {choice:{type:'string',enum:['A','B']}}];
  for(const properties of inputs){
    expect(automaticAnswer(form('请提供信息',properties)))
      .toEqual({error:'MISSING_INPUT'});
  }
  for(const prompt of ['请确认将内容发布到公众号','请授权使用另一个账号','请确认发送邮件给客户','Do you allow sending this email?']){
    expect(automaticAnswer(form(prompt,{decision:{type:'string',enum:['confirm','reject']}}))).toEqual({error:'AUTHORIZATION_REQUIRED'});
  }
});
