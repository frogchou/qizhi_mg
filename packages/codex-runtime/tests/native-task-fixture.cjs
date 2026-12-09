// Local provider substitute. The production launcher starts a real child and exchanges JSON lines over stdio.
const fs = require('node:fs');
const path = require('node:path');
const lines = require('node:readline').createInterface({input:process.stdin});
const [root, mode, ...args] = process.argv.slice(2);
const home=process.env.CODEX_HOME, cwd=process.cwd();
let work, skillRoot;
const threadId=mode==='parallel-images'?'thread-'+process.pid:'thread-actual', turnId='turn-actual', ids={threadId,turnId};
const pixel=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=','base64');
const trace = value => fs.appendFileSync(path.join(root,'wire.jsonl'),JSON.stringify(value)+'\n');
trace({launch:{cwd,home:process.env.HOME,codexHome:home,setting:process.env.TEST_NATIVE_USER_SETTING,args}});
const send = value => process.stdout.write(JSON.stringify(value)+'\n');
const notice = (method,params) => send({method,params});
const item = (phase, item, scope=ids) => notice('item/'+phase,{...scope,item});
const end = (status='completed') => notice('turn/completed',{threadId,turn:{id:turnId,status,items:[],error:null}});
const emitMessage = (text='完成任务。') => item('completed',{id:'msg-final',type:'agentMessage',text,phase:'final_answer'});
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
  item('completed',{type:'imageGeneration',id,status:'completed',savedPath:path.join(bad ? path.join(work,'outputs') : dest,id+'.png')});
}
let payloadPath;
function finish() {
  if (mode === 'hang') return;
  if (mode === 'lost') return process.exit(7);
  if (mode === 'approval') return send({id:40,method:'item/permissions/requestApproval',params:ids});
  if (mode === 'ask') return send({id:42,method:'item/tool/requestUserInput',params:{...ids,itemId:'user-question-1',
    questions:[{id:'length',header:'报告篇幅',question:'需要多长的报告？',options:[{label:'一页'},{label:'三页'}]}]}});
  if (['temporary-input','correct-input'].includes(mode)) return send({id:200,method:'item/tool/call',params:{...ids,callId:'temporary-input-1',
    namespace:'middleground',tool:'create_temporary_input_file',arguments:{content:'fixture-only-secret'}}});
  if (['tool','wrong-scope','undeclared','bad-arguments','tool-failure','duplicate'].includes(mode)) {
    const p={...ids,callId:'business-call-1',namespace:'middleground',tool:mode==='undeclared' ? 'other' : dynamic[0]?.tools[0]?.name,
      arguments:mode==='bad-arguments' ? {topic:3} : {topic:'authorized'}};
    if (mode==='wrong-scope') p.turnId='unrelated-turn';
    send({id:100,method:'item/tool/call',params:p});
    if (mode==='duplicate') send({id:101,method:'item/tool/call',params:p});
    return;
  }
  if (mode === 'absolute-links' || mode === 'absolute-declarations') {
    const name='报告 (1).csv', absolute=path.join(work,'outputs',name), other=path.join(work,'inputs',name);
    artifact(name,'data'); artifact('checks/meta.json',JSON.stringify({sha256:require('node:crypto').createHash('sha256').update('data').digest('hex'),bytes:4}));
    const links='[下载](<'+absolute+'>) [其他]('+path.join(work,'outputs','missing.csv')+')';
    emitMessage(mode==='absolute-links' ? links+'\n原文 '+absolute : JSON.stringify({
      deliverables:[{name:absolute,inspection:path.join(work,'outputs','checks','meta.json')}],
      review:links,fields:{quote:absolute,unrelated:other},
    }));
    end();return;
  }
  if (['files','images','bad-image','parallel-images'].includes(mode)) {
    item('started',{type:'commandExecution',id:'shell-id',command:'private-command'});
    artifact('result.md','# 文件\n'); artifact('plot.png',pixel);
    item('completed',{type:'commandExecution',id:'shell-id',aggregatedOutput:'private-terminal-output'});
    item('completed',{type:'fileChange',id:'edit-id',changes:[]});
    if (mode==='images' || mode==='parallel-images') { image('image-a'); image('image-b'); }
    if (mode==='bad-image') image('spoof',true);
    item('completed',{type:'webSearch',id:'search-id',query:'private-search'});
    item('completed',{type:'futureNativeTool',id:'future-tool-id'});
  }
  if (mode === 'links') { const source=path.join(home,'source.txt'); fs.writeFileSync(source,'fixture'); fs.linkSync(source,path.join(work,'outputs','stolen.txt')); }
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
    if (['temporary-input','correct-input'].includes(mode) && msg.id===200 && msg.result?.success) {
      const {path:inputPath}=JSON.parse(msg.result.contentItems[0].text);
      if (typeof inputPath!=='string' || !inputPath.startsWith(path.join(work,'inputs','.mg-transient-'))) return process.exit(8);
      if (fs.readFileSync(inputPath,'utf8')!=='fixture-only-secret') return process.exit(9);
      payloadPath=inputPath;
      if(mode==='correct-input')return send({id:202,method:'item/tool/call',params:{...ids,callId:'bad-path',namespace:'middleground',
        tool:'run_package_script',arguments:{path:'scripts/report.py',args:['--payload-file',null]}}});
      return send({id:201,method:'item/tool/call',params:{...ids,callId:'run-with-input-1',namespace:'middleground',
        tool:'run_package_script',arguments:{path:'scripts/report.py',args:['--password-file',inputPath]}}});
    }
    if(mode==='correct-input'&&msg.id===202){
      const issue=JSON.parse(msg.result.contentItems[0].text);
      if(msg.result.success||issue.code!=='invalid_arguments'||issue.field!=='/args/1'||issue.executed!==false||!issue.retryable)process.exit(11);
      return send({id:201,method:'item/tool/call',params:{...ids,callId:'fixed-path',namespace:'middleground',
        tool:'run_package_script',arguments:{path:'scripts/report.py',args:['--payload-file',payloadPath]}}});
    }
    if(mode==='bad-arguments'&&msg.id>=100&&msg.id<103&&!msg.result?.success){
      const issue=JSON.parse(msg.result.contentItems[0].text);
      if(!issue.retryable||issue.field!=='/topic')return process.exit(12);
      return send({id:msg.id+1,method:'item/tool/call',params:{...ids,callId:'retry-'+msg.id,namespace:'middleground',
        tool:'lookup',arguments:{topic:3}}});
    }
    if (['temporary-input','correct-input'].includes(mode) && msg.id===201 && msg.result?.success) { emitMessage('临时输入已交给脚本。'); end(); }
    if(msg.id===42 && Object.keys(msg.result?.answers ?? {}).length===0) { emitMessage('已登记问题，正在等待用户答复。'); end(); }
    if ((msg.id===100 || msg.id===101) && msg.result?.success) {
      toolResultCount++;
      if (mode!=='duplicate' || toolResultCount===2) { emitMessage(msg.result.contentItems[0].text); end(); }
    }
    return;
  }
  trace({method:msg.method,...(['thread/start','turn/start','command/exec','skills/extraRoots/set'].includes(msg.method) ? {params:p} : {})});
  const reply = result => send({id:msg.id,result});
  switch (msg.method) {
    case 'initialize': return reply({codexHome:home,platformOs:process.platform});
    case 'command/exec': {
      const inputPath=JSON.parse(fs.readFileSync(p.command.at(-1),'utf8')).at(-1);
      return reply({exitCode:fs.readFileSync(inputPath,'utf8')==='fixture-only-secret'?0:1,stdout:'done',stderr:''});
    }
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
      return reply({requiresOpenaiAuth:mode!=='custom-provider',account:mode==='custom-provider'||mode==='signed-out' ? null : {type:mode==='api-key'?'apiKey':'chatgpt'}});
    }
    case 'skills/extraRoots/set': skillRoot=p.extraRoots[0];return reply({});
    case 'skills/list': {
      const enterprise=skillRoot ? fs.readdirSync(skillRoot) : [];
      return reply({data:[{cwd:p.cwds[0],errors:[],skills:[
        {scope:'user',enabled:true,name:'personal.skill',path:path.join(home,'skills','personal.skill','SKILL.md')},
        ...enterprise.map(name=>({scope:'user',enabled:true,name,path:path.join(skillRoot,name,'SKILL.md')})),
      ]}]});
    }
    case 'thread/start':
      dynamic=p.dynamicTools;work=p.cwd;
      return reply({thread:{id:threadId},cwd:p.cwd,approvalPolicy:p.approvalPolicy,
        sandbox:{type:p.sandbox==='danger-full-access'?'dangerFullAccess':'workspaceWrite'}});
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
