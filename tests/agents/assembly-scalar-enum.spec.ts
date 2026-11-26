import { describe, expect, it } from 'vitest';
import { candidateContracts, checkContract, preserveCheckedRanges } from '../../packages/assembled-agent/src/business-contracts.js';
import type { Example, GeneratedAgency } from '../../packages/assembled-agent/src/types.js';
import { toTypeBoxSchema } from '../../apps/control-plane/src/planning/capability-schema.js';

const example = (value:string,operator: 'equals'|'contains'):Example=>({
  name:'状态检查',inputJson:'{"brief":"确认进度"}',required:true,files:[],replies:[],
  expect:[{path:'/output/status',operator,valueJson:JSON.stringify(value)}],
});
function contracts(schema:unknown,cases:Example[]=[]) {
  return candidateContracts({source:'',inputFields:[],resultFields:[{name:'status',description:'当前处理状态',schemaJson:JSON.stringify(schema)}],cases});
}
describe('sealed scalar enumerations',()=>{
  it('uses the same reviewed status choices for static tests and runtime output',()=>{
    const declaration={type:'string',minLength:3,enum:['ready','in_progress']};
    const {resultSchema}=contracts(declaration,[example('progress','contains'),example('ready','equals')]);
    expect(resultSchema.properties.status).toMatchObject(declaration);
    const runtime=toTypeBoxSchema(resultSchema);
    expect(()=>checkContract(runtime,{status:'ready'},'输出')).not.toThrow();
    expect(()=>checkContract(runtime,{status:'other'},'输出')).toThrow('/status');
    expect(()=>contracts(declaration,[example('missing','contains')])).toThrow('/output/status');
    expect(()=>contracts(declaration,[example('other','equals')])).toThrow('/output/status');
    expect(()=>contracts({type:'string',enum:['ready']},[example('ad','contains')])).not.toThrow();
  });
  it.each([
    {type:'string',enum:[]},{type:'string',enum:['a','a']},{type:'string',minLength:2,enum:['a','OK']},
    {type:'integer',enum:[1,2.5]},{type:'number',maximum:2,enum:[1,3]},{type:'boolean',enum:['true']},
    {type:'object',enum:[{}]},
  ])('rejects inconsistent choices before sealing',schema=>{
    expect(()=>contracts(schema)).toThrow('/resultFields/status/enum');
  });
});
it('restores an older declared bound only when the proposed range excludes a protected result',()=>{
  const field=(min:number)=>({name:'status',description:'状态',schemaJson:JSON.stringify({type:'string',minLength:min})});
  const previous=JSON.stringify({properties:{status:{type:'string',minLength:2}}});
  const make=(min:number):GeneratedAgency=>({source:'',cases:[],inputFields:[],resultFields:[field(min)]});
  for(const [min,expected] of [[6,2],[4,4]]) {
    const program=make(min);
    preserveCheckedRanges(program,[example('ready','equals')],previous);
    expect(JSON.parse((program.resultFields[0] as ReturnType<typeof field>).schemaJson).minLength).toBe(expected);
    expect(()=>candidateContracts({...program,cases:[example('ready','equals')]})).not.toThrow();
  }
});
