import { Type, type TSchema } from '@sinclair/typebox';
import { ValueErrorType, type ValueError } from '@sinclair/typebox/errors';
import { Value } from '@sinclair/typebox/value';
import { toTypeBoxSchema } from '../../../apps/control-plane/src/planning/capability-schema.js';
import { object, type Example, type GeneratedAgency } from './types.js';

const typeNames:Record<string,string> = {
  string:'字符串（string）',integer:'整数（integer）',number:'数值（number）',boolean:'布尔值（boolean）',
  array:'数组（array）',object:'对象（object）',
};
const keywords:Record<string,string[]> = {
  string:['minLength','maxLength','enum'],integer:['minimum','maximum','enum'],number:['minimum','maximum','enum'],boolean:['enum'],
  array:['items','minItems','maxItems'],object:['properties','required','additionalProperties'],
};
function jsonValue(text:string,label:string):unknown {
  try { return JSON.parse(text); } catch { throw new Error(label+' 需要有效的 JSON。'); }
}
function escaped(key:string) { return key.replaceAll('~','~0').replaceAll('/','~1'); }
export function checksPublicDelivery(path:string):boolean {
  return /^\/delivery\/items\/\d+\/(?:body|path|summary|receipt)$/.test(path);
}
export function pointerParts(path:string) {
  if (!path.startsWith('/') || /~(?![01])/.test(path) || path.length>300) throw new Error('自动断言路径必须是 JSON Pointer。');
  return path.slice(1).split('/').map(s=>s.replaceAll('~1','/').replaceAll('~0','~'));
}
function validName(name:string) { return name!=='prototype' && !Object.hasOwn(Object.prototype,name); }

/** Only accept declarations that discovery and execution both enforce in full. */
function checkDeclaration(schema:unknown,path:string,depth=0):asserts schema is Record<string,unknown> {
  if (depth>24) throw new Error(path+' 的 Schema 嵌套超过 24 层。');
  if (!object(schema) || typeof schema.type!=='string' || !Object.hasOwn(keywords,schema.type))
    throw new Error(path+' 需要明确的 Schema 类型，可用 '+Object.keys(keywords).join('、')+'。');
  const type=schema.type;
  for (const key of Object.keys(schema)) {
    if (key!=='type' && key!=='description' && !keywords[type].includes(key))
      throw new Error(path+'/'+escaped(key)+' 不是 '+type+' 支持的 Schema 关键字。');
  }
  if (schema.description!==undefined && typeof schema.description!=='string') throw new Error(path+'/description 需要字符串。');
  const numeric=type==='number' || type==='integer';
  const bounds=numeric?['minimum','maximum']:type==='array'?['minItems','maxItems']:type==='string'?['minLength','maxLength']:[];
  if (bounds.length) {
    for (const key of bounds) {
      const n=schema[key];
      if (n!==undefined && (typeof n!=='number' || !Number.isFinite(n) || !numeric && (!Number.isSafeInteger(n) || n<0)))
        throw new Error(path+'/'+key+' 需要'+(numeric?'有限数值':'非负整数')+'。');
    }
    const [low,high]=bounds.map(k=>schema[k]);
    if (typeof low==='number' && typeof high==='number' && low>high) throw new Error(path+'/'+bounds[0]+' 超过 '+bounds[1]+'。');
  }
  if (schema.enum!==undefined) {
    const {enum:choices,...scalar}=schema;
    if (!Array.isArray(choices) || choices.length===0 || new Set(choices).size!==choices.length)
      throw new Error(path+'/enum 需要非空且互不重复的标量选项。');
    const allowed=toTypeBoxSchema(scalar);
    if (!choices.every(choice=>Value.Check(allowed,choice)))
      throw new Error(path+'/enum 每个选项都必须符合声明的类型与范围。');
  }
  if (type==='array') checkDeclaration(schema.items,path+'/items',depth+1);
  if (type==='object') {
    const properties=schema.properties===undefined ? {} : schema.properties;
    const required=schema.required===undefined ? [] : schema.required;
    if (!object(properties)) throw new Error(path+'/properties 需要字段定义对象。');
    if (!Array.isArray(required) || new Set(required).size!==required.length) throw new Error(path+'/required 需要互不重复的字段名数组。');
    for (const name of required) {
      if (typeof name!=='string' || !Object.hasOwn(properties,name)) throw new Error(path+'/required 包含未声明的字段 '+JSON.stringify(name)+'。');
    }
    if (schema.additionalProperties!==undefined && typeof schema.additionalProperties!=='boolean')
      throw new Error(path+'/additionalProperties 需要布尔值。');
    for (const [name,nested] of Object.entries(properties)) {
      if (!validName(name)) throw new Error(path+'/properties/'+escaped(name)+' 是保留字段名。');
      checkDeclaration(nested,path+'/properties/'+escaped(name),depth+1);
    }
  }
}
function properties(fields:GeneratedAgency['inputFields'],group:string) {
  const seen=new Set<string>();
  return Object.fromEntries(fields.map(field=>{
    const path='/'+group+'/'+escaped(field.name);
    if (seen.has(field.name) || !validName(field.name)) throw new Error(path+' 字段名重复或被保留。');
    seen.add(field.name);
    if (group==='inputFields' && ['brief','referenceMaterials'].includes(field.name)) throw new Error(path+' 已由工单协议声明。');
    if ('schemaJson' in field) {
      const schema=jsonValue(field.schemaJson,path);
      checkDeclaration(schema,path);
      return [field.name,{...schema,description:field.description}];
    }
    return [field.name, field.type==='strings' ? {type:'array',items:{type:'string'},description:field.description}
      : {type:field.type,description:field.description,...(field.type==='object'?{additionalProperties:true}:{})}];
  }));
}
function observed(value:unknown):string {
  if (value===undefined) return '字段缺失';
  if (value===null) return '空值（null）';
  if (Array.isArray(value)) return '数组（array），共 '+value.length+' 项';
  if (typeof value==='number' || typeof value==='boolean') return typeNames[typeof value]+' '+String(value);
  if (typeof value==='string') return '字符串（string），长度 '+value.length;
  return typeNames[typeof value]??typeof value;
}
function expected(error:ValueError):string {
  const {type,schema}=error;
  switch (type) {
    case ValueErrorType.ArrayMinItems: return '数组至少有 '+schema.minItems+' 项';
    case ValueErrorType.ArrayMaxItems: return '数组至多有 '+schema.maxItems+' 项';
    case ValueErrorType.StringMinLength: return '字符串长度至少为 '+schema.minLength;
    case ValueErrorType.StringMaxLength: return '字符串长度至多为 '+schema.maxLength;
    case ValueErrorType.IntegerMinimum: case ValueErrorType.NumberMinimum: return '数值大于或等于 '+schema.minimum;
    case ValueErrorType.IntegerMaximum: case ValueErrorType.NumberMaximum: return '数值小于或等于 '+schema.maximum;
    case ValueErrorType.ObjectAdditionalProperties: return '仅包含已声明的字段';
    case ValueErrorType.ObjectRequiredProperty: return '必填的'+(typeNames[schema.type]??'字段');
    case ValueErrorType.Array: case ValueErrorType.Object: case ValueErrorType.Integer: case ValueErrorType.Number:
    case ValueErrorType.Boolean: case ValueErrorType.String: return typeNames[schema.type];
    default: return error.message;
  }
}
export function checkContract(schema:TSchema,data:unknown,label:string,prefix='') {
  if (Value.Check(schema,data)) return;
  const error=Value.Errors(schema,data).First();
  const path=prefix+(error?.path??'') || '/';
  throw new Error(label+' '+path+' 预期'+(error?expected(error):'符合字段定义的数据')+'，实际为'+observed(error?error.value:data)+'。');
}
function checkExpectation(schema:TSchema,parts:string[],check:Example['expect'][number],wanted:unknown,label:string) {
  if (parts[0]!=='output') return; // Other action fields are checked against the actual SDK decision.
  let target=schema;
  const where=label+' '+check.path;
  const names=parts.length>1?[parts[1]]:object(wanted)?Object.keys(wanted):[];
  for (const name of names) {
    if (!Object.hasOwn(schema.properties,name)) throw new Error(where+' 涉及的字段 '+name+' 需要在 resultFields 中声明。');
  }
  for (const key of parts.slice(1)) {
    if (target.type==='array') {
      // Existing fixed cases can assert the length exposed by the action's JSON array.
      if (key==='length') {
        target=Type.Integer({minimum:target.minItems??0,maximum:target.maxItems??2**32-1});
        continue;
      }
      const index=Number(key);
      if (!/^(0|[1-9][0-9]*)$/.test(key) || index>=2**32-1 || target.maxItems!==undefined && index>=target.maxItems)
        throw new Error(where+' 需要范围内的非负整数数组下标。');
      target=target.items;
    } else if (target.type==='object') {
      if (!Object.hasOwn(target.properties,key)) {
        if (target.additionalProperties===false) throw new Error(where+' 引用了对象中未声明的字段 '+key+'。');
        return; // Open properties have no narrower static contract. The runtime still executes this assertion.
      }
      target=target.properties[key];
    } else throw new Error(where+' 不能读取'+typeNames[target.type]+'的子字段。');
  }
  if (check.operator==='equals') return checkContract(target,wanted,label,check.path);
  if (target.type==='array' && target.maxItems!==0) return checkContract(target.items,wanted,where+' 的 contains 元素');
  // TypeBox represents an enum with multiple values as a union and a single value as a literal.
  const alternatives:TSchema[]|undefined=target.anyOf??(Object.hasOwn(target,'const')?[target]:undefined);
  if (alternatives) {
    if (typeof wanted==='string' && wanted.length && alternatives.some(item=>typeof item.const==='string' && item.const.includes(wanted))) return;
    throw new Error(where+' 的 contains 与允许的枚举值不相容。');
  }
  if (target.type==='string' && typeof wanted==='string' && wanted.length>0 && (target.maxLength===undefined || wanted.length<=target.maxLength)) return;
  throw new Error(where+' 的 contains 预期可包含给定值的数组或非空子串，字段为'+typeNames[target.type]+'，断言值为'+observed(wanted)+'。');
}

/** Keep the published scalar and collection ranges for fields still exercised by mandatory compatibility checks.
 * New fields and different shapes keep the author's declarations and go through ordinary validation. */
export function preserveCheckedRanges(generated:GeneratedAgency,protectedCases:Example[],previousJson?:string) {
  if (!previousJson || !protectedCases.length) return;
  const previous=jsonValue(previousJson,'前版输出定义');
  if (!object(previous) || !object(previous.properties)) return;
  const assertions=protectedCases.filter(c=>c.required).flatMap(c=>c.expect.filter(a=>!a.advisory&&a.path.startsWith('/output/')));
  function merge(now:Record<string,unknown>,old:Record<string,unknown>) {
    if (now.type!==old.type) return;
    for (const [minimum,maximum] of [['minLength','maxLength'],['minItems','maxItems'],['minimum','maximum']]) {
      for(const key of [minimum,maximum]) {
        const next=now[key],prior=old[key];
        if(typeof next!=='number') continue;
        if(prior===undefined) delete now[key];
        else if(typeof prior==='number' && (key===minimum?next>prior:next<prior)) now[key]=prior;
      }
    }
    if (object(now.items) && object(old.items)) merge(now.items,old.items);
    if (object(now.properties) && object(old.properties)) for(const [key,child] of Object.entries(now.properties)) {
      const prior=old.properties[key];
      if(object(child)&&object(prior)) merge(child,prior);
    }
  }
  for(const field of generated.resultFields) {
    const old=previous.properties[field.name];
    if(!object(old)||!('schemaJson' in field)) continue;
    const checks=assertions.filter(a=>pointerParts(a.path)[1]===field.name);
    if(!checks.length) continue;
    const current=jsonValue(field.schemaJson,field.name);
    // Reject intrinsically invalid proposals before comparing the two contracts.
    checkDeclaration(current,'/resultFields/'+escaped(field.name));
    const admitsProtectedValues=()=>{
      const schema=Type.Object({[field.name]:toTypeBoxSchema(current)});
      try {
        for(const a of checks) checkExpectation(schema,pointerParts(a.path),a,jsonValue(a.valueJson,'前版断言'),'前版断言');
        return true;
      } catch {return false;}
    };
    if(admitsProtectedValues()) continue;
    merge(current,old);
    if(admitsProtectedValues()) field.schemaJson=JSON.stringify(current);
  }
}

/** Check the exact schemas and examples that will be sealed, including inherited expectations. */
export function candidateContracts(generated:GeneratedAgency) {
  const inputSchema={type:'object',properties:{...properties(generated.inputFields,'inputFields'),
    brief:{type:'string',minLength:1,description:'本次用户委托和交付目标'},
    referenceMaterials:{type:'array',items:{type:'string'},description:'通过工单文件绑定传给本节点的资料'}},
    required:['brief'],additionalProperties:false};
  const resultSchema={type:'object',properties:properties(generated.resultFields,'resultFields'),additionalProperties:true};
  const input=toTypeBoxSchema(inputSchema), result=toTypeBoxSchema(resultSchema);
  for (const test of generated.cases) {
    const label='固定用例「'+test.name+'」';
    const data=jsonValue(test.inputJson,label+'输入');
    checkContract(input,data,label+'输入');
    if (!(data as {brief:string}).brief.trim()) throw new Error(label+' 输入 /brief 需要非空白的用户委托。');
    for (const check of test.expect) {
      const wanted=jsonValue(check.valueJson,label+' '+check.path);
      if(check.advisory)continue;
      checkExpectation(result,pointerParts(check.path),check,wanted,label+'断言');
    }
  }
  return {inputSchema,resultSchema};
}
