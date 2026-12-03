# 智能体装配平台 HTTP 协议 v1

中台提供运行规则、真实业务试跑和发布治理。装配服务持有自己的项目、草稿、封存 ZIP 和推送记录。两者可分机部署。栖知桌面连接装配服务使用另一份凭据。

## 部署连接

在专用测试实例设置 `MG_ASSEMBLY_PLATFORM_ROLE=test`，在正式实例设置 `production`。两个实例各设置自己的 `MG_ASSEMBLY_PLATFORM_TOKEN_SHA256`（相应服务 Key 的 SHA-256 十六进制值），并配置相同的 `MG_ASSEMBLY_PLATFORM_PROMOTION_KEY`（至少 32 个 UTF-8 字节的随机值）。装配服务持有测试及正式接口各自的原始 Key，签名密钥仅在两个中台实例保管。每个实例独立配置数据库、目录、资源和节点。中台需要 Python 3.9+，可通过 `MG_ASSEMBLY_PYTHON` 指定解压解释器。节点按既有部署约定安装 Codex、Docker 及 `MG_ASSEMBLY_IMAGE` 对应镜像。

所有下列接口前缀为 `/v1/assembly-platform`，请求使用 `Authorization: Bearer <该实例的装配服务 Key>`。工厂审核、下线、删除继续使用原管理员接口。外部连接应通过 HTTPS 或受信任的服务网络。

| 方法与路径 | 实例 | 行为 |
|---|---|---|
| GET /contract | 两者 | 返回 apiVersion=1、role、options、agentRules、transactions。options 来自当前部署，就绪能力带输入及输出 JSON Schema、版本和作用类型，另有知识库与资源目录。agentRules 含 manifestSchema、configSchema、SDK 类型声明及构建环境。transactions 描述记忆、输入来源、共享工作文件和试跑模式。 |
| POST /resource-lock | 两者 | 传符合 configSchema 的完整配置，取得选定的 Skill 内容、MCP 工具描述和版本摘要。连接密钥留在中台。 |
| POST /trials/uploads | 测试 | multipart 的 file 字段暂存样例附件。返回 upload 对象，引用其 id。 |
| POST /trials | 测试 | 传封存包和试跑请求。返回 trialId、taskId、state、trialMode 和 transactionId。 |
| GET /trials/{trialId} | 测试 | 返回工单状态、run 和 readyForPromotion，符合发布条件时含签名 receipt。 |
| GET /trials/{trialId}/task | 测试 | 查询真实工单详情、交互和交付。 |
| POST /trials/{trialId}/interactions/{interactionId}/respond | 测试 | 传 Idempotency-Key 请求头及 response、可选 message/inputIds。 |
| GET /trials/{trialId}/artifacts/{artifactId} | 测试 | 下载本次交付的文件。 |
| POST /trials/{trialId}/stop | 测试 | 停止试跑。 |
| POST /trials/{trialId}/accept | 测试 | 传可选 feedback、reviewId，以该版本的试跑认可规则为准。成功后返回试跑详情及签名回执。 |
| POST /releases | 正式 | 传同一封存包及测试实例签发的 receipt，登记为待审。 |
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

ZIP 根目录直接包含 agent.yaml、assembly.json、seal.json 等封存文件，支持 Stored/Deflate。包摘要按封存文件名和内容计算，ZIP 压缩方式和时间戳可以不同。压缩包上限 11 MiB。不同候选允许复用尚在开发的业务版本。standalone 产生独立工单，test_transaction 由中台为同一候选绑定专用测试事务，调用方不能指定正式事务 ID。相同 requestId 和相同内容返回原试跑。改变候选或试跑参数时使用新的 requestId。

正式推送使用 agentId、version、packageDigest、archiveBase64、receipt 五个字段。回执将测试工单和候选摘要一起签名。相同版本相同摘要可重复推送并取回登记状态。同版本不同摘要、尝试降级或退役版本不能覆盖登记。待审核状态为 pending_review。工厂管理员批准、节点自检通过后变为 ready。装配平台归档本地项目不改变该状态。

无效身份返回 401。角色错误或回执无效返回 403，版本、环境和状态冲突按接口返回 409，不合法的包或参数返回 400。服务端的 JSON message 给出具体原因。升级接口时同时维护本说明、/contract 的版本、对应 HTTP 契约测试和装配仓库的客户端。
