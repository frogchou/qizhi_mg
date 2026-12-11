import {expect,it} from 'vitest';
import type {InteractionRequest} from '../../packages/agent-protocol/src/index';
import {emailQuestionGuide,readEmailAnswer} from '../../apps/control-plane/src/email/orders-form';

const form:InteractionRequest['responseSchema']={
  type:'object',properties:{budget:{type:'number',minimum:100,maximum:2000},decision:{type:'string',enum:['confirm','reject']},
    items:{type:'array',items:{type:'number'},minItems:2,maxItems:3}},
  additionalProperties:false,required:['budget','decision','items'],
};

it('accepts numbered Chinese labels and converts an enum and numeric list to the schema values',()=>{
  const text='1. 预算：123.50\n2. 确认结果：确认\n3. 项目清单：100、23.5';
  expect(readEmailAnswer(form,text,[])).toEqual({budget:123.5,decision:'confirm',items:[100,23.5]});
});
it('shows the bounds and item type needed to correct a reply outside the permitted range',()=>{
  const guide=emailQuestionGuide(form);
  expect(guide).toContain('100');expect(guide).toContain('2000');expect(guide).toContain('每项为数字');
  expect(()=>readEmailAnswer(form,'预算：12345\n确认结果：确认\n项目清单：1、2',[])).toThrow(/预算/);
  expect(()=>readEmailAnswer(form,'预算：150\n确认结果：确认\n项目清单：一、二',[])).toThrow(/数字/);
});
it('takes an attachment-only material answer while requiring an explicit confirmation decision',()=>{
  const single:InteractionRequest['responseSchema']={type:'object',properties:{material:{type:'string'}},additionalProperties:false,required:['material']};
  expect(readEmailAnswer(single,'',['资料.txt']).material).toContain('资料.txt');
  expect(()=>readEmailAnswer({...single,properties:{decision:{type:'string',enum:['confirm','reject']}},required:['decision']},
    '', ['资料.txt'])).toThrow(/确认结果/);
});
