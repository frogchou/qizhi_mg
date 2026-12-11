import { useEffect, useState } from 'react';
import type { TaskApi } from './RetryFailedNode';
import './console-access.css';

type Pending = { id: string; action: 'bind' | 'unbind'; address: string; expiresAt: string; resendAt: string };
type State = { serviceAddress: string; binding?: { id: string; address: string }; pending?: Pending };
const endpoint = '/v1/me/email';
const time = (stamp: string) => new Date(stamp).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

export function EmailBinding({ api }: { api: TaskApi }) {
  const [state, setState] = useState<State>();
  const [address, setAddress] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [now, setNow] = useState(Date.now);
  const binding = state?.binding;
  const pending = state?.pending && Date.parse(state.pending.expiresAt) > now ? state.pending : undefined;
  const coolingDown = pending && Date.parse(pending.resendAt) > now;

  useEffect(() => {
    const controller = new AbortController();
    api<State>(endpoint, { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) { setState(result); setNow(Date.now()); }
    }).catch(reason => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : '读取邮箱绑定失败。');
    });
    return () => controller.abort();
  }, [api, refresh]);
  useEffect(() => {
    if (!pending) return;
    const next = Date.parse(coolingDown ? pending.resendAt : pending.expiresAt);
    const timer = window.setTimeout(() => setNow(Date.now()), Math.max(1, next - Date.now() + 1));
    return () => window.clearTimeout(timer);
  }, [pending, coolingDown]);

  async function submit(action: 'bind' | 'unbind' | 'confirm', target?: string) {
    if (busy) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const confirm = action === 'confirm';
      const payload = confirm ? { id: pending?.id, code } : { action, ...(action === 'bind' && { address: target }) };
      const result = await api<State>(endpoint + (confirm ? '/confirm' : '/verification'), { method: 'POST', body: JSON.stringify(payload) });
      setState(result); setNow(Date.now()); setCode('');
      if (confirm) {
        setAddress('');
        setNotice(result.binding ? '邮箱绑定已更新。' : '邮箱已解绑。');
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '邮箱绑定操作失败。');
      setRefresh(current => current + 1);
    } finally { setBusy(false); }
  }

  return <section className="account-page" aria-labelledby="email-title">
    <header className="account-heading"><h2 id="email-title">绑定邮箱</h2>
      <p>用绑定的邮箱{state?.serviceAddress ? <>向 <a href={'mailto:' + state.serviceAddress}>{state.serviceAddress}</a> 发送工单</> : '发送工单'}，在同一邮箱收取回复。</p></header>
    {error && <div className="account-alert" role="alert">{error}
      {!state && <button className="account-secondary" onClick={() => { setError(''); setRefresh(n => n + 1); }}>重新读取</button>}</div>}
    {notice && <p className="account-message" role="status">{notice}</p>}
    {!state && !error && <p className="account-message" role="status">正在读取绑定状态…</p>}
    {state && <section className="account-card">
      <div className="account-card-head"><h3>工单邮箱</h3>
        <span className={'binding-status' + (binding ? ' is-bound' : '')}>{binding ? '已绑定' : '未绑定'}</span></div>
      <div className="email-binding-body">
        {binding && <div className="email-bound"><strong>{binding.address}</strong>
          <button type="button" className="account-link" disabled={busy || !!coolingDown}
            onClick={() => void submit('unbind')}>发送解绑验证码</button></div>}
        <form onSubmit={e => { e.preventDefault(); void submit('bind', address); }}>
          <label htmlFor="email-address">{binding ? '更换为新邮箱' : '邮箱地址'}</label>
          <div className="email-input-row"><input id="email-address" autoComplete="email" inputMode="email" type="text" maxLength={320} required
            autoCapitalize="none" spellCheck={false} value={address} onChange={e => setAddress(e.target.value)} />
            <button className="account-secondary" disabled={busy || !!coolingDown || !address.trim()}>发送验证码</button></div>
        </form>
        {pending && <form className="email-confirm" onSubmit={e => { e.preventDefault(); void submit('confirm'); }}>
          <label htmlFor="email-code">{pending.action === 'unbind' ? '验证当前邮箱以解绑' : '验证邮箱以绑定'}</label>
          <p>请查看 <strong>{pending.address}</strong> 收到的六位验证码，有效至 <time dateTime={pending.expiresAt}>{time(pending.expiresAt)}</time>。</p>
          <div className="email-input-row"><input id="email-code" type="text" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}"
            maxLength={6} value={code} onChange={e => setCode(e.target.value)} required />
            <button className="account-primary" disabled={busy || !/^\d{6}$/.test(code)}>{pending.action === 'unbind' ? '确认解绑' : '确认绑定'}</button></div>
          {coolingDown ? <small>{time(pending.resendAt)} 后可重新申请验证码。</small>
            : <button type="button" className="account-link" disabled={busy} onClick={() => void submit(pending.action, pending.address)}>重新发送验证码</button>}
        </form>}
        {!pending && state.pending && <p role="status">验证码已到期，请重新申请。</p>}
      </div>
    </section>}
  </section>;
}
