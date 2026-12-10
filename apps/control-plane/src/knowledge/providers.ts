export type Connection = { baseUrl: string; apiKey: string };
export type Dataset = {
  id: string;
  name: string;
  description?: string;
  documentCount: number | null;
  chunkCount: number | null;
};
type Page = { page: number; pageSize: number };
type Document = { id: string; name: string; chunkCount: number | null };
type Fragment = { chunkId: string; documentId: string; title: string; text: string; score?: number };
export interface Provider {
  datasets(): Promise<Dataset[]>;
  documents(id: string, page: Page): Promise<{ items: Document[]; total?: number }>;
  read(id: string, documentId: string, page: Page): Promise<{ items: Fragment[]; total?: number }>;
  search(id: string, query: string, page: Page): Promise<{ items: Fragment[]; total?: number }>;
}
export type Adapter = (config: Connection, fetcher: typeof fetch) => Provider;
const count = (n: unknown) => (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null);
const str = (s: unknown, max = 256) => (typeof s === 'string' ? s.slice(0, max) : '');
function identifier(s: unknown) {
  if (typeof s !== 'string' || !/^[-a-zA-Z0-9_]{1,120}$/.test(s)) throw Error('无效的资源标识');
  return s;
}
function rows(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value) || value.some((x) => !x || typeof x !== 'object')) throw Error('知识库数据格式错误');
  return value;
}
const ragflow: Adapter = ({ baseUrl, apiKey }, fetcher) => {
  async function request(path: string, page: Page, body?: Record<string, unknown>) {
    const url = new URL(baseUrl.replace(/\/+$/, '') + '/api/v1/' + path);
    const params = { page: page.page, page_size: page.pageSize };
    if (!body) url.search = 'page=' + params.page + '&page_size=' + params.page_size;
    const res = await fetcher(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      ...(body && { body: JSON.stringify({ ...body, ...params }) }),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw Error('连接失败');
    }
    const json = await res.json();
    if (json?.code !== 0 || !json.data) throw Error('知识库响应异常');
    return json.data;
  }
  function fragments(data: Record<string, unknown>, id: string, documentId?: string) {
    const items = rows(data.chunks).map((x) => {
      if (x.dataset_id !== id || (documentId && x.document_id !== documentId) || typeof x.content !== 'string')
        throw Error('来源不符');
      return {
        chunkId: identifier(x.id),
        documentId: identifier(x.document_id),
        title: str(x.docnm_kwd ?? x.document_keyword),
        text: x.content,
        ...(typeof x.similarity === 'number' && { score: x.similarity }),
      };
    });
    return { items, total: count(data.total) ?? undefined };
  }
  return {
    async datasets() {
      const all = new Map<string, Dataset>();
      for (let page = 1; page <= 100; page++) {
        const batch = rows(await request('datasets', { page, pageSize: 100 }));
        const before = all.size;
        for (const x of batch) {
          const id = identifier(x.id);
          all.set(id, {
            id,
            name: str(x.name) || id,
            description: str(x.description, 400),
            documentCount: count(x.document_count ?? x.doc_num),
            chunkCount: count(x.chunk_count ?? x.chunk_num),
          });
        }
        if (batch.length < 100) return [...all.values()];
        if (before === all.size) break;
      }
      throw Error('目录分页异常');
    },
    async documents(id, page) {
      const data = await request('datasets/' + identifier(id) + '/documents', page);
      return {
        items: rows(data.docs).map((d) => {
          if (d.dataset_id && d.dataset_id !== id) throw Error('文档来源不符');
          return { id: identifier(d.id), name: str(d.name), chunkCount: count(d.chunk_count) };
        }),
        total: count(data.total) ?? undefined,
      };
    },
    async read(id, doc, page) {
      return fragments(
        await request('datasets/' + identifier(id) + '/documents/' + identifier(doc) + '/chunks', page),
        id,
        doc,
      );
    },
    async search(id, query, page) {
      return fragments(await request('retrieval', page, { dataset_ids: [id], question: query }), id);
    },
  };
};
export const providers: Record<string, Adapter> = { ragflow };
