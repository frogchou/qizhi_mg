import { describe,expect,it,vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assessDelivery, deliveryMaterial, type Criterion } from '../../apps/control-plane/src/tasks/delivery-acceptance';
import type { CodexRunner } from '../../packages/codex-runtime/src';
import { reviewDecision } from '../../apps/control-plane/src/autonomy/review';

const criteria:Criterion[]=[{id:'R1',requirement:'纽约实测气温',basis:'气温',priority:'required'}];
const nodes=[{nodeKey:'research',capability:'research.web',output:{output:{coverage:'complete',summary:'中央公园小雨'},evidence:[{source:'https://weather.gov/',excerpt:'light rain'}]}}];
describe('原始需求验收',()=>{
  it('accepts a concrete worklog result with a warning but never substitutes a session, a failed node or a missing file',async()=>{
    const goal='修改日期和工作内容后提交工作日志';
    const reason='智能体报告提交成功并给出记录号，未独立核实接口回执。';
    const check=async(status:string,ids:string[],kind:'none'|'file'='none',failed=false,allowWarning=true)=>{
      const runner:CodexRunner={run:async input=>{
        const schema=JSON.parse(await readFile(input.outputSchemaPath!,'utf8'));
        expect(schema.properties.items.items.properties.status.enum).toContain('met_with_warning');
        expect(input.prompt).toContain(allowWarning?'原始回执':'装配试跑禁用');
        return {lastMessage:JSON.stringify({items:[{id:'R1',status,reason,evidenceIds:ids}]})};
      }};
      const output={status:failed?'failed':'succeeded',delivery:{version:1,items:[
        {kind:'text',format:'markdown',body:'2026-12-15 完成接口联调，工作日志已提交。success，记录 ID 123。'}]}};
      const result=await assessDelivery(runner,'/unused',goal,'2026-12-15T09:03:04Z',
        [{nodeKey:'submit',capability:'software.development',output}],
        [{id:'R1',basis:goal,requirement:goal,priority:'required',artifactKind:kind}],undefined,undefined,
        [{node:'submit',source:'codex-session:test',text:'已完成会话'}],[],{file:false,image:false,nativeImage:false},false,true,allowWarning);
      return {decision:reviewDecision(result.criteria,result.assessment,true),assessment:result.assessment};
    };
    expect(await check('met_with_warning',['E1','E2'])).toMatchObject({decision:'accept',assessment:{review:false,warning:reason}});
    for(const ids of [[],['E1'],['E2','E999']]) expect((await check('met_with_warning',ids)).decision).toBe('uncertain');
    expect((await check('met_with_warning',['E2'],'file')).decision).toBe('missing');
    expect((await check('met_with_warning',['E2'],'none',false,false)).decision).toBe('uncertain');
    expect((await check('met_with_warning',['E1'],'none',true)).decision).not.toBe('accept');
    expect((await check('uncertain',['E2'])).decision).toBe('uncertain');
    expect((await check('missing',['E2'])).decision).toBe('missing');
    expect((await check('met',['E2'])).assessment).not.toHaveProperty('warning');
  });
  it('accepts native text without images and requires real output when the original request calls for a file or a native picture',async()=>{
    const done={run:async()=>({lastMessage:JSON.stringify({items:[{id:'R1',status:'met',reason:'已有交付',evidenceIds:['E1']}]})})};
    const evidence=[{node:'candidate',source:'codex-session:turn',text:'原生会话已执行，返回文字'}];
    const files={file:true,image:true,nativeImage:false};
    for(const [artifactKind,actual,expected] of [
      ['none',{file:false,image:false,nativeImage:false},'met'],['file',{file:false,image:false,nativeImage:false},'missing'],
      ['image',files,'met'],['native_image',files,'missing'],['native_image',{...files,nativeImage:true},'met'],
    ] as const) {
      const check=await assessDelivery(done,'/unused','处理这项任务','2026-11-27T00:00:00Z',[],[{...criteria[0],artifactKind}],undefined,undefined,evidence,[],actual);
      expect(check.assessment.items[0].status).toBe(expected);
    }
  });
  it('supplies exact archived image bytes only to the visual review, links the receipt, and removes the temporary copy',async()=>{
    const root=await mkdtemp(join(tmpdir(),'mg-image-review-'));
    const image=Buffer.from('example archive bytes');
    let attachment='';
    const runner:CodexRunner={run:async input=>{
      if(input.outputSchemaPath?.includes('criteria')) {
        expect(input.imagePaths).toBeUndefined();
        return {lastMessage:JSON.stringify({items:[{requirement:'交付壁纸',basis:'壁纸',priority:'required'}]})};
      }
      expect(input.prompt).toContain('codex-image:test-item');
      attachment=input.imagePaths![0];expect(await readFile(attachment)).toEqual(image);
      return {lastMessage:JSON.stringify({items:[{id:'R1',status:'uncertain',reason:'需人工看图',evidenceIds:['E1']}]})};
    }};
    try {
      const result=await assessDelivery(runner,root,'请交付壁纸','2026-11-27T00:00:00Z',[],[],undefined,undefined,
        [{node:'candidate',source:'codex-image:test-item',text:'已归档图片'}],[{source:'codex-image:test-item',bytes:image}]);
      expect(result.assessment.review).toBe(true);
      expect(attachment).toBeTruthy();
      await expect(readFile(attachment)).rejects.toMatchObject({code:'ENOENT'});
    } finally {await rm(root,{recursive:true,force:true});}
  });
  it('makes recorded child calls citable for process requirements without treating them as document deliveries',()=>{
    const calls=[1,2].map(i=>({node:'writer',source:'control-plane:capability-call:lookup-'+i,text:'第 '+i+' 次检索，已交回。'}));
    const material=deliveryMaterial(nodes,calls);
    expect(material.evidence.slice(0,2)).toEqual(calls.map((call,i)=>({...call,id:'E'+(i+1)})));
    expect(material.evidence[2].source).toBe('https://weather.gov/');
    expect(material.deliveries).toHaveLength(1);
  });
  it('assesses the complete document explanation instead of a short completion summary', () => {
    const answer = '第一份说明智能工厂的使用方式。'.repeat(400) + '第二份说明任务中台的实现机制。';
    const content = deliveryMaterial([{ nodeKey:'analysis', capability:'document.analyze', output:{status:'succeeded', output:{summary:'两份文件已处理',answer}} }]);
    expect(content.deliveries[0].answer).toBe(answer);
  });
  it('reports acceptance runtime progress and preserves operator cancellation', async () => {
    const controller = new AbortController();
    const progress = vi.fn(async () => { controller.abort(); });
    const runner: CodexRunner = {
      async run(input) {
        await input.onStatus?.({ state:'running', elapsedMs:10_000, outputReceived:false });
        input.signal?.throwIfAborted();
        throw new Error('The operator signal did not reach the evaluator.');
      },
    };
    await expect(assessDelivery(runner,'/unused','纽约气温','2026-11-13T01:30:00Z',nodes,criteria,controller.signal,progress))
      .rejects.toMatchObject({name:'AbortError'});
    expect(progress).toHaveBeenCalledWith('assessment',{state:'running',elapsedMs:10_000,outputReceived:false});
  });
  it.each([
    ['missing',[],true],['met',['invented'],true],['met',[],true],['met',['E1'],false],
  ] as const)('checks the status %s against actual evidence %j',async(status,evidenceIds,review)=>{
    const run=vi.fn(async()=>({lastMessage:JSON.stringify({items:[{id:'R1',status,reason:'检查结果',evidenceIds}]})}));
    const result=await assessDelivery({run},'/unused','纽约气温','2026-11-13T01:30:00Z',nodes,criteria);
    expect(run).toHaveBeenCalledTimes(1);
    expect(result.assessment.review).toBe(review);
  });
  it('fails closed when a proposed criterion invents wording not present in the original goal',async()=>{
    const result=await assessDelivery({run:async()=>({lastMessage:JSON.stringify({items:[{requirement:'必须给出全天最低温',basis:'最低温',priority:'required'}]})})},'/unused','纽约天气','2026-11-13T01:30:00Z',nodes,[]);
    expect(result.assessment.review).toBe(true);
    expect(result.assessment).toHaveProperty('error');
  });
});
