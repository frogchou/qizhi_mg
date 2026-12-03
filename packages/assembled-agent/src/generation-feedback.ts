import { hash } from './files.js';
import { object, type AssertionReport, type Example, type PlatformLimit } from './types.js';

const labels:Record<string,string>={'/output/status':'处理状态','/output/answer':'给用户的答复','/output/message':'原因说明',
  '/kind':'下一步操作','/question':'向用户提出的问题'};
const states:Record<string,string>={resource_unavailable:'缺少所需资源',unverified:'尚未核实',delivered:'已交付',finish:'给出结果',user:'向用户提问',fail:'报告失败'};

function display(value:unknown,path:string) {
  if(value===undefined)return '缺少这个字段';
  if(typeof value==='string'&&(path==='/output/status'||path==='/kind')&&Object.hasOwn(states,value))return states[value];
  const text=typeof value==='string'?value:JSON.stringify(value);
  return '“'+(text.length>145?text.slice(0,144)+'…':text)+'”';
}
export function mismatch(path:string,operator:string,wanted:unknown,actual:unknown) {
  const field=labels[path]??'字段 '+path;
  return field+(operator==='contains'?'应包含':'应为')+display(wanted,path)+'，实际为'+display(actual,path)+'。';
}
export function failedTests(errors:AssertionReport[]) {
  return '有 '+errors.length+' 项必需测试未通过。\n'+errors.map((r,i)=>(i+1)+'. '+r.name+'：'+r.message).join('\n');
}

/** These examples have already survived independent review and were actually executed. */
export type OfflineCheck={cases:Example[];signature:string;failedCount:number;limits:PlatformLimit[]};
function requiresRender(test:Example,width:number,height:number) {
  const dimensions=new Map<string,{width?:number;height?:number}>();
  for(const check of test.expect){
    const value:unknown=JSON.parse(check.valueJson);
    if(check.operator==='artifact'&&object(value)&&value.format==='png'&&value.width===width&&value.height===height)return true;
    const match=/^(\/runtimeArtifacts\/\d+\/render)(?:\/(width|height))?$/.exec(check.path);
    if(!match||check.operator!=='equals')continue;
    if(!match[2]&&object(value)&&value.width===width&&value.height===height)return true;
    const pair=dimensions.get(match[1])??{};
    if((match[2]==='width'||match[2]==='height')&&typeof value==='number')pair[match[2]]=value;
    dimensions.set(match[1],pair);
  }
  return [...dimensions.values()].some(d=>d.width===width&&d.height===height);
}
export function offlineCheck(errors:AssertionReport[],cases:Example[],baseline:Example[],source:string){
  const protectedNames=new Set(baseline.map(c=>c.name));
  const check:OfflineCheck={cases:[],signature:'',failedCount:errors.length,limits:[]};
  const measured=new Set<string>(),unavailable=new Map<string,PlatformLimit>(),limitedFixtures=new Map<string,Set<string>>();
  for(const report of errors){
    const test=cases.find(c=>c.name===report.name);
    const fixture=test?hash(JSON.stringify([JSON.parse(test.inputJson),test.files,test.replies])):report.name;
    const limit=report.platformLimit;
    if(limit){
      const key=JSON.stringify(limit);
      if(!limitedFixtures.has(key)){check.limits.push(limit);limitedFixtures.set(key,new Set());}
      limitedFixtures.get(key)!.add(fixture);
      const {width,height}=limit.details;
      if(test&&limit.limit==='render_dimensions'&&width!==undefined&&height!==undefined&&requiresRender(test,width,height))
        unavailable.set(test.name,limit);
      else measured.add(JSON.stringify([key,fixture]));
    }else{
      // An unchanged human-readable error may hide different actual values. For unstructured errors
      // compare the submitted implementation as well. Checks on a real action have a full-value digest.
      measured.add(JSON.stringify([fixture,report.observationSha256??[report.message,test?hash(source):null]]));
    }
  }
  for(const [key,fixtures] of limitedFixtures)measured.add(JSON.stringify([key,fixtures.size]));
  check.signature=hash(JSON.stringify([...measured].sort()));
  check.cases=cases.filter(c=>c.required&&!protectedNames.has(c.name)&&!unavailable.has(c.name));
  return {check,unavailable};
}

function excerpt(value:string,limit:number){
  return value.length<=limit?value:value.slice(0,Math.ceil(limit/2))+'\n[中段省略]\n'+value.slice(-Math.floor(limit/2));
}
export function repairFromOfflineCheck(body:string,source:string,errors:AssertionReport[],executed:Example[],baseline:Example[],retained:Example[]){
  const {sourcePatch,nativeInstructions,nativeInstructionEdits,inputFields,resultFields}=JSON.parse(body);
  const failedNames=new Set(errors.map(r=>r.name));
  const historical=new Set(baseline.map(c=>c.name)),examples=executed.filter(c=>failedNames.has(c.name)&&!historical.has(c.name));
  const share=Math.floor(80_000/Math.max(1,examples.length));
  return ['实际运行必需测试失败。根据实测修正业务实现及交接说明，保留原工单、断言和公开契约。不要将测试题材或固定答案写入程序。',
    ...errors.map(r=>r.name+'：'+excerpt(r.diagnostic??r.message,Math.floor(48_000/errors.length))),
    '上次实际运行的 src/business.ts 可见代码：\n'+source,
    '上次提交的交接说明及基线修改：'+excerpt(JSON.stringify({nativeInstructions,nativeInstructionEdits,sourcePatch}),44_000),
    '上次实际运行的失败用例：',...examples.map(test=>excerpt(JSON.stringify(test),share)),
    '上次输入与输出字段：'+excerpt(JSON.stringify({inputFields,resultFields}),44_000),
    '中台将重跑以下已执行的必需检查。保留原用例名和标准，可另加新覆盖：'+JSON.stringify(retained.map(c=>c.name))].join('\n');
}

/** Show older clients and previously recorded operations the same user-facing explanation. Keep their stored diagnostics intact. */
export function historicalGenerationMessage(text:string):string {
  if(text==='装配审查未能确认候选。回归迁移需定位旧模型协议或具体断言。')
    return '这次优化停在编写新代码之前。比较旧测试时，审查把应原样保留的检查列入了修改清单。原版本和测试结果仍可查看。正在编辑的版本可从原测试重新发起优化。';
  const prefix='原生交付固定测试未通过。';
  if(!text.startsWith(prefix))return text;
  const lines=text.slice(prefix.length).split('\n').filter(Boolean);
  const details=lines.map((line,i)=>{
    const m=/^(.+?)：(\/\S+) 验证失败。实际决策 .+?。预期 (equals|contains) (.+)，实际 (.+)。$/u.exec(line);
    if(m)try{
      return (i+1)+'. '+m[1]+'：'+mismatch(m[2],m[3],JSON.parse(m[4]),m[5]==='字段缺失'?undefined:JSON.parse(m[5]));
    }catch{/* Older messages may contain truncated values. */}
    return (i+1)+'. '+line;
  });
  return '代码已生成，但离线测试未通过，尚不能开始试用。可在组装页重新生成。\n'+details.join('\n');
}
