# 智能体装配平台 HTTP 协议 v1

中台提供运行规则、真实业务试跑和发布治理。装配服务持有自己的项目、草稿、封存 ZIP 和推送记录。两者可分机部署。栖知桌面连接装配服务使用另一份凭据。

## 部署连接

新候选在 `resources.lock.json` 声明 `{"format":"platform-resource-refs/v1","skills":[{"id":"editorial","version":"1.0.0","digest":"<64 位 SHA-256>"}],"mcpTools":[]}`。
配置中的 Skill/MCP 选择写作 `id@version`，知识库写在 `assembly.json.datasetIds`。各中台独立核对本地登记版本、摘要、状态和知识库可见性。
实际工单使用本次实例租约和封存摘要解析选定资源，MCP 执行沿用工单授权，知识库再对照工单授权范围。历史内容型锁仍可读取、试跑和发布。

MCP 目录可选的 `resultContract` 描述 SDK 的 `job.reply.value`（中台回执的 `result`）。`encoding: "json-text"` 表示沿 `path` 取出文本后按 JSON 解码，再依 `schema` 校验。已验证的内置篇幅统计适配器路径为 `["content",0,"text"]`，返回三个非负整数 `words`、`nonWhitespaceCharacters`、`paragraphs`。标准 MCP `outputSchema` 描述工具声明的结构化结果。本附加说明沿用现有绑定、回执和摘要。

单实例部署使用一个控制面、节点、数据库和资源目录。控制面设置 `MG_ASSEMBLY_PLATFORM_ROLE=unified` 和 `MG_ASSEMBLY_PLATFORM_TOKEN_SHA256`（装配集成 Key 的 SHA-256 十六进制摘要）。装配服务的 `STUDIO_MIDDLE_URL` 指向该中台，`STUDIO_MIDDLE_KEY` 填对应的原始 Key。工厂管理员凭据和桌面装配凭据各自配置。控制面私有的 `MG_ASSEMBLY_PLATFORM_PROMOTION_KEY` 使用至少 32 个 UTF-8 字节的随机值，供工单认可回执的签名及核验使用。

统一实例同时提供下表中测试和生产角色的接口。`GET /contract` 保留 v1 的 `role:"production"`，并返回 `supportedRoles:["test","production"]`。同一封包可以先试跑、先送审或同时提交，两条路径共同引用同一个封存候选。正式登记后进入待审核状态。

对于分开部署的既有实例，继续使用 `MG_ASSEMBLY_PLATFORM_ROLE=test` 或 `production`、各自的装配集成 Key 和相同的回执签名密钥。中台需要 Python 3.9+，可通过 `MG_ASSEMBLY_PYTHON` 指定解压解释器。节点需要 Codex、Docker 及 `MG_ASSEMBLY_IMAGE` 对应镜像。

所有下列接口前缀为 `/v1/assembly-platform`，请求使用 `Authorization: Bearer <该实例的装配服务 Key>`。工厂审核、下线、删除继续使用原管理员接口。外部连接应通过 HTTPS 或受信任的服务网络。

| 方法与路径 | 实例 | 行为 |
|---|---|---|
| GET /contract | 两者 | 返回 apiVersion=1、role、options、agentRules、transactions。options 来自当前部署，就绪能力带输入及输出 JSON Schema、版本和作用类型，另有知识库与资源目录。agentRules 含 manifestSchema、configSchema、SDK 类型声明及构建环境。transactions 描述记忆、输入来源、共享工作文件和试跑模式。 |
| POST /resource-lock | 两者 | 传符合 configSchema 的完整配置，取得选定的 Skill 内容、MCP 工具描述和版本摘要。连接密钥留在中台。 |
| GET /resources/skills | 两者 | 返回已登记 Skill 的版本列表 `items`，包括 `id`、`token`（均为 `标识@版本`）、未拼版本的 `resourceId`、`kind`、`name`、`label`、`description`、`version`、`state`、`available`、`digest`、`fileCount`。可选择项须为 active 且 available 为 true。 |
| GET /resources/mcp-tools | 两者 | 使用相同的稳定标识和版本。工具另有 `toolId`、`effect`、公开的 `inputSchema`、可选 `outputSchema` 和 `simulationToolId`。内部调用配置由中台保存。 |
| GET /resources/knowledge-bases | 两者 | `items` 仅含本实例配置且当前可见的知识库。以原生知识库 ID 作为 `id` 与 `token`，`version` 为 null。返回名称、描述、可用状态以及上游提供的文档和分块数量。顶层 `connection.status` 为 connected、unavailable 或 unconfigured。 |
| POST /trials/uploads | 测试 | multipart 的 file 字段暂存样例附件。返回 upload 对象，引用其 id。 |
| POST /trials | 测试 | 传封存包和试跑请求。返回 trialId、taskId、state、trialMode 和 transactionId。 |
| GET /trials/{trialId} | 测试 | 返回工单状态、run 和 readyForPromotion，符合发布条件时含签名 receipt。 |
| GET /trials/{trialId}/task | 测试 | 查询真实工单详情、交互和交付。 |
| POST /trials/{trialId}/interactions/{interactionId}/respond | 测试 | 传 Idempotency-Key 请求头及 response、可选 message/inputIds。 |
| GET /trials/{trialId}/artifacts/{artifactId} | 测试 | 下载本次交付的文件。 |
| POST /trials/{trialId}/stop | 测试 | 停止试跑。 |
| POST /trials/{trialId}/accept | 测试 | 传可选 feedback、reviewId，以该版本的试跑认可规则为准。成功后返回试跑详情及签名回执。 |
| POST /releases | 正式 | 传封存包和一项提审依据，登记为待审。支持测试实例签发的 receipt 和装配端显式选择的手动 submission。 |
| GET /releases/{agentId}/{version} | 正式 | 返回 agentId、version、packageDigest、status。status 由注册模块提供，工厂审核、自检、退役后均从此查询。 |

## 试跑与正式推送

试跑的 JSON 示例（方括号内的示例内容须替换）：

```json
{
  "agentId": "quote-check", "version": "1.2.0",
  "packageDigest": "[seal.json 中的 64 位十六进制摘要]",
  "archiveBase64": "[封存目录直接打成 ZIP 后的 Base64]",
  "requestId": "quotes-check-001", "goal": "核对两份报价表",
  "trialMode": "test_transaction", "inputIds": []
}
```

ZIP 根目录直接包含 agent.yaml、assembly.json、seal.json 等封存文件，支持 Stored/Deflate。包摘要按封存文件名和内容计算，ZIP 压缩方式和时间戳可以不同。压缩包上限 145 MiB，展开后的候选包上限 144 MiB。可选的 `skill-assets/` 保存上传文件的原始相对路径和字节，最多 512 个文件、合计 128 MiB。`build.json` 的 `skillAssets` 逐项记录 `path`、`sizeBytes` 和 `sha256`。原生会话和随包脚本可从当前工作目录的 `skill-assets/` 读取这些文件。不同候选允许复用尚在开发的业务版本。standalone 产生独立工单，test_transaction 由中台为同一候选绑定专用测试事务，调用方不能指定正式事务 ID。相同 requestId 和相同内容返回原试跑。改变候选或试跑参数时使用新的 requestId。

正式推送的公共字段为 `agentId`、`version`、`packageDigest`、`archiveBase64`，另传一项提审依据。正式中台对两条路径使用同一套身份、封包、Schema、资源绑定、构建环境和版本检查。

* 已认可试跑沿用 `receipt` 字段。正式中台核验测试中台对候选身份、封存摘要、试跑、工单和认可时间的签名。
* 操作员主动选择手动提审时传 `submission`。例如 `{"mode":"manual_review","testState":"failed","trialId":"trial-123","businessReview":"needs_review"}`。未试跑可传 `{"mode":"manual_review","testState":"not_run"}`。`testState` 可取 `not_run`、`unavailable`、`running`、`awaiting_review`、`accepted`、`failed`、`stopped`、`other`。`trialId`（最长 128）与 `businessReview`（最长 2000）均可省略。手动字段记录装配端在提交时报告的信息，包括其中的 `accepted`。调用方应仅发送审核所需信息。

同时传两项依据返回 400。签名错误或回执与封包摘要不匹配返回 403。首次登记返回 `pending_review`，工厂管理员批准、节点自检通过后变为 `ready`。仅处于 `ready` 的版本可参与任务。重复推送相同身份及摘要会先校验本次依据和封包，然后返回当前登记状态，首次证据保留。异包复用同版本、降级或覆盖退役版本返回 409。

审核员以管理员凭据查询 `GET /v1/factory/agents?agentId=…&version=…`。跨环境版本的 `items[].assembly.packageDigest` 标识封包，`assembly.runId` 为 null。`assembly.submission` 对手动件原样返回首次提交的上述字段；对已验签件返回 `{mode:"verified_trial",trialId,taskId,acceptedAt}`。本地发布继续通过 `assembly.runId` 指向本地试跑。装配服务可读取 `GET /v1/assembly-platform/contract` 的 `releases.evidenceModes`、`releases.manualTestStates` 和 `releases.initialStatus` 了解当前协议。

无效身份返回 401。角色错误或回执无效返回 403，版本、环境和状态冲突按接口返回 409，不合法的包或参数返回 400。服务端的 JSON message 给出具体原因。升级接口时同时维护本说明、/contract 的版本、对应 HTTP 契约测试和装配仓库的客户端。
