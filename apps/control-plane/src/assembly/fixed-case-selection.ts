import { BadRequestException, ConflictException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import type { FixedCaseSelection } from '../../../../packages/assembled-agent/src/fixed-case-policy.js';
import { packageExpectations, type Example } from '../../../../packages/assembled-agent/src/types.js';
import { record, required, type DraftConfig } from './rules.js';
import { candidateSource } from './upgrade.js';

export function fixedCaseSelection(raw:unknown):FixedCaseSelection|undefined {
  if(raw===undefined)return;
  const value=record(raw);
  if(!Array.isArray(value.keepNames)||value.keepNames.length>32)
    throw new BadRequestException('请提供本轮保留的固定用例名称列表。');
  const keepNames=value.keepNames.map(name=>required(name,'用例名称',180));
  if(new Set(keepNames).size!==keepNames.length)throw new BadRequestException('固定用例不能重复选择。');
  return {candidateId:required(value.candidateId,'来源候选',100),packageDigest:required(value.packageDigest,'来源摘要',100),keepNames};
}

export function promotionRequest(raw:unknown) {
  if(raw===undefined)return;
  const value=record(raw);
  return {name:required(value.name,'固定用例场景名称',180),expectation:required(value.expectation,'场景对应的用户期望')};
}

export async function fixedCaseBaseline(m:EntityManager,source:{candidateId:string|null;packageDigest:string|null}) {
  if(!source.candidateId||!source.packageDigest)return null;
  const files=await candidateSource(m,source.candidateId,source.packageDigest);
  const config:DraftConfig=JSON.parse(files.find(f=>f.path==='assembly.json')!.content);
  const cases:Example[]=JSON.parse(files.find(f=>f.path==='tests/cases.json')!.content);
  return {candidateId:source.candidateId,packageDigest:source.packageDigest,version:config.version,
    cases:cases.map(({name,required,expectations,origin})=>({name,required,expectations,origin}))};
}

export async function checkFixedCasePolicy(m:EntityManager,source:{candidateId:string|null;packageDigest:string|null},config:DraftConfig,
  selection?:FixedCaseSelection,promotion?:ReturnType<typeof promotionRequest>) {
  if(!selection&&!promotion)return;
  if(selection&&(selection.candidateId!==source.candidateId||selection.packageDigest!==source.packageDigest))
    throw new ConflictException('工作区采用的封包已变化，请刷新并重新选择固定用例。');
  const baseline=await fixedCaseBaseline(m,source);
  const requiredCases=baseline?.cases.filter(test=>test.required)??[];
  if(selection?.keepNames.some(name=>!requiredCases.some(test=>test.name===name)))
    throw new BadRequestException('所选固定用例不存在于当前来源包。');
  if(promotion&&!packageExpectations(config).includes(promotion.expectation))
    throw new BadRequestException('请选择本版本已有的用户期望。');
  if(promotion&&requiredCases.some(test=>test.name===promotion.name))
    throw new BadRequestException('本版本已有同名固定用例，请使用独立的场景名称。');
}
