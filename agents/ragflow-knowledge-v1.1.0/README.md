# RAGFlow 授权知识查询 1.1.0

`ragflow-knowledge@1.1.0` 提供 Native 能力 `knowledge.retrieve`。它保留 `query` 单独调用的方式，并允许从当前工单授权范围内选择实际参与检索的数据集。

```json
{ "query": "三月收到多少次反馈？", "datasetIds": ["dataset-from-authorized-list"] }
```

## 检索与出处

省略 `datasetIds` 时，执行器按租约中的 `RAGFLOW_DATASET_IDS` 逐库检索。提交的选择必须是非空、无重复的字符串 ID 数组，每个 ID 均须已获授权。任意越权 ID 会在发出首个请求前终止本次调用。租约没有授权数据集时返回失败。可用 ID 由 `knowledge.datasets.list` 提供。

每个已选择的 ID 对应一次 `POST /api/v1/retrieval`，每库取第一页最多 10 个片段，兼容不同数据集使用不同嵌入模型的情况。执行器仅接受有原始片段 ID、非空正文且返回的数据集 ID 与请求完全匹配的片段。网络、业务码或响应结构错误会令节点失败。[RAGFlow HTTP API](https://ragflow.io/docs/http_api_reference#retrieve-chunks)

协议顶层 `evidence` 保存原文摘录、`ragflow:<文档ID>:<片段ID>` 来源、数据集 ID，以及服务提供的文档 ID、标题和相似度。`output.answer` 给出带出处的正文，`output.datasetIds` 记录实际查询范围。单条摘录最多 8 KiB UTF-8，可容纳约 2,700 个常用汉字。截短处保留完整字符，标记放在摘录之外。完整回调 JSON 最多 768 KiB，计入租约、数据集、来源、结构化摘录、重复出现在正文中的引文及 JSON 转义，为中台默认的 1 MiB 请求上限预留 256 KiB。

多库检索先轮流收录各库的第一条命中，再收录第二条，以此类推。同一轮按尚余字节为各库分配引文空间。每条入选证据保留完整来源，来源本身无法容纳时整条省略。`output.matchedCount` 统计本次各库第一页经校验的总命中，`output.evidenceCount` 统计实际交付条数，`output.omittedCount` 是两者的差。`output.truncatedEvidenceIndexes` 对应正文中标为「截短摘录」的序号，从 1 起算。正文与 `risks` 均提示发生的截短或省略。

成功查询后没有可交付的引文时，`output.gap` 为 `true`。真实零命中返回 `risks: ["no_evidence"]`。如果命中全部因大小限制省略，正文会说明命中和省略数量，返回 `risks: ["evidence_omitted"]`。该能力无文件工件。

## 部署与验收

部署此独立目录及匹配的共享 `packages/ragflow-client`，让中台发现并审核精确版本。审批自检只验证本地 Node.js HTTP 运行条件。就绪后，具有 `ragflow` 连接授权的独立实例从受限环境获得 `RAGFLOW_BASE_URL`、`RAGFLOW_API_KEY` 和本次租约的授权范围。已有 1.0.x 版本可继续服务其已绑定任务。需要选择数据集的专责智能体应在 1.1.0 审核就绪后启用。

人工验收可在允许两个数据集的工单中明确选择一个，核对返回的每条证据的库、文档与原文。再用无命中的问题验证缺口，用未授权 ID 验证整次调用被拒绝。节点会报告启动、只读检索、证据数量检查点和终态。包级测试可运行 `pnpm exec vitest run tests/agents/scoped-knowledge-providers.spec.ts tests/ragflow-client/client.spec.ts`。
