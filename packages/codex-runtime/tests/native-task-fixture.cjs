// An unconnected app-server fixture. Tests replace only launch/account plumbing; the production RPC reader sees real stdio.
const fs = require('node:fs');
const path = require('node:path');
const lines = require('node:readline').createInterface({input:process.stdin});
const [work, home, root, mode, allow, search] = process.argv.slice(2);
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
    if(msg.id===42 && Object.keys(msg.result?.answers ?? {}).length===0) { emitMessage('已登记问题，正在等待用户答复。'); end(); }
    if ((msg.id===100 || msg.id===101) && msg.result?.success) {
      toolResultCount++;
      if (mode!=='duplicate' || toolResultCount===2) { emitMessage(msg.result.contentItems[0].text); end(); }
    }
    return;
  }
  trace({method:msg.method,...(['thread/start','turn/start'].includes(msg.method) ? {params:p} : {})});
  const reply = result => send({id:msg.id,result});
  switch (msg.method) {
    case 'initialize': return reply({codexHome:'/private',platformOs:'linux'});
    case 'config/read': return reply({config:{default_permissions:'middleground-task',web_search:search,cli_auth_credentials_store:'ephemeral',
      features:{...Object.fromEntries(disabled.map(f=>[f,false])),image_generation:allow==='yes'},mcp_servers:mode==='inherited-mcp' ? {private:{}} : {}}});
    case 'command/exec': return reply({exitCode:mode==='insecure' ? 1 : 0,stdout:'task-scope-ok\n',stderr:''});
    case 'account/login/start': return reply({type:'chatgptAuthTokens'});
    case 'account/read': return reply({account:mode==='signed-out' ? null : {type:'chatgpt'}});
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
      return reply({thread:{id:threadId},cwd:'/work',approvalPolicy:'never',activePermissionProfile:{id:'middleground-task'},sandbox:{type:'workspaceWrite',networkAccess:false},runtimeWorkspaceRoots:['/work']});
    case 'turn/start':
      if (mode==='lost') return process.exit(7);
      if (mode==='early') finish();
      reply({turn:{id:turnId}});
      if (mode!=='early') setImmediate(finish);
      return;
    case 'turn/interrupt': return reply({});
  }
});
