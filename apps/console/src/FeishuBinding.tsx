import { useEffect, useState } from 'react';
import type { TaskApi } from './RetryFailedNode';

type BindingState = {
  binding?: { openId: string; tenantKey: string };
  pending?: { id: string; openId?: string; tenantKey?: string; expiresAt: string };
};
const endpoint = '/v1/me/feishu';

export function FeishuBinding({api}: {api: TaskApi}) {
  const [status, setStatus] = useState<BindingState>();
  const [issued, setIssued] = useState<{id: string; code: string}>();
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const pendingId = status?.pending?.id;

  useEffect(() => {
    let active = true;
    let timer: number | undefined;
    async function load() {
      try {
        const next = await api<BindingState>(endpoint);
        if (!active) return;
        setStatus(next);
        if (next.pending && !next.binding) timer = window.setTimeout(load, 3000);
      } catch (e) {
        if (active) setNotice(e instanceof Error ? e.message : '读取飞书绑定失败。');
      }
    }
    if (!busy) void load();
    return () => { active = false; window.clearTimeout(timer); };
  }, [api, busy, refresh]);

  async function act(action: 'pair' | 'confirm' | 'unbind') {
    if (busy) return;
    setBusy(true);
    setNotice('');
    try {
      const path = endpoint + '/' + action;
      if (action === 'pair') {
        const next = await api<{id: string; code: string; expiresAt: string}>(path, {method: 'POST'});
        setIssued(next);
        setStatus({pending: {id: next.id, expiresAt: next.expiresAt}});
      } else {
        await api(path, {method: 'POST', ...(action === 'confirm' ? {body: JSON.stringify({id: pendingId})} : {})});
        setIssued(undefined);
      }
      setRefresh(n => n + 1);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : '飞书绑定操作失败。');
    } finally {
      setBusy(false);
    }
  }
  return <section className="access-panel" aria-labelledby="feishu-title">
    <h2 id="feishu-title">绑定飞书</h2>
    {notice && <p role="alert">{notice} <button className="text-button" onClick={() => { setNotice(''); setRefresh(n => n + 1); }}>刷新</button></p>}
    {!status && !notice && <p role="status">正在读取绑定状态…</p>}
    {status?.binding ? <>
      <p>已绑定飞书身份 <code>{status.binding.openId}</code>，企业 <code>{status.binding.tenantKey}</code>。</p>
      <button disabled={busy} className="outline-button" onClick={() => void act('unbind')}>解除绑定</button>
    </> : status && <>
      {status.pending?.openId ? <>
        <p>飞书用户 <code>{status.pending.openId}</code> 已提交配对码。请核对机器人私聊中显示的用户 ID 和企业 <code>{status.pending.tenantKey}</code>。</p>
        <button disabled={busy} className="primary-button" onClick={() => void act('confirm')}>确认这是我的飞书账号</button>
      </> : <>
        {issued && issued.id === pendingId
          ? <p>请用自己的飞书账号私聊「栖知中台」发送配对码 <strong><code>{issued.code}</code></strong>，再回到此处确认。</p>
          : <p>生成配对码后，用自己的飞书账号私聊「栖知中台」发送该码。</p>}
        <button disabled={busy} className="primary-button" onClick={() => void act('pair')}>{pendingId ? '重新生成配对码' : '生成配对码'}</button>
      </>}
      {status.pending && <p>配对码有效至 {new Date(status.pending.expiresAt).toLocaleTimeString()}。</p>}
    </>}
  </section>;
}
