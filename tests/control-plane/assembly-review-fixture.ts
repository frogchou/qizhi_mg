import type { CodexRunInput, CodexRunner } from '../../packages/codex-runtime/src/index.js';

/** Keep the independent reviewer distinct from scripted author replies in service integration tests. */
export function withFixtureReviewer(author:CodexRunner['run']) {
  const historyInputs:CodexRunInput[]=[];
  const run:CodexRunner['run']=async input=>{
    if(input.prompt.startsWith('装配历史诊断')) {
      historyInputs.push(input);
      return {lastMessage:JSON.stringify({reuseSource:true,guidance:'沿用业务字段契约，按每次实际输入执行计算。'})};
    }
    if(input.prompt.startsWith('装配通用性审查')) {
      return {lastMessage:JSON.stringify({verdict:'pass',sourceQuote:'export function run',reason:'在此服务集成用例中验证样例与执行图的绑定，源码使用相同的运行入口处理调用。',
        counterexample:'换成下一份测试业务数据，应交给相同程序处理并由固定测试核对其结果。',repair:'',fixtureAdditions:[],
        trialConcerns:[{sourceQuote:'export function run',reason:'需从工单确认交付。',verification:'用另一份输入查看工单。'}]})};
    }
    return author(input);
  };
  return {run,historyInputs};
}
