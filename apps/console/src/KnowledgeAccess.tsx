import { useEffect, useState } from 'react';
import type { TaskApi } from './RetryFailedNode';

export type Dataset = {id: string; name: string};
type Hit = {chunkId: string; documentId: string; title: string; text: string};
type Page<T> = {items: T[]; nextPage: number | null};

function query<T>(api: TaskApi, tool: string, args: Record<string,unknown>) {
  return api<Page<T>>('/v1/knowledge/' + tool, {method: 'POST', body: JSON.stringify(args)});
}
export async function loadDatasets(api: TaskApi) {
  const items: Dataset[] = [];
  let page: number | null = 1;
  while (page !== null) {
    const result: Page<Dataset> = await query(api,'knowledge_datasets_list',{page,pageSize:20});
    items.push(...result.items);
    page = result.nextPage;
  }
  return items;
}

export function KnowledgeAccess({api}: {api: TaskApi}) {
  const [items,setItems] = useState<Dataset[]>([]);
  const [dataset,setDataset] = useState('');
  const [term,setTerm] = useState('');
  const [hits,setHits] = useState<Hit[]>([]);
  const [nextPage,setNextPage] = useState<number|null>(null);
  const [message,setMessage] = useState('正在读取知识库…');
  const [busy,setBusy] = useState(false);
  useEffect(() => {
    let current = true;
    loadDatasets(api).then(rows => {
      if (!current) return;
      setItems(rows); setDataset(rows[0]?.id ?? ''); setMessage(rows.length ? '' : '暂无可直接访问的知识库。');
    }).catch(e => { if (current) setMessage(e.message); });
    return () => { current = false; };
  },[api]);
  function clear() { setHits([]); setNextPage(null); setMessage(''); }
  async function search(page: number) {
    setBusy(true); setMessage('');
    try {
      const data = await query<Hit>(api,'knowledge_search',{datasetId:dataset,query:term.trim(),page,pageSize:10});
      setHits(prev => page === 1 ? data.items : [...prev,...data.items]); setNextPage(data.nextPage);
      if (!data.items.length) setMessage('没有找到匹配的片段。');
    } catch(e) { setMessage(e instanceof Error ? e.message : '查询失败。'); }
    finally { setBusy(false); }
  }
  return <section className="access-panel"><h2>知识库查询</h2>
    <form onSubmit={e => {e.preventDefault(); void search(1);}}>
      <label>可直接访问的知识库<select disabled={busy} value={dataset} onChange={e => {setDataset(e.target.value); clear();}}>
        {items.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
      <label>查询内容<input value={term} disabled={busy} onChange={e => {setTerm(e.target.value); clear();}}/></label>
      <button className="primary-button" disabled={busy || !dataset || !term.trim()}>搜索</button>
    </form>{message && <p role="status">{message}</p>}
    {hits.map((hit,i) => <article className="knowledge-hit" key={i}><h3>{hit.title}</h3><p>{hit.text}</p></article>)}
    {nextPage && <button className="outline-button" disabled={busy} onClick={() => void search(nextPage)}>更多结果</button>}</section>;
}
