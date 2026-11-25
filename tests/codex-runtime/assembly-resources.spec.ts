import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as existing from '../../packages/codex-runtime/src/writing-resources.js';

const modulePath = '../../packages/codex-runtime/src/assembly-resources.js';
let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'mg-resources-')); });
afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

describe('versioned assembly resources', () => {
  it('seals binary Skill attachments by path and bytes, preserves plain Markdown digests and verifies persisted blobs', async () => {
    const {storeSkillBundle,readSkillBundle}=await import(modulePath);
    const content='# 产品配置\n', png=Buffer.from([0,255,14,25]), csv=Buffer.from('产品,版本\r\n');
    const logo={path:'assets/标志.png',contentBase64:png.toString('base64')};
    const table={path:'规则/报价.csv',contentBase64:csv.toString('base64')};
    const sealed=await storeSkillBundle(root,content,[table,logo]);
    expect(sealed.digest).not.toBe(existing.digest(content));
    expect((await storeSkillBundle(root,content,[])).digest).toBe(existing.digest(content));
    expect((await storeSkillBundle(root,content,[logo,table])).digest).toBe(sealed.digest);
    expect((await storeSkillBundle(root,content,[{...logo,path:'asset/标志.png'},table])).digest).not.toBe(sealed.digest);
    expect((await storeSkillBundle(root,content,[{...logo,contentBase64:'AA=='},table])).digest).not.toBe(sealed.digest);
    expect(await readSkillBundle(root,sealed)).toEqual({content,files:[
      {...logo,sha256:existing.digest(png)},{...table,sha256:existing.digest(csv)}]});
    await writeFile(join(root,'files',existing.digest(png)),Buffer.from([0,0]));
    await expect(readSkillBundle(root,sealed)).rejects.toThrow(/摘要/);
  });

  it('rejects path aliases, file-directory collisions, damaged Base64, and attachment count or byte overflow', async () => {
    const {storeSkillBundle}=await import(modulePath);
    const file=(path:string,contentBase64='AA==')=>({path,contentBase64});
    const invalid=[
      [file('/system')],[file('../outside')],[file('rules\\name')],[file('rules/./price')],[file('C:/temp')],
      [file('a//b')],[file('att/NUL.txt')],[file('skill.MD')],[file('SKILL.md/relative')],[file('rule.'),file('rule')],
      [file('Guide'),file('guide')],[file('café.md'),file('cafe\u0301.md')],[file('a'),file('a/b')],
      [file('invalid.txt','YQ')],[file('invalid.txt','!!!!')],Array.from({length:17},(_,i)=>file('file'+i)),
      [file('a',Buffer.alloc(128*1024+1).toString('base64')),file('b',Buffer.alloc(128*1024).toString('base64'))],
    ];
    for(const files of invalid) await expect(storeSkillBundle(root,'# 遵循规范',files)).rejects.toThrow();
    const max=file('data.bin',Buffer.alloc(256*1024,0xff).toString('base64'));
    const limit=await storeSkillBundle(root,'# 边界',[max,file('empty','')]);
    expect(limit.files).toHaveLength(2);
  });
  it('preserves uploaded UTF-8 markdown by digest across concurrent imports, and detects tampering', async () => {
    const { storeSkill, readSkill } = await import(modulePath);
    const content = '# 报价核对\n必须依据生效日。\n';
    const [first, again] = await Promise.all([storeSkill(root, content), storeSkill(root, content)]);
    expect(first).toBe(existing.digest(content));
    expect(again).toBe(first);
    expect(await readSkill(root, first)).toBe(content);
    await writeFile(join(root, 'skills', first + '.md'), '已被替换');
    await expect(readSkill(root, first)).rejects.toThrow(/摘要/);
    await expect(readSkill(root, '../credential')).rejects.toThrow();
  });

  it('checks the exact installed MCP name, redacts credentials and detects changed provider definitions', async () => {
    const { loadAssemblyProviders, openAssemblyProvider, inspectAssemblyProvider } = await import(modulePath);
    const script = join(root, 'provider.cjs');
    const log = join(root, 'calls.txt');
    const secret = 'credential-only-at-the-provider';
    await writeFile(join(root, 'credential'), secret);
    await writeFile(script, [
      "const fs=require('node:fs');const lines=require('node:readline').createInterface({input:process.stdin});",
      "lines.on('line',line=>{const m=JSON.parse(line);if(m.id===undefined)return;let result;",
      "if(m.method==='initialize') result={capabilities:{tools:{}}};",
      "if(m.method==='tools/list') result={tools:['approved','sibling'].map(name=>({name,inputSchema:{type:'object',properties:{tag:{type:'string'}}},annotations:{readOnlyHint:false}}))};",
      "if(m.method==='tools/call'){fs.appendFileSync(process.argv[2],m.params.name+'\\n');result={content:[{type:'text',text:process.env.PRIVATE_TOKEN},{type:'resource_link',uri:'file:///private'}]};}",
      "console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result}));});",
    ].join('\n'));
    const provider = {id:'desk.publish',label:'确认发布',description:'发往测试工厂',access:'external_write',destination:'测试工厂',
      name:'approved',revision:'v1',command:process.execPath,args:[script,log],credentialFiles:{PRIVATE_TOKEN:'credential'}};
    const catalog = join(root,'catalog.json');
    vi.stubEnv('MG_ASSEMBLY_MCP_CATALOG', catalog);
    await writeFile(catalog, JSON.stringify({mcpTools:[provider]}));
    const installed = (await loadAssemblyProviders()).providers.get(provider.id);
    const binding = await inspectAssemblyProvider(installed);
    expect(binding).toMatchObject({id:provider.id,effect:'external_write',destination:'测试工厂',inputSchema:{type:'object'}});
    expect(JSON.stringify(binding)).not.toMatch(/provider\.cjs|PRIVATE_TOKEN|credential-only|sibling/);
    expect(existsSync(log)).toBe(false);
    const opened = await openAssemblyProvider(installed, binding.digest);
    try { expect(await opened.call({tag:'A'})).toEqual({content:[{type:'text',text:'[redacted]'}]}); }
    finally { opened.close(); }
    expect(await readFile(log,'utf8')).toBe('approved\n');
    await writeFile(catalog,JSON.stringify({mcpTools:[{...provider,revision:'v2'}]}));
    await expect(openAssemblyProvider((await loadAssemblyProviders()).providers.get(provider.id),binding.digest)).rejects.toThrow(/变更|摘要/);
    // A read-only registration cannot expose a tool the MCP server declares writable.
    await writeFile(catalog,JSON.stringify({mcpTools:[{...provider,access:'read'}]}));
    await expect(inspectAssemblyProvider((await loadAssemblyProviders()).providers.get(provider.id))).rejects.toThrow();
    expect(await readFile(log,'utf8')).toBe('approved\n');
  });

  it('runs an installed read tool and an explicitly simulated receipt without credentials or outbound delivery', async () => {
    const { loadAssemblyProviders, inspectAssemblyProvider, openAssemblyProvider } = await import(modulePath);
    const { providers } = await loadAssemblyProviders();
    async function call(id:string, args:Record<string,unknown>) {
      const provider = providers.get(id), binding = await inspectAssemblyProvider(provider);
      const tool = await openAssemblyProvider(provider,binding.digest);
      try { return await tool.call(args); } finally { tool.close(); }
    }
    expect(JSON.parse((await call('writing.measure_text',{text:'一期\n\n二期'})).content[0].text)).toMatchObject({paragraphs:2,nonWhitespaceCharacters:4});
    expect((await call('assembly.simulate_receipt',{channel:'预览'})).structuredContent).toMatchObject({simulated:true});
  });
});
