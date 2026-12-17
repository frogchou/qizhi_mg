import { Activity, type ChangeEvent, type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import './task-activity.css';
import './task-inputs.css';
import './task-delivery.css';
import { TokenManagement, type AccessToken } from './TokenManagement';
import { FeishuBinding } from './FeishuBinding';
import { EmailBinding } from './EmailBinding';
import { Schedules, executionStateName } from './Schedules';
import { Transactions } from './Transactions';
import { KnowledgeAccess } from './KnowledgeAccess';
import { DeliveryBody } from './DeliveryBody';
import { AgentAssembly } from './AgentAssembly';
import { RetryFailedNode, type TaskApi } from './RetryFailedNode';
import { CapabilityHistory, TaskScope, DatasetScope, type CapabilityCall, type CapabilityOption } from './TaskCapabilities';
import type { TaskDelivery } from './lib/delivery-presenter';
import { createTaskEventStream, type TaskStreamStatus } from './lib/task-event-stream';
import { presentTask, stateTone, type TaskPresentation } from './lib/task-presenter';
import { buildApiHeaders, taskReviewRequest, type WorkflowStage } from './lib/workflow';

type Task = { id: string; goal: string; state: string; sourceSystem?: string; acceptanceMode?: string; executionMode?: string; createdAt: string; updatedAt: string };
type Agent = { agentId: string; displayName: string; version: string; status: string };
type RespondToInteraction = (interactionId: string, response: Record<string, unknown>, message?: string, files?: File[]) => Promise<void> | void;
type ReviewRound = {
  id:string; round:number; decision:string|null; revision_number?:number;
  criteria:Array<{id:string;requirement:string;priority:string;basis:string}>;
  assessment:{items:Array<{id:string;status:string;reason:string;evidenceIds:string[];warning?:boolean}>;warning?:string;reportedGaps:string[];error?:string;evidence:Array<{id:string;source:string;text:string}>};
};
type TaskDetail = {
  isAssemblyTrial?: boolean;
  intakeChatType?: 'group' | 'p2p';
  currentReviewId?: string | null;
  capabilityCalls?:CapabilityCall[];
  acceptanceRounds?:ReviewRound[];
  task: Task & Record<string, unknown> & {execution_mode?: string; autonomy_failure_message?: string | null};
  planSummary?: unknown;
  delivery?: TaskDelivery;
  revisions?: Array<Record<string, unknown>>;
  plans?: Array<Record<string, unknown>>;
  nodes: Array<Record<string, unknown>>;
  attempts: Array<Record<string, unknown>>;
  events: Array<Record<string, unknown>>;
  activities: Array<Record<string, unknown>>;
  artifacts?: Array<Record<string, unknown>>;
  inputs?: Array<Record<string, unknown>>;
  interactions?: Array<Record<string, unknown>>;
  workflow: WorkflowStage[];
};

export function App() {
  const [token, setToken] = useState(() => sessionStorage.getItem('mg-admin-token') ?? '');
  const [draftToken, setDraftToken] = useState('');
  const [loginNotice,setLoginNotice] = useState('');
  const logout = useCallback((previous:string, message = '') => {
    if (sessionStorage.getItem('mg-admin-token') !== previous) return;
    sessionStorage.removeItem('mg-admin-token');
    setToken(''); setDraftToken(''); setLoginNotice(message);
  },[]);
  if (!token) return <LoginScreen draftToken={draftToken} notice={loginNotice} onDraftTokenChange={setDraftToken} onSubmit={event => {
    event.preventDefault();
    const next = draftToken.trim();
    if (!next) return;
    sessionStorage.setItem('mg-admin-token',next);
    setToken(next); setDraftToken(''); setLoginNotice('');
  }}/>;
  return <SignedInConsole key={token} token={token} logout={logout}/>;
}

function SignedInConsole({token,logout}: {token:string;logout:(token:string,message?:string)=>void}) {
  const [identity,setIdentity] = useState<AccessToken|null>(null);
  const admin = identity?.role === 'admin';
  const [tasks, setTasks] = useState<Task[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [page,setPage] = useState<'tasks'|'transactions'|'schedules'|'assembly'|'tokens'|'knowledge'|'feishu'|'email'>('tasks');
  const [transactionId, setTransactionId] = useState('');
  const [options,setOptions] = useState<CapabilityOption[]>([]);
  const [selectedId, setSelectedId] = useState<string>('');
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [notice, setNotice] = useState('');
  const [stoppingId, setStoppingId] = useState('');
  const answerAttempt = useRef<{id:string; body:string; key:string} | null>(null);
  const stagedAnswers = useRef(new WeakMap<File, {taskId: string; id: string}>());
  const [streamStatus, setStreamStatus] = useState<TaskStreamStatus>('disconnected');
  const [now, setNow] = useState(() => Date.now());
  const [preview, setPreview] = useState<{ fileName: string; content: string } | null>(null);

  const api = useCallback(async <T,>(path: string, options?: RequestInit): Promise<T> => {
    const hasJsonBody = options?.body !== undefined && options.body !== null && !(options.body instanceof FormData);
    const response = await fetch(path, { ...options, headers: { ...buildApiHeaders(token, hasJsonBody), ...(options?.headers ?? {}) } });
    if (response.status === 401) {
      logout(token,'令牌无效、已停用或已到期。');
      throw new Error('请重新登录。');
    }
    if (!response.ok) {
      const message = await response.text();
      let detail: string | undefined;
      try { detail = JSON.parse(message).message; } catch { /* Non-JSON error response. */ }
      throw new Error(detail || message || `请求失败（${response.status}）`);
    }
    if (response.status === 204) return null as T;
    return response.json() as Promise<T>;
  }, [token,logout]);

  const updateDetail = useCallback(async (taskId: string, select = true) => {
    const next = await api<TaskDetail>(`/v1/tasks/${taskId}`);
    if (select) setSelectedId(taskId);
    setDetail((current) => select || current?.task.id === taskId ? next : current);
    setTasks((current) => current.map((task) => task.id === taskId ? {
      ...task,
      executionMode: next.task.execution_mode ?? task.executionMode,
      state: typeof next.task.state === 'string' ? next.task.state : task.state,
      updatedAt: typeof next.task.updated_at === 'string' ? next.task.updated_at : task.updatedAt,
    } : task));
    return next;
  }, [api]);

  const loadDetail = useCallback(async (taskId: string) => updateDetail(taskId), [updateDetail]);

  const refresh = useCallback(async (preferredTaskId?: string) => {
    if (!token) return;
    try {
      const principal = await api<AccessToken>('/v1/session');
      setIdentity(principal);
      const [nextTasks, nextAgents, nextOptions] = await Promise.all([api<Task[]>('/v1/tasks'), principal.role === 'admin' ? api<Agent[]>('/v1/agents') : [], api<CapabilityOption[]>('/v1/tasks/capability-options')]);
      setOptions(nextOptions);
      setTasks(nextTasks);
      setAgents(nextAgents);
      const nextId = preferredTaskId || selectedId || nextTasks[0]?.id;
      if (nextId) {
        await updateDetail(nextId);
      } else {
        setDetail(null);
      }
      setNotice('');
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '无法加载控制台数据。');
    }
  }, [api, selectedId, token, updateDetail]);

  useEffect(() => {
    if (token) void refresh();
  // Loading the signed-in console is deliberate; subsequent updates use the task SSE stream.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  useEffect(() => {
    if (!token || !selectedId) {
      setStreamStatus('disconnected');
      return;
    }
    let refreshTimer: number | undefined;
    const refreshSelectedTask = () => {
      if (refreshTimer !== undefined) return;
      refreshTimer = window.setTimeout(() => {
        refreshTimer = undefined;
        void updateDetail(selectedId, false).catch((error: unknown) => setNotice(error instanceof Error ? error.message : '无法更新任务详情。'));
      }, 120);
    };
    const stream = createTaskEventStream({
      taskId: selectedId,
      getTicket: () => api<{ ticket: string }>(`/v1/tasks/${selectedId}/events/stream-ticket`, { method: 'POST' }),
      onStatus: setStreamStatus,
      onSnapshot: refreshSelectedTask,
      onActivity: (activity) => {
        setDetail((current) => {
          if (!current || current.task.id !== selectedId) return current;
          const id = activity.id;
          const existing = current.activities ?? [];
          if (existing.some((item) => item.id === id)) return current;
          return { ...current, activities: [...existing, activity] };
        });
        refreshSelectedTask();
      },
      onError: (message) => setNotice(message),
    });
    return () => {
      if (refreshTimer !== undefined) window.clearTimeout(refreshTimer);
      stream.close();
    };
  }, [api, selectedId, token, updateDetail]);

  useEffect(() => {
    const active = detail?.task.state === 'planning' || detail?.nodes.some((node) => ['running', 'leased', 'leasing'].includes(String(node.state)));
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [detail]);

  async function taskCreated(taskId: string, files: number) {
    await refresh(taskId);
    setPage('tasks');
    setNotice('需求已提交：' + taskId.slice(0, 8) + (files ? '，已冻结 ' + files + ' 项资料' : ''));
  }

  async function downloadShared(path: string, fileName: string) {
    const response = await fetch(path, { headers: buildApiHeaders(token) });
    if (response.status === 401) logout(token, '请重新登录。');
    if (!response.ok) throw new Error('文件暂时不可用，请刷新事务后重试。');
    const url = URL.createObjectURL(await response.blob());
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = fileName;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  }

  async function approveAgent(agent: Agent) {
    try {
      await api(`/v1/agents/${agent.agentId}/versions/${agent.version}/approve`, { method: 'POST' });
      setNotice(`${agent.displayName} ${agent.version} 已批准，正在自检。`);
      await refresh(detail?.task.id);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '审批失败。');
    }
  }

  async function approveTask() {
    if (!detail) return;
    try {
      await api(`/v1/tasks/${detail.task.id}/approve`, { method: 'POST' });
      setNotice('已确认验收结果。');
      await refresh(detail.task.id);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '确认验收失败。');
    }
  }

  async function stopTask(id: string) {
    setStoppingId(id);
    try {
      await api(`/v1/tasks/${id}/stop`, { method: 'POST' });
      await refresh(id);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '停止任务失败，可重试。');
    } finally { setStoppingId(''); }
  }

  async function reviewTask(decision: 'accept' | 'rework' | 'supplement') {
    if (!detail) return;
    if (decision === 'rework' && !window.confirm('将保留当前交付版本，并携带质检意见重新生成。确认继续？')) return;
    try {
      await api(`/v1/tasks/${detail.task.id}/review`, taskReviewRequest(detail, decision));
      setNotice(decision === 'supplement' ? '已提交补查请求。' : decision === 'rework' ? '已发起返工。' : '已确认当前交付。');
      await refresh(detail.task.id);
    }
    catch (error) { setNotice(error instanceof Error ? error.message : '人工决定提交失败。'); }
  }

  async function artifactRequest(artifact: TaskPresentation['artifacts'][number]): Promise<Response> {
    if (!detail) throw new Error('未选择任务。');
    const response = await fetch(`/v1/tasks/${detail.task.id}/artifacts/${artifact.id}`, { headers: buildApiHeaders(token) });
    if (!response.ok) throw new Error((await response.text()) || `产物请求失败（${response.status}）`);
    return response;
  }

  async function downloadArtifact(artifact: TaskPresentation['artifacts'][number]) {
    try { const response = await artifactRequest(artifact); const url = URL.createObjectURL(await response.blob()); const anchor = document.createElement('a'); anchor.href = url; anchor.download = artifact.fileName; document.body.appendChild(anchor); anchor.click(); anchor.remove(); URL.revokeObjectURL(url); } catch (error) { setNotice(error instanceof Error ? error.message : '产物下载失败。'); }
  }

  async function previewArtifact(artifact: TaskPresentation['artifacts'][number]) {
    try { const response = await artifactRequest(artifact); setPreview({ fileName: artifact.fileName, content: await response.text() }); } catch (error) { setNotice(error instanceof Error ? error.message : '无法预览产物。'); }
  }

  async function downloadInput(input: TaskPresentation['inputs'][number]) {
    if (!detail) return;
    try {
      const response = await fetch(`/v1/tasks/${detail.task.id}/inputs/${input.id}/download`, { headers: buildApiHeaders(token) });
      if (!response.ok) throw new Error((await response.text()) || `资料下载失败（${response.status}）`);
      const url = URL.createObjectURL(await response.blob()); const anchor = document.createElement('a'); anchor.href = url; anchor.download = input.originalFilename || input.displayName; document.body.appendChild(anchor); anchor.click(); anchor.remove(); URL.revokeObjectURL(url);
    } catch (error) { setNotice(error instanceof Error ? error.message : '资料下载失败。'); }
  }

  async function respondInteraction(interactionId: string, response: Record<string, unknown>, message?: string, files: File[] = []) {
    if (!detail) return;
    try {
      const taskId = detail.task.id;
      const inputIds: string[] = [];
      for (const file of files) {
        let staged = stagedAnswers.current.get(file);
        if (staged?.taskId !== taskId) {
          const form = new FormData();
          form.append('file', file, file.name);
          const {upload} = await api<{upload: {id: string}}>(`/v1/tasks/${taskId}/inputs/uploads`, {method: 'POST', body: form});
          staged = {taskId, id: upload.id};
          stagedAnswers.current.set(file, staged);
        }
        inputIds.push(staged.id);
      }
      const body = JSON.stringify({response, ...(message ? {message} : {}), ...(inputIds.length ? {inputIds} : {})});
      // Web Crypto digest is unavailable on intranet HTTP. Reuse the key for a retry of the same answer.
      if (answerAttempt.current?.id !== interactionId || answerAttempt.current.body !== body) {
        const key = 'console-' + crypto.getRandomValues(new Uint32Array(4)).join('-');
        answerAttempt.current = {id:interactionId,body,key};
      }
      const key = answerAttempt.current.key;
      await api(`/v1/tasks/${taskId}/interactions/${interactionId}/respond`, {method: 'POST', headers: {'Idempotency-Key': key}, body});
      answerAttempt.current = null;
      setNotice('已提交回答，正在恢复任务。');
      await refresh(detail.task.id);
    } catch (error) { setNotice(error instanceof Error ? error.message : '回答提交失败。'); }
  }

  const pendingAgents = useMemo(() => agents.filter((agent) => agent.status === 'pending_review'), [agents]);
  useEffect(() => {
    if (!identity?.expiresAt) return;
    const timer = window.setTimeout(() => {
      void api<AccessToken>('/v1/session').then(setIdentity).catch(e=>setNotice(e.message));
    }, Math.min(2147483647,Math.max(1,Date.parse(identity.expiresAt)-Date.now()+1)));
    return () => window.clearTimeout(timer);
  },[identity,api]);

  return <main className={page === 'schedules' ? 'console-shell schedule-view' : page === 'knowledge' || page === 'feishu' || page === 'email' ? 'console-shell account-view' : page === 'transactions' ? 'console-shell tx-view' : 'console-shell'}>
    <header className="console-topbar">
      <div className="brand"><span className="brand-mark">◇</span><span>企业级 AI 智能体编排控制台</span></div>
      <nav aria-label="主导航"><button className={page==='tasks'?'active':''} onClick={()=>setPage('tasks')}>任务执行</button><button disabled={!identity} className={page==='schedules'?'active':''} onClick={()=>setPage('schedules')}>定时任务</button><button disabled={!identity} className={page==='transactions'?'active':''} onClick={()=>setPage('transactions')}>事务</button><button className={page==='knowledge'?'active':''} onClick={()=>setPage('knowledge')}>知识库</button>{identity?.role === 'user' && <>
        <button className={page === 'feishu' ? 'active' : ''} onClick={() => setPage('feishu')}>绑定飞书</button>
        <button className={page === 'email' ? 'active' : ''} onClick={() => setPage('email')}>绑定邮箱</button>
      </>}{admin && <><button className={page==='assembly'?'active':''} onClick={()=>setPage('assembly')}>智能体组装</button><button className={page==='tokens'?'active':''} onClick={()=>setPage('tokens')}>Token 管理</button></>}</nav>
      <div className="top-actions"><span className="online"><i />{identity?.name ?? '连接中'}</span><button className="text-button" onClick={() => logout(token)}>退出</button></div>
    </header>

    {page === 'schedules' && identity && <Schedules api={api} admin={admin} onBind={setPage}
      onOpenTask={async id=>{
        const [,recent]=await Promise.all([loadDetail(id),api<Task[]>('/v1/tasks')]);
        setTasks(recent);setPage('tasks');
        requestAnimationFrame(()=>document.querySelector('.execution-panel')?.scrollIntoView({block:'start'}));
      }}/>}
    {page === 'transactions' && identity && <Transactions api={api} me={identity.id} selectedId={transactionId}
      onSelect={setTransactionId} onDownload={downloadShared}
      onOpenTask={async id => { await loadDetail(id); setPage('tasks'); }}
      renderComposer={(id, version) => <TaskComposer key={id} api={api} options={options} transactionId={id}
        version={version} onCreated={taskCreated}/>}/>}
    <aside className="task-sidebar" hidden={page==='transactions'||page==='schedules'}>
      <div className="sidebar-heading"><h1>任务列表</h1><button className="primary-button compact" onClick={() => {setPage('tasks');requestAnimationFrame(()=>document.getElementById('goal')?.focus());}}>＋ 新建任务</button></div>
      <label className="search-placeholder"><span>⌕</span><input aria-label="筛选任务" placeholder="搜索任务（名称/编号/关键词）" /></label>
      <div className="task-filter"><span>{admin ? '全部任务' : '我的工单'}</span><span>最近更新</span></div>
      {notice && <p className="notice" role="status">{notice}</p>}
      <div className="task-list">{tasks.map((task) => <button key={task.id} className={`task-card ${selectedId === task.id ? 'selected' : ''}`} onClick={() => {setPage('tasks');void loadDetail(task.id);}}>
        <strong title={task.goal}>{task.goal}</strong><small><Status state={task.state} />{executionStateName(task.state, task.executionMode)} · {task.executionMode === 'fully_autonomous' && '完全自主 · '}{task.sourceSystem === 'scheduled' && '定时工单 · '}{task.sourceSystem === 'email' && '邮件工单 · '}{formatTime(task.updatedAt)}</small>
      </button>)}{!tasks.length && <p className="empty-copy">尚无任务。提交第一条需求信号后将在此显示。</p>}</div>
      {admin && <section className="agent-review"><div className="list-label">待审批智能体</div>{pendingAgents.map((agent) => <div className="agent-card" key={`${agent.agentId}-${agent.version}`}><div><strong>{agent.displayName}</strong><small>{agent.agentId} · {agent.version}</small></div><button className="outline-button" onClick={() => void approveAgent(agent)}>批准</button></div>)}{!pendingAgents.length && <p className="empty-copy">没有待审批的智能体版本。</p>}</section>}
    </aside>

    <section className="execution-main" hidden={page==='transactions'||page==='schedules'}>
      <Activity mode={page==='tasks' ? 'visible' : 'hidden'}>
        <TaskComposer api={api} options={options} onCreated={taskCreated}/>
      </Activity>
      {page==='transactions'||page==='schedules' ? null :
      page==='email' && identity?.role === 'user' ? <EmailBinding api={api}/> : page==='feishu' && identity?.role === 'user' ? <FeishuBinding api={api}/> : page==='knowledge' ? <KnowledgeAccess api={api}/> : page==='tokens' && admin ? <TokenManagement api={api}/> : page==='assembly' && admin ? <AgentAssembly api={api} onPublished={()=>void refresh()} /> : <>
      {!detail?.isAssemblyTrial && !detail?.intakeChatType && typeof detail?.task.transaction_id === 'string' && <button className="outline-button tx-back" onClick={()=>{
        setTransactionId(String(detail.task.transaction_id));
        setPage('transactions');
      }}>← 查看所属事务</button>}
      {detail ? <ExecutionPanel detail={detail}
        retryApi={detail.task.id === selectedId ? api : undefined}
        onRetried={(id) => void updateDetail(id, false).catch((error: unknown) => setNotice(error instanceof Error ? error.message : '无法更新重试后的任务详情。'))} stopping={stoppingId === detail.task.id} onStop={() => void stopTask(detail.task.id)} streamStatus={streamStatus} currentTime={now} onApprove={() => void reviewTask('accept')} onSupplement={() => void reviewTask('supplement')} onRework={() => void reviewTask('rework')} onRespondInteraction={respondInteraction} onDownload={(artifact) => void downloadArtifact(artifact)} onPreview={(artifact) => void previewArtifact(artifact)} onDownloadInput={(input) => void downloadInput(input)} /> : <EmptyExecution />}
      </>}
    </section>
    {preview && <ArtifactPreview preview={preview} onClose={() => setPreview(null)} />}
  </main>;
}

type TaskComposerProps = {
  api: TaskApi;
  options: CapabilityOption[];
  transactionId?: string;
  version?: number;
  onCreated: (taskId: string, files: number) => Promise<void>;
};

export function TaskComposer({ api, options, transactionId, version, onCreated }: TaskComposerProps) {
  const [scope, setScope] = useState<string[] | undefined>();
  const [datasetScope, setDatasetScope] = useState<string[] | undefined>();
  const [goal, setGoal] = useState('');
  const [acceptanceMode, setAcceptanceMode] = useState<'platform_auto' | 'human_review'>('platform_auto');
  const [inputFiles, setInputFiles] = useState<File[]>([]);
  const [uploadStatus, setUploadStatus] = useState('');
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [draftVersion, setDraftVersion] = useState(version);
  const submission = useRef<{body:string; key:string} | null>(null);
  const staged = useRef(new WeakMap<File,string>());
  const goalId = transactionId ? 'order-goal' : 'goal';
  const fileId = transactionId ? 'order-files' : 'task-input-files';

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (loading || !goal.trim()) return;
    if (version !== draftVersion && !window.confirm('参与范围或负责人已变更。请核对当前的参与人，再确认是否提交工单。')) return;
    setDraftVersion(version);
    setErrorMessage('');
    setLoading(true);
    try {
      const inputIds: string[] = [];
      for (const [index, file] of inputFiles.entries()) {
        const cached = staged.current.get(file);
        if (cached) { inputIds.push(cached); continue; }
        setUploadStatus(`正在上传资料 ${index + 1}/${inputFiles.length}：${file.name}`);
        const form = new FormData();
        form.append('file', file, file.name);
        const uploaded = await api<{ upload: { id: string } }>('/v1/task-inputs/uploads', { method: 'POST', body: form });
        if (transactionId) staged.current.set(file, uploaded.upload.id);
        inputIds.push(uploaded.upload.id);
      }
      setUploadStatus(inputIds.length ? '正在冻结任务资料…' : '');
      const path = transactionId ? '/v1/transactions/' + transactionId + '/tasks' : '/v1/tasks';
      const body = JSON.stringify({goal:goal.trim(), acceptanceMode, inputIds, authorizedCapabilities:scope,
        authorizedDatasetIds:datasetScope, sourceSystem:'console', version});
      if (transactionId && submission.current?.body !== body) {
        const key = 'console-' + crypto.getRandomValues(new Uint32Array(4)).join('-');
        submission.current = {body,key};
      }
      const headers = submission.current ? {'Idempotency-Key':submission.current.key} : undefined;
      const task = await api<{ taskId: string }>(path, { method:'POST', body, headers });
      submission.current = null;
      staged.current = new WeakMap();
      setScope(undefined);
      setDatasetScope(undefined);
      setGoal('');
      setInputFiles([]);
      setUploadStatus('');
      await onCreated(task.taskId, inputIds.length);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : '需求提交失败。');
    } finally {
      setLoading(false);
      setUploadStatus('');
    }
  }

  function addInputFiles(event: ChangeEvent<HTMLInputElement>) {
    const incoming = Array.from(event.target.files ?? []);
    if (!incoming.length) return;
    setInputFiles((current) => [...current, ...incoming].filter((file, index, files) => files.findIndex((item) => item.name === file.name && item.size === file.size && item.lastModified === file.lastModified) === index));
    event.target.value = '';
  }

  return <form className="new-task-form" onSubmit={submit}>
      <label htmlFor={goalId}>{transactionId ? '工单目标' : '输入需求信号'}</label>
      <textarea id={goalId} required disabled={loading} value={goal} onChange={(event) => setGoal(event.target.value)} placeholder="例如：基于知识库中的 438c 项目资料，生成一份项目介绍 PPT" />
      <div className="task-input-picker"><label htmlFor={fileId} className="outline-button">＋ 附加本任务资料</label><input id={fileId} disabled={loading} type="file" multiple onChange={addInputFiles} /><span>{transactionId ? '附件和生成文件会自动共享给事务参与人。' : '提交后随工单保存。'}</span></div>
      {inputFiles.length > 0 && <ul className="pending-input-list">{inputFiles.map((file) => <li key={`${file.name}-${file.size}-${file.lastModified}`}><span>▣</span><div><strong>{file.name}</strong><small>{formatBytes(file.size)}</small></div><button type="button" className="text-button" disabled={loading} onClick={() => setInputFiles((current) => current.filter((item) => item !== file))}>移除</button></li>)}</ul>}
      {errorMessage && <p className="notice" role="alert">{errorMessage}</p>}
      {uploadStatus && <p className="upload-status" role="status">{uploadStatus}</p>}
      <TaskScope options={options} selected={scope} change={setScope}/>
      <DatasetScope api={api} selection={datasetScope} change={setDatasetScope}/>
      <div className="form-footer"><label className="review-choice"><input type="checkbox" checked={acceptanceMode === 'human_review'} onChange={(event) => setAcceptanceMode(event.target.checked ? 'human_review' : 'platform_auto')} />完成后由人工确认验收</label><button className="primary-button" disabled={loading}>{loading ? '中台正在接收…' : transactionId ? '提交工单' : '提交需求'}</button></div>
    </form>;
}

export function ExecutionPanel({ detail, retryApi, onRetried, onSupplement, onStop, stopping, streamStatus = 'disconnected', currentTime = Date.now(), onApprove, onRework = () => undefined, onRespondInteraction = () => undefined, onDownload = () => undefined, onPreview = () => undefined, onDownloadInput = () => undefined }: { detail: TaskDetail; retryApi?: TaskApi; onRetried?: (taskId: string) => void; onSupplement?: () => void; onStop?: () => void; stopping?: boolean; streamStatus?: TaskStreamStatus; currentTime?: number; onApprove: () => void; onRework?: () => void; onRespondInteraction?: RespondToInteraction; onDownload?: (artifact: TaskPresentation['artifacts'][number]) => void; onPreview?: (artifact: TaskPresentation['artifacts'][number]) => void; onDownloadInput?: (input: TaskPresentation['inputs'][number]) => void }) {
  const [consoleOpen, setConsoleOpen] = useState(false);
  const presentation = presentTask(detail, currentTime);
  const mode = detail.task.execution_mode ?? detail.task.executionMode;
  const autonomous = mode === 'fully_autonomous';
  const failure = autonomous && detail.task.autonomy_failure_message;
  const summary = (message: string) => autonomous && message === '质量验收未通过，正在等待返工或人工决定。' ? '质量验收未通过。' : message;
  const sharedFiles = !!detail.task.transaction_id && !detail.isAssemblyTrial && !detail.intakeChatType &&
    !['email', 'feishu'].includes(String(detail.task.source_system));
  const directAnswer = (detail.planSummary as { mode?: string } | undefined)?.mode === 'direct_answer';
  const canStop = ['received','planning','planned','running','awaiting_user_input','awaiting_review','stopping'].includes(presentation.state);
  const revisionNumber = Number(detail.task.revision_number ?? detail.task.revisionNumber ?? 1);
  const review = detail.acceptanceRounds?.filter(round => Number(round.revision_number ?? 1) === revisionNumber).at(-1);
  const canApprove = !autonomous && presentation.state === 'awaiting_review';
  const hasGaps = review && (review.assessment.error || review.assessment.reportedGaps.length || review.assessment.items.some(i=>i.status!=='met'));
  const canRework = canApprove && presentation.quality?.passed === false;
  return <section className="execution-panel">
    <header className="execution-header">
      <div className="execution-heading">
        <div className="eyebrow">{detail.intakeChatType === 'group'
          ? <span title="同群已绑定用户可发起工单，共享群资料和已交付结果。个人资料和工单详情不随群共享。">飞书群事务 · 群内共享</span>
          : detail.task.source_system === 'email' ? '邮件工单' : detail.task.source_system === 'scheduled' ? '定时工单' : '任务执行'}{autonomous && ' · 完全自主'}</div>
        <h2 title={presentation.title}>{presentation.title}</h2>
        <p>任务编号：{detail.task.id.slice(0, 8)} · 创建于 {formatDate(detail.task.createdAt ?? detail.task.created_at)}</p>
      </div>
      <div className="header-actions"><span className={`status-pill ${stateTone(presentation.state)}`}><Status state={presentation.state} />{executionStateName(presentation.state, mode)}</span>{canStop && <button className="outline-button" disabled={stopping} onClick={onStop}>{stopping ? '正在停止…' : presentation.state === 'stopping' ? '重试停止' : '停止任务'}</button>}{canApprove && <button className="primary-button" onClick={onApprove}>{detail.intakeChatType === 'group' ? '验收并交付到本群' : (review || canRework) ? '接受当前答复' : '确认验收'}</button>}{canApprove && hasGaps ? <button className="outline-button" onClick={onSupplement}>带证据和缺项继续补查</button> : null}{canRework && <button className="outline-button" onClick={onRework}>根据质检意见返工</button>}</div>
    </header>

    {failure && <p className="notice" role="status"><strong>执行失败 · {failure}</strong></p>}
    {presentation.state==='accepted' && review?.assessment.warning &&
      <p className="notice" role="status"><strong>通过但有提醒</strong>　{review.assessment.warning}</p>}
    {!autonomous && presentation.state === 'failed' && retryApi && onRetried && <RetryFailedNode key={detail.task.id} taskId={detail.task.id}
      nodes={detail.nodes} attempts={detail.attempts} api={retryApi} onRetried={onRetried} />}

    <section className="requirement-panel"><div className="section-title"><span>▣</span><h3>任务需求</h3><span className={`stream-status ${streamStatus}`}><i />实时连接 · {streamStatusName(streamStatus)}</span></div><p>{presentation.title}</p>{!directAnswer && <div className="intent-summary"><strong>中台理解</strong>{presentation.intent}<span style={{ whiteSpace: 'pre-line' }}>{presentation.summary}</span></div>}</section>

    {(presentation.answers.length > 0 || detail.delivery !== undefined) && <section className="delivery-section" aria-label="交付正文">
      <div className="section-title"><span>▤</span><h3>交付正文</h3></div>
      {presentation.answers.length ? presentation.answers.map((answer, index) => <article className="delivery-answer" key={`${answer.nodeKey}-${index}`}>
        <h4>{answer.title}</h4><DeliveryBody body={answer.body} format={answer.format} />
        {!!answer.sources?.length && <div className="delivery-sources">{answer.sources.map(source => <p key={`${source.id}-${source.url}`}><a href={source.url} target="_blank" rel="noopener noreferrer">[{source.id}] {source.title}</a></p>)}</div>}
      </article>) : <p className="empty-copy">{presentation.artifacts.length ? '本次交付以文件为主，请查看下方交付产物。' : '本轮暂无交付正文。'}</p>}
    </section>}

    {review && <section className="requirement-panel"><h3>按原始需求验收 · 第 {review.round} 轮</h3>
      {review.assessment.error && <p>{review.assessment.error}</p>}
      {review.criteria.map(c=>{
        const item=review.assessment.items.find(i=>i.id===c.id);
        return <div key={c.id}><strong>{c.priority==='required'?'必需':'补充'} · {c.requirement}</strong>
        <p>{item?.warning?'已满足（有提醒）':item?.status==='met'?'已满足':item?.status==='missing'?'缺少资料':'待核实'} — {item?.reason}</p>
        <small>需求依据：{c.basis}</small>
        {item?.evidenceIds.map(id=>{const proof=review.assessment.evidence.find(e=>e.id===id);return proof && <details key={id}><summary>查看证据 {id}</summary><p>{proof.source}</p><p>{proof.text}</p></details>})}</div>;
      })}
      {!!review.assessment.reportedGaps.length && <details open><summary>智能体报告的资料缺项</summary><ul>{review.assessment.reportedGaps.map((g,i)=><li key={i}>{g}</li>)}</ul></details>}
      {review.decision && <p>{autonomous
        ? (review.decision==='accept'?'中台已自动验收本轮交付。':'中台已根据本轮证据继续补查。')
        : (review.decision==='accept'?'管理员已接受本轮交付。':'管理员已要求带着本轮证据继续补查。')}</p>}
    </section>}

    <CapabilityHistory calls={(detail.capabilityCalls??[]).filter(call=>!detail.plans?.length || detail.plans.some(plan=>plan.id===call.planId && Number(plan.version)===Number(detail.task.current_plan_version??plan.version)))}/>
    {!autonomous && presentation.state === 'awaiting_user_input' && presentation.interactions.filter((interaction) => interaction.state === 'pending').map((interaction) => <InteractionCard key={interaction.id} interaction={interaction} allowFiles={Boolean(detail.intakeChatType) || detail.task.source_system === 'email'} onRespond={onRespondInteraction} />)}

    <section className="flow-section"><div className="section-title"><span>⌘</span><h3>编排执行流程</h3><span className="task-runtime">{presentation.nodes.filter((node) => node.runtime === 'Codex 运行时').length ? '包含 Codex 运行时节点' : '原生运行时'}</span></div><div className="phase-flow">{presentation.stages.map((stage, index) => <PhaseStage key={stage.key} stage={stage} terminal={index === presentation.stages.length - 1} currentTime={currentTime} />)}</div></section>

    {!directAnswer && <section className="nodes-section"><div className="section-title"><span>♧</span><h3>智能体执行详情 <small>（{presentation.nodes.length} 个节点）</small></h3><button className="outline-button console-button" onClick={() => setConsoleOpen(true)}>打开实时控制台</button></div>{presentation.nodes.length ? <div className="nodes-table" role="table"><div className="node-head" role="row"><span>节点 / 智能体</span><span>能力</span><span>状态</span><span>执行时长</span><span>运行摘要</span></div>{presentation.nodes.map((node, index) => <NodeRow key={node.id || node.key} node={node} index={index} mode={mode} summary={summary(node.summary)} />)}</div> : <p className="empty-copy wide">{presentation.state === 'planning' ? '正在分析需求。' : '本任务没有已启动的智能体节点。'}</p>}</section>}

    <ActivityTimeline key={detail.task.id} activities={presentation.activities} mode={mode} />

    {!directAnswer && <section className="outcomes-section"><div className="section-title"><span>▱</span><h3>资料、产物与质量结果</h3></div><div className="outcome-grid">
      <article><h4>任务资料</h4>{presentation.inputs.length ? <ul className="artifact-list">{presentation.inputs.map((input) => <li key={input.id}><span>▤</span><div><strong>{input.displayName}</strong><small>{sharedFiles ? '事务共享' : '任务私有'} · {input.sourceType === 'uploaded_file' ? '本地附件' : input.sourceType} · {formatBytes(input.sizeBytes)}</small></div><button className="outline-button" onClick={() => onDownloadInput(input)}>下载</button></li>)}</ul> : <p>本任务未附加资料。</p>}</article>
      <article><h4>交付产物</h4>{sharedFiles && <p className="tx-hint">生成文件自动共享给事务参与人。</p>}{presentation.artifacts.length ? <ArtifactList artifacts={presentation.artifacts} onDownload={onDownload} onPreview={onPreview} /> : <p>{presentation.answers.length || ['completed', 'accepted', 'awaiting_review'].includes(presentation.state) ? '本轮没有可下载的交付文件。' : `交付文件将在相应智能体完成后出现。${presentation.deliverables.length ? ` 预期交付：${presentation.deliverables.join('、')}。` : ''}`}</p>}
        {!!presentation.supportingArtifacts.length && <details className="supporting-artifacts"><summary>过程报告与参考文件（{presentation.supportingArtifacts.length}）</summary><p>执行与核验过程留档，可按需查看或下载。</p><ArtifactList artifacts={presentation.supportingArtifacts} onDownload={onDownload} onPreview={onPreview} /></details>}
      </article>
      <article><h4>质量验收</h4>{presentation.quality ? <p><Status state={presentation.quality.passed === true ? 'accepted' : presentation.quality.passed === false ? 'failed' : presentation.quality.state} />{summary(presentation.quality.summary)}</p> : <p>质量智能体会在交付物生成后，依据本任务的验收标准进行检查。</p>}{canRework && <p>质检未通过，支持保留当前版本或带着质检意见返工。</p>}{presentation.risks.length > 0 && <ul className="risk-list">{presentation.risks.map((risk) => <li key={risk}>注意：{risk}</li>)}</ul>}</article>
    </div></section>}

    <details className="debug-panel"><summary><span>〈/〉</span>开发者调试信息 <small>统一执行事件、协议事件、无敏感令牌的尝试记录和结构化结果</small></summary><div className="debug-grid"><DebugBlock title="统一执行事件" value={presentation.debug.activities} /><DebugBlock title="智能体协议事件" value={presentation.debug.events} /><DebugBlock title="执行尝试" value={presentation.debug.attempts} /><DebugBlock title="节点结果" value={presentation.debug.nodeResults} /></div></details>
    {consoleOpen && <AgentConsole entries={presentation.consoleEntries} onClose={() => setConsoleOpen(false)} />}
  </section>;
}

function ArtifactList({ artifacts, onDownload, onPreview }: { artifacts: TaskPresentation['artifacts']; onDownload: (artifact: TaskPresentation['artifacts'][number]) => void; onPreview: (artifact: TaskPresentation['artifacts'][number]) => void }) {
  return <ul className="artifact-list">{artifacts.map(artifact => <li key={artifact.id}><span>▣</span><div><strong>{artifact.fileName}</strong><small>第 {artifact.revision} 版 · {formatBytes(artifact.sizeBytes)}</small></div><button className="outline-button" onClick={() => onDownload(artifact)}>下载</button>{isPreviewable(artifact.mediaType) && <button className="text-button" onClick={() => onPreview(artifact)}>查看内容</button>}</li>)}</ul>;
}

function InteractionCard({ interaction, allowFiles, onRespond }: { interaction: TaskPresentation['interactions'][number]; allowFiles: boolean; onRespond: RespondToInteraction }) {
  const [message, setMessage] = useState('');
  const [value, setValue] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const properties = interaction.responseSchema.properties && typeof interaction.responseSchema.properties === 'object' ? interaction.responseSchema.properties as Record<string, Record<string, unknown>> : {};
  const field = Object.keys(properties)[0];
  const choices = field && Array.isArray(properties[field]?.enum) ? properties[field].enum.map(String) : [];
  const submit = async () => {
    if (submitting) return;
    const response = field ? { [field]: choices.length ? (value || choices[0]) : value } : { confirmed: true };
    setSubmitting(true);
    try {
      await onRespond(interaction.id, response, message || undefined, files);
    } finally {
      setSubmitting(false);
    }
  };
  return <section className="requirement-panel interaction-card">
    <div className="section-title"><span>◷</span><h3>等待你的输入</h3><span className="stream-status disconnected"><i />{interaction.source === 'agent' ? '智能体提问' : '中台提问'}</span></div>
    <strong>{interaction.title}</strong><p>{interaction.prompt}</p>
    {choices.length ? <div className="form-footer">{choices.map(choice => <label className="review-choice" key={choice}><input type="radio" name={interaction.id} checked={(value || choices[0]) === choice} onChange={() => setValue(choice)} />{choice}</label>)}</div>
      : field ? <textarea aria-label={interaction.title} value={value} onChange={event => setValue(event.target.value)} placeholder="请输入补充信息" /> : null}
    <textarea aria-label={`${interaction.title} 说明`} value={message} onChange={event => setMessage(event.target.value)} placeholder="可选说明" />
    {allowFiles && <label>补充附件（仅本工单可见） <input type="file" multiple disabled={submitting} onChange={event => setFiles(Array.from(event.target.files ?? []))} /></label>}
    <div className="form-footer"><button className="primary-button" disabled={submitting} onClick={() => void submit()}>{submitting ? '正在提交…' : '提交回答并恢复'}</button></div>
  </section>;
}

function PhaseStage({ stage, terminal, currentTime }: { stage: WorkflowStage; terminal: boolean; currentTime: number }) {
  const tone = stateTone(stage.state);
  const liveDuration = stage.state === 'running' ? Math.max(0, currentTime - Date.parse(stage.startedAt)) : undefined;
  return <div className={`phase ${tone}`}><div className="phase-box"><span className="phase-icon">{tone === 'success' ? '✓' : tone === 'active' ? '◌' : tone === 'danger' ? '!' : tone === 'warning' ? '◷' : '○'}</span><div><strong>{stage.label}</strong><small>{stage.durationMs === undefined ? (stage.state === 'running' ? formatDuration(liveDuration ?? 0) : '等待中') : formatDuration(stage.durationMs)}</small></div></div>{!terminal && <span className="flow-arrow">→</span>}</div>;
}

function ActivityTimeline({ activities, mode }: { activities: TaskPresentation['activities']; mode?: string }) {
  // The presenter and live console keep chronological order.
  const newestFirst = activities.slice().reverse();
  return <section className="activity-section">
    <div className="section-title"><span>◉</span><h3>实时执行时间线 <small>（{activities.length} 条活动）</small></h3></div>
    {activities.length ? <div className="activity-scroll" role="region" aria-label="实时执行时间线" tabIndex={0}>
      <ol className="activity-timeline">
        {newestFirst.map((activity, index) => {
          const detail = activityDetail(activity.detail);
          return <li key={activity.id || `${activity.kind}-${activity.occurredAt}`}>
            <span className={`activity-dot ${stateTone(activity.state)}`} />
            <div className="activity-time">
              <time>{formatDate(activity.occurredAt)}</time>
              <small>{timelineElapsed(newestFirst[index + 1]?.occurredAt, activity.occurredAt)}</small>
            </div>
            <div className="activity-content">
              <strong>{activity.message}</strong>
              <span>{sourceName(activity.source)} · {executionStateName(activity.state, mode)}{detail && ` · ${detail}`}</span>
            </div>
          </li>;
        })}
      </ol>
    </div> : <p className="empty-copy wide">正在建立任务活动流；第一条后端活动会即时显示在这里。</p>}
  </section>;
}

function NodeRow({ node, index, mode, summary }: { node: TaskPresentation['nodes'][number]; index: number; mode?: string; summary: string }) {
  const evidence = node.evidence.join('、');
  return <article className="node-row" role="row">
    <span className="node-name">
      <b>{String(index + 1).padStart(2, '0')}</b><i>◇</i>
      <span>
        <strong>{node.title}</strong><small title={node.key}>{node.key}</small>
        {node.runtime === 'Codex 运行时' && <em>Codex 运行时</em>}
      </span>
    </span>
    <span className="capability" title={node.capability}>{capabilityName(node.capability)}</span>
    <span className={`node-status ${stateTone(node.state)}`}><Status state={node.state} />{executionStateName(node.state, mode)}</span>
    <span className="node-runtime"><strong>{node.duration}</strong><small>{node.health}</small></span>
    <span className="node-summary">
      <strong>{node.reason}</strong><small title={summary}>{summary}</small>
      {evidence && <small className="evidence" title={evidence}>证据：{evidence}</small>}
    </span>
  </article>;
}

function AgentConsole({ entries, onClose }: { entries: TaskPresentation['consoleEntries']; onClose: () => void }) {
  return <div className="agent-console-backdrop" role="presentation" onMouseDown={onClose}><section className="agent-console" role="dialog" aria-modal="true" aria-label="智能体实时控制台" onMouseDown={(event) => event.stopPropagation()}><header><div><strong>智能体实时控制台</strong><small>SSE 推送的统一执行事件与智能体运行输出</small></div><button className="text-button" onClick={onClose}>关闭</button></header><div className="console-output">{entries.length ? entries.map((entry) => <article key={entry.id} className={stateTone(entry.state)}><time>{formatDate(entry.occurredAt)}</time><span>[{sourceName(entry.source)}] {entry.message}</span>{entry.text && <pre>{entry.text}</pre>}</article>) : <p>尚未收到智能体输出；中台会先显示启动、首次心跳和监督事件。</p>}</div></section></div>;
}
function ArtifactPreview({ preview, onClose }: { preview: { fileName: string; content: string }; onClose: () => void }) { return <div className="agent-console-backdrop" role="presentation" onMouseDown={onClose}><section className="agent-console" role="dialog" aria-modal="true" aria-label="产物内容预览" onMouseDown={(event) => event.stopPropagation()}><header><div><strong>{preview.fileName}</strong><small>已认证读取的文本型交付物</small></div><button className="text-button" onClick={onClose}>关闭</button></header><pre className="console-output">{preview.content}</pre></section></div>; }

export function LoginScreen({ draftToken, notice, onDraftTokenChange, onSubmit }: { draftToken: string; notice: string; onDraftTokenChange: (value: string) => void; onSubmit: (event: FormEvent<HTMLFormElement>) => void }) {
  return <main className="login"><section><div className="login-mark">◇</div><p className="eyebrow">企业级 AI 智能体编排控制台</p><h1>进入控制台</h1><p>输入访问令牌以连接控制面。令牌仅保存在当前浏览器会话。</p>{notice && <p className="notice" role="status">{notice}</p>}<form onSubmit={onSubmit}><input aria-label="访问令牌" type="password" value={draftToken} onChange={(event) => onDraftTokenChange(event.target.value)} placeholder="访问令牌" autoFocus /><button className="primary-button">进入控制台</button></form></section></main>;
}

function EmptyExecution() { return <section className="empty-execution"><span>◇</span><h2>从一条需求信号开始</h2><p>中台会读取已经审核并就绪的智能体能力，生成可审计的任务图，并在这里展示每一个节点的实际执行状态。</p></section>; }
function Status({ state }: { state: string }) { return <i className={`status-dot ${stateTone(state)}`} aria-hidden="true" />; }
function DebugBlock({ title, value }: { title: string; value: unknown }) { return <section><h4>{title}</h4><pre>{JSON.stringify(value, null, 2)}</pre></section>; }
function capabilityName(capability: string): string { return ({ 'knowledge.retrieve': '知识检索', 'research.web': '互联网研究', 'presentation.create': '内容生成', 'quality.define_and_verify': '质量评估' } as Record<string, string>)[capability] ?? capability; }
function formatDate(value: unknown): string { const date = new Date(typeof value === 'string' ? value : ''); return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('zh-CN', { hour12: false }); }
function formatTime(value: string): string { const date = new Date(value); return Number.isNaN(date.getTime()) ? '刚刚' : date.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }); }
function formatDuration(milliseconds: number): string { if (milliseconds < 1000) return `${milliseconds}ms`; const seconds = Math.floor(milliseconds / 1000); return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`; }
function isPreviewable(mediaType: string): boolean { return mediaType === 'application/json' || mediaType.startsWith('text/'); }
function formatBytes(value: number): string { return value < 1024 ? `${value} B` : `${(value / 1024).toFixed(1)} KB`; }
function streamStatusName(status: TaskStreamStatus): string { return ({ connecting: '正在连接', connected: '已连接', reconnecting: '正在重连', disconnected: '未连接' } as Record<TaskStreamStatus, string>)[status]; }
function sourceName(source: string): string { return ({ control_plane: '中台', agent: '智能体', node_manager: '节点管理服务' } as Record<string, string>)[source] ?? source; }
function timelineElapsed(previous: string | undefined, current: string): string {
  const timestamp = Date.parse(current);
  if (!Number.isFinite(timestamp)) return '';
  if (previous === undefined) return '任务开始';
  const milliseconds = timestamp - Date.parse(previous);
  return milliseconds >= 0 ? `距上一步 ${formatDuration(milliseconds)}` : '';
}
function activityDetail(detail: Record<string, unknown>): string { return ['nodeKey', 'agentId', 'agentVersion', 'eventType', 'phase', 'artifactCount', 'riskCount', 'instanceId'].flatMap((key) => detail[key] === undefined ? [] : `${key}：${String(detail[key])}`).join(' · '); }
