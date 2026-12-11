import { useEffect, useState } from 'react';
import type { TaskApi } from './RetryFailedNode';
import './console-access.css';

export type Dataset = { id: string; name: string; description?: string; documentCount?: number | null };
type DatasetPage = { items: Dataset[]; nextPage: number | null };

export async function loadDatasets(api: TaskApi, signal?: AbortSignal) {
  const items: Dataset[] = [];
  let page: number | null = 1;
  while (page !== null) {
    const result: DatasetPage = await api('/v1/knowledge/knowledge_datasets_list', {
      method: 'POST', body: JSON.stringify({ page, pageSize: 20 }), signal,
    });
    items.push(...result.items);
    page = result.nextPage;
  }
  return items;
}

export function KnowledgeAccess({ api }: { api: TaskApi }) {
  const [items, setItems] = useState<Dataset[]>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const request = new AbortController();
    setItems(undefined);
    setError('');
    loadDatasets(api, request.signal).then(rows => {
      if (!request.signal.aborted) setItems(rows);
    }).catch(reason => {
      if (!request.signal.aborted) setError(reason instanceof Error ? reason.message : '读取知识库清单失败。');
    });
    return () => request.abort();
  }, [api, attempt]);

  const showCounts = items?.some(item => typeof item.documentCount === 'number');
  return <section className="account-page" aria-labelledby="knowledge-title">
    <header className="account-heading">
      <h2 id="knowledge-title">知识库</h2>
      <p>当前登录令牌可直接访问的知识库。</p>
    </header>
    <section className="account-card" aria-labelledby="catalog-title">
      <div className="account-card-head">
        <h3 id="catalog-title">授权清单</h3>
        {items && <span className="catalog-count">共 {items.length} 个</span>}
      </div>
      {error ? <div className="account-message" role="alert">
        <p>{error}</p><button type="button" className="account-secondary" onClick={() => setAttempt(n => n + 1)}>重新加载</button>
      </div> : !items ? <p className="account-message" role="status">正在读取知识库…</p>
        : !items.length ? <p className="account-message" role="status">当前令牌暂无可访问的知识库。</p>
        : <table className="catalog-table" aria-labelledby="catalog-title">
          <thead><tr><th scope="col">知识库名称</th>{showCounts && <th scope="col" className="catalog-number">文档数</th>}</tr></thead>
          <tbody>{items.map(item => <tr key={item.id}>
            <td><div className="catalog-entry"><span className="catalog-book" aria-hidden="true" />
              <div><strong>{item.name}</strong>{item.description && <p>{item.description}</p>}</div>
            </div></td>
            {showCounts && <td className="catalog-number">{item.documentCount ?? '—'}</td>}
          </tr>)}</tbody>
        </table>}
    </section>
  </section>;
}
