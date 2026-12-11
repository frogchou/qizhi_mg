import type { InteractionRequest } from '../../../packages/agent-protocol/src/index.js';
import type { QuestionField } from './ports.js';
import { renderQuestionField } from './feishu-events.js';

type Schema = InteractionRequest['responseSchema'];
type Rule = Schema['properties'][string];
type Scope = 'answer' | 'material';
type Scalar = string | number | boolean;

const fieldLabels = new Map(Object.entries({
  answer:'你的回答',material:'参考资料',decision:'确认结果',note:'补充说明',reason:'原因',approved:'是否同意',
  amount:'金额',budget:'预算',count:'数量',audience:'目标读者',title:'标题',format:'交付格式',
  deadline:'截止时间',language:'使用语言',priority:'优先级',items:'项目清单',tags:'标签',links:'参考链接',
}));
const optionLabels = new Map(Object.entries({
  confirm:'确认',reject:'拒绝',accept:'接受',revise:'要求修改',approve:'同意',yes:'是',no:'否',
}));
const inputLimit = 1000;
// Two native forms may share a card with a 4000-character prompt and its file names.
const formByteBudget = 6800;

function fieldLabel(key: string, rule: Rule, position: number): string {
  const known = fieldLabels.get(key);
  if (known) return known;
  if (/^[\p{Script=Han}][\p{Script=Han}\d（）·、 ]{0,29}$/u.test(key)) return key;
  const kind = rule.enum || rule.type === 'boolean' ? '选择' : {string:'文字说明',number:'数值',array:'清单'}[rule.type];
  return `第 ${position + 1} 项（${kind}）`;
}

function allowedOptions(rule: Rule): Scalar[] | undefined {
  if (rule.enum) return rule.enum.filter(value => {
    if (typeof value !== rule.type) return false;
    if (typeof value === 'string') return value.length >= (rule.minLength ?? 0) && value.length <= (rule.maxLength ?? 4000);
    if (typeof value === 'number') return Number.isFinite(value) && value >= (rule.minimum ?? -Infinity) && value <= (rule.maximum ?? Infinity);
    return true;
  });
  return rule.type === 'boolean' ? [true,false] : undefined;
}

function wireValue(value: Scalar, index: number): string {
  const text = String(value);
  return typeof value !== 'string' || /^[A-Za-z0-9][\w.-]{0,31}$/.test(text) ? text : 'v:' + index;
}

function optionLabel(value: Scalar): string {
  if (typeof value === 'boolean') return value ? '是' : '否';
  const text = String(value);
  return optionLabels.get(text) ?? (text.replace(/[\x00-\x1f\x7f]/g,' ').trim() || '空文本');
}

function encodedBytes(rendered: string): number {
  // im.message.create wraps the serialized card in another JSON string.
  return Buffer.byteLength(JSON.stringify(rendered));
}

function selectField(base: Pick<QuestionField,'key'|'name'|'label'|'required'>, options: Scalar[]): QuestionField {
  const labels = options.map(optionLabel);
  const chars = labels.map(label => Array.from(label));
  // In a long menu, keep the part where nearby alternatives actually differ when a label must be shortened.
  const order = labels.map((_,i) => i).sort((a,b) => labels[a] < labels[b] ? -1 : labels[a] > labels[b] ? 1 : 0);
  const differences = labels.map(() => 0);
  for (let i = 1; i < order.length; i++) {
    const a = order[i-1], b = order[i];
    let prefix = 0;
    while (prefix < chars[a].length && chars[a][prefix] === chars[b][prefix]) prefix++;
    differences[a] = Math.max(differences[a],prefix);
    differences[b] = Math.max(differences[b],prefix);
  }
  for (let width = 100; ; width = Math.max(4,Math.floor(width / 2))) {
    const choices = options.map((value,i) => {
      let label = labels[i];
      if (chars[i].length > width) {
        const start = Math.max(0,Math.min(chars[i].length - width,differences[i] - Math.floor(width / 2)));
        label = (i+1) + '. ' + (start ? '…' : '') + chars[i].slice(start,start+width).join('')
          + (start+width < chars[i].length ? '…' : '');
      }
      return {label,value:wireValue(value,i)};
    });
    const field: QuestionField = {...base,kind:'select',choices};
    if (width === 4 || encodedBytes(JSON.stringify(renderQuestionField(field))) <= formByteBudget) return field;
  }
}

function numericHint(rule: Rule): string {
  if (rule.minimum !== undefined && rule.maximum !== undefined) return `请填写 ${rule.minimum} 至 ${rule.maximum} 之间的数值`;
  if (rule.minimum !== undefined) return `请填写不小于 ${rule.minimum} 的数值`;
  if (rule.maximum !== undefined) return `请填写不大于 ${rule.maximum} 的数值`;
  return '请填写数字，可使用小数';
}

function makeField(key: string, rule: Rule, index: number, required: boolean, scope: Scope, multiple: boolean): QuestionField {
  const name = (scope === 'material' ? 'qm_' : 'qa_') + index;
  const base = {key,name,required,label:fieldLabel(key,rule,index)};
  const options = allowedOptions(rule);
  if (options?.length) return selectField(base,options);
  if (rule.type === 'number') return {...base,kind:'number',placeholder:numericHint(rule),maxLength:inputLimit};
  if (rule.type === 'array') {
    const item = rule.items?.type === 'number' ? '一个数字' : rule.items?.type === 'boolean' ? '“是”或“否”' : '一项内容';
    const count = rule.minItems ? `，至少 ${rule.minItems} 项` : '';
    return {...base,kind:'list',placeholder:`每行填写${item}${count}，最多 ${rule.maxItems ?? 50} 项`,maxLength:inputLimit};
  }
  const max = rule.maxLength ?? 4000;
  // A single free-text answer can also arrive as a reply. Longer answers within a multi-field form span adjacent inputs.
  const continuations = [];
  const needsContinuation = (rule.minLength ?? 0) > inputLimit;
  if (needsContinuation || multiple) {
    for (let offset = inputLimit; offset < max; offset += inputLimit) {
      continuations.push({name:name + '_p' + offset / inputLimit,maxLength:Math.min(inputLimit,max - offset)});
    }
  }
  const hint = rule.minLength && rule.minLength > 1 ? `至少填写 ${rule.minLength} 字` : '可输入文字或粘贴链接';
  return {...base,kind:'text',placeholder:hint,maxLength:Math.min(inputLimit,max),
    ...(continuations.length ? {continuations,collapseContinuations:!needsContinuation} : {})};
}

function fittingPage(fields: QuestionField[]): QuestionField[] {
  // Leave room for the prompt, submit button and the public materials form beside the owner's form.
  // Card JSON 2.0 allows 200 tagged elements. IM accepts a 30 KB message including JSON string escaping.
  let tags = 0, bytes = 0;
  const page: QuestionField[] = [];
  for (const field of fields) {
    const rendered = JSON.stringify(renderQuestionField(field));
    tags += (rendered.match(/"tag":/g) ?? []).length;
    bytes += encodedBytes(rendered);
    if (page.length && (tags > 92 || bytes > formByteBudget)) break;
    page.push(field);
  }
  return page;
}

export function questionFields(schema: Schema, keys: string[], supplied: string[] = [], scope: Scope = 'answer'): QuestionField[] {
  // Only allow own, channel-authorized protocol keys. Stable indices keep both forms' control names short.
  const indices = new Map(Object.keys(schema.properties).filter(key => !Object.hasOwn(Object.prototype,key)).sort().map((key,i) => [key,i]));
  const fields: QuestionField[] = [];
  for (const key of new Set(keys)) {
    const index = indices.get(key);
    if (index !== undefined) fields.push(makeField(key,schema.properties[key],index,
      !!schema.required?.includes(key) && !supplied.includes(key),scope,keys.length > 1));
  }
  const page = fittingPage(fields);
  if (!supplied.length || page.length === fields.length) return page;
  const remaining = fields.filter(field => !supplied.includes(field.key));
  return fittingPage(remaining);
}

function numeric(text: string, label: string): number {
  const clean = text.trim();
  const n = Number(clean);
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(clean) || !Number.isFinite(n)) {
    throw new Error(`请在“${label}”填写有效数字。`);
  }
  return n;
}

function listValue(text: string, rule: Rule, label: string): Scalar[] {
  const lines = text.split(/\r\n?|\n/).map(line => line.trim()).filter(Boolean);
  if (lines.length < (rule.minItems ?? 0) || lines.length > (rule.maxItems ?? 50)) {
    throw new Error(`请在“${label}”填写 ${rule.minItems ?? 0} 至 ${rule.maxItems ?? 50} 项，每行一项。`);
  }
  if (rule.items?.type === 'number') return lines.map(line => numeric(line,label));
  if (rule.items?.type === 'boolean') return lines.map(line => {
    if (line === '是' || line.toLowerCase() === 'true') return true;
    if (line === '否' || line.toLowerCase() === 'false') return false;
    throw new Error(`请在“${label}”每行填写“是”或“否”。`);
  });
  return lines;
}

function parseValue(text: string, rule: Rule, label: string) {
  const options = allowedOptions(rule);
  let value: Scalar | Scalar[] = text;
  if (options) {
    const chosen = options.find((option,i) => wireValue(option,i) === text);
    if (chosen === undefined) throw new Error(`请从“${label}”的选项中选择。`);
    value = chosen;
  } else if (rule.type === 'array') return listValue(text,rule,label);
  else if (rule.type === 'number') value = numeric(text,label);
  if (typeof value === 'string' && (value.length < (rule.minLength ?? 0) || value.length > (rule.maxLength ?? 4000))) {
    throw new Error(`“${label}”须填写 ${rule.minLength ?? 0} 至 ${rule.maxLength ?? 4000} 字。`);
  }
  if (typeof value === 'number' && (value < (rule.minimum ?? -Infinity) || value > (rule.maximum ?? Infinity))) {
    throw new Error(`“${label}”的数值超出范围。${numericHint(rule)}。`);
  }
  return value;
}

export function readQuestionForm(schema: Schema, fields: readonly QuestionField[], formValues: Record<string,unknown> | undefined): Record<string,unknown> {
  const values = formValues ?? {};
  const knownNames = new Set<string>();
  const answers = Object.create(null) as Record<string,unknown>;
  for (const field of fields) {
    const names = [field.name,...(field.kind === 'select' ? [] : field.continuations ?? []).map(part => part.name)];
    let text = '';
    for (const name of names) {
      knownNames.add(name);
      const raw = Object.hasOwn(values,name) ? values[name] : undefined;
      if (raw === undefined || raw === null) continue;
      if (typeof raw !== 'string') throw new Error(`“${field.label}”的填写格式有误，请重新填写。`);
      text += raw;
    }
    if (text.trim()) answers[field.key] = parseValue(text,schema.properties[field.key],field.label);
    else if (field.required) throw new Error(`请填写“${field.label}”。`);
  }
  if (Object.keys(values).some(name => !knownNames.has(name))) throw new Error('表单内容已变化，请使用本轮最新的待补卡。');
  return answers;
}
