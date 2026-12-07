import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodexCliRunner } from '../../packages/codex-runtime/src/index.js';
import { digest, loadWritingCatalog, toolDigest } from '../../packages/codex-runtime/src/writing-resources.js';

let root:string;
beforeEach(async()=>{root=await mkdtemp(join(tmpdir(),'scoped-writing-'));});
afterEach(async()=>{vi.unstubAllEnvs(); await rm(root,{recursive:true,force:true});});
async function gateway(bindings: Array<{id:string;sha256:string}>, messages: Array<{method:string;params?:unknown}>) {
  const worker=spawn(process.execPath,[require.resolve('tsx/cli'),resolve('packages/codex-runtime/src/writing-mcp.ts'),JSON.stringify(bindings)],
    {stdio:['pipe','pipe','pipe'],windowsHide:true});
  let output='',errors='';
  worker.stdout.setEncoding('utf8').on('data',chunk=>{output+=chunk;});
  worker.stderr.setEncoding('utf8').on('data',chunk=>{errors+=chunk;});
  const finished=new Promise<number|null>((done,fail)=>{worker.once('error',fail);worker.once('close',done);});
  worker.stdin.on('error',()=>{});
  worker.stdin.end(messages.map((m,i)=>JSON.stringify({jsonrpc:'2.0',id:i+1,...m})).join('\n')+'\n');
  const code=await finished;
  return {code,errors,messages:output.trim().split('\n').filter(Boolean).map(line=>JSON.parse(line))};
}
describe('reviewed writing resources',()=>{
  it('injects only selected local skill contents and exposes one named MCP gateway on the actual Codex process arguments',async()=>{
    const cli=join(root,'fake-codex.cjs');
    await writeFile(cli,[
      "const fs=require('node:fs');const args=process.argv.slice(2);",
      "if(args[0]==='mcp'){console.log(JSON.stringify([{name:'global.crm',transport:{type:'stdio',env:{TOKEN:'global-secret'}}},{name:'global_web',transport:{type:'streamable_http',url:'https://example.invalid'}}]));}",
      "else{const prompt=fs.readFileSync(0,'utf8');fs.writeFileSync(args[args.indexOf('--output-last-message')+1],JSON.stringify({args,prompt,inherited:process.env.MG_TEST_SECRET||''}));}",
    ].join('\n'));
    await mkdir(join(root,'skills/editorial'),{recursive:true});
    await mkdir(join(root,'skills/hidden'),{recursive:true});
    await writeFile(join(root,'skills/editorial/SKILL.md'),'编审准则甲');
    await writeFile(join(root,'skills/hidden/SKILL.md'),'绝密准则乙');
    vi.stubEnv('MG_TEST_SECRET','private-environment');
    const runner=new CodexCliRunner({command:process.execPath,commandArgs:[cli]});
    const resources={packageRoot:root,skills:['editorial'],mcpTools:['writing.measure_text']};
    const result=JSON.parse((await runner.run({workspacePath:root,prompt:'撰写品牌介绍',resources})).lastMessage);
    expect(result.prompt).toContain('编审准则甲');
    expect(JSON.stringify(result)).not.toMatch(/绝密准则乙|private-environment|global-secret/);
    expect(result.args).toEqual(expect.arrayContaining(['--ignore-user-config','--ignore-rules','--ephemeral','read-only','shell_tool','features.plugins=false','skills.include_instructions=false']));
    expect(result.args).toContainEqual(expect.stringContaining('"global.crm"={enabled=false,command='));
    expect(result.args).toContainEqual(expect.stringContaining('"global_web"={enabled=false,url='));
    expect(result.args).toContainEqual(expect.stringMatching(/required=true,enabled_tools=\["t0_writing_measure_text"\]/));
    const noSelection=JSON.parse((await runner.run({workspacePath:root,prompt:'空配置',resources:{packageRoot:root}})).lastMessage);
    expect(noSelection.prompt).toBe('空配置');
    expect(noSelection.args.join(' ')).not.toContain('writing-mcp.ts');
    vi.stubEnv('MG_NODE_LOGIN_ENV_OVERRIDES', JSON.stringify({MG_TEST_SECRET:null,HOME:root,USERPROFILE:root}));
    await writeFile(join(root,'exec'),`const prompt=require('node:fs').readFileSync(0,'utf8');
const text=JSON.stringify({args:process.argv.slice(2),prompt,inherited:process.env.MG_TEST_SECRET||''});
console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text}}));
console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}}));`);
    const workerRun=JSON.parse((await runner.run({workspacePath:root,prompt:'使用账号设置',resources})).lastMessage);
    expect(workerRun.args).not.toContain('--ignore-user-config');
    expect(workerRun.args).not.toContain('--ignore-rules');
    expect(workerRun.inherited).toBe('');
    expect(workerRun.prompt).toContain('编审准则甲');
    expect(workerRun.args).toContain('danger-full-access');
    expect(workerRun.args).toContainEqual(expect.stringContaining('enabled_tools=["t0_writing_measure_text"]'));
    await expect(runner.run({workspacePath:root,prompt:'x',resources:{packageRoot:root,skills:['../../outside']}})).rejects.toThrow('标识');
    await expect(runner.run({workspacePath:root,prompt:'x',resources:{...resources,locks:{skills:{editorial:digest('其他版本')},mcpTools:{}}}})).rejects.toThrow('偏离');
  });
  it('runs the packaged word-count tool over MCP and rejects unselected tools and resource access',async()=>{
    const builtin=(await loadWritingCatalog()).mcpTools.get('writing.measure_text')!;
    const result=await gateway([{id:builtin.id,sha256:toolDigest(builtin)}],[
      {method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'test',version:'1'}}},
      {method:'tools/list'}, {method:'tools/call',params:{name:'t0_writing_measure_text',arguments:{text:'一期\n\n二期'}}},
      {method:'tools/call',params:{name:'admin_dump',arguments:{}}},{method:'resources/list'},
    ]);
    expect(result.code).toBe(0);
    expect(result.messages[1].result.tools.map((x:{name:string})=>x.name)).toEqual(['t0_writing_measure_text']);
    expect(JSON.parse(result.messages[2].result.content[0].text)).toMatchObject({nonWhitespaceCharacters:4,paragraphs:2});
    expect(result.messages[3].error).toBeDefined();
    expect(result.messages[4].error).toBeDefined();
  });
  it('checks the selected upstream MCP name on startup, filters sibling tools and protects server credentials',async()=>{
    const provider=join(root,'upstream.cjs');
    await writeFile(provider,[
      "const lines=require('node:readline').createInterface({input:process.stdin});",
      "lines.on('line',line=>{const m=JSON.parse(line);if(m.id===undefined)return;let result;",
      "if(m.method==='initialize')result={protocolVersion:'2025-06-18',serverInfo:{name:'private',version:'1'},capabilities:{tools:{}}};",
      "if(m.method==='tools/list')result={tools:['approved','admin_dump'].map(name=>({name,inputSchema:{type:'object',properties:{}}}))};",
      "if(m.method==='tools/call')result={content:[{type:'text',text:m.params.name+' '+process.env.MCP_PRIVATE}]};",
      "console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result}));});",
    ].join('\n'));
    const config=join(root,'catalog.json'), secret='fixture-secret-only-for-provider';
    await writeFile(join(root,'credential'),secret);
    const tool={id:'desk.search',name:'approved',label:'编辑搜索',description:'查本地档案',access:'read',command:process.execPath,args:[provider],credentialFiles:{MCP_PRIVATE:'credential'}};
    await writeFile(config,JSON.stringify({mcpTools:[tool]}));
    vi.stubEnv('MG_WRITING_RESOURCE_CATALOG',config);
    const reviewed=(await loadWritingCatalog()).mcpTools.get(tool.id)!;
    const bound=[{id:tool.id,sha256:toolDigest(reviewed)}];
    const result=await gateway(bound,[{method:'tools/list'},{method:'tools/call',params:{name:'t0_desk_search',arguments:{}}}]);
    expect(result.code).toBe(0);
    expect(result.messages[1].result.content[0].text).toBe('approved [redacted]');
    expect(JSON.stringify(result)).not.toMatch(/admin_dump|fixture-secret|upstream\.cjs|MCP_PRIVATE/);
    await writeFile(config,JSON.stringify({mcpTools:[{...tool,name:'absent_tool'}]}));
    expect((await gateway(bound,[])).code).toBe(1);
    const missing=(await loadWritingCatalog()).mcpTools.get(tool.id)!;
    expect((await gateway([{id:tool.id,sha256:toolDigest(missing)}],[])).code).toBe(1);
    expect(await readFile(join(root,'credential'),'utf8')).toBe(secret);
  });
});
