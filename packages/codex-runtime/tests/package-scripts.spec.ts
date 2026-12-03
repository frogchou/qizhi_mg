import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { sha256 } from '../src/native-image-store.js';
import { packageScriptTool, temporaryInputTool } from '../src/native-package-scripts.js';
import { inTaskArea, requestDigest } from '../src/native-task-store.js';

const content='print("fixture")\n';
const script={path:'scripts/report.py',content,sha256:sha256(content)};
it('exposes the sealed bytes in the read-only input mount and binds their digest to the request',async()=>{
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
it('reports only observed exits from the named job permission profile and never reports arguments or output',async()=>{
  const call=vi.fn().mockResolvedValue({exitCode:7,stdout:'fixture output',stderr:''});
  const report=vi.fn(), issue=vi.fn(), tool=packageScriptTool([script],{call},report,issue)!;
  await expect(tool.invoke({path:script.path,args:['one argument with spaces']},'call-1')).resolves.toMatchObject({exitCode:7});
  expect(call).toHaveBeenCalledWith('command/exec',expect.objectContaining({cwd:'/work',permissionProfile:'middleground-task',
    command:['/usr/bin/python3','-I','/work/inputs/package/scripts/report.py','one argument with spaces']}));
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
it('bounds temporary inputs, keeps their contents out of paths, and removes them on failure',async()=>{
  const root=await mkdtemp(join(tmpdir(),'mg-script-input-test-'));
  let localPath='';
  try{
    await expect(inTaskArea(root,{packageScripts:[script]},async work=>{
      const tool=temporaryInputTool(work);
      const result=await tool.invoke({content:'fixture-only-secret'},'first') as {path:string};
      expect(result.path).toMatch(/^\/work\/inputs\/\.mg-transient-[^/]+\/input$/);
      expect(result.path).not.toContain('fixture-only-secret');
      localPath=join(work,result.path.slice('/work/'.length));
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
