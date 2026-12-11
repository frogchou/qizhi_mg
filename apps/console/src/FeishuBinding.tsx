import { useEffect, useState } from 'react';
import type { TaskApi } from './RetryFailedNode';
import { CopyableValue } from './CopyableValue';
import './console-access.css';

type FeishuIdentity = { openId: string; tenantKey: string };
type Pairing = { id: string; expiresAt: string };
type BindingState = { binding?: FeishuIdentity; pending?: Pairing & Partial<FeishuIdentity> };
const endpoint = '/v1/me/feishu';
const steps = [
  { title: '生成配对码', description: '用当前登录的栖知账号生成配对码，有效期为 10 分钟。' },
  { title: '私聊发送配对码', description: '用要绑定的飞书账号，单聊「栖知中台」，将完整配对码作为一条消息发送。' },
  { title: '核对身份并确认', description: '回到此页，核对机器人回复的用户 ID 和企业标识，确认是自己的飞书账号。' },
];

function IdentityFields({ openId, tenantKey }: FeishuIdentity) {
  return <div className="identity-fields">
    <CopyableValue key={openId} label="飞书用户 ID" alias="Open ID" value={openId} />
    <CopyableValue key={tenantKey} label="企业标识" alias="Tenant Key" value={tenantKey} />
  </div>;
}

export function FeishuBinding({ api }: { api: TaskApi }) {
  const [status, setStatus] = useState<BindingState>();
  const [issued, setIssued] = useState<Pairing & { code: string }>();
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const pending = status?.pending;
  const binding = status?.binding;
  const claimed = pending?.openId && pending.tenantKey ? { openId: pending.openId, tenantKey: pending.tenantKey } : undefined;
  const step = claimed ? 3 : pending ? 2 : 1;
  const currentCode = issued && issued.id === pending?.id ? issued.code : undefined;

  useEffect(() => {
    if (busy) return;
    const request = new AbortController();
    let timer: number | undefined;
    async function load() {
      try {
        const next = await api<BindingState>(endpoint, { signal: request.signal });
        if (request.signal.aborted) return;
        setStatus(next);
        if (next.pending && !next.binding) timer = window.setTimeout(load, 3000);
      } catch (reason) {
        if (!request.signal.aborted) setNotice(reason instanceof Error ? reason.message : '读取飞书绑定失败。');
      }
    }
    void load();
    return () => { request.abort(); window.clearTimeout(timer); };
  }, [api, busy, refresh]);

  async function act(action: 'pair' | 'confirm' | 'unbind') {
    if (busy || (action === 'confirm' && !claimed)) return;
    setBusy(true);
    setNotice('');
    try {
      if (action === 'pair') {
        const next = await api<Pairing & { code: string }>(endpoint + '/pair', { method: 'POST' });
        setIssued(next);
        setStatus({ pending: { id: next.id, expiresAt: next.expiresAt } });
      } else {
        const next = await api<BindingState>(endpoint + '/' + action, {
          method: 'POST', ...(action === 'confirm' ? { body: JSON.stringify({ id: pending?.id }) } : {}),
        });
        setIssued(undefined);
        setStatus(next);
      }
    } catch (reason) {
      setNotice(reason instanceof Error ? reason.message : '飞书绑定操作失败。');
    } finally {
      setBusy(false);
    }
  }

  return <section className="account-page" aria-labelledby="feishu-title">
    <header className="account-heading">
      <h2 id="feishu-title">绑定飞书</h2>
      <p>将当前栖知账号与飞书关联，在飞书中发起工单、补充资料和验收成果。</p>
    </header>
    {notice && <div className="account-alert" role="alert"><span>{notice}</span>
      <button type="button" className="account-secondary" onClick={() => { setNotice(''); setRefresh(n => n + 1); }}>重新读取</button>
    </div>}
    {!status && !notice && <p className="account-message" role="status">正在读取绑定状态…</p>}
    {binding ? <>
      <section className="account-card" aria-labelledby="identity-title">
        <div className="account-card-head"><h3 id="identity-title">飞书身份</h3>
          <span className="binding-status is-bound">已绑定</span></div>
        <IdentityFields {...binding} />
        <div className="account-card-foot">
          <button type="button" disabled={busy} className="account-secondary" onClick={() => void act('unbind')}>解除绑定</button>
        </div>
      </section>
      <details className="binding-guide">
        <summary>查看绑定流程</summary>
        <ol>{steps.map(s => <li key={s.title}><strong>{s.title}</strong><p>{s.description}</p></li>)}</ol>
      </details>
    </> : status && <section className="account-card" aria-labelledby="flow-title">
      <div className="account-card-head"><h3 id="flow-title">绑定流程</h3>
        <span className={'binding-status' + (pending ? ' in-progress' : '')} role="status">{claimed ? '待确认' : pending ? '待发送配对码' : '未绑定'}</span></div>
      <ol className="binding-steps">
        {steps.map((s, index) => {
          const n = index + 1;
          return <li key={s.title} aria-current={n === step ? 'step' : undefined} className={n < step ? 'is-complete' : undefined}>
            <span className="step-number" aria-hidden="true">{n < step ? '✓' : n}</span>
            <div className="step-body"><h4>{s.title}</h4><p>{s.description}</p>
              {n === 1 && step === 1 && <>
                {issued && Date.parse(issued.expiresAt) <= Date.now() && <p role="status">上一个配对码已过期，请重新生成。</p>}
                <button type="button" className="account-primary" disabled={busy} onClick={() => void act('pair')}>生成配对码</button>
              </>}
              {n === 2 && step === 2 && pending && <>
                {currentCode ? <div className="pair-code"><CopyableValue key={currentCode} label="配对码" value={currentCode} /></div>
                  : <p className="pair-hint">若未保存配对码，可重新生成。已发送配对码的账号会在此处自动显示。</p>}
                <div className="pair-actions"><span>有效至 <time dateTime={pending.expiresAt}>{new Date(pending.expiresAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}</time></span>
                  <button type="button" className="account-link" disabled={busy} onClick={() => void act('pair')}>重新生成配对码</button></div>
              </>}
              {n === 3 && claimed && <>
                <IdentityFields {...claimed} />
                <div className="confirm-actions">
                  <button type="button" className="account-primary" disabled={busy} onClick={() => void act('confirm')}>确认这是我的飞书账号</button>
                  <button type="button" className="account-link" disabled={busy} onClick={() => void act('pair')}>重新配对</button>
                </div>
              </>}
            </div>
          </li>;
        })}
      </ol>
    </section>}
  </section>;
}
