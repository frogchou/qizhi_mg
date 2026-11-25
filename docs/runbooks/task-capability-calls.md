# 专业智能体如何在工单中调用其他能力

一条工单对应一个任务目录。中台将目标交给专业智能体，专业智能体在执行时决定还需要什么，中台依据这张工单的授权选择已审核的版本，记录并调度每一次调用。

## 用长文和模拟发布验证

在控制台批准长文撰写 `longform-writer@1.0.1`、文档模拟发布 `document-publisher@1.0.0`、知识库目录 `knowledge-datasets@1.0.0` 和知识检索 `ragflow-knowledge@1.1.0`。批准后节点服务运行各版本的自检。给检索服务配置可读取的数据集。四种能力均就绪后，可提交下面的需求。文章的结构、资料选择、补查轮数由专业撰稿者根据需求决定。

```sh
curl -sS "$MG_BASE_URL/v1/tasks" \
  -H "Authorization: Bearer $MG_ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  --data '{
    "goal": "给制造企业的信息化负责人写一篇栖知产品介绍，写清定位、资料进入知识库的过程和应用场景。请逐章在知识库中查证、注明来源和缺口，最后生成本地模拟发布预览和回执。",
    "acceptanceMode": "platform_auto",
    "authorizedCapabilities": [
      "document.longform.write", "document.publish.simulate",
      "knowledge.datasets.list", "knowledge.retrieve"
    ]
  }'
```

控制台也可以在「本任务的能力授权」中勾选以上能力。在「本任务的知识库范围」中选择数据集，或用 API 的 `authorizedDatasetIds` 传入同一组 ID。空数组表示零个可查数据集。省略该字段时使用服务端配置。每张工单的实际可读范围始终受服务端配置限制。

## 一次调用怎样运行

1. 中台在提交时保存授权及准确的提供版本。显式选择的能力同时约束顶层规划与执行中的调用。旧客户端省略能力字段时，顶层沿用兼容规划，自动委托限于当时已就绪且明确声明只读的能力。实际对外写入的能力需要显式授权。
2. 中台将原始需求和可见能力的输入格式提供给撰稿者。撰稿者调用本机 Codex 拟定章节，使用已获授权的附件和已有证据，决定先查目录、检索某个主题，或直接编写本章。业务偏好用于提示模型，工单授权可允许调用偏好以外的能力。
3. 撰稿者把章节、证据索引和续写位置写入工作目录，返回带摘要的检查点和 `needs_capability`。示意业务部分如下，完整信封、事件和结果须符合生成的 JSON Schema。

   ```json
   {
     "status": "needs_capability",
     "request": {
       "capability": "knowledge.retrieve",
       "requestKey": "chapter-2-round-1",
       "reason": "核实资料归档和入库的具体步骤",
       "input": {"query": "栖知 文件识别 归档 入库流程"}
     },
     "checkpoint": {
       "schemaVersion": 1,
       "resumeKey": "chapter-2",
       "workspaceRelativePath": "progress.json",
       "sha256": "<progress.json 的实际 SHA-256>"
     }
   }
   ```

4. 中台核对任务、版本、租约、输入和检查点，在事务内创建子节点及调用记录。父节点挂起并交回进程。相同租约重送相同请求，只记录一次。默认每张工单最多实际启动 24 次子调用，祖先链最多 4 层，同一能力在祖先链中不可重复。
5. 子智能体使用自己的工作目录完成任务，获准的 RAGFlow 适配器只查询授权数据集。完成后原节点取得新租约，读取 `capabilityResume` 中的检查点、输出、证据、风险和制品。失败和拒绝同样交回，专业智能体可以尝试其他已授权办法、说明缺口、请求用户输入或完成已有部分。控制台记录每次请求和结算。停止工单会撤销正在执行的子调用及等待中的父节点。
6. 撰稿者从检查点继续，按需重复以上步骤，最终提交带引用的 `article.md`。调度器把文章的只读副本与摘要绑定到发布节点的 `articleFiles`。发布智能体核对来源文件并生成 HTML 和 JSON，回执包含 `mode=SIMULATED`、`published=false`、来源文件与预览的 SHA-256。
7. 验收器按原始需求核对正文、工件和证据。调用记录可以证明是否做过多轮检索，知识片段用于核实产品事实。需要人工决定时文章和回执保留在交付区。控制台可确认当前交付，或带着已有材料和缺项返工。

## 从失败的章节继续写

长文撰稿的 1.0.1 版可沿用 1.0.0 的章节检查点。管理员批准新版本后，在失败工单中打开「从已保存进度重试」，选中已审核版本并提交。中台会核对失败尝试编号、原始能力与任务授权。重试只作用于该顶层失败节点。原计划、旧失败结果、已取得的资料和下游的等待关系均有记录。撰稿者在原目录校验检查点，跳过已保存的章节。下游模拟发布仍需等正文通过结果校验并归档。

接口 `GET /v1/tasks/<任务编号>/retry-options` 返回可重试节点及其可选版本。没有可重试的节点时返回 JSON 的 `null`。`POST /v1/tasks/<任务编号>/retry-failed-node` 接受 `nodeId`、`expectedAttemptId` 和可选的 `agentVersion`。提交时原样使用查询返回的节点编号和失败尝试编号。重复确认同一次决定会得到同一条回执。具有真实对外写入效果的操作需要专门核对外部平台回执。

## 接入其他智能体

- 在版本声明中用 `effect` 声明各能力是只读、生成内容、模拟或实际对外写入。只有经审核的 `effect: read` 才进入默认委托集合。声明 `resources.preferredCapabilities` 可以告诉规划器和运行时哪些能力有助于完成业务。登记新的 RAGFlow 消费者时须声明 `resources.connections: [ragflow]`，并在包内实现范围校验。
- 声明 `protocolFeatures: [capability_calls]` 后可接收 `delegation.catalog` 和 `remainingCalls`。读取可用能力的实际输入 Schema，为每个逻辑调用生成在父节点内唯一的请求标识。需要接收核验文件的版本同时声明 `verified_files`。旧包继续使用原有信封。
- 子调用需携带文件时，在 `request.files` 明确给出目标数组字段、相对路径和摘要，对应 `input` 字段起初为 `[]`。文件可来自已有授权，或由父节点在 `outgoing/` 中专门准备。单次最多 8 个文件、合计 32 MiB。中台校验后复制进子目录。返回制品从任务归档取出，复验后提供给父节点。任务附件保持工单私有。
- 控制台「执行中发起的能力调用」、任务详情的 `capabilityCalls` 和 SSE 活动记录可以定位到具体的父节点、子节点和请求原因。数据库的调用账本、检查点和工件摘要用于重启恢复。多个受信任程序沿用同一系统账号，任务文件授权属于中台协议约束，操作系统权限仍遵从该账号配置。
- 新的领域能力可开发为独立的 Native、Codex 程序包。写作类可从已实现的工厂模板通过对话或表单组装，选择专业技能、审核过的 MCP 工具和业务能力偏好，再单独提交版本审核。[组装指南](writing-agent-assembly.md)

## 开发验证

在运行监控里，心跳给出实例存活时间和最近一次输出时间。Codex 的结构化错误事件报告 HTTP 429 或重连时，中台会显示上游限流或重新连接。新的模型工作结果会清除该等待标记。正文和知识片段中出现的状态码不会触发限流提示。

全套测试使用独立 PostgreSQL 测试库。在测试机配置专用 `TEST_DATABASE_URL` 后运行 `pnpm test`。测试套件会重建测试库的结构。动态调用回归位于 `tests/control-plane/capability-delegation.e2e-spec.ts`。两个业务包的开发说明包含独立测试方法。[长文撰稿](../../agents/longform-writer-v1.0.1/README.md) · [文档模拟发布](../../agents/document-publisher-v1/README.md) · [数据库字段](../../apps/control-plane/src/database/README.md)
