import { useEffect, useState, type FormEvent } from 'react';
import { loadDatasets, type Dataset } from './KnowledgeAccess';
import type { TaskApi } from './RetryFailedNode';
import './console-access.css';

export type AccessToken = {id: string; name: string; role: 'admin'|'user'; purpose: string;
  enabled: boolean; expiresAt: string|null; status: 'active'|'disabled'|'expired'; datasetIds: string[]; email?: string|null};
const blank: AccessToken = {id:'',name:'',role:'user',purpose:'',enabled:true,expiresAt:null,status:'active',datasetIds:[]};
const labels = {active:'有效', disabled:'已停用', expired:'已过期'};
function localDate(value: string|null) {
  if (!value) return '';
  const date = new Date(value);
  return new Date(date.getTime()-date.getTimezoneOffset()*60000).toISOString().slice(0,19);
}

export function TokenManagement({api}: {api: TaskApi}) {
  const [tokens,setTokens] = useState<AccessToken[]>([]);
  const [datasets,setDatasets] = useState<Dataset[]>([]);
  const [directoryError,setDirectoryError] = useState('');
  const [draft,setDraft] = useState<AccessToken|null>(null);
  const [expiry,setExpiry] = useState('');
  const [secret,setSecret] = useState('');
  const [notice,setNotice] = useState('');
  const [saving,setSaving] = useState(false);
  const [now,setNow] = useState(Date.now);
  useEffect(() => {
    const next = Math.min(...tokens.filter(t=>t.enabled && t.expiresAt).map(t=>Date.parse(t.expiresAt!)).filter(t=>t>now));
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(()=>setNow(Date.now()),Math.max(1,Math.min(2147483647,next-Date.now()+1)));
    return () => window.clearTimeout(timer);
  },[tokens,now]);
  useEffect(() => {
    api<AccessToken[]>('/v1/tokens').then(setTokens).catch(e => setNotice(e.message));
    loadDatasets(api).then(setDatasets).catch(e => setDirectoryError(e.message));
  },[api]);
  function edit(token: AccessToken) {
    setDraft(token); setExpiry(localDate(token.expiresAt)); setSecret(''); setNotice('');
  }
  async function save(event: FormEvent) {
    event.preventDefault(); if (!draft || saving) return;
    setSaving(true); setNotice('');
    try {
      const { role,name,purpose,enabled,datasetIds } = draft;
      const email = draft.email?.trim() || null;
      const previous = tokens.find(t => t.id === draft.id)?.email ?? null;
      const body = JSON.stringify({role,name,purpose,enabled,datasetIds:role === 'admin' ? [] : datasetIds,
        ...(role === 'user' && email !== previous ? {email} : {}),
        expiresAt:expiry ? new Date(expiry).toISOString() : null});
      let saved: AccessToken;
      if (draft.id) saved = await api('/v1/tokens/'+draft.id,{method:'PUT',body});
      else {
        const data = await api<{token:AccessToken;secret:string}>('/v1/tokens',{method:'POST',body});
        saved = data.token; setSecret(data.secret);
      }
      setTokens(current => draft.id ? current.map(t => t.id === saved.id ? saved : t) : [...current,saved]);
      setDraft(null); setNotice('令牌已保存。');
    } catch(e) { setNotice(e instanceof Error ? e.message : '保存失败。'); }
    finally { setSaving(false); }
  }
  const choices = [...datasets,...(draft?.datasetIds ?? []).filter(id => !datasets.some(d => d.id === id)).map(id=>({id,name:id}))];
  return <section className="access-panel"><header><h2>Token 管理</h2><button className="primary-button" disabled={saving} onClick={()=>edit(blank)}>新建 Token</button></header>
    {notice && <p role="status">{notice}</p>}
    {secret && <label>新令牌仅显示一次，请复制保存<input aria-label="新令牌" readOnly value={secret} onFocus={e=>e.target.select()}/></label>}
    {draft && <form onSubmit={save}><h3>{draft.id ? '编辑令牌' : '新建令牌'}</h3>
      <label>使用者名称<input required maxLength={100} value={draft.name} onChange={e=>setDraft({...draft,name:e.target.value})}/></label>
      <label>用途<input maxLength={500} value={draft.purpose} onChange={e=>setDraft({...draft,purpose:e.target.value})}/></label>
      <label>角色<select value={draft.role} disabled={!!draft.id} onChange={e=>setDraft({...draft,role:e.target.value as AccessToken['role']})}><option value="user">用户</option><option value="admin">管理员</option></select></label>
      {draft.role === 'user' && <label>工单邮箱（选填）<input type="text" inputMode="email" autoCapitalize="none" spellCheck={false} maxLength={320} value={draft.email ?? ''} onChange={e=>setDraft({...draft,email:e.target.value})}/>
        <small>保存后将此邮箱直接分配给该用户。清空地址或停用令牌会解除绑定。</small></label>}
      <label>到期时间（本地时间，留空表示长期有效）<input type="datetime-local" step="1" value={expiry} onChange={e=>setExpiry(e.target.value)}/></label>
      <label className="access-check"><input type="checkbox" checked={draft.enabled} onChange={e=>setDraft({...draft,enabled:e.target.checked})}/>启用令牌</label>
      {draft.role==='user' && <fieldset><legend>可直接访问的知识库</legend>
        {directoryError && <p role="status">{directoryError}</p>}
        {!choices.length && !directoryError && <p>暂无可选知识库。</p>}
        {choices.map(row=><label key={row.id} className="access-check"><input type="checkbox" checked={draft.datasetIds.includes(row.id)}
          onChange={e=>setDraft({...draft,datasetIds:e.target.checked?[...draft.datasetIds,row.id]:draft.datasetIds.filter(id=>id!==row.id)})}/>{row.name}</label>)}</fieldset>}
      <div><button className="primary-button" disabled={saving}>保存</button> <button type="button" className="outline-button" disabled={saving} onClick={()=>setDraft(null)}>取消</button></div>
    </form>}
    <div className="token-table"><table><thead><tr>{['使用者','角色','用途','工单邮箱','到期时间','状态','操作'].map(v=><th key={v}>{v}</th>)}</tr></thead>
      <tbody>{tokens.map(t=><tr key={t.id}><td>{t.name}</td><td>{t.role==='admin'?'管理员':'用户'}</td><td>{t.purpose || '—'}</td>
        <td>{t.email ?? '—'}</td>
        <td>{t.expiresAt?new Date(t.expiresAt).toLocaleString():'长期有效'}</td><td>{!t.enabled?labels.disabled:t.expiresAt && Date.parse(t.expiresAt)<=Math.max(now,Date.now())?labels.expired:labels.active}</td>
        <td><button className="outline-button" disabled={saving} onClick={()=>edit(t)}>编辑</button></td></tr>)}</tbody></table></div></section>;
}
