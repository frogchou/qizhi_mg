import { useEffect, useRef, useState } from 'react';
import './task-retry.css';

export type TaskApi = <T>(path: string, options?: RequestInit) => Promise<T>;

type RetryOptions = {
  nodeId: string;
  nodeKey: string;
  expectedAttemptId: string;
  agentId: string;
  currentVersion: string;
  versions: string[];
};

type Row = Record<string, unknown>;

function failureReason(node?: Row): string {
  const result = node?.output as { output?: { message?: unknown }; error?: unknown; risks?: unknown[] } | null;
  return [result?.output?.message, result?.error, result?.risks?.[0]]
    .find((value): value is string => typeof value === 'string' && value.trim().length > 0) ?? '';
}

function errorMessage(error: unknown, fallback: string): string {
  if (!(error instanceof Error) || !error.message) return fallback;
  try {
    const response = JSON.parse(error.message);
    if (typeof response?.message === 'string') return response.message;
    if (Array.isArray(response?.message)) return response.message.join('，');
  } catch { /* A network error or plain-text API response already has a message. */ }
  return error.message;
}

export function RetryFailedNode({ taskId, nodes, attempts, api, onRetried }: {
  taskId: string;
  nodes: Row[];
  attempts: Row[];
  api: TaskApi;
  onRetried: (taskId: string) => void;
}) {
  const [available, setAvailable] = useState<{ nodes: Row[]; options: RetryOptions | null }>();
  const [choice, setChoice] = useState<{ attemptId: string; version: string }>();
  const [reload, setReload] = useState(0);
  const [loadError, setLoadError] = useState('');
  const [submitError, setSubmitError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [acceptedAttempt, setAcceptedAttempt] = useState('');
  const submittedAttempt = useRef('');
  const mounted = useRef(false);
  const base = '/v1/tasks/' + encodeURIComponent(taskId);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void api<RetryOptions | null>(base + '/retry-options', { signal: controller.signal })
      .then((next) => {
        if (controller.signal.aborted) return;
        setAvailable({ nodes, options: next });
        setLoadError('');
      }).catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setAvailable(undefined);
        setLoadError(errorMessage(error, '无法读取可重试的节点。'));
      });
    return () => controller.abort();
  }, [api, base, nodes, reload]);

  const options = available?.nodes === nodes ? available.options : null;
  const version = choice && choice.attemptId === options?.expectedAttemptId ? choice.version : options?.currentVersion;
  const selectedVersion = options && version && options.versions.includes(version) ? version : '';

  async function retry() {
    if (submitting || !options || !selectedVersion || submittedAttempt.current === options.expectedAttemptId) return;
    submittedAttempt.current = options.expectedAttemptId;
    setSubmitting(true);
    setSubmitError('');
    try {
      await api(base + '/retry-failed-node', {
        method: 'POST',
        body: JSON.stringify({ nodeId: options.nodeId, expectedAttemptId: options.expectedAttemptId, agentVersion: selectedVersion }),
      });
      if (!mounted.current) return;
      setAcceptedAttempt(options.expectedAttemptId);
      onRetried(taskId);
    } catch (error) {
      if (!mounted.current) return;
      submittedAttempt.current = '';
      setAvailable(undefined);
      setSubmitError(errorMessage(error, '重试请求失败。'));
      setReload((previous) => previous + 1);
    } finally {
      if (mounted.current) setSubmitting(false);
    }
  }

  if (acceptedAttempt && (!options || options.expectedAttemptId === acceptedAttempt))
    return <p className="retry-status" role="status">已提交重试。后续进度可在此工单的执行时间线查看。</p>;
  if (loadError) return <div className="retry-status" role="alert">读取重试选项失败。{loadError}
    <button type="button" className="outline-button" onClick={() => setReload((previous) => previous + 1)}>重新获取状态</button></div>;
  if (!options?.versions.length) return submitError ? <p className="retry-status" role="alert">{submitError}</p> : null;

  const node = nodes.find((item) => item.id === options.nodeId);
  const attempt = attempts.find((item) => item.id === options.expectedAttemptId);
  const title = typeof node?.display_title === 'string' && node.display_title ? node.display_title : options.nodeKey;
  const reason = failureReason(node);
  return <section className="retry-panel" aria-label="重试失败节点">
    <h3>重试失败节点</h3>
    <p><strong>{title}</strong> · {options.agentId} {options.currentVersion}
      {attempt?.attempt_number ? ' · 第 ' + String(attempt.attempt_number) + ' 次执行失败' : ' · 上次执行失败'}</p>
    {reason && <p className="retry-reason">失败原因：{reason}</p>}
    <p>重试会在本工单中新增一次执行。原失败记录、已绑定的资料和已保存的检查点都会保留。</p>
    <div className="retry-actions">
      <label>重试使用的智能体版本（已审核）
        <select value={selectedVersion} disabled={submitting} onChange={(event) => setChoice({ attemptId: options.expectedAttemptId, version: event.target.value })}>
          {!selectedVersion && <option value="" disabled>选择已审核版本</option>}
          {options.versions.map((item) => <option key={item} value={item}>{item}{item === options.currentVersion ? '（原版本）' : ''}</option>)}
        </select>
      </label>
      <button type="button" className="primary-button" disabled={submitting || !selectedVersion} onClick={() => void retry()}>
        {submitting ? '正在提交重试…' : '从已保存进度重试'}
      </button>
    </div>
    {submitError && <p className="retry-reason" role="alert">{submitError}</p>}
  </section>;
}
