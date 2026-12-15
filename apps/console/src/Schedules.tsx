import {useCallback,useEffect,useState} from 'react';
import type {TaskApi} from './RetryFailedNode';
import {stateName} from './lib/task-presenter';
import './schedules.css';

type Channel='email'|'feishu';
type Owner={id:string;name:string;email:boolean;feishu:boolean};
type Execution={executionMode?:string|null;failureMessage?:string|null};
type Schedule=Execution & {
  id:string;ownerId:string;ownerName:string;version:number;enabled:boolean;cron:string;goal:string;
  channels:Channel[];nextAt:string;lastAt:string|null;lastState:string|null;error:string|null;updatedBy:string;
};
type Run=Execution & {dueAt:string;startedAt:string;goal:string;taskId:string|null;state:string|null;error:string|null;
  channels:Channel[];email:string;feishu:string};
type List={items:Schedule[];owners:Owner[]};
type Props={api:TaskApi;admin:boolean;onOpenTask:(id:string)=>Promise<void>;onBind:(channel:Channel)=>void};
const labels={email:'邮件',feishu:'飞书'};
const options:Channel[]=['email','feishu'];
const statuses:Record<string,string>={waiting:'等待结果',queued:'排队中',leased:'准备发送',sending:'发送中',sent:'已发送',
  failed:'发送失败',unknown:'回执不明',cancelled:'已取消'};
const time=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',
  hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
const format=(s:string)=>time.format(new Date(s));
const errorText=(e:unknown)=>e instanceof Error?e.message:'操作失败，请重试。';
const endpoint='/v1/schedules';

export function executionStateName(state:string,mode?:string|null) {
  if(mode==='fully_autonomous') {
    if(state==='awaiting_user_input')return '自主处理中';
    if(state==='awaiting_review')return '自主验收中';
  }
  return stateName(state);
}

function RunResult({state,executionMode,error,failureMessage}:Execution & {state:string|null;error:string|null}) {
  const reason=failureMessage||error;
  return <>{executionMode==='fully_autonomous' && '完全自主 · '}{state?executionStateName(state,executionMode):'未生成工单'}
    {reason && <strong className="schedule-failure">{reason}</strong>}</>;
}

export function Schedules({api,admin,onOpenTask,onBind}:Props) {
  const [list,setList]=useState<List>();
  const [editor,setEditor]=useState<Schedule|'new'>();
  const [expanded,setExpanded]=useState('');
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const [revision,setRevision]=useState(0);
  const refresh=useCallback(()=>setRevision(n=>n+1),[]);
  useEffect(()=>{
    let active=true;
    api<List>(endpoint).then(value=>{if(active){setList(value);setError('');}})
      .catch(e=>{if(active)setError(errorText(e));});
    return ()=>{active=false;};
  },[api,revision]);
  const save=async(id:string,changes:object)=>{
    setBusy(true);setError('');
    try {
      await api(endpoint+(id?'/'+id:''),{method:'POST',body:JSON.stringify(changes)});
      setEditor(undefined);refresh();
    } catch(e){setError(errorText(e));}
    finally {setBusy(false);}
  };
  const eligible=list?.owners.filter(o=>o.email||o.feishu)??[];
  return <section className="schedules">
    <header className="schedule-heading">
      <div><h1>定时任务</h1><p>{admin?'全部用户':'我的计划'} · 北京时间（UTC+8）</p></div>
      <div className="schedule-actions">
        <button className="outline-button" disabled={busy} onClick={refresh}>刷新</button>
        <button className="primary-button" disabled={busy||!eligible.length||!!editor} onClick={()=>setEditor('new')}>＋ 新建定时任务</button>
      </div>
    </header>
    <p className="schedule-mode">定时任务仅支持<strong>完全自主</strong>模式，无需人工补充资料、审核或验收。资料不足且无法继续时，本次工单将结束，系统会按所选方式通知失败原因。</p>
    {error && <p role="alert" className="notice">{error}</p>}
    {!list && !error && <p>正在读取计划…</p>}
    {list && !eligible.length && <div className="schedule-info">{admin?'暂无已绑定邮箱或飞书的有效个人令牌。':'请先绑定一种反馈方式。'}
      {!admin && <><button className="text-button" onClick={()=>onBind('email')}>绑定邮箱</button>
        <button className="text-button" onClick={()=>onBind('feishu')}>绑定飞书</button></>}</div>}
    {list && editor && <Editor key={editor==='new'?'new':editor.id} schedule={editor==='new'?undefined:editor}
        owners={list.owners} admin={admin} busy={busy} onBind={onBind} save={save}
        close={()=>{setEditor(undefined);setError('');}}/>}
    {list && !list.items.length && !editor && <div className="schedule-empty"><h2>还没有定时任务</h2>
      <p>设置执行时间和工单内容，中台会按时开单，并将执行结果发到已绑定的邮箱或飞书私聊。</p></div>}
    {list?.items.map(item=>{
      const owner=list.owners.find(o=>o.id===item.ownerId);
      const missing=item.channels.filter(c=>!owner?.[c]);
      return <article className="schedule-item" key={item.id}>
        <div className="schedule-row">
          <div><div className="schedule-meta"><span className={item.enabled?'schedule-active':''}>{item.enabled?'已启用':'已暂停'}</span>
            {admin && <span title={item.ownerId}>{item.ownerName} · {item.ownerId.slice(0,8)}</span>}
            <code>{item.cron}</code><span>{item.channels.map(c=>labels[c]).join('、')}</span></div>
            <h2>{item.goal}</h2>
            <p>{item.enabled?'下次执行 '+format(item.nextAt):'恢复后按计划执行'}
              {item.lastAt && <>　上次 {format(item.lastAt)} · <RunResult state={item.lastState} executionMode={item.executionMode} error={item.error} failureMessage={item.failureMessage}/></>}</p>
            {!!missing.length && <p className="schedule-warning">{owner?missing.map(c=>labels[c]).join('、')+'未绑定':'所属令牌不可用'}</p>}
          </div>
          <div className="schedule-actions">
            <button className="outline-button" aria-expanded={expanded===item.id}
              onClick={()=>setExpanded(expanded===item.id?'':item.id)}>{expanded===item.id?'收起记录':'执行记录'}</button>
            <button className="text-button" disabled={busy||!!editor} onClick={()=>{setEditor(item);window.scrollTo(0,0);}}>编辑</button>
            <button className="text-button" disabled={busy||!!editor} onClick={()=>save(item.id,{enabled:!item.enabled,version:item.version})}>{item.enabled?'暂停':'恢复'}</button>
          </div>
        </div>
        {expanded===item.id && <History key={revision} api={api} id={item.id} onOpenTask={onOpenTask}/>}
      </article>;
    })}
  </section>;
}

function Editor({schedule,owners,admin,busy,onBind,save,close}:{
  schedule?:Schedule;owners:Owner[];admin:boolean;busy:boolean;onBind:Props['onBind'];
  save:(id:string,changes:object)=>Promise<void>;close:()=>void;
}) {
  const [ownerId,setOwner]=useState(schedule?.ownerId??owners.find(o=>o.email||o.feishu)?.id);
  const owner=owners.find(o=>o.id===ownerId);
  const [channels,setChannels]=useState<Channel[]>(schedule?.channels??[owner?.email?'email':'feishu']);
  const [cron,setCron]=useState(schedule?.cron??'0 10 * * *');
  const [goal,setGoal]=useState(schedule?.goal??'');
  return <form className="schedule-editor" onSubmit={e=>{
    e.preventDefault();
    void save(schedule?.id??'',{goal,cron,channels,...(schedule?{version:schedule.version}:admin?{ownerId}:{})});
  }}>
    <h2>{schedule?'编辑定时任务':'新建定时任务'}</h2>
    {admin && <label>所属个人令牌
      <select value={ownerId} disabled={!!schedule} onChange={e=>{setOwner(e.target.value);setChannels([]);}}>
        {!owner && <option value={ownerId}>{schedule?.ownerName}（不可用）</option>}
        {owners.map(o=><option key={o.id} value={o.id} disabled={!o.email&&!o.feishu}>{o.name} · {o.id.slice(0,8)}{!o.email&&!o.feishu?'（未绑定）':''}</option>)}
      </select></label>}
    <div className="schedule-timing"><label>执行时间 · crontab
      <input required value={cron} maxLength={120} onChange={e=>setCron(e.target.value)} aria-describedby="cron-guide"/></label>
      <div className="schedule-actions">{[['每天 10:00','0 10 * * *'],['工作日 09:00','0 9 * * 1-5'],['每周一 09:00','0 9 * * 1']].map(([name,value])=>
        <button type="button" key={value} className="outline-button" aria-pressed={cron===value} onClick={()=>setCron(value)}>{name}</button>)}</div></div>
    <p id="cron-guide">分　时　日　月　星期（0 或 7 为周日）。支持 *、范围、逗号和步长。</p>
    <label>工单内容<textarea required rows={4} maxLength={20000} placeholder="例如，搜索过去 24 小时美国的重要新闻，按主题整理中文简报并附来源链接。" value={goal} onChange={e=>setGoal(e.target.value)}/></label>
    <p>定时工单仅以<strong>完全自主</strong>模式执行，过程中不会请你补充资料、审核或验收。请写清任务目标、必要信息和验收标准。</p>
    <fieldset><legend>反馈方式（可多选）</legend>
      {options.map(c=><span key={c}><label><input type="checkbox" checked={channels.includes(c)}
          disabled={!owner?.[c]&&!channels.includes(c)} onChange={e=>setChannels(e.target.checked?[...channels,c]:channels.filter(v=>v!==c))}/>
        {labels[c]}{c==='feishu'?'私聊':''}{!owner?.[c]?'（未绑定）':''}</label>
        {!admin&&!owner?.[c] && <button className="text-button" type="button" onClick={()=>onBind(c)}>去绑定</button>}</span>)}
    </fieldset>
    <p>自动验收通过后发送结果正文，文件可在工单详情下载。若因资料不足等原因执行失败，将发送失败原因。</p>
    <div className="schedule-actions">
      <button className="primary-button" disabled={busy||!goal.trim()||!channels.length||(!schedule||schedule.enabled)&&channels.some(c=>!owner?.[c])}>{busy?'正在保存…':schedule?'保存修改':'创建并启用'}</button>
      <button type="button" className="outline-button" disabled={busy} onClick={close}>取消</button>
    </div>
  </form>;
}

function History({api,id,onOpenTask}:Pick<Props,'api'|'onOpenTask'>&{id:string}) {
  const [before,setBefore]=useState<string[]>([]);
  const [page,setPage]=useState<{items:Run[];more:boolean}>();
  const [error,setError]=useState('');
  useEffect(()=>{
    let active=true;
    const cursor=before.at(-1);
    setPage(undefined);setError('');
    api<{items:Run[];more:boolean}>(endpoint+'/'+id+'/runs'+(cursor?'?before='+encodeURIComponent(cursor):''))
      .then(v=>{if(active)setPage(v);}).catch(e=>{if(active)setError(errorText(e));});
    return ()=>{active=false;};
  },[api,id,before]);
  return <div className="schedule-history"><h3>执行记录</h3>
    {error && <p role="alert">{error}</p>}
    {!page && !error && <p>正在读取记录…</p>}
    {page && !page.items.length && <p>暂无执行记录。</p>}
    {page?.items.map(run=><div className="schedule-run" key={run.dueAt}>
      <div><strong>计划 {format(run.dueAt)}</strong><p>实际 {format(run.startedAt)}</p></div>
      <div><RunResult state={run.state} executionMode={run.executionMode} error={run.error} failureMessage={run.failureMessage}/><p>{run.goal}</p></div>
      <div>{run.channels.map(c=><p key={c}>{labels[c]} · {statuses[run[c]]??run[c]}</p>)}</div>
      {run.taskId && <button className="text-button" onClick={()=>onOpenTask(run.taskId!).catch(e=>setError(errorText(e)))}>查看工单 →</button>}
    </div>)}
    {!!before.length && <button className="text-button" onClick={()=>setBefore(before.slice(0,-1))}>上一页</button>}
    {page?.more && <button className="text-button" onClick={()=>setBefore([...before,page.items.at(-1)!.dueAt])}>下一页</button>}
  </div>;
}
