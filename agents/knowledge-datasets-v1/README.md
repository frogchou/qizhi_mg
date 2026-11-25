# 授权知识库目录 1.0.0

`knowledge-datasets@1.0.0` 提供 Native 只读能力 `knowledge.datasets.list`。专责智能体可以先读取本工单可用的数据集，然后用返回的 ID 调用 `knowledge.retrieve`。

## 调用与结果

输入是空对象 `{}`。数据集范围来自本次租约的 `RAGFLOW_DATASET_IDS`。执行器逐一请求 `GET /api/v1/datasets?id=<授权ID>&page=1&page_size=1`，对响应再次匹配确切 ID。空授权直接返回空数组，整个过程不会请求全量目录。[RAGFlow HTTP API](https://ragflow.io/docs/http_api_reference#list-datasets)

`output.datasets` 中的每项仅含 `id`、`name` 和服务提供的可选 `description`。`output.answer` 列出可读数据集，`output.summary` 提供本次查询的数量。成功响应中缺少某个获准 ID 时会在风险和正文中说明。连接失败、服务业务错误或响应格式无效时，节点返回失败。结果没有文件工件。

## 部署与验收

部署该独立包及共享的 `packages/ragflow-client`，由中台发现、审核并完成自检。清单声明只读能力和 `ragflow` 连接。自检只检查 Node.js 的 HTTP 客户端与超时支持，无需业务凭据。租约启动时，调度器通过受限环境传入 `RAGFLOW_BASE_URL`、`RAGFLOW_API_KEY` 和工单授权 ID 的逗号分隔列表。

人工验收可选一个已知数据集，在工单范围内仅授权该 ID，核对返回名称及简介。再用显式空授权核对空目录。两次运行均可在节点活动中查看启动、读取目录、检查点与完成事件。包级测试可运行 `pnpm exec vitest run tests/agents/scoped-knowledge-providers.spec.ts`。
