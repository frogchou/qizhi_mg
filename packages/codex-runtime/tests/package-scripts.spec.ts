import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { sha256 } from '../src/native-image-store.js';
import { packageScriptTool, temporaryInputTool } from '../src/native-package-scripts.js';
import { inTaskArea, requestDigest } from '../src/native-task-store.js';

const content='print("fixture")\n';
const script={path:'scripts/report.py',content,sha256:sha256(content)};
const roots:string[]=[];
afterEach(async()=>{await Promise.all(roots.splice(0).map(root=>rm(root,{recursive:true,force:true})));});
async function scriptArea() {
  const work=await mkdtemp(join(tmpdir(),'order materials-'));
  roots.push(work);
  const path=join(work,'inputs','package',script.path);
  await mkdir(dirname(path),{recursive:true});
  await writeFile(path,content);
  return {work,path};
}
it('exposes the sealed bytes in the material directory and binds their digest to the request',async()=>{
  const root=await mkdtemp(join(tmpdir(),'mg-script-test-'));
  try{
    const input={workspacePath:root,prompt:'fixture',packageScripts:[script]};
    await inTaskArea(root,input,async work=>expect(await readFile(join(work,'inputs/package/scripts/report.py'),'utf8')).toBe(content));
    expect(requestDigest(input)).not.toBe(requestDigest({...input,packageScripts:[]}));
    expect(()=>requestDigest({...input,packageScripts:[{...script,content:'changed'}]})).toThrow();
    expect(()=>requestDigest({...input,files:[{path:'package/scripts/report.py',bytes:Buffer.from('forged')}]})).toThrow();
    expect(()=>requestDigest({...input,packageScripts:[{...script,path:'scripts/../other'}]})).toThrow();
  }finally{await rm(root,{recursive:true,force:true});}
});
it('invokes sealed scripts from their host paths and reports only observed exits',async()=>{
  const {work}=await scriptArea();
  let channel='';
  const call=vi.fn().mockImplementation(async(_method,{command})=>{
    channel=command.at(-1);
    expect(JSON.parse(await readFile(channel,'utf8'))).toEqual(['one argument with spaces']);
    return {exitCode:7,stdout:'fixture output',stderr:''};
  });
  const report=vi.fn(), issue=vi.fn(), tool=packageScriptTool([script],work,{call},report,issue)!;
  await expect(tool.invoke({path:script.path,args:['one argument with spaces']},'call-1')).resolves.toMatchObject({exitCode:7});
  expect(call).toHaveBeenCalledWith('command/exec',expect.objectContaining({
    command:expect.arrayContaining(['python3',join(work,'inputs','package',script.path)])}));
  expect(JSON.stringify(call.mock.calls)).not.toContain('one argument with spaces');
  await expect(readFile(channel)).rejects.toMatchObject({code:'ENOENT'});
  expect(call.mock.calls[0][1]).not.toHaveProperty('permissionProfile');
  expect(report).toHaveBeenCalledWith({path:script.path,sha256:script.sha256,exitCode:7},'call-1');
  call.mockResolvedValue({stdout:'text only'});
  await expect(tool.invoke({path:script.path},'call-2')).rejects.toThrow();
  expect(issue).toHaveBeenLastCalledWith({path:script.path,code:'exit_unconfirmed'},'call-2');
  await expect(tool.invoke({path:'scripts/unknown.py'},'call-3')).rejects.toThrow();
  expect(issue).toHaveBeenLastCalledWith({code:'invalid_arguments'},'call-3');
  call.mockRejectedValue(new Error('private fixture output'));
  await expect(tool.invoke({path:script.path,args:['private fixture argument']},'call-4')).rejects.toThrow();
  expect(issue).toHaveBeenLastCalledWith({path:script.path,code:'execution_unconfirmed'},'call-4');
  tool.onInvalidArguments!('call-5');
  expect(issue).toHaveBeenLastCalledWith({code:'invalid_arguments'},'call-5');
  expect(JSON.stringify(issue.mock.calls)).not.toMatch(/private fixture/i);
  expect(report).toHaveBeenCalledTimes(1);
});
it('withholds the sealed digest if the materialized entry changes before or during execution',async()=>{
  const {work,path}=await scriptArea();
  const report=vi.fn(),issue=vi.fn();
  const call=vi.fn(async()=>{
    await writeFile(path,'changed during execution');
    return {exitCode:0};
  });
  const tool=packageScriptTool([script],work,{call},report,issue)!;
  await writeFile(path,'changed before execution');
  await expect(tool.invoke({path:script.path},'before')).rejects.toThrow();
  expect(call).not.toHaveBeenCalled();
  await writeFile(path,content);
  await expect(tool.invoke({path:script.path},'during')).rejects.toThrow();
  expect(call).toHaveBeenCalledOnce();
  expect(issue.mock.calls).toEqual(['before','during'].map(id=>[{path:script.path,code:'execution_unconfirmed'},id]));
  expect(report).not.toHaveBeenCalled();
});
it('bounds temporary inputs, keeps their contents out of paths, and removes them on failure',async()=>{
  const root=await mkdtemp(join(tmpdir(),'mg-script-input-test-'));
  let localPath='';
  try{
    await expect(inTaskArea(root,{packageScripts:[script]},async work=>{
      const tool=temporaryInputTool(work);
      const result=await tool.invoke({content:'fixture-only-secret'},'first') as {path:string};
      expect(dirname(dirname(result.path))).toBe(join(work,'inputs'));
      expect(result.path).not.toContain('fixture-only-secret');
      localPath=result.path;
      expect(await readFile(localPath,'utf8')).toBe('fixture-only-secret');
      await expect(tool.invoke({content:'字'.repeat(6000)},'oversize')).rejects.toThrow();
      for(let i=0;i<15;i++)await tool.invoke({content:'x'},'file-'+i);
      await expect(tool.invoke({content:'x'},'overcount')).rejects.toThrow();
      throw new Error('fixture failure');
    })).rejects.toThrow('fixture failure');
    await expect(readFile(localPath)).rejects.toMatchObject({code:'ENOENT'});
    expect(()=>requestDigest({workspacePath:root,prompt:'fixture',packageScripts:[script],tools:[{
      name:'create_temporary_input_file',description:'collision',inputSchema:{type:'object'},invoke:async()=>null,
    }]})).toThrow();
  }finally{await rm(root,{recursive:true,force:true});}
});
