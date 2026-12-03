import type { Example, GeneratedAgency } from './types.js';

export type FixedCaseSelection={candidateId:string;packageDigest:string;keepNames:string[]};
export type PromotedFixedCase={name:string;expectation:string;runId:string};
export type FixedCaseBase={candidateId?:string;version?:string};

/** Descriptions, schema examples and enum values may contain the contents of a selected trial. */
export function fixtureFields(fields:GeneratedAgency['inputFields']) {
  return fields.map(field=>{
    const type='type' in field?field.type:JSON.parse(field.schemaJson)?.type;
    return {name:field.name,type:['string','integer','number','boolean','object','array','strings'].includes(type)?type:'object'};
  });
}

export function inheritedFixedCases(cases:Example[],expectations:string[],source:FixedCaseBase,keepNames?:string[]) {
  const eligible=cases.filter(test=>test.required && test.expectations?.length && test.expectations.every(text=>expectations.includes(text)));
  if(keepNames?.some(name=>!cases.some(test=>test.required&&test.name===name)))
    throw new Error('所选固定用例与来源版本不符，请刷新用例清单。');
  return eligible.filter(test=>!keepNames||keepNames.includes(test.name)).map(test=>({...test,
    origin:{kind:'inherited' as const,...source,...(test.origin?.runId?{runId:test.origin.runId}:{})}}));
}

/** The control plane owns the compiled suite. Implementation repair cannot add cases or assertions to an existing commitment. */
export function versionFixedCases(retained:Example[],proposals:Example[],newExpectations:string[],version:string,promotion?:PromotedFixedCase) {
  const result=[...retained],names=new Set(retained.map(test=>test.name));
  let promoted=false;
  for(const test of proposals){
    if(promotion && test.name===promotion.name){
      if(names.has(test.name)||!test.required||test.expectations?.length!==1||test.expectations[0]!==promotion.expectation)
        throw new Error('试跑回归须使用本次指定的名称和期望，并核验可重复的实际结果。');
      result.push({...test,origin:{kind:'trial',version,runId:promotion.runId}});
      names.add(test.name);promoted=true;
      continue;
    }
    if(!newExpectations.length)continue;
    const expectations=test.expectations?.length?test.expectations:newExpectations.length===1?newExpectations:[];
    if(!expectations.length||expectations.some(text=>!newExpectations.includes(text)))
      throw new Error('固定用例「'+test.name+'」需要对应本次版本期望的原文。');
    if(names.has(test.name))throw new Error('新用例与已有用例重名，请使用独立名称。');
    names.add(test.name);
    result.push({...test,expectations,origin:{kind:'version',version}});
  }
  if(promotion&&!promoted)throw new Error('缺少用户指定的试跑回归用例「'+promotion.name+'」。');
  if(result.length>32)throw new Error('每个版本最多封存 32 个固定用例。');
  return result;
}
