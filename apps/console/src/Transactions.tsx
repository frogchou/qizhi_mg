import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { stateName, stateTone } from './lib/task-presenter';
import type { TaskApi } from './RetryFailedNode';
import './transactions.css';

const base = '/v1/transactions';
const scopes = { personal: '仅自己', members: '指定成员', organization: '组织全员' };
type Scope = keyof typeof scopes;
type Person = { id: string; name: string };
type Directory = { path: string; purpose: string };
type Summary = {
  id: string; name: string; description: string; status: 'active' | 'completed';
  scope: Scope; owner: Person | null; creator: Person | null; canManage: boolean;
};
type Order = {
  id: string; goal: string; state: string; createdAt: string;
  requester: Person | null; mine: boolean; shared: boolean; revision: number;
};
type Memory = {
  id: string; summary: string; kind: string; taskId: string | null; createdAt: string;
  actor: Person | null; shared: boolean; revokedAt: string | null;
  results: Array<{title: string; path: string; sizeBytes: number}>;
  notes?: Array<{id:string; text:string; createdAt:string}> | null;
};
export type TransactionDetail = Summary & {
  members: Person[]; version: number; directories: Directory[];
  tasks: Order[]; memory: Memory[]; decisions: Memory[];
  nextTasks: string | null; nextMemory: string | null; archivePending: number;
};
type Detail = TransactionDetail;
type Props = {
  api: TaskApi; me: string; selectedId: string; onSelect: (id: string) => void;
  onDownload: (path: string, fileName: string) => Promise<void>;
  onOpenTask: (id: string) => Promise<void>; renderComposer: (id: string, version:number) => ReactNode;
};
type Save = (route: string, body: object, message: string) => Promise<boolean>;
type Run = (action: () => Promise<void>) => Promise<boolean>;
const format = (date: string) => new Date(date).toLocaleString('zh-CN', {dateStyle:'short', timeStyle:'short'});
const failure = (error: unknown) => error instanceof Error ? error.message : '请求失败，请稍后重试。';
const sharing = '所有参与人都可以发起工单、管理资料目录，查看历史工单目标、进度和正式记忆，下载全部附件、生成文件与验收成果。新加入的成员也能访问这些历史资料。';
function directoryList(tx: Detail) {
  return tx.directories.filter(d => !['tasks','memory','results'].includes(d.path.split('/')[0].toLowerCase()));
}

export function Transactions(props: Props) {
  const { api, me, selectedId, onSelect } = props;
  const [items, setItems] = useState<Summary[] | null>(null);
  const [people, setPeople] = useState<Person[]>([]);
  const [peopleError, setPeopleError] = useState('');
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [reload, setReload] = useState(0);
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    const request = new AbortController();
    const signal = request.signal;
    setError(''); setPeopleError('');
    api<Summary[]>(base, {signal}).then(setItems).catch(e => {
      if (!signal.aborted) { setItems(null); setError(failure(e)); }
    });
    api<Person[]>(base + '/people', {signal}).then(setPeople).catch(e => {
      if (!signal.aborted) { setPeople([]); setPeopleError(failure(e)); }
    });
    return () => request.abort();
  }, [api, reload]);

  function changed(detail: Detail) {
    setItems(current => [detail, ...(current ?? []).filter(row => row.id !== detail.id)]);
    if (creating) { setSearch(''); setCreating(false); onSelect(detail.id); }
  }
  const id = selectedId || items?.[0]?.id;
  const needle = search.toLowerCase().trim();
  const visible = items?.filter(row => [row.name, row.description, row.owner?.name, scopes[row.scope]]
    .some(value => value?.toLowerCase().includes(needle)));
  return <>
    <aside className="task-sidebar tx-sidebar" aria-label="事务列表">
      <div className="sidebar-heading">
        <h1>事务列表</h1>
        <button className="primary-button compact" onClick={() => setCreating(true)}>＋ 新建事务</button>
      </div>
      <label className="search-placeholder">
        <span aria-hidden="true">⌕</span>
        <input type="search" aria-label="筛选事务" placeholder="搜索事务或负责人" value={search} onChange={e => setSearch(e.target.value)}/>
      </label>
      <div className="tx-row tx-count">
        <span>{items ? visible?.length + ' 项事务' : '事务'}</span>
        <button className="text-button" onClick={() => setReload(n => n + 1)}>刷新列表</button>
      </div>
      {error && <p className="notice" role="alert">{error}</p>}
      <div className="task-list">
        {visible?.map(row => <button key={row.id} className={'task-card' + (!creating && row.id === id ? ' selected' : '')}
          onClick={() => { setCreating(false); onSelect(row.id); }}>
          <strong>{row.name}</strong>
          <small><span className={'status-dot ' + (row.status === 'active' ? 'active' : '')}/>
            {row.status === 'active' ? '进行中' : '已完成'} · {scopes[row.scope]} · {row.owner?.name || '未指定负责人'}</small>
        </button>)}
        {visible?.length === 0 && <p className="empty-copy">{needle ? '未找到匹配的事务。' : '暂无事务。'}</p>}
      </div>
    </aside>
    <section className="execution-main tx-main">
      {peopleError && <p className="notice" role="alert">成员目录不可用，可刷新列表重试。{peopleError}</p>}
      {creating ? <CreateForm api={api} people={people.filter(p => p.id !== me)} onCreated={changed} onCancel={() => setCreating(false)}/>
        : id && !error ? <Workspace key={id + '/' + reload} {...props} selectedId={id} people={people} onChanged={changed}/>
        : items ? <div className="tx-empty"><h2>新建第一项事务</h2>
          <p>围绕一个长期目标积累工单、资料和决策。你可以独立完成，也可以邀请同事协作。</p>
          <button className="primary-button" onClick={() => setCreating(true)}>创建事务</button></div>
        : !error && <p role="status">正在加载事务…</p>}
    </section>
  </>;
}

type Access = { scope: Scope; memberIds: string[] };
function ScopePicker({ access, change, people }: {
  access: Access; change: (next: Access) => void; people: Person[];
}) {
  const [query, setQuery] = useState('');
  const shown = people.filter(p => p.name.toLowerCase().includes(query.toLowerCase().trim()));
  return <>
    <fieldset className="tx-scopes">
      <legend>参与范围</legend>
      {(Object.keys(scopes) as Scope[]).map(scope =>
        <label key={scope}><input name="scope" type="radio" checked={access.scope === scope}
          onChange={() => change({...access, scope})}/>{scopes[scope]}</label>)}
    </fieldset>
    {access.scope === 'members' && <fieldset className="tx-people">
      <legend>选择成员（已选 {access.memberIds.length} 人，负责人自动参与）</legend>
      {people.length > 8 && <input type="search" placeholder="搜索姓名" aria-label="搜索成员" value={query} onChange={e => setQuery(e.target.value)}/>}
      <div>{shown.map(person => <label key={person.id}>
        <input type="checkbox" checked={access.memberIds.includes(person.id)}
          onChange={e => change({...access, memberIds: e.target.checked
            ? [...access.memberIds, person.id] : access.memberIds.filter(id => id !== person.id)})}/>
        {person.name} <small>{person.id.slice(0, 8)}</small>
      </label>)}</div>
      {!shown.length && <small>暂无匹配的成员。</small>}
    </fieldset>}
    <p className="tx-hint">{access.scope === 'personal' ? '仅你可以查看本事务和发起工单。' : sharing}</p>
  </>;
}
function participation(access: Access) {
  return access.scope === 'members' ? access : {scope: access.scope};
}

function CreateForm({ api, people, onCreated, onCancel }: {
  api: TaskApi; people: Person[]; onCreated: (detail: Detail) => void; onCancel: () => void;
}) {
  const [access, setAccess] = useState<Access>({scope:'personal', memberIds:[]});
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  async function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (pending) return;
    const data = new FormData(e.currentTarget);
    const body = {name:data.get('name'), description:data.get('description'), ...participation(access),
      directories:[{path:'资料', purpose:'已归类的工单附件'}]};
    setPending(true); setError('');
    try { onCreated(await api<Detail>(base, {method:'POST', body:JSON.stringify(body)})); }
    catch (error) { setError(failure(error)); }
    finally { setPending(false); }
  }
  return <form className="tx-form" onSubmit={create}>
    <h2>新建事务</h2>
    <label>事务名称<input name="name" required maxLength={120} placeholder="例如，栖知中台持续开发"/></label>
    <label>工作内容<textarea name="description" required maxLength={8000} rows={4} placeholder="说明长期目标、工作范围和交付要求"/></label>
    <ScopePicker access={access} change={setAccess} people={people}/>
    {error && <p className="notice" role="alert">{error}</p>}
    <div className="tx-actions"><button className="primary-button" disabled={pending}>创建事务</button>
      <button type="button" className="text-button" disabled={pending} onClick={onCancel}>取消</button></div>
  </form>;
}

const sections = {tasks:'工单', decisions:'正式记忆', memory:'历史与文件', directories:'资料目录', manage:'成员与设置'};
function Workspace({ api, selectedId, people, onChanged, onDownload, onOpenTask, renderComposer }: Props & {
  people: Person[]; onChanged: (detail: Detail) => void;
}) {
  const [tx, setTx] = useState<Detail | null>(null);
  const [section, setSection] = useState<keyof typeof sections>('tasks');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [compose, setCompose] = useState(false);
  const path = base + '/' + selectedId;
  useEffect(() => {
    const request = new AbortController();
    api<Detail>(path,{signal:request.signal}).then(setTx).catch(e => {
      if (!request.signal.aborted) setError(failure(e));
    });
    return () => request.abort();
  }, [api, path]);

  const run: Run = async action => {
    if (busy) return false;
    setBusy(true); setError(''); setNotice('');
    try { await action(); return true; }
    catch (e) { setError(failure(e)); return false; }
    finally { setBusy(false); }
  };
  function update(next: Detail) {
    setTx(next); onChanged(next);
    if (next.status !== 'active') setCompose(false);
  }
  const save: Save = (route, body, message) => run(async () => {
    update(await api<Detail>(path + route, {method: route ? 'POST' : 'PATCH', body: JSON.stringify({...body, version:tx?.version})}));
    setNotice(message);
  });
  function refresh() {
    void run(async () => {
      try { update(await api<Detail>(path)); }
      catch (e) { setTx(null); throw e; }
    });
  }
  if (!tx) return error ? <div role="alert">{error} <button className="outline-button" onClick={refresh}>重新加载</button></div>
    : <p role="status">正在加载事务…</p>;
  const active = tx.status === 'active';
  const current = tx;
  function more(kind: 'memory'|'tasks') {
    void run(async () => {
      if (kind === 'tasks') {
        const page = await api<{items:Order[]; next:string|null}>(path + '/pages/tasks/' + current.nextTasks);
        setTx({...current, tasks:[...current.tasks, ...page.items], nextTasks:page.next});
      } else {
        const page = await api<{items:Memory[]; next:string|null}>(path + '/pages/memory/' + current.nextMemory);
        setTx({...current, memory:[...current.memory, ...page.items], nextMemory:page.next});
      }
    });
  }
  return <>
    <header className="tx-row tx-header">
      <div>
        <h2>{tx.name}</h2>
        <div className="tx-byline">
          <span className={'status-dot ' + (active ? 'active' : '')}/>{active ? '进行中' : '已完成'}
          <span> · {scopes[tx.scope]} · 负责人 {tx.owner?.name || '未指定'}</span>
        </div>
      </div>
      <div className="tx-actions">
        <button className="text-button" disabled={busy} onClick={refresh}>刷新</button>
        {active && <button className="primary-button compact" aria-expanded={compose} onClick={() => setCompose(!compose)}>
          {compose ? '收起表单' : '＋ 发起工单'}</button>}
      </div>
    </header>
    <p className="tx-description">{tx.description}</p>
    {active && <div hidden={!compose} className="tx-compose">
      <p className="tx-hint">参与范围为「{scopes[tx.scope]}」。当前和以后加入的参与人都能查看工单目标、进度及验收成果。
        请勿填写或上传不宜共享的内容。智能体可使用共享文件与正式记忆。</p>
      {renderComposer(tx.id,tx.version)}
    </div>}
    <div className="tx-tabs" role="group" aria-label="事务内容">
      {(Object.keys(sections) as Array<keyof typeof sections>).map(key =>
        <button key={key} aria-pressed={section === key} onClick={() => {
          setSection(key); setNotice(''); setError('');
        }}>{sections[key]}</button>)}
    </div>
    {error && <p className="notice" role="alert">{error}</p>}
    {notice && <p className="tx-success" role="status">{notice}</p>}
    {tx.archivePending > 0 && <p className="notice">有 {tx.archivePending} 条记忆待归档，请稍后刷新。</p>}
    <fieldset className="tx-content" disabled={busy} aria-busy={busy}>
      {section === 'tasks' && <>
        {tx.tasks.length > 0 && <p className="tx-hint">附件、生成文件和验收成果自动共享给事务参与人。展开「工单文件」即可下载。</p>}
        {!tx.tasks.length && <p className="tx-hint">暂无工单。{active && '发起第一张工单后，参与人可以在这里跟进进度。'}</p>}
        {tx.tasks.map(task => <OrderRow key={task.id} task={task} tx={tx} api={api} save={save}
          onDownload={async (file, name) => { await run(() => onDownload(file, name)); }}
          onOpen={() => void run(() => onOpenTask(task.id))}/>)}
        {tx.nextTasks && <button className="outline-button tx-more" onClick={() => more('tasks')}>加载更早的工单</button>}
      </>}
      {section === 'decisions' && <Decisions tx={tx} save={save}/>}
      {section === 'memory' && <>
        {tx.memory.map(row => <article className="tx-entry" key={row.id}>
          <Byline row={row}/>
          <p>{row.summary}</p>
          {row.results.map((file, index) => <div className="tx-row tx-download" key={index}>
            <span>{file.title} <small>{Math.ceil(file.sizeBytes / 1024)} KB</small></span>
            <button className="outline-button" onClick={() => void run(() =>
              onDownload(path + '/results/' + row.id + '/' + index, file.path.split('/').pop() || file.title))}>下载</button>
          </div>)}
          {row.notes?.length ? <details>
            <summary>我的工作笔记（仅自己可见）</summary>
            {row.notes.map(note => <div key={note.id}><small>{format(note.createdAt)}</small><p>{note.text}</p></div>)}
          </details> : null}
        </article>)}
        {!tx.memory.length && <p className="tx-hint">暂无历史记录。</p>}
        {tx.nextMemory && <button className="outline-button tx-more" onClick={() => more('memory')}>加载更早的记录</button>}
      </>}
      {section === 'directories' && <Directories key={tx.version} tx={tx} save={save}/>}
      {section === 'manage' && <Manage key={tx.version} tx={tx} people={people} save={save}/>}
    </fieldset>
  </>;
}

export function OrderRow({ task, tx, api, save, onOpen, onDownload }: OrderProps & {
  api: TaskApi; onOpen: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  return <article className="tx-entry">
    <div className="tx-row">
      <strong>{task.goal}</strong>
      <span className={'status-pill ' + stateTone(task.state)}>{stateName(task.state)}</span>
    </div>
    <div className="tx-row">
      <small>{task.requester?.name || '未记录发起人'}{task.mine ? '（我）' : ''} · {format(task.createdAt)} · {task.id.slice(0,8)}
        {task.revision > 0 && ' · 第 ' + task.revision + ' 版'}{task.shared && ' · 成果已归档'}</small>
      <div className="tx-actions">
        <button className="outline-button" onClick={() => setExpanded(!expanded)} aria-expanded={expanded}>
          {expanded ? '收起文件' : '工单文件'}</button>
        {task.mine && <button className="outline-button" onClick={onOpen}>我的工单详情</button>}
      </div>
    </div>
    {expanded && <OrderFiles task={task} tx={tx} api={api} save={save} onDownload={onDownload}/>}
  </article>;
}

type OrderProps = { task: Order; tx: Detail; save: Save; onDownload: Props['onDownload'] };
type SharedFile = {id: string; sizeBytes: number; mediaType: string};
type FileList = {
  inputs: (SharedFile & {displayName: string; canClassify?: boolean})[];
  artifacts: (SharedFile & {fileName: string})[];
};
function filesPath(transactionId: string, taskId: string) {
  return base + '/' + encodeURIComponent(transactionId) + '/files/' + encodeURIComponent(taskId);
}

function OrderFiles({ api, ...props }: OrderProps & {api: TaskApi}) {
  const [files, setFiles] = useState<FileList | null>(null);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const {task, tx} = props;
  useEffect(() => {
    const request = new AbortController();
    setFiles(null);
    setError('');
    api<FileList>(filesPath(tx.id, task.id), {signal:request.signal})
      .then(data => { if (!request.signal.aborted) setFiles(data); })
      .catch(e => { if (!request.signal.aborted) setError(failure(e)); });
    return () => request.abort();
  }, [api, tx.id, task, reload]);
  if (error) return <div role="alert" className="notice">{error}
    <button className="text-button" onClick={() => setReload(n => n+1)}>重新加载</button></div>;
  if (!files) return <p role="status">正在读取工单文件…</p>;
  return <OrderFileList {...props} files={files}/>;
}

export function OrderFileList({task, tx, save, onDownload, files}: OrderProps & {files: FileList}) {
  const originals = tx.status === 'active' ? files.inputs.filter(i => i.canClassify) : [];
  const dirs = directoryList(tx);
  async function classify(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    await save('/materials', {taskId:task.id, inputId:data.get('inputId'), directory:data.get('directory')}, '附件已归入资料目录。');
  }
  function row(kind: keyof FileList, file: SharedFile, name: string) {
    const path = filesPath(tx.id, task.id) + '/' + kind + '/' + encodeURIComponent(file.id);
    return <div className="tx-row tx-download" key={path}>
      <span>{name} <small>{Math.ceil(file.sizeBytes/1024)} KB</small></span>
      <button className="outline-button" title={'下载 ' + name} onClick={() => void onDownload(path, name)}>下载</button>
    </div>;
  }
  if (!files.inputs.length && !files.artifacts.length) return <p className="tx-hint">这张工单暂无文件。</p>;
  return <div className="tx-files">
    {files.inputs.length > 0 && <section>
      <h4>上传附件（{files.inputs.length}）</h4>
      {files.inputs.map(file => row('inputs', file, file.displayName))}
    </section>}
    {files.artifacts.length > 0 && <section>
      <h4>生成文件（{files.artifacts.length}）</h4>
      {files.artifacts.map(file => row('artifacts', file, file.fileName))}
    </section>}
    {originals.length > 0 && <details>
      <summary>归类附件（可选）</summary>
      <p className="tx-hint">工单文件已自动共享。任何参与人都可以将原始附件另存到事务资料目录。</p>
      {dirs.length ? <form className="tx-form tx-inline" onSubmit={classify}>
        <label>原始附件<select name="inputId">{originals.map(i => <option key={i.id} value={i.id}>{i.displayName}</option>)}</select></label>
        <label>资料目录<select name="directory">{dirs.map(d => <option key={d.path} value={d.path}>{d.path}</option>)}</select></label>
        <button className="primary-button compact">归入目录</button>
      </form> : <p className="tx-hint">可先在「资料目录」中添加目录。</p>}
    </details>}
  </div>;
}

function Byline({ row }: {row: Memory}) {
  return <small>
    {row.shared ? '事务共享 · ' : '仅自己可见 · '}
    {row.kind === 'decision' && (row.revokedAt ? '已失效的正式记忆 · ' : '正式记忆 · ')}
    {row.actor?.name && row.actor.name + ' · '}{format(row.createdAt)}
    {row.taskId && <span title={row.taskId}> · 工单 {row.taskId.slice(0,8)}</span>}
    {row.revokedAt && ' · ' + format(row.revokedAt) + ' 失效'}
  </small>;
}

export function Decisions({tx, save}: {tx: Detail; save: Save}) {
  const [editing, setEditing] = useState<Memory | 'new' | null>(null);
  const writable = tx.canManage && tx.status === 'active';
  const previous = editing && editing !== 'new' ? editing : null;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const summary = String(form.get('summary')).trim();
    if (!summary) return;
    const body = {summary, taskId:form.get('taskId') || undefined, replacesId:previous?.id};
    if (await save('/decisions', body, '正式记忆已更新。')) setEditing(null);
  }
  function revoke(row: Memory) {
    if (window.confirm('确认废止这条正式记忆？历史记录将保留，后续工单不再将其用作有效决策。'))
      void save('/decisions/' + row.id + '/revoke', {}, '已废止这条正式记忆。');
  }
  return <>
    <div className="tx-row tx-section">
      <p className="tx-hint">负责人确认的长期规则与决策，供后续工单引用。旧版本保留在历史中。</p>
      {writable && !editing && <button className="outline-button" onClick={() => setEditing('new')}>新增正式记忆</button>}
    </div>
    {writable && editing && <form className="tx-form" onSubmit={submit}>
      <label>{previous ? '更新正式记忆' : '新增正式记忆'}
        <textarea name="summary" rows={4} maxLength={4000} required defaultValue={previous?.summary}
          placeholder="写明已确认的结论、适用范围与生效条件"/></label>
      <label>来源工单（可选）
        <select name="taskId" defaultValue={previous?.taskId || ''}>
          <option value="">不关联工单</option>
          {previous?.taskId && !tx.tasks.some(t => t.id === previous.taskId) &&
            <option value={previous.taskId}>{previous.taskId}</option>}
          {tx.tasks.map(t => <option key={t.id} value={t.id}>{t.id.slice(0,8)} · {t.goal.slice(0,60)}</option>)}
        </select>
      </label>
      <div className="tx-actions">
        <button className="primary-button compact">{previous ? '保存新版本' : '确认发布'}</button>
        <button type="button" className="text-button" onClick={() => setEditing(null)}>取消</button>
      </div>
    </form>}
    {tx.decisions.map(row => <article className="tx-entry" key={row.id}>
      <div className="tx-row">
        <Byline row={row}/>
        {writable && !editing && <div className="tx-actions">
          <button className="outline-button" onClick={() => setEditing(row)}>更新</button>
          <button className="text-button" onClick={() => revoke(row)}>废止</button>
        </div>}
      </div>
      <p>{row.summary}</p>
    </article>)}
    {!tx.decisions.length && !editing && <p className="tx-hint">暂无生效的正式记忆。</p>}
  </>;
}

export function Directories({tx, save}: {tx: Detail; save: Save}) {
  const [editing, setEditing] = useState<Directory | null>(null);
  const active = tx.status === 'active';
  const dirs = directoryList(tx);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const fields = new FormData(form);
    const directory = {path:fields.get('path'), purpose:fields.get('purpose')};
    if (await save('', {directories:[directory]}, '资料目录已更新。')) {
      setEditing(null);
      form.reset();
    }
  }
  return <section className="tx-section">
    <h3>资料目录</h3>
    <p className="tx-hint">{active
      ? '所有参与人都可以添加目录和编辑用途。工单文件自动共享，可在「工单文件」中将原始附件归入目录。'
      : '事务已完成，恢复后可继续维护目录。'}</p>
    {active && <form className="tx-form tx-inline" onSubmit={submit} key={editing?.path ?? ''}>
      <label>相对路径<input name="path" required maxLength={200} placeholder="例如，需求文档"
        readOnly={!!editing} defaultValue={editing?.path}/></label>
      <label>目录用途<input name="purpose" required maxLength={400} placeholder="保存已确认的需求"
        defaultValue={editing?.purpose}/></label>
      <button className="outline-button">{editing ? '保存用途' : '添加目录'}</button>
      {editing && <button type="button" className="text-button" onClick={() => setEditing(null)}>取消</button>}
    </form>}
    {!dirs.length && <p className="tx-hint">暂未创建资料目录。</p>}
    {dirs.map(d => <div className="tx-row tx-download" key={d.path}>
      <div><strong>{d.path}</strong><p>{d.purpose}</p></div>
      {active && <button className="text-button" onClick={() => setEditing(d)}>编辑用途</button>}
    </div>)}
  </section>;
}

export function Manage({ tx, people, save }: {tx: Detail; people: Person[]; save: Save}) {
  const [access, setAccess] = useState<Access>({scope:tx.scope, memberIds:tx.members.map(p => p.id)});
  const active = tx.status === 'active';
  const contacts = people.filter(p => p.id !== tx.owner?.id);
  const eligible = tx.scope === 'members' ? contacts.filter(p => tx.members.some(m => m.id === p.id)) : contacts;
  const choices = [...contacts, ...tx.members.filter(p => !contacts.some(c => c.id === p.id))];
  const added = access.scope === 'members' ? choices.filter(p =>
    access.memberIds.includes(p.id) && !tx.members.some(m => m.id === p.id)) : [];
  const removed = tx.members.filter(p => access.scope === 'personal' ||
    (access.scope === 'members' && !access.memberIds.includes(p.id)));
  const dirty = access.scope !== tx.scope || added.length > 0 || removed.length > 0;
  const names = (rows: Person[]) => rows.map(p => p.name).join('、');
  function saveMembers(e: FormEvent) {
    e.preventDefault();
    if (!dirty) return;
    const prompt = ['确认将参与范围设为「' + scopes[access.scope] + '」？',
      added.length ? '新增成员：' + names(added) : '',
      removed.length ? '移除成员：' + names(removed) : '',
      access.scope !== 'personal' ? sharing : '',
      '缩小范围无法收回已经下载或复制的文件。'].filter(Boolean).join('\n');
    if (window.confirm(prompt))
      void save('', {...participation(access), confirmSharing:true, version:tx.version}, '已更新参与范围。');
  }
  function transfer(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const transferTo = new FormData(e.currentTarget).get('transferTo');
    const next = eligible.find(p => p.id === transferTo);
    if (!next) return;
    if (window.confirm('确认将事务移交给「' + next.name + '」？你将保留参与资格，失去事务管理权限。'))
      void save('', {transferTo, version:tx.version}, '已移交事务负责人。');
  }
  function changeStatus() {
    const question = active ? '确认完成事务？完成后将暂停发起工单与更新内容。' : '确认恢复此事务并允许参与人继续发起工单？';
    if (window.confirm(question)) void save('', {status:active ? 'completed' : 'active'}, active ? '事务已完成。' : '事务已恢复。');
  }
  return <>
    <section className="tx-section">
      <div className="tx-row">
        <h3>事务成员</h3>
        {tx.canManage && <button className="outline-button" onClick={changeStatus}>{active ? '完成事务' : '恢复事务'}</button>}
      </div>
      <p>发起人 {tx.creator?.name || '未记录'} · 负责人 {tx.owner?.name || '未指定'}</p>
      <p>{tx.scope === 'members' ? '参与成员 ' + (names(tx.members) || '暂无其他成员') : scopes[tx.scope]}</p>
      {tx.canManage && <form className="tx-form" onSubmit={saveMembers}>
        <ScopePicker access={access} change={setAccess} people={choices}/>
        <button className="primary-button compact" disabled={!dirty}>保存参与范围</button>
      </form>}
    </section>
    {tx.canManage && tx.scope !== 'personal' && <section className="tx-section">
      <h3>移交负责人</h3>
      {eligible.length ? <form className="tx-form tx-inline" onSubmit={transfer}>
        <select name="transferTo" required aria-label="新负责人" defaultValue="">
          <option value="">选择新负责人</option>
          {eligible.map(p => <option key={p.id} value={p.id}>{p.name} · {p.id.slice(0,8)}</option>)}
        </select>
        <button className="outline-button" disabled={dirty}>移交负责人</button>
      </form> : <p className="tx-hint">暂无可以接任的成员。</p>}
    </section>}

  </>;
}
