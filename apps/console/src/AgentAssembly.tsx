import { useEffect, useRef, useState, type FormEvent } from 'react';
import './agent-assembly.css';

type Group = 'skills' | 'mcpTools' | 'preferredCapabilities';
type Option = { id: string; label: string; description: string };
type Draft = {
  agentId: string; version: string; displayName: string; description: string; instructions: string;
  resources: Partial<Record<Group, string[]>>;
};
type Options = Record<Group, Option[]> & { agents: Draft[] };
type ChatMessage = { role: 'user' | 'assistant'; content: string };
type Props = {
  api: <T,>(path: string, options?: RequestInit) => Promise<T>;
  onPublished: () => void;
};
const empty = (): Draft => ({ agentId: '', version: '1.0.0', displayName: '', description: '', instructions: '', resources: {} });
const groups: Array<{ key: Group; title: string; help: string }> = [
  { key: 'skills', title: '技能（Skills）', help: '发布时保存技能正文，每次写作均加载这一版本。' },
  { key: 'mcpTools', title: 'MCP 工具', help: '所选工具必须可用，智能体可根据任务需要调用。' },
  { key: 'preferredCapabilities', title: '业务能力偏好', help: '写作中可申请这些能力，实际调用还需工单授权。' },
];
function nextVersion(version: string): string {
  const parts = version.split('.').map(Number);
  if (parts.length !== 3 || parts.some(part => !Number.isSafeInteger(part))) return '';
  if (parts[2] < 999999) return [parts[0], parts[1], parts[2] + 1].join('.');
  return parts[1] < 999999 ? [parts[0], parts[1] + 1, 0].join('.') : parts[0] < 999999 ? [parts[0] + 1, 0, 0].join('.') : '';
}
function message(error: unknown): string {
  if (!(error instanceof Error)) return '请求失败，请重试。';
  try {
    const body = JSON.parse(error.message);
    return typeof body.message === 'string' ? body.message : '请求失败，请重试。';
  } catch { return error.message; }
}

export function AgentAssembly({ api, onPublished }: Props) {
  const [options, setOptions] = useState<Options>();
  const [reload, setReload] = useState(0);
  const [intent, setIntent] = useState<'create' | 'upgrade'>('create');
  const [draft, setDraft] = useState<Draft>(empty);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [description, setDescription] = useState('');
  const [drafting, setDrafting] = useState(false);
  const draftRequest = useRef<AbortController|undefined>(undefined);
  useEffect(() => () => { draftRequest.current?.abort(); }, []);

  useEffect(() => {
    let active = true;
    void api<Options>('/v1/factory/assembly-options').then(result => {
      if (active) { setOptions(result); setError(''); }
    }).catch(cause => { if (active) setError(message(cause)); });
    return () => { active = false; };
  }, [api, reload]);
  function selectVersion(id: string) {
    setMessages([]); setDescription('');
    const previous = options?.agents.find(agent => agent.agentId === id);
    setDraft(previous ? { ...previous, version: nextVersion(previous.version) } : empty());
  }
  function switchIntent(value: 'create' | 'upgrade') {
    if (value === intent) return;
    setIntent(value); setNotice(''); setError(''); setMessages([]); setDescription('');
    if (value === 'upgrade') selectVersion(options?.agents[0]?.agentId ?? '');
    else setDraft(empty());
  }
  async function generateDraft() {
    if (!description.trim() || busy || drafting) return;
    const chat: ChatMessage[] = [...messages, { role: 'user', content: description.trim() }];
    const recent = chat.length > 11 ? [chat[0], ...chat.slice(-10)] : chat;
    const controller = new AbortController();
    draftRequest.current = controller;
    setDrafting(true); setError(''); setNotice('');
    try {
      const answer = await api<{kind:'clarification';question:string} | {kind:'draft';draft:Draft}>('/v1/factory/assembly-drafts', {
        method:'POST', signal:controller.signal, body:JSON.stringify({intent, ...(intent === 'upgrade' ? {agentId:draft.agentId} : {}), messages:recent}),
      });
      if (answer.kind === 'clarification') setMessages([...recent, {role:'assistant',content:answer.question}]);
      else {
        setDraft(answer.draft); setMessages([]); setNotice('配置草案已填入表单，请核对职责和所选资源后提交审核。');
      }
      setDescription('');
    } catch (cause) {
      if (controller.signal.aborted) setNotice('已停止生成，需求内容已保留。');
      else setError(message(cause));
    } finally { draftRequest.current=undefined; setDrafting(false); }
  }
  function change(field: Exclude<keyof Draft, 'resources'>, value: string) {
    setDraft(current => ({ ...current, [field]: value }));
  }
  function toggle(group: Group, id: string) {
    setDraft(current => {
      const items = current.resources[group] ?? [];
      return { ...current, resources: { ...current.resources, [group]: items.includes(id) ? items.filter(item => item !== id) : [...items, id] } };
    });
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!options || busy || drafting) return;
    setBusy(true); setError(''); setNotice('');
    const { agentId, version, displayName, description, instructions, resources } = draft;
    try {
      const added = await api<{agentId:string;version:string;status:string}>('/v1/factory/releases', {
        method: 'POST',
        body: JSON.stringify({ intent, template: 'codex-text', agentId, version, displayName, description, instructions, resources }),
      });
      setNotice(added.agentId + ' · ' + added.version + ' 已提交审核。'); setDraft(empty()); setIntent('create'); setDescription(''); setMessages([]);
      setReload(value => value + 1); onPublished();
    } catch (cause) { setError(message(cause)); }
    finally { setBusy(false); }
  }
  return <section className="agent-assembly" aria-labelledby="assembly-heading">
    <header><h1 id="assembly-heading">组装写作智能体</h1><p>定义写作职责，选择该版本需要的技能、工具和业务能力。</p></header>
    {notice && <p className="assembly-notice" role="status">{notice}</p>}
    {drafting && <button type="button" className="text-button" onClick={()=>draftRequest.current?.abort()}>停止生成草案</button>}
    {error && <p className="assembly-error" role="alert">{error} {!options && <button type="button" className="text-button" onClick={() => setReload(value => value + 1)}>重新加载</button>}</p>}
    {!options ? !error && <p role="status">正在读取工厂资源…</p> : <form onSubmit={submit}>
      <fieldset disabled={busy || drafting} className="assembly-main-fields">
        <div className="assembly-mode" role="group" aria-label="发布方式">
          <button type="button" aria-pressed={intent === 'create'} onClick={() => switchIntent('create')}>新建智能体</button>
          <button type="button" aria-pressed={intent === 'upgrade'} disabled={!options.agents.length} onClick={() => switchIntent('upgrade')}>升级已有版本</button>
        </div>
        {intent === 'upgrade' && <label>选择写作智能体<select value={draft.agentId} onChange={e => selectVersion(e.target.value)}>
          {options.agents.map(agent => <option key={agent.agentId} value={agent.agentId}>{agent.displayName} · {agent.version}</option>)}
        </select></label>}
        <details open className="assembly-intake"><summary>用对话起草配置</summary>
          {messages.length > 0 && <div className="assembly-conversation" aria-live="polite">{messages.map((item, i) =>
            <p key={i}><strong>{item.role === 'user' ? '你' : '组装助手'}</strong>{item.content}</p>)}</div>}
          <label>{messages.length ? '回复组装助手' : '描述需求'}<textarea aria-label={messages.length ? '回复组装助手' : '描述需求'} rows={2} maxLength={3000} value={description} onChange={e => setDescription(e.target.value)}
            placeholder={intent === 'upgrade' ? '例如：沿用现有职责，增加草稿篇幅统计。' : '例如：我需要一位面向客户写研究报告的撰稿人，保留引用并复核篇幅。'} /></label>
          <button type="button" className="outline-button" disabled={!description.trim() || drafting} onClick={() => void generateDraft()}>{drafting ? '正在起草…' : messages.length ? '继续对话' : '生成配置草案'}</button>
        </details>
        <div className="assembly-basics">
          <label>智能体标识<input required maxLength={63} readOnly={intent === 'upgrade'} pattern={'[a-z][a-z0-9\\-]{1,62}'}
            title="以小写字母开头，可使用小写字母、数字和连字符，长度为 2–63。" value={draft.agentId} onChange={e => change('agentId', e.target.value)} placeholder="例如 editorial-writer" /></label>
          <label>发布版本<input required pattern={'(0|[1-9][0-9]{0,5})\\.(0|[1-9][0-9]{0,5})\\.(0|[1-9][0-9]{0,5})'} title="使用 X.Y.Z 格式" value={draft.version} onChange={e => change('version', e.target.value)} /></label>
        </div>
        <label>显示名称<input required maxLength={100} value={draft.displayName} onChange={e => change('displayName', e.target.value)} placeholder="例如 研究报告撰稿人" /></label>
        <label>能力说明<input required maxLength={500} value={draft.description} onChange={e => change('description', e.target.value)} placeholder="说明能交付什么，供任务规划时匹配。" /></label>
        {draft.agentId && <p className="assembly-declaration">发布的写作能力 <code>enterprise.{draft.agentId.replaceAll('-', '_')}.write</code></p>}
        <label>写作职责<textarea aria-label="写作职责" required maxLength={8000} rows={4} value={draft.instructions} onChange={e => change('instructions', e.target.value)} placeholder="描述目标读者、文稿结构、引用要求和交付标准。" /></label>
        {groups.map(({key,title,help}) => {
          const chosen = draft.resources[key] ?? [];
          const choices = options[key];
          return <fieldset className="assembly-resources" key={key}>
            <legend>{title}</legend><p>{help}</p>
            {choices.map(item => <label className="assembly-choice" key={item.id}>
              <input type="checkbox" checked={chosen.includes(item.id)} onChange={() => toggle(key, item.id)} />
              <span><strong>{item.label}</strong><code>{item.id}</code><small>{item.description}</small></span>
            </label>)}
            {chosen.filter(id => !choices.some(item => item.id === id)).map(id => <label key={id} className="assembly-choice">
              <input type="checkbox" checked onChange={() => toggle(key, id)} /><span><strong>{id}</strong><small>当前不可选，可取消后发布新版本。</small></span>
            </label>)}
            {!choices.length && !chosen.length && <small>当前没有可选项。</small>}
          </fieldset>;
        })}
        <footer><button type="submit" className="primary-button" disabled={busy}>{busy ? '正在提交…' : '提交版本审核'}</button><small>批准并通过自检后可用于工单。</small></footer>
      </fieldset>
    </form>}
  </section>;
}
