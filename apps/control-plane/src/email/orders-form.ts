import { BadRequestException } from '@nestjs/common';
import type { InteractionRequest } from '../../../../packages/agent-protocol/src/index.js';
import { validateResponse } from '../tasks/task-interaction.service.js';

type Schema = InteractionRequest['responseSchema'];
type Rule = Schema['properties'][string];
const labels = new Map(Object.entries({
  answer:'你的回答',material:'参考资料',decision:'确认结果',note:'补充说明',reason:'原因',approved:'是否同意',
  amount:'金额',budget:'预算',count:'数量',audience:'目标读者',title:'标题',format:'交付格式',
  deadline:'截止时间',language:'使用语言',priority:'优先级',items:'项目清单',tags:'标签',links:'参考链接',
}));
const choices = new Map(Object.entries({
  confirm:'确认',reject:'拒绝',accept:'接受',revise:'要求修改',approve:'同意',yes:'是',no:'否',
}));
function choice(value: string|number|boolean) {
  return typeof value==='boolean' ? (value?'是':'否') : choices.get(String(value)) ?? String(value);
}
function fields(schema: Schema) {
  return Object.entries(schema.properties).map(([key,rule],i)=>({
    key,rule,number:i+1,label:labels.get(key)??key,required:schema.required?.includes(key)??false,
  }));
}
function bounds(min:number|undefined,max:number|undefined,unit='') {
  if (min!==undefined && max!==undefined) return '，'+min+' 至 '+max+unit;
  if (min!==undefined) return '，至少 '+min+unit;
  if (max!==undefined) return '，最多 '+max+unit;
  return '';
}
function hint(rule: Rule) {
  if (rule.enum) return rule.enum.map(choice).join(' / ');
  if (rule.type==='boolean') return '是 / 否';
  if (rule.type==='array') {
    const item=rule.items?.type==='number'?'数字':rule.items?.type==='boolean'?'是 / 否':'文字';
    return '每项为'+item+bounds(rule.minItems,rule.maxItems,' 项')+'，可分行或用顿号隔开';
  }
  if (rule.type==='number') return '数字'+bounds(rule.minimum,rule.maximum);
  return '文字'+bounds(rule.minLength,rule.maxLength,' 字');
}
export function emailQuestionGuide(schema: Schema): string {
  const parts=fields(schema);
  return [parts.length===1?'直接回复本邮件即可。':'请直接回复本邮件，每项写成“项目名：内容”。',
    ...parts.map(f=>f.number+'. '+f.label+'（'+(f.required?'必填，':'选填，')+hint(f.rule)+'）'),
    '需要补充资料时，可随回复附上文件。'].join('\n');
}
function parseValue(rule: Rule, raw: string, label:string): unknown {
  if (rule.enum) {
    const option=rule.enum.find(v=>String(v)===raw || choice(v)===raw);
    if (option===undefined) throw new BadRequestException('请为“'+label+'”选择 '+hint(rule)+'。');
    return option;
  }
  if (rule.type==='boolean') {
    if (/^(是|同意|确认|通过|yes|true)$/i.test(raw)) return true;
    if (/^(否|不同意|拒绝|不通过|no|false)$/i.test(raw)) return false;
    throw new BadRequestException('请将“'+label+'”填写为“是”或“否”。');
  }
  if (rule.type==='number') {
    const n=Number(raw);
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(raw) || !Number.isFinite(n))
      throw new BadRequestException('请为“'+label+'”填写数字。');
    return n;
  }
  if (rule.type==='array') return raw.split(/[、，,\n]/).map(s=>s.trim()).filter(Boolean)
    .map(s=>parseValue({type:rule.items?.type??'string'},s,label));
  return raw;
}

/** The displayed labels, raw schema keys and numbered fields identify the same typed answer. */
export function readEmailAnswer(schema: Schema, text: string, filenames: string[]): Record<string,unknown> {
  const parts=fields(schema);
  const names=new Map<string,string>();
  for(const f of parts) for(const name of [f.key,f.label,String(f.number),'第'+f.number+'项']) names.set(name,f.key);
  const raw=new Map<string,string>();
  let active:string|undefined;
  const lines=text.trim().split(/\r?\n/);
  for(const line of lines) {
    const pair=line.trim().match(/^(.*?)\s*[：:]\s*(.*)$/);
    const numbered=line.trim().match(/^(\d+)[.、)）]\s*(.*)$/);
    const byLabel=pair && names.get(pair[1].trim().replace(/^\d+[.、)）]\s*/,''));
    const key=byLabel || (numbered && names.get(numbered[1]));
    if (key) {
      if (raw.has(key)) throw new BadRequestException('同一项目填写了多次，请每项只填一次。');
      active=key; raw.set(key,byLabel?pair![2]:numbered![2]);
    } else if (active) raw.set(active,raw.get(active)+'\n'+line);
    else if (line.trim() && parts.length===1) {
      raw.set(parts[0].key,text.trim());
      break;
    } else if (parts.length>1 && line.trim()) throw new BadRequestException('请按问题邮件列出的项目名逐行填写。');
  }
  if (!raw.size && parts.length===1) {
    const only=parts[0];
    if (text.trim()) raw.set(only.key,text.trim());
    else if (filenames.length && only.rule.type==='string' && !only.rule.enum)
      raw.set(only.key,'已补充附件：'+filenames.join('、'));
  }
  const response:Record<string,unknown>=Object.create(null);
  for(const f of parts) {
    const value=raw.get(f.key)?.trim();
    if (!value) {
      if (f.required) throw new BadRequestException('请补充“'+f.label+'”。');
      continue;
    }
    response[f.key]=parseValue(f.rule,value,f.label);
    try { validateResponse({...schema,required:[]},{[f.key]:response[f.key]}); }
    catch { throw new BadRequestException('“'+f.label+'”的值超出此项允许的范围，请修改后回复。'); }
  }
  if (!Object.keys(response).length && !filenames.length) throw new BadRequestException('请回复问题内容或附上资料。');
  validateResponse(schema,response);
  return response;
}
