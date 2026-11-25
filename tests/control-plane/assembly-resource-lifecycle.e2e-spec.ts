import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../../apps/control-plane/src/app.module.js';
import { AssemblyResourcesService } from '../../apps/control-plane/src/assembly/resources.service.js';
import { createControlPlaneDataSource } from '../../apps/control-plane/src/database/data-source.js';
import { requiredTestDatabaseUrl } from './test-database.js';

const db=createControlPlaneDataSource(requiredTestDatabaseUrl());
const headers={authorization:'Bearer resource-admin-test'};
const base='/v1/factory/assembly-resources';
const digest='a'.repeat(64), leaseToken='valid-assembly-instance-lease';
let root:string, app:NestFastifyApplication;
let service:AssemblyResourcesService;
const post=(path:string,payload:Record<string,unknown>)=>app.inject({method:'POST',url:path,headers,payload});

describe('assembly resource catalog and scoped MCP broker',()=>{
  beforeAll(async()=>{
    root=await mkdtemp(join(tmpdir(),'assembly-resource-broker-'));
    const file=join(root,'installed.cjs'), catalog=join(root,'catalog.json');
    await writeFile(file,[
      "const fs=require('node:fs');require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);if(!m.id)return;let result;",
      "if(m.method==='initialize')result={capabilities:{tools:{}}};",
      "if(m.method==='tools/list')result={tools:[{name:'publish',inputSchema:{type:'object',properties:{text:{type:'string'}},required:['text']},annotations:{readOnlyHint:false}}]};",
      "if(m.method==='tools/call'){fs.appendFileSync(process.argv[2],m.params.arguments.text+'\\n');result={content:[{type:'text',text:'confirmed'}]};}",
      "console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result}));});",
    ].join('\n'));
    await writeFile(catalog,JSON.stringify({mcpTools:[{id:'desk.send',label:'归档',description:'发送到工厂',name:'publish',access:'external_write',
      destination:'工厂交付箱',revision:'1',command:process.execPath,args:[file,join(root,'deliveries')]}]}));
    vi.stubEnv('MG_ASSEMBLY_MCP_CATALOG',catalog);
    vi.stubEnv('MG_ASSEMBLY_RESOURCE_ROOT',join(root,'resources'));
    await db.initialize();await db.dropDatabase();await db.runMigrations();
    app=await NestFactory.create(AppModule.register({dataSource:db,adminTokenHash:createHash('sha256').update('resource-admin-test').digest('hex'),
      nodeManager:{requestSelfCheck:vi.fn(),syncReadyVersion:vi.fn()}}),new FastifyAdapter(),{logger:false});
    await app.init(); service=app.get(AssemblyResourcesService);
  });
  afterAll(async()=>{await app?.close();if(db.isInitialized)await db.destroy();vi.unstubAllEnvs();if(root)await rm(root,{recursive:true,force:true});});

  it('keeps version history, excludes unlisted choices, and rejects replacing or executing disabled resources',async()=>{
    expect((await app.inject({method:'GET',url:base})).statusCode).toBe(401);
    const skill={kind:'skill',id:'quote-rule',version:'1.0.0',label:'生效日规则',description:'选择有效报价',content:'# 原始规则\n'};
    expect((await post(base,skill)).statusCode).toBe(201);
    expect((await post(base,{...skill,content:'覆盖'})).statusCode).toBe(409);
    expect((await post(base,{...skill,version:'2.0.0',content:'# 新规则'})).statusCode).toBe(201);
    const withFile={...skill,version:'3.0.0',files:[{path:'规则/货币.csv',contentBase64:Buffer.from('CNY,人民币\n').toString('base64')}]};
    const bundled=await post(base,withFile);
    expect(bundled.json()).toMatchObject({fileCount:1});
    expect(bundled.json()).not.toHaveProperty('files');
    expect((await post(base,{...withFile,files:[{...withFile.files[0],type:'symlink',target:'../x'}]})).statusCode).toBe(400);
    const fileLock=await service.lock({skills:['quote-rule@3.0.0'],mcpTools:[]});
    const bundledDetail=(await app.inject({method:'GET',url:base+'/skill/quote-rule/3.0.0',headers})).json();
    expect(bundledDetail.files).toEqual([{...withFile.files[0],sha256:createHash('sha256').update('CNY,人民币\n').digest('hex')}]);
    expect(fileLock.skills[0]).toMatchObject({digest:bundledDetail.digest,files:bundledDetail.files});
    const lock=await service.lock({skills:['quote-rule@1.0.0'],mcpTools:['writing.measure_text@1.0.0']});
    expect(lock.skills[0].content).toBe(skill.content);
    expect(lock.skills[0]).not.toHaveProperty('files');
    const state=base+'/skill/quote-rule/1.0.0/state';
    expect((await post(state,{state:['active']})).statusCode).toBe(400);
    const detail=base+'/skill/quote-rule/1.0.0';
    expect((await app.inject({method:'GET',url:detail})).statusCode).toBe(401);
    expect((await post(state,{state:'unlisted'})).statusCode).toBe(200);
    expect((await service.options()).skills.map(item=>item.id)).toContain('quote-rule@2.0.0');
    expect((await service.options()).skills.map(item=>item.id)).not.toContain('quote-rule@1.0.0');
    await expect(service.lock({skills:['quote-rule@1.0.0'],mcpTools:[]})).rejects.toThrow();
    await service.assertEnabled(lock);
    await post(state,{state:'disabled'});
    expect((await app.inject({method:'GET',url:detail,headers})).json()).toMatchObject({content:skill.content,state:'disabled'});
    await expect(service.assertEnabled(lock)).rejects.toThrow(/停用/);
    expect((await app.inject({method:'GET',url:base,headers})).json().items).toContainEqual(expect.objectContaining({id:'quote-rule',version:'1.0.0',state:'disabled'}));
    const invalid={kind:'mcp',id:'fake',version:'1.0.0',label:'越权',description:'错误配置',toolId:'writing.measure_text',effect:'external_write'};
    expect((await post(base,invalid)).statusCode).toBe(400);
    expect((await post(base,{...invalid,effect:'read',command:process.execPath})).statusCode).toBe(400);
    const configured=process.env.MG_ASSEMBLY_MCP_CATALOG!;
    vi.stubEnv('MG_ASSEMBLY_MCP_CATALOG',join(root,'missing-catalog'));
    try {
      expect((await service.list()).providerError).toBeTruthy();
      expect((await service.lock({skills:['quote-rule@2.0.0'],mcpTools:[]})).skills[0].content).toBe('# 新规则');
      expect((await post(state,{state:'disabled'})).statusCode).toBe(200);
    } finally {vi.stubEnv('MG_ASSEMBLY_MCP_CATALOG',configured);}
  });

  it('derives the lock and trial mode from the lease, simulates all trial writes, and deduplicates authorized formal delivery',async()=>{
    const definition={kind:'mcp',id:'quote.send',version:'1.0.0',label:'交付报价',description:'将报价发给工厂',toolId:'desk.send',effect:'external_write'};
    for(const entry of [definition,{...definition,version:'2.0.0',simulationToolId:'assembly.simulate_receipt'}])
      expect((await post(base,entry)).statusCode).toBe(201);
    const catalog=(await app.inject({method:'GET',url:base,headers})).json();
    expect(catalog.items).toContainEqual(expect.objectContaining({id:'quote.send',version:'2.0.0',destination:'工厂交付箱'}));
    expect(JSON.stringify(catalog)).not.toMatch(/installed\.cjs|credentialFiles|command/);
    const first='quote.send@1.0.0', second='quote.send@2.0.0';
    const lock=await service.lock({skills:[],mcpTools:[first,second]});
    expect(lock.mcpTools[1]).toMatchObject({inputSchema:{required:['text']},description:'将报价发给工厂',destination:'工厂交付箱'});
    expect(JSON.stringify(lock)).not.toMatch(/installed\.cjs|credentialFiles|command/);
    await db.query("INSERT INTO assembly_drafts(id,description,config) VALUES ('draft','demo','{}')");
    await db.query("INSERT INTO assembly_candidates(id,draft_id,revision,config,package_path,package_digest,resource_lock,build_environment) VALUES ('candidate','draft',1,'{}','/test',$1,$2,'test')",[digest,JSON.stringify(lock)]);
    for(const task of ['formal','test']) {
      await db.query("INSERT INTO tasks(id,state,goal,workspace_path,acceptance_mode,current_plan_version) VALUES ($1,'running','demo','/test','platform_auto',1)",[task]);
      await db.query("INSERT INTO task_plans(id,task_id,version,plan,state) VALUES ($1,$2,1,'{}','compiled')",['plan-'+task,task]);
      await db.query("INSERT INTO task_nodes(id,plan_id,node_key,state,agent_id,agent_version,capability) VALUES ($1,$2,$3,'running',$4,'1.0.0',$5)",
        ['node-'+task,'plan-'+task,task==='test'?'candidate':'work',task==='test'?'mg-assembly-trial':'assembled',task==='test'?'platform.assembly.trial':'enterprise.quote']);
      await db.query("INSERT INTO task_attempts(id,task_node_id,instance_id,lease_token,attempt_number,lease_expires_at,state) VALUES ($1,$2,$3,$4,1,now()+interval '1 hour','leased')",
        ['attempt-'+task,'node-'+task,task,leaseToken]);
    }
    await db.query("INSERT INTO assembly_runs(id,candidate_id,task_id,package_digest,request_key,fingerprint) VALUES ('run','candidate','test',$1,'trial','f')",[digest]);
    await db.query("INSERT INTO assembly_releases(agent_id,version,candidate_id,run_id,package_digest,package_path,state,request_key) VALUES ('assembled','1.0.0','candidate','run',$1,'/published','registered','release')",[digest]);
    await db.query("INSERT INTO agents(id,display_name) VALUES ('assembled','报价')");
    await db.query("INSERT INTO agent_versions(id,agent_id,version,status,manifest) VALUES ('assembled@1.0.0','assembled','1.0.0','ready','{}')");
    const agent=(await app.inject({method:'GET',url:'/v1/factory/agents?agentId=assembled',headers})).json().items[0];
    expect(agent.assembly).toMatchObject({draftId:'draft',candidateId:'candidate',runId:'run',packageDigest:digest});
    const api=(instance:string,kind='invoke')=>'/internal/v1/instances/'+instance+'/assembly-resources/'+kind;
    const call={leaseToken,packageDigest:digest,token:second,requestKey:'send-1',input:{text:'报价甲'}};
    expect((await post(api('test','check'),{leaseToken,packageDigest:digest})).statusCode).toBe(200);
    expect((await post(api('test'),{...call,leaseToken:'invalid-but-long-enough-credential'})).statusCode).toBe(403);
    expect((await post(api('test'),{...call,packageDigest:'0'.repeat(64)})).statusCode).toBe(403);
    expect((await post(api('test'),{...call,trial:false})).statusCode).toBe(400);
    expect((await post(api('test'),{...call,token:'writing.measure_text@1.0.0'})).statusCode).toBe(403);
    expect((await post(api('test'),{...call,input:{missing:'text'}})).statusCode).toBe(400);
    expect((await post(api('test'),{...call,token:first,requestKey:'no-adapter'})).json()).toMatchObject({mode:'unverified'});
    expect((await post(api('test'),call)).json()).toMatchObject({mode:'simulated',provider:'assembly.simulate_receipt'});
    expect((await post(api('formal'),call)).statusCode).toBe(403);
    expect(existsSync(join(root,'deliveries'))).toBe(false);
    await db.query("UPDATE tasks SET authorized_mcp_tools=$1 WHERE id='formal'",[[second]]);
    // A formally registered assembly nested in the trial inherits trial routing even with an explicit write grant.
    await db.query("INSERT INTO task_nodes(id,plan_id,node_key,state,agent_id,agent_version,capability) VALUES ('child','plan-test','child','running','assembled','1.0.0','enterprise.quote')");
    await db.query("INSERT INTO task_attempts(id,task_node_id,instance_id,lease_token,attempt_number,lease_expires_at,state) VALUES ('child-a','child','child-i',$1,1,now()+interval '1 hour','leased')",[leaseToken]);
    await db.query("UPDATE tasks SET authorized_mcp_tools=$1 WHERE id='test'",[[second]]);
    expect((await post(api('child-i'),call)).json()).toMatchObject({mode:'simulated'});
    await db.query("UPDATE task_attempts SET lease_expires_at=now()-interval '1 minute' WHERE id='child-a'");
    expect((await post(api('child-i'),{...call,requestKey:'after-expiry'})).statusCode).toBe(403);
    expect(existsSync(join(root,'deliveries'))).toBe(false);
    const actual=await post(api('formal'),call);
    expect(actual.json()).toMatchObject({mode:'real',provider:'desk.send',result:{content:[{text:'confirmed'}]}});
    expect((await post(api('formal'),call)).json()).toEqual(actual.json());
    expect((await post(api('formal'),{...call,input:{text:'其他报价'}})).statusCode).toBe(409);
    expect(await readFile(join(root,'deliveries'),'utf8')).toBe('报价甲\n');
    await post(base+'/mcp/quote.send/2.0.0/state',{state:'disabled'});
    expect((await post(api('formal'),{...call,requestKey:'send-2'})).statusCode).toBe(409);
    expect(await readFile(join(root,'deliveries'),'utf8')).toBe('报价甲\n');
  });
});
