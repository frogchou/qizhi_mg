import { describe, expect, it } from 'vitest';
import type { InteractionRequest } from '../../packages/agent-protocol/src/index';
import { renderCard } from '../../apps/intake-gateway/src/feishu-events';
import { questionFields, readQuestionForm } from '../../apps/intake-gateway/src/question-form';
import { questionPage } from '../../apps/intake-gateway/src/question-workflow';

type Schema = InteractionRequest['responseSchema'];
const schema = (properties: Schema['properties'], required = Object.keys(properties)): Schema =>
  ({type:'object',properties,required,additionalProperties:false});
const button = {label:'提交回答并继续',ref:'opaque'};

describe('飞书待补项原生表单', () => {
  it('多行回答、布尔选择、数值、枚举与逐行清单均还原为协议要求的类型', () => {
    const rules = schema({answer:{type:'string',minLength:1,maxLength:4000}, decision:{type:'string',enum:['confirm','reject']},
      approved:{type:'boolean'},rate:{type:'number',minimum:-1,maximum:10},priority:{type:'number',enum:[0,1,2]},
      items:{type:'array',items:{type:'number'},minItems:2,maxItems:4},tags:{type:'array',items:{type:'string'}},
      flags:{type:'array',items:{type:'boolean'}},note:{type:'string'}},
    ['answer','approved','decision','rate','items']);
    const keys = Object.keys(rules.properties);
    const fields = questionFields(rules,keys);
    const entry = (key: string) => fields.find(f => f.key === key)!;
    expect(entry('answer')).toMatchObject({label:'你的回答',kind:'text',required:true,maxLength:1000});
    expect(entry('approved')).toMatchObject({kind:'select',choices:[{label:'是',value:'true'},{label:'否',value:'false'}]});
    expect(entry('decision')).toMatchObject({kind:'select',choices:[{label:'确认',value:'confirm'},{label:'拒绝',value:'reject'}]});
    expect(entry('items')).toMatchObject({kind:'list',placeholder:expect.stringContaining('每行')});
    expect(readQuestionForm(rules,fields,{
      [entry('answer').name]:'第一行\nhttps://example.com/a?b=1',[entry('approved').name]:'false',[entry('decision').name]:'reject',
      [entry('rate').name]:'-0.25',[entry('priority').name]:'0',[entry('items').name]:'0\n3.5',
      [entry('tags').name]:'北京，上海\r\n深圳',[entry('flags').name]:'是\n否\n是',[entry('note').name]:' ',
    })).toEqual({answer:'第一行\nhttps://example.com/a?b=1',approved:false,decision:'reject',rate:-0.25,
      priority:0,items:[0,3.5],tags:['北京，上海','深圳'],flags:[true,false,true]});
  });

  it('只处理本轮可信表单的控件名，并允许群资料已经收齐后的确认', () => {
    const rules = schema({material:{type:'string',minLength:1},decision:{type:'string',enum:['confirm','reject']}});
    const keys = ['material','decision'];
    const owner = questionFields(rules,keys,['material']);
    const publicFields = questionFields(rules,['material'],[],'material');
    expect(owner[0]).toMatchObject({key:'material',required:false});
    expect(publicFields[0]).toMatchObject({key:'material',required:true});
    expect(publicFields[0].name).not.toBe(owner[0].name);
    expect(questionFields(rules,[...keys].reverse()).map(f => f.name)).toEqual([...owner].reverse().map(f => f.name));
    expect(readQuestionForm(rules,owner,{[owner[1].name]:'confirm'})).toEqual({decision:'confirm'});
    expect(() => readQuestionForm(rules,questionFields(rules,keys),{[owner[1].name]:'confirm'})).toThrow(/参考资料/);
    expect(() => readQuestionForm(rules,publicFields,{[publicFields[0].name]:'底表',[owner[1].name]:'confirm'})).toThrow();
  });

  it.each([
    [{type:'string',minLength:2,maxLength:5}, '字'],
    [{type:'string',maxLength:2}, '太多字'],
    [{type:'number',minimum:0,maximum:10}, '-0.01'],
    [{type:'number',maximum:10}, '11'],
    [{type:'number'}, '0x10'],
    [{type:'number'}, '1e1000'],
    [{type:'boolean'}, '已默认'],
    [{type:'boolean'}, false],
    [{type:'string',enum:['confirm','reject']}, 'anything'],
    [{type:'string'}, {name:'错误格式'}],
    [{type:'array',items:{type:'number'},minItems:2}, '3'],
    [{type:'array',items:{type:'boolean'}}, '是\n不确定'],
    [{type:'array',items:{type:'string'},maxItems:1}, '甲\n乙'],
  ] as const)('拒绝超出约束或格式错误的提交 %#', (rule, value) => {
    const rules = schema({answer:rule as Schema['properties'][string]});
    const [field] = questionFields(rules,['answer']);
    expect(() => readQuestionForm(rules,[field],{[field.name]:value})).toThrow(/你的回答/);
  });

  it('自定义属性不泄露内部键，继承成员与原型保留键不能进入表单', () => {
    const own = JSON.parse('{"__proto__":{"type":"string"},"constructor":{"type":"string"},"opaque.internal-key":{"type":"string"},"目标读者":{"type":"string"}}');
    Object.setPrototypeOf(own,{fake:{type:'boolean'}});
    const rules = schema(own,['opaque.internal-key']);
    const keys = ['fake','__proto__','constructor','opaque.internal-key','目标读者'];
    const fields = questionFields(rules,keys);
    expect(fields.map(f => f.key)).toEqual(['opaque.internal-key','目标读者']);
    const card = renderCard({title:'需要你的确认',lines:[],forms:[{fields,button}]});
    expect(JSON.stringify(card)).not.toContain('opaque.internal-key');
    expect(JSON.stringify(card)).toContain('目标读者');
    expect(fields[0].label).toMatch(/[\u4e00-\u9fff]/);
    expect(() => readQuestionForm(rules,fields,Object.create({[fields[0].name]:'伪造'}))).toThrow();
  });

  it('长回答可以通过原卡回复，最少超过一千字的字段也能在卡内写完', () => {
    const rules = schema({answer:{type:'string',minLength:1500,maxLength:2500}});
    const fields = questionFields(rules,['answer']);
    const printed = renderCard({title:'项目背景',lines:[],forms:[{fields,button}]});
    const inputs = (printed.body.elements[0].elements as Record<string,unknown>[]).filter(e => e.tag === 'input');
    expect(inputs).toHaveLength(3);
    expect(inputs.map(e => e.max_length)).toEqual([1000,1000,500]);
    const data = {[String(inputs[0].name)]:'甲'.repeat(1000),[String(inputs[1].name)]:'乙'.repeat(500)};
    expect(readQuestionForm(rules,fields,data)).toEqual({answer:'甲'.repeat(1000)+'乙'.repeat(500)});
    expect(readQuestionForm(rules,fields,{[fields[0].name]:'丙'.repeat(2000)})).toEqual({answer:'丙'.repeat(2000)});
  });

  it('多字段表单可展开同一段长回答并随其他选择一起提交', () => {
    const rules = schema({answer:{type:'string',minLength:1,maxLength:2400},approved:{type:'boolean'}});
    const keys = Object.keys(rules.properties);
    const fields = questionFields(rules,keys);
    const card = renderCard({title:'处理方式',lines:[],forms:[{fields,button}]});
    const controls = card.body.elements[0].elements as Record<string,unknown>[];
    const panel = controls.find(e => e.tag === 'collapsible_panel');
    expect(panel).toMatchObject({expanded:false,elements:[{tag:'input',max_length:1000,required:false},{tag:'input',max_length:400,required:false}]});
    const [continued] = panel!.elements as Record<string,string>[];
    const answer = '说'.repeat(1000);
    expect(readQuestionForm(rules,fields,{[fields[0].name]:answer,[continued.name]:'明',[fields[1].name]:'false'}))
      .toEqual({answer:answer+'明',approved:false});
  });

  it('多字段表单的第一页仅容纳长文本时仍可提交该页的续写内容', () => {
    const choices = Array.from({length:50}, (_,i) => '业务方案' + i + '甲字'.repeat(100));
    const rules = schema({answer:{type:'string',maxLength:4000},decision:{type:'string',enum:choices}});
    const page = questionPage({id:'q',title:'核对业务方案',fields:[],ownerFields:['answer','decision'],responseSchema:rules},true);
    expect(page.keys).toEqual(['answer']);
    expect(page.more).toBe(true);
    const [field] = page.fields;
    if (field.kind !== 'text' || !field.continuations?.length) throw new Error('缺少续写输入框');
    const firstPart = '原'.repeat(1000);
    const values = {[field.name]:firstPart,[field.continuations[0].name]:'续写'};
    expect(readQuestionForm(rules,page.fields,values)).toEqual({answer:firstPart+'续写'});
    expect(() => readQuestionForm(rules,page.fields,{...values,qa_1:'v:0'})).toThrow(/表单内容已变化/);
  });

  it('大型必填表单分批呈现完整选项并保留全部可回答的项目', () => {
    const options = Array.from({length:50},(_,i) => '类别' + (i+1));
    const keys = Array.from({length:22},(_,i) => 'decision_' + i);
    const rules = schema(Object.fromEntries(keys.map(key => [key,{type:'string',enum:options}])));
    const supplied: string[] = [];
    for (let page = 0; page < keys.length && supplied.length < keys.length; page++) {
      const fields = questionFields(rules,keys,supplied);
      expect(fields.length).toBeGreaterThan(0);
      expect(fields.every(f => !supplied.includes(f.key))).toBe(true);
      const printed = renderCard({title:'本次待确认项目',lines:['请逐项选择。'],forms:[{fields,button}]});
      const encoded = JSON.stringify(printed);
      expect((encoded.match(/"tag":/g) ?? []).length).toBeLessThanOrEqual(200);
      expect(Buffer.byteLength(JSON.stringify({content:encoded}))).toBeLessThan(30000);
      const values = Object.fromEntries(fields.map(f => {
        if (f.kind !== 'select') throw new Error('缺少固定选项');
        expect(f.choices.map(choice => choice.label)).toEqual(options);
        return [f.name,f.choices[49].value];
      }));
      const answers = readQuestionForm(rules,fields,values);
      expect(Object.values(answers)).toEqual(fields.map(() => '类别50'));
      supplied.push(...Object.keys(answers));
    }
    expect(new Set(supplied)).toEqual(new Set(keys));
  });

  it('省略整页可选项后仍可填写最后一页，两份表单与长提示可同时发送', () => {
    const options = Array.from({length:36},(_,i) => '相同的业务背景'.repeat(40) + '方案' + (i+1) + '：' + '相同的办理说明'.repeat(30));
    const keys = ['方案一','方案二','方案三','方案四','方案五','方案六'];
    const rules = schema(Object.fromEntries(keys.map(key => [key,{type:'string',enum:options}])),[]);
    const first = questionFields(rules,keys);
    const second = questionFields(rules,keys,[],'material');
    const card = renderCard({title:'请确认本轮事项',lines:['请'.repeat(4000),'本轮文件：' + '文'.repeat(180)],
      forms:[{fields:first,button},{fields:second,button:{label:'提交资料',ref:'other'}}]});
    expect(Buffer.byteLength(JSON.stringify({content:JSON.stringify(card)}))).toBeLessThan(30000);
    expect((JSON.stringify(card).match(/"tag":/g) ?? []).length).toBeLessThanOrEqual(200);
    const seen: string[] = [];
    let lastAnswer: Record<string,unknown> = {};
    for (let page = 0; page < keys.length && seen.length < keys.length; page++) {
      const fields = questionFields(rules,keys.filter(key => !seen.includes(key)),seen);
      expect(fields.length).toBeGreaterThan(0);
      const last = fields.find(f => f.key === '方案六');
      const values: Record<string,string> = {};
      if (last?.kind === 'select') {
        const target = last.choices.find(option => option.label.includes('方案35'));
        expect(target).toBeDefined();
        values[last.name] = target!.value;
      }
      lastAnswer = readQuestionForm(rules,fields,values);
      seen.push(...fields.map(f => f.key)); // Any omitted optional keys are explicitly skipped by this submit.
    }
    expect(seen).toEqual(keys);
    expect(lastAnswer).toEqual({'方案六':options[34]});
  });

  it('枚举控件只提供类型和取值均符合约束的选项', () => {
    const rules = schema({amount:{type:'number',enum:['0',-5,0,2,40],minimum:0,maximum:10}});
    const [field] = questionFields(rules,['amount']);
    expect(field).toMatchObject({kind:'select',choices:[{value:'0',label:'0'},{value:'2',label:'2'}]});
  });
});
