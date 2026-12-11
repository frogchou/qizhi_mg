# 企业知识库工具 v1

中台维护连接与目录，智能体决定何时查询、如何拆分问题、选择哪些库、何时核对原文。服务启动不会遍历文档正文。系统目录按需加载，缓存 60 秒，在企业资产仓可手动刷新。

## 调用方式

原生 Codex 会话通过动态工具命名空间 `middleground` 获得下表中的函数。参数按 JSON Schema 校验。宿主向 `POST /internal/v1/instances/:instanceId/knowledge` 发送 `{leaseToken,tool,args}`。服务用有效租约定位当前工单、版本与父节点。运行时无需提供厂商 URL 和密钥。

| 工具 | 参数 | 用途 |
| --- | --- | --- |
| knowledge_systems_list | 无必填项 | 列出可用系统、连接状态与授权库数量 |
| knowledge_datasets_list | 可传 systemId、keyword | 按名称或简介找到库，取返回的 id |
| knowledge_documents_list | datasetId | 浏览文档，取文档 id |
| knowledge_search | datasetId、query | 单库检索，返回片段与来源。跨库或换词时多次调用 |
| knowledge_document_read | datasetId、documentId，可传 offset | 阅读解析后的分块，核对原文上下文 |

每项均可传 page、pageSize，默认第 1 页，每页 5 条，最多 20 条。跟随 nextPage 翻页。在阅读工具中以同一分页参数传 nextOffset 可继续读取长分块。检索片段有截断时用阅读工具核实。正常结果有 items，故障回执有 ok=false、code、retryable、message，不能把请求失败解释成没有匹配资料。引用来源时记录 datasetId、documentId、chunkId 及可用标题。

例如，核对某产品的服务承诺时，先通过 knowledge_datasets_list 查找产品手册和客服政策，分别用产品名、响应时间、例外条件搜索，再读文档核对生效日期。对不一致的来源说明适用条件。

## 范围和连接

- 主连接取自 RAGFLOW_BASE_URL 与 RAGFLOW_API_KEY。两项均可省略，此时也应省略 RAGFLOW_DATASET_IDS。配置旧白名单时默认沿用它，MG_KNOWLEDGE_ALL=1 则发现主连接凭据可见的全部库。旧版专用检索节点继续使用主连接。
- 主连接的库沿用原 ID，其他连接使用 `系统标识:库ID`。将 `system:系统标识` 作为选择项可覆盖该系统后续新增的库。选择项不计入实际库数量。
- 原生装配版本 datasetIds 为空表示不进一步缩小范围。个人令牌在飞书和桌面建单时，缺省的 authorizedDatasetIds 取发起人当前获准的库，显式空数组表示本单不用知识库。管理员和系统单沿用工厂默认范围。个人单调用知识工具时还会复核令牌的有效期和现有授权。每级非空版本选择与工单范围逐级取交集。限制作用于中台工具。
- 管理员 GET /v1/factory/knowledge-systems 获取 providers、tools、version、systems。POST 同一路径，action 为 refresh，或 enable / disable 并指定 id。test / save 提交 id、name、provider、baseUrl 和 apiKey。相同类型且地址不变时可留空密钥沿用。主连接由环境维护。
- 新增连接写入 MG_KNOWLEDGE_FILE，默认在工作区根目录的上一级。需单个中台写入，目录应仅供服务账号使用。文件按 0600 原子替换，含明文凭据，备份时按密钥文件管理。管理响应不返回密钥。

## 新增厂商

在 providers.ts 实现 Provider 的 datasets、documents、search、read，在 providers 注册类型。适配器负责鉴权、分页、校验来源、规范化计数和稳定标识。遇到无法直接作为路径段的厂商 ID 时需在适配层做可逆映射。使用相同的地址和 API Key 认证方式时，桌面从注册表获得类型，无需修改智能体。需要 OAuth 等新认证方式时应同步扩展连接配置和管理表单。

目前内置 RAGFlow，使用[官方 HTTP API](https://ragflow.io/docs/http_api_reference) 的数据集、文档、分块与检索接口。工具协议见 packages/agent-protocol/src/knowledge-tools.ts。
