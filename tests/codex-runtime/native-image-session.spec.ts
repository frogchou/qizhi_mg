import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { probeNativeImageSkill, runNativeImage } from '../../packages/codex-runtime/src/native-image-session.js';

const threadId = '01a21a6b-9be6-7cf2-924f-10d81bd71e5a';
const turnId = '01a21a6b-9c1b-70f2-8d12-082b56589614';
const itemId = 'exec-ef4c7122-3b30-4e08-8a8e-f6cbb9e6a9c4';
const onePixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
const prompt = '白底上画一只蓝色纸船';
let root: string, workspacePath: string, home: string;
const calls = async () => (await readFile(join(root, 'calls.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
const scenario = (name: string) => writeFile(join(root, 'scenario'), name);

// Exercise the public adapter across real stdio and filesystem boundaries, with no live model or account.
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'mg-native-img-'));
  workspacePath = join(root, 'invocation');
  home = join(root, 'codex-home');
  const bin = join(root, 'bin');
  const npmDir = join(bin, 'node_modules', '@openai', 'codex', 'bin');
  const loginHome = join(root, 'account');
  await Promise.all([mkdir(npmDir, { recursive: true }), mkdir(home), mkdir(workspacePath), mkdir(loginHome)]);
  await writeFile(join(loginHome,'existing.txt'),'user file');
  await writeFile(join(root, 'pixel.png'), onePixel);
  // Correct chunk checksums around a malformed zlib stream.
  await writeFile(join(root, 'bad-deflate.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVQA2mP8/x8AAwMCAKtDFO0AAAAASUVORK5CYII=','base64'));
  await scenario('success');
  const cli = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { createInterface } = require('node:readline');
const root = ${JSON.stringify(root)}, home = process.env.CODEX_HOME;
const threadId = ${JSON.stringify(threadId)}, turnId = ${JSON.stringify(turnId)}, itemId = ${JSON.stringify(itemId)};
const mode = fs.readFileSync(path.join(root, 'scenario'), 'utf8');
const args = process.argv.slice(2);
function trace(data) { fs.appendFileSync(path.join(root, 'calls.jsonl'), JSON.stringify(data) + '\\n'); }
function send(msg) { process.stdout.write(JSON.stringify(msg) + '\\n'); }
trace({args, cwd:process.cwd(), custom:process.env.COMPANY_IMAGE_SETTING, leaked: process.env.MG_TEST_SECRET || ''});
if (args.includes('mcp') && args.includes('list')) {
  console.log(mode === 'inventory-error' ? 'bad' : JSON.stringify([{name:'private.service',transport:{type:'stdio',env:{KEY:'private-fixture-token'}}}]));
} else if (args.includes('app-server')) {
  const lines = createInterface({ input: process.stdin });
  const reply = (id, result) => send({id, result});
  const notice = (method, params) => send({method, params});
  const image = (savedPath, extra = {}) => ({type:'imageGeneration', id:itemId, status:'completed', savedPath, result:'ignored-sensitive-base64', ...extra});
  function finish() {
    let parent = path.join(home,'generated_images', mode === 'other-file' ? 'unrelated-thread' : threadId);
    if (mode === 'workspace-file') parent = path.join(root,'invocation');
    if (mode === 'unrelated-home-file') parent = process.cwd();
    if (mode === 'linked-parent') {
      const outside=path.join(root,'outside');
      fs.mkdirSync(outside);
      parent=path.join(process.cwd(),'linked');
      fs.symlinkSync(outside,parent,process.platform==='win32'?'junction':'dir');
    }
    fs.mkdirSync(parent,{recursive:true});
    const savedPath = path.join(parent, itemId + '.png');
    const bytes = fs.readFileSync(path.join(root,'pixel.png'));
    if (mode === 'hardlink') fs.linkSync(path.join(root,'pixel.png'),savedPath);
    else if (mode === 'corrupt') fs.writeFileSync(savedPath,bytes.subarray(0,33));
    else if (mode === 'bad-deflate') fs.writeFileSync(savedPath,fs.readFileSync(path.join(root,'bad-deflate.png')));
    else if (mode === 'oversize') { fs.writeFileSync(savedPath,bytes); fs.truncateSync(savedPath,12*1024*1024+1); }
    else fs.writeFileSync(savedPath,bytes);
    if (mode === 'old-file') fs.utimesSync(savedPath, new Date(2000,1,1),new Date(2000,1,1));
    if (mode === 'coarse-clock') fs.utimesSync(savedPath,new Date(),new Date(Date.now()-250));
    let ids = {threadId, turnId};
    if (mode === 'other-turn') ids.turnId = 'other-turn';
    if (mode === 'other-thread') ids.threadId = 'other-thread';
    if (mode === 'extra-tool') notice('item/started',{...ids,item:{type:'commandExecution',id:'unexpected'}});
    if (mode === 'text-only') notice('item/completed',{...ids,item:{type:'agentMessage',id:'msg',text:savedPath}});
    else {
      notice('item/started',{...ids,item:{type:'imageGeneration',id:itemId,status:'in_progress'}});
      notice('item/completed',{...ids,item:image(savedPath,mode === 'failed-item' ? {status:'failed',failure:'private-fixture-token'} : {})});
      if (mode === 'two-items') notice('item/completed',{...ids,item:image(savedPath,{id:'exec-second'})});
    }
    notice('turn/completed',{threadId,turn:{id:turnId,status:mode === 'failed-turn' ? 'failed' : 'completed',items:[],error:null}});
  }
  lines.on('line', line => {
    const msg = JSON.parse(line), p = msg.params || {};
    if (!msg.method) { trace({response:msg}); return; }
    trace({method:msg.method, params:p});
    if (msg.method === 'initialize') {
      if (mode === 'old-protocol') {send({id:msg.id,error:{code:-32601,message:'private-fixture-token'}});return;}
      reply(msg.id,{userAgent:'codex-cli/0.167.0',codexHome:home});
    }
    if (msg.method === 'config/read') reply(msg.id,{config:{web_search:'disabled',mcp_servers:{'private.service':{enabled:mode === 'unsafe-config'}},features:{memories:false,image_generation:mode !== 'disabled-feature'}}});
    if (msg.method === 'experimentalFeature/list') reply(msg.id,{data:mode === 'no-native-feature' ? [] : [{name:'image_generation',enabled:true}],nextCursor:null});
    if (msg.method === 'account/read') reply(msg.id,{account:mode === 'signed-out' ? null : {type:'chatgpt',email:'private-fixture-token'},requiresOpenaiAuth:true});
    if (msg.method === 'skills/list') reply(msg.id,{data:[{cwd:process.cwd(),skills:[
      {name:'imagegen',path:path.join(root,'shadow','SKILL.md'),scope:'repo',enabled:true},
      {name:'imagegen',path:path.join(home,'skills','.system','imagegen','SKILL.md'),scope:'system',enabled:mode !== 'no-skill'}
    ],errors:[]}]});
    if (msg.method === 'thread/start') reply(msg.id,{thread:{id:threadId,cwd:process.cwd(),turns:[]},cwd:process.cwd(),approvalPolicy:'never',sandbox:{type:'readOnly',networkAccess:false}});
    if (msg.method === 'turn/start') {
      if (mode === 'lost-ack') { process.exit(1); return; }
      if (mode === 'early') finish();
      reply(msg.id,{turn:{id:turnId,status:'inProgress',items:[],error:null}});
      if (mode === 'hanging') return;
      if (mode === 'approval') send({id:999,method:'item/commandExecution/requestApproval',params:{threadId,turnId,itemId:'cmd'}});
      if (mode !== 'early' && mode !== 'approval') setTimeout(finish,10);
    }
    if (msg.method === 'turn/interrupt') reply(msg.id,{});
  });
}
`;
  await Promise.all([writeFile(join(bin,'codex'),cli), writeFile(join(npmDir,'codex.js'),cli)]);
  await chmod(join(bin,'codex'),0o755);
  // The isolated PATH can only select our stand-in on either Linux or Windows.
  vi.stubEnv('PATH', [bin, dirname(process.execPath)].join(delimiter));
  vi.stubEnv('CODEX_HOME', home);
  vi.stubEnv('MG_TEST_SECRET', 'control-plane-fixture-secret');
  vi.stubEnv('COMPANY_IMAGE_SETTING', 'from login');
  vi.stubEnv('MG_NODE_LOGIN_ENV_OVERRIDES', JSON.stringify({HOME:loginHome, USERPROFILE:loginHome, MG_TEST_SECRET:null}));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive:true, force:true, maxRetries:5, retryDelay:50 });
});

describe('native Codex image session', () => {
  it('discovers only the enabled system imagegen skill without starting a thread or billing a turn', async () => {
    await expect(probeNativeImageSkill({workspacePath})).resolves.toEqual({available:true});
    const history = await calls();
    expect(history.map(entry => entry.method)).toEqual(expect.arrayContaining(['initialize','account/read','skills/list']));
    expect(history.some(entry => ['thread/start','turn/start'].includes(entry.method))).toBe(false);
    expect(history.find(entry => entry.args?.includes('app-server')).args).toEqual(expect.arrayContaining([
      'features.shell_tool=false','features.unified_exec=false','features.apps=false','features.hooks=false','features.plugins=false',
      'web_search="disabled"',expect.stringContaining('"private.service"={enabled=false,command='),
    ]));
    expect(history.every(entry => !entry.leaked)).toBe(true);
    for(const child of history.filter(entry=>entry.args)) {
      expect(child.cwd).toBe(join(root,'account'));
      expect(child.custom).toBe('from login');
    }
    expect(history.find(entry=>entry.args?.includes('app-server')).args).not.toContain('features.code_mode_host=false');
  });

  it.each(['old-protocol','inventory-error','signed-out','no-skill','unsafe-config','disabled-feature','no-native-feature'])('reports %s before billing without exposing provider data', async mode => {
    await scenario(mode);
    const result=await probeNativeImageSkill({workspacePath});
    expect(result.available).toBe(false);
    expect(result.reason).toBeTruthy();
    expect(result.reason).not.toContain('private-fixture-token');
    expect((await calls()).some(entry => entry.method === 'turn/start')).toBe(false);
  });

  it.each(['success','early','workspace-file','coarse-clock'])('returns the checked native PNG once, including %s delivery', async mode => {
    await scenario(mode);
    const events: object[]=[];
    const input={workspacePath,prompt,onEvent:(event: object) => { events.push(event); }};
    const result=await runNativeImage(input);
    expect(result).toEqual({png:onePixel,threadId,turnId,itemId});
    const history=await calls();
    const start=history.find(entry => entry.method === 'turn/start');
    expect(start.params.input).toContainEqual({type:'skill',name:'imagegen',path:join(home,'skills','.system','imagegen','SKILL.md')});
    expect(start.params.input.find((part: {type:string}) => part.type==='text').text).toContain(prompt);
    expect(history.find(entry => entry.method === 'thread/start').params).toMatchObject({sandbox:'read-only',approvalPolicy:'never'});
    const skills=history.find(entry=>entry.method==='thread/start').params.config.skills;
    expect(skills.include_instructions).toBe(true);
    expect(skills.config.filter((skill:{enabled:boolean})=>skill.enabled)).toEqual([{path:join(home,'skills','.system','imagegen','SKILL.md'),enabled:true}]);
    expect(JSON.stringify(events)).not.toMatch(/private-fixture-token|ignored-sensitive-base64|白底|[\\/]generated_images/);
    expect(events.some(event => 'itemId' in event && event.itemId === itemId)).toBe(true);
    await scenario('signed-out');
    if (mode !== 'workspace-file') await rm(join(home,'generated_images'),{recursive:true});
    await expect(runNativeImage(input)).resolves.toEqual(result);
    expect((await calls()).length).toBe(history.length);
    await expect(runNativeImage({...input,prompt:'另一个任务'})).rejects.toMatchObject({retrySafe:false});
  });

  it.each(['text-only','other-turn','other-thread','other-file','unrelated-home-file','old-file','failed-item','failed-turn','corrupt','bad-deflate','oversize','two-items','extra-tool','hardlink','linked-parent','lost-ack'])('rejects %s and prevents a replay after submission', async mode => {
    await scenario(mode);
    await expect(runNativeImage({workspacePath,prompt})).rejects.toMatchObject({retrySafe:false});
    await scenario('success');
    await expect(runNativeImage({workspacePath,prompt})).rejects.toMatchObject({retrySafe:false});
    expect((await calls()).filter(entry => entry.method==='turn/start')).toHaveLength(1);
  });

  it('allows lookup to be retried when no turn was submitted', async () => {
    await scenario('no-skill');
    await expect(runNativeImage({workspacePath,prompt})).rejects.toMatchObject({retrySafe:true});
    await scenario('success');
    await expect(runNativeImage({workspacePath,prompt})).resolves.toMatchObject({png:onePixel});
    expect((await calls()).filter(entry => entry.method==='turn/start')).toHaveLength(1);
  });

  it('refuses to bill a turn with a prepopulated native thread directory', async () => {
    const dir=join(home,'generated_images',threadId);
    await mkdir(dir,{recursive:true});
    await writeFile(join(dir,itemId+'.png'),onePixel);
    await expect(runNativeImage({workspacePath,prompt})).rejects.toMatchObject({retrySafe:true});
    expect((await calls()).some(entry=>entry.method==='turn/start')).toBe(false);
  });

  it('refuses to bill a turn when the native image store is redirected outside Codex home', async () => {
    const {symlink}=await import('node:fs/promises');
    const outside=join(root,'redirected');
    await mkdir(outside);
    await symlink(outside,join(home,'generated_images'),process.platform==='win32'?'junction':'dir');
    await expect(runNativeImage({workspacePath,prompt})).rejects.toMatchObject({retrySafe:true});
    expect((await calls()).some(entry=>entry.method==='turn/start')).toBe(false);
  });

  it('retains only the verified bytes and minimal host receipts, and fails closed on cache damage', async () => {
    await runNativeImage({workspacePath,prompt});
    const files=await readdir(workspacePath);
    const png=files.find(name=>name.endsWith('.png'))!;
    const receipts=await Promise.all(files.filter(name=>name.endsWith('.json')).map(name=>readFile(join(workspacePath,name),'utf8')));
    expect(receipts.join(' ')).not.toMatch(/ignored-sensitive-base64|private-fixture-token|蓝色纸船|savedPath/);
    await writeFile(join(workspacePath,png),'damaged');
    await expect(runNativeImage({workspacePath,prompt})).rejects.toMatchObject({retrySafe:false});
    expect((await calls()).filter(entry=>entry.method==='turn/start')).toHaveLength(1);
  });

  it('serializes concurrent submissions for the same approved workspace', async () => {
    await Promise.allSettled([runNativeImage({workspacePath,prompt}),runNativeImage({workspacePath,prompt})]);
    await expect(runNativeImage({workspacePath,prompt})).resolves.toMatchObject({png:onePixel});
    expect((await calls()).filter(entry => entry.method==='turn/start')).toHaveLength(1);
  });

  it('interrupts a quiet active turn on cancellation and retains the submitted claim', async () => {
    await scenario('hanging');
    const controller=new AbortController();
    const pending=runNativeImage({workspacePath,prompt,signal:controller.signal,onEvent:event=>{
      if (event.turnId === turnId) controller.abort();
    }});
    await expect(pending).rejects.toMatchObject({retrySafe:false});
    expect((await calls()).map(entry=>entry.method)).toContain('turn/interrupt');
    await expect(runNativeImage({workspacePath,prompt})).rejects.toMatchObject({retrySafe:false});
  });

  it('denies an unsolicited execution approval and ends the non-image turn', async () => {
    await scenario('approval');
    await expect(runNativeImage({workspacePath,prompt})).rejects.toMatchObject({retrySafe:false});
    expect((await calls()).some(entry=>entry.response?.id===999&&entry.response.result?.decision==='decline')).toBe(true);
  });
});
