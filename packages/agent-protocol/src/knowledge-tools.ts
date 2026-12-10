/** Shared v1 wire contract. Only the control plane resolves provider credentials. */
const id = { type: 'string', pattern: '^[a-zA-Z0-9_.:-]{1,160}$' };
const pagination = {
  page: { type: 'integer', minimum: 1, maximum: 10000 },
  pageSize: { type: 'integer', minimum: 1, maximum: 20 },
};
function tool(name: string, description: string, properties: Record<string, unknown>, required: string[] = []) {
  return {
    name,
    description: description + '。分页从 1 开始，可用 nextPage 继续。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { ...properties, ...pagination },
      required,
    },
  };
}
export const knowledgeToolset = [
  tool('knowledge_systems_list', '列出本单可用的知识库系统、类型和库数量', {}),
  tool('knowledge_datasets_list', '按名称或简介筛选可用知识库，返回 id、系统和文档数', {
    systemId: id,
    keyword: { type: 'string', maxLength: 120 },
  }),
  tool('knowledge_documents_list', '浏览指定知识库的文档，返回文档 id、标题和分块数', { datasetId: id }, [
    'datasetId',
  ]),
  tool(
    'knowledge_search',
    '在一个知识库中按问题或关键词检索，返回原文片段及文档和分块标识。可换词、换库、多次检索',
    { datasetId: id, query: { type: 'string', pattern: '\\S', maxLength: 2000 } },
    ['datasetId', 'query'],
  ),
  tool(
    'knowledge_document_read',
    '按页阅读指定文档的解析分块，核对上下文和出处。长分块用 offset 从指定字符继续读取',
    { datasetId: id, documentId: id, offset: { type: 'integer', minimum: 0 } },
    ['datasetId', 'documentId'],
  ),
];
