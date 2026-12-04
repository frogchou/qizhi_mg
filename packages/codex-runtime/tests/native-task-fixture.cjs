// An unconnected app-server fixture. Tests replace only launch/account plumbing; the production RPC reader sees real stdio.
const fs = require('node:fs');
const path = require('node:path');
const lines = require('node:readline').createInterface({input:process.stdin});
const [work, home, root, mode, allow, search, networkMode] = process.argv.slice(2);
const threadId='thread-actual', turnId='turn-actual', ids={threadId,turnId};
const pixel=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=','base64');
const trace = value => fs.appendFileSync(path.join(root,'wire.jsonl'),JSON.stringify(value)+'\n');
const send = value => process.stdout.write(JSON.stringify(value)+'\n');
const notice = (method,params) => send({method,params});
const item = (phase, item, scope=ids) => notice('item/'+phase,{...scope,item});
const end = (status='completed') => notice('turn/completed',{threadId,turn:{id:turnId,status,items:[],error:null}});
const emitMessage = (text='完成任务。') => item('completed',{id:'msg-final',type:'agentMessage',text,phase:'final_answer'});
const disabled = ['apps','plugins','remote_plugin','hooks','skill_mcp_dependency_install','memories','multi_agent'];
let toolResultCount = 0, dynamic = [];
function artifact(name,bytes) {
  const dest=path.join(work,'outputs',name);
  fs.mkdirSync(path.dirname(dest),{recursive:true});
  fs.writeFileSync(dest,bytes);
}
function image(id, bad=false) {
  const dest=path.join(home,'generated_images',threadId);
  fs.mkdirSync(dest,{recursive:true});
  fs.writeFileSync(path.join(dest,id+'.png'),pixel);
  item('started',{type:'imageGeneration',id,status:'in_progress'});
  item('completed',{type:'imageGeneration',id,status:'completed',savedPath:(bad ? '/work/outputs/' : '/private/generated_images/'+threadId+'/')+id+'.png'});
}
function finish() {
  if (mode === 'hang') return;
  if (mode === 'lost') return process.exit(7);
  if (mode === 'approval') return send({id:40,method:'item/permissions/requestApproval',params:ids});
  if (mode === 'ask') return send({id:42,method:'item/tool/requestUserInput',params:{...ids,itemId:'user-question-1',
    questions:[{id:'length',header:'报告篇幅',question:'需要多长的报告？',options:[{label:'一页'},{label:'三页'}]}]}});
  if (mode === 'temporary-input') return send({id:200,method:'item/tool/call',params:{...ids,callId:'temporary-input-1',
    namespace:'middleground',tool:'create_temporary_input_file',arguments:{content:'fixture-only-secret'}}});
  if (['tool','wrong-scope','undeclared','bad-arguments','tool-failure','duplicate'].includes(mode)) {
    const p={...ids,callId:'business-call-1',namespace:'middleground',tool:mode==='undeclared' ? 'other' : dynamic[0]?.tools[0]?.name,
      arguments:mode==='bad-arguments' ? {topic:3} : {topic:'authorized'}};
    if (mode==='wrong-scope') p.turnId='unrelated-turn';
    send({id:100,method:'item/tool/call',params:p});
    if (mode==='duplicate') send({id:101,method:'item/tool/call',params:p});
    return;
  }
  if (mode === 'files' || mode === 'images' || mode === 'bad-image') {
    item('started',{type:'commandExecution',id:'shell-id',command:'private-command'});
    artifact('result.md','# 文件\n'); artifact('plot.png',pixel);
    item('completed',{type:'commandExecution',id:'shell-id',aggregatedOutput:'private-terminal-output'});
    item('completed',{type:'fileChange',id:'edit-id',changes:[]});
    if (mode==='images') { image('image-a'); image('image-b'); }
    if (mode==='bad-image') image('spoof',true);
    item('completed',{type:'webSearch',id:'search-id',query:'private-search'});
    item('completed',{type:'futureNativeTool',id:'future-tool-id'});
  }
  if (mode === 'links') fs.linkSync(path.join(home,'scope-sentinel'),path.join(work,'outputs','stolen.txt'));
  if (mode === 'forbidden-image') image('unexpected');
  item('completed',{type:'agentMessage',id:'other-message',text:'其他轮次',phase:'final_answer'},{threadId,turnId:'foreign-turn'});
  item('completed',{type:'agentMessage',id:'progress',text:'中途说明',phase:'commentary'});
  emitMessage();
  end();
}
lines.on('line', line => {
  const msg=JSON.parse(line), p=msg.params || {};
  if (!msg.method) {
    trace({response:msg.id,success:msg.result?.success,denied:msg.result?.permissions});
    if (mode==='temporary-input' && msg.id===200 && msg.result?.success) {
      const {path:inputPath}=JSON.parse(msg.result.contentItems[0].text);
      if (typeof inputPath!=='string' || !inputPath.startsWith('/work/inputs/.mg-transient-')) return process.exit(8);
      const local=path.join(work,inputPath.slice('/work/'.length));
      if (fs.readFileSync(local,'utf8')!=='fixture-only-secret') return process.exit(9);
      return send({id:201,method:'item/tool/call',params:{...ids,callId:'run-with-input-1',namespace:'middleground',
        tool:'run_package_script',arguments:{path:'scripts/report.py',args:['--password-file',inputPath]}}});
    }
    if (mode==='temporary-input' && msg.id===201 && msg.result?.success) { emitMessage('临时输入已交给脚本。'); end(); }
    if(msg.id===42 && Object.keys(msg.result?.answers ?? {}).length===0) { emitMessage('已登记问题，正在等待用户答复。'); end(); }
    if ((msg.id===100 || msg.id===101) && msg.result?.success) {
      toolResultCount++;
      if (mode!=='duplicate' || toolResultCount===2) { emitMessage(msg.result.contentItems[0].text); end(); }
    }
    return;
  }
  trace({method:msg.method,...(['thread/start','turn/start','command/exec'].includes(msg.method) ? {params:p} : {})});
  const reply = result => send({id:msg.id,result});
  switch (msg.method) {
    case 'initialize': return reply({codexHome:'/private',platformOs:'linux'});
    case 'config/read': return reply({config:{default_permissions:'middleground-task',web_search:search,cli_auth_credentials_store:'ephemeral',
      permissions:{'middleground-task':{network:{enabled:true,mode:'full',domains:{'*':'allow'},allow_local_binding:mode==='host-network',allow_upstream_proxy:false}}},
      features:{...Object.fromEntries(disabled.map(f=>[f,false])),network_proxy:mode==='unexpected-proxy' || (networkMode==='proxy' && mode!=='missing-proxy'),memories:mode==='account-memories',image_generation:allow==='yes'},mcp_servers:mode==='inherited-mcp' ? {private:{}} : {}}});
    case 'command/exec': {
      if(mode==='temporary-input' && p.command?.[1]==='-I') {
        const inputPath=p.command.at(-1),local=path.join(work,inputPath.slice('/work/'.length));
        return reply({exitCode:fs.readFileSync(local,'utf8')==='fixture-only-secret'?0:1,stdout:'done',stderr:''});
      }
      return reply({exitCode:mode==='insecure' ? 1 : 0,stdout:'task-scope-ok\n',stderr:''});
    }
    case 'account/login/start': return reply({type:'chatgptAuthTokens'});
    case 'account/read': {
      if(mode==='account-http-401')return send({id:msg.id,error:{code:-32603,message:'HTTP 401 Unauthorized: fixture-private-detail'}});
      if(mode==='account-server-timeout-once'){
        try {fs.writeFileSync(path.join(root,'account-server-timeout'),'1',{flag:'wx'});}
        catch(error){if(error.code==='EEXIST')return reply({account:{type:'chatgpt'}});throw error;}
        return send({id:msg.id,error:{code:-32603,message:'account service request timed out: fixture-private-detail'}});
      }
      if(mode==='account-timeout-always')return;
      if(mode==='account-timeout-once'){
        try {fs.writeFileSync(path.join(root,'first-account-timeout'),'1',{flag:'wx'});return;}
        catch(error){if(error.code!=='EEXIST')throw error;}
      }
      return reply({account:mode==='signed-out' ? null : {type:'chatgpt'}});
    }
    case 'skills/list': {
      const enterprise=fs.readdirSync(path.join(work,'.agents','skills'));
      return reply({data:[{cwd:'/work',errors:[],skills:[
        {scope:'system',enabled:true,name:'openai-docs',path:'/private/skills/.system/openai-docs/SKILL.md'},
        {scope:'system',enabled:allow==='yes',name:'imagegen',path:'/private/skills/.system/imagegen/SKILL.md'},
        ...enterprise.map(name=>({scope:'repo',enabled:true,name,path:'/work/.agents/skills/'+name+'/SKILL.md'})),
      ]}]});
    }
    case 'thread/start':
      dynamic=p.dynamicTools;
      return reply({thread:{id:threadId},cwd:'/work',approvalPolicy:'never',activePermissionProfile:{id:'middleground-task'},sandbox:{type:mode==='unconfined-files'?'dangerFullAccess':'workspaceWrite',networkAccess:mode!=='offline-thread'},runtimeWorkspaceRoots:['/work']});
    case 'turn/start':
      if (mode==='turn-timeout') return;
      if (mode==='lost') return process.exit(7);
      if (mode==='early') finish();
      reply({turn:{id:turnId}});
      if (mode!=='early') setImmediate(finish);
      return;
    case 'turn/interrupt': return reply({});
  }
});
