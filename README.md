# 栖知智能体中台 · qizhi_mg

把一条自然语言需求作为一项独立任务执行。例如，用户提交“根据知识库中的项目资料制作介绍 PPT”，中台读取已审核的能力目录，请本机 Codex 规划检索、制作与质检节点，再把上游证据和文件交给下游。控制台展示各节点的耗时、进度、答复和可下载产物。

在栖知桌面左侧打开「智能体装配」，可在同一页填写基本信息、选择 Skill、MCP 和知识库，再生成智能体、用实际文件测试并提交版本审核。智能工厂里的「智能体生产线」可查看正在运行的实例、已上线版本和待审核版本。[桌面装配指南](apps/control-plane/src/assembly/README.md)

## 事务协作

在控制台的「事务」页选择仅自己、指定成员或组织全员。工单归属实际发起人，事务负责人维护共享决策。详见[操作说明](apps/console/README.md#事务协作)和[权限、接口及升级说明](docs/runbooks/transaction-collaboration.md)。

## 组成

长文工单可以由专业撰稿者自行判断每章需要哪些资料。中台在工单的授权范围内调度它申请的能力，将证据交还原节点。撰稿和文档模拟发布分别作为独立版本随项目提供。可在控制台的「智能体组装」中配置自己的写作智能体，选择写作技能、MCP 工具和常用业务能力。[运行示例与调用协议](docs/runbooks/task-capability-calls.md) · [智能体组装](docs/runbooks/writing-agent-assembly.md)

| 模块 | 职责 |
| --- | --- |
| [控制平面](apps/control-plane/README.md) | 接收需求、编译执行图、调度、审批、审计与恢复 |
| [节点管理服务](apps/node-manager/README.md) | 从已审核版本目录解析启动命令，用独立 systemd 单元启动或停止实例 |
| [控制台](apps/console/README.md) | 提交任务和附件，通过 SSE 查看实时执行过程，回答提问、处理验收、下载交付物 |
| [API 需求接入大厅](docs/api-gateway.md) | 第三方系统持中台 Token 提交工单、查询进度、接收正文及文件。[部署与运行](docs/runbooks/api-gateway.md) |
| [邮件需求接入大厅](docs/runbooks/email-intake.md) | 绑定个人邮箱，通过邮件和附件发起工单、补充资料、接收成果并验收 |
| [飞书需求接入大厅](docs/runbooks/feishu-intake.md) | 私聊或群内 @ 开单，同事可在群里补资料，发起人查进度并验收 |
| [智能体群](agents/) | 提供 [RAGFlow 检索](agents/ragflow-knowledge-v1.0.2/README.md)、[互联网研究](agents/web-research-v2/README.md)、[PPT 制作](agents/ppt-maker/README.md)和[质量验收](agents/quality-management/README.md) |
| [智能体协议](packages/agent-protocol/README.md) | 统一能力声明、输入信封、事件、检查点和结果格式 |

任务以 PostgreSQL 保存状态，在 `/home/middleground/data/workspaces/<task-id>/` 保存私有资料、会话和产物。明确的能力咨询可以直接从已就绪目录得到答复。需要用户补充信息的工作可以挂起，回答后从原节点继续。

## 架构图

```mermaid
flowchart TB
  subgraph Entry[栖知与企业入口]
    Desktop[栖知桌面客户端\n需求、资料筐、智能工厂]
    Console[运维控制台 / API]
    Channels[邮件、飞书、微信、企业系统等渠道]
  end

  subgraph Control[企业智能体中台 · 控制平面]
    Intake[需求接收与任务工作区]
    Registry[智能体注册、审核与版本目录]
    Planner[Codex 意图分析与 DAG 编译]
    Scheduler[任务调度、租约、恢复与验收]
    Audit[审计、活动账本、SSE 与运行日志]
    Intake --> Planner --> Scheduler
    Registry --> Planner
    Scheduler --> Audit
  end

  subgraph Execution[节点管理与智能体群]
    NodeManager[节点管理器\n审核命令、systemd 生命周期]
    AgentA[知识检索智能体]
    AgentB[PPT / 文本制作智能体]
    AgentC[互联网研究 / 质量管理智能体]
    NodeManager --> AgentA
    NodeManager --> AgentB
    NodeManager --> AgentC
  end

  subgraph Runtime[运行时与企业资产]
    Codex[本机 Codex CLI]
    Native[Native / 本地工具]
    RAG[RAGFlow 知识库]
    Data[记忆、数据库、文件与第三方系统]
  end

  Desktop -->|HTTP + SSE| Intake
  Console -->|HTTP + SSE| Intake
  Channels --> Intake
  Scheduler -->|仅启动已审核版本| NodeManager
  AgentA <--> RAG
  AgentA <--> Data
  AgentB <--> Codex
  AgentB <--> Native
  AgentC <--> Codex
  AgentC <--> Native
  AgentA -->|事件、心跳、结果| Audit
  AgentB -->|事件、心跳、结果| Audit
  AgentC -->|事件、心跳、结果| Audit
```

### 从需求到交付

1. 栖知智能工厂、运维控制台或后续的企业渠道提交自然语言需求及已冻结资料；中台为其创建独立任务目录。
2. 规划器只读取处于 `ready` 状态的审核能力目录，调用 Codex 生成任务 DAG；协议编译器再校验能力、输入、依赖与资料绑定。
3. 调度器把每个可运行节点绑定到精确的智能体版本，节点管理器以独立 systemd 单元拉起实例。
4. 智能体直接使用被授权的任务本地资料和所需运行时，持续回传进度、心跳、受限输出、检查点和最终结果。
5. 中台复核租约、结果、相对工件路径与 SHA-256；合格结果进入下游节点、质量验收或成果归档，并经 SSE 回到栖知智能工厂。

## 栖知智能工厂

栖知桌面客户端 [`qizhi`](https://github.com/frogchou/qizhi) 是中台的面向业务人员的操作界面。它以需求接待大厅、智能体中台、生产线、质检中心、企业资产仓、运行时支撑、运行监控和成果交付八个园区区域呈现真实工单与系统状态。

- 默认全厂总览用于发现工作中、阻塞、待人工验收和已交付事项；
- 点击建筑进入悬浮抽屉，不缩小园区画面，可查看该区域的实时数据与操作；
- 工单详情展示已编译 DAG、节点依赖、具体智能体版本、心跳、实时输出、交付内容和可下载工件；
- 桌面端提供离线演示模式；实时模式通过 HTTP 与 SSE 对接本服务。

桌面端截图、配置说明和资料筐流转说明见 [`qizhi` 的智能工厂介绍](https://github.com/frogchou/qizhi#智能工厂)。

## 在 Linux 上运行

当前实现面向单机 Linux 和 systemd，开发环境使用 Node.js 22、pnpm 10.26.1、Docker Compose 与 PostgreSQL 16。规划及使用 Codex 的智能体需要在服务账号下安装并登录 Codex CLI；知识检索连接已有的 RAGFlow 服务。

1. 在仓库根目录安装依赖，构建前端并检查类型。

   ```sh
   corepack pnpm install --frozen-lockfile
   corepack pnpm run console:build
   corepack pnpm run typecheck
   ```

2. 在部署环境提供私有变量 `MG_POSTGRES_PASSWORD`，再执行 `docker compose -f infra/compose/postgres.compose.yaml up -d`。默认数据库为 `middleground`，容器端口映射到宿主机的 `127.0.0.1:5433`。首次启动中台时会执行数据库迁移。

3. 参考 [中台环境模板](infra/env/control-plane.env.example) 和 [节点服务环境模板](infra/env/node-manager.env.example) 配置两个独立的服务环境文件，将真实值放在仓库外，权限设为 `0600`。中台配置数据库连接、管理员令牌的 SHA-256、节点服务地址及内部令牌、RAGFlow 地址和密钥；节点服务配置同一内部令牌的 SHA-256。管理员登录时输入原始令牌。按知识库范围配置 `RAGFLOW_DATASET_IDS`。

4. 核对 [systemd 模板](infra/systemd/) 的 `WorkingDirectory`、Node 路径和 `EnvironmentFile`。模板使用 `middleground` 账号运行控制面、工单和版本自检；节点管理服务以 root 向 systemd 提交单元。按[节点管理器的部署说明](apps/node-manager/README.md)准备账号、数据目录与 Codex 登录后，先启动 `mg-node-manager`，再启动 `mg-control-plane`。

5. 按模板端口打开 `http://<服务器>:3010/console/`。在控制台批准需要的智能体版本，首次自检通过后即可调度。用“你能帮我做什么？”检查已就绪能力，再提交具体需求。

也可通过 API 提交任务。下例假设 `MG_ADMIN_TOKEN` 已由调用者在当前会话配置，响应包含可用于查看进度的 `taskId`。

```sh
curl --fail-with-body http://127.0.0.1:3010/v1/tasks \
  -H "Authorization: Bearer ${MG_ADMIN_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"goal":"你能帮我做什么？","acceptanceMode":"platform_auto"}'
```

## 测试与验收

装配助手可使用节点原生 Codex 生成并交付图片。部署依赖、版本声明、目录探测、PNG 预览下载和验收回执见[原生图像工单说明](docs/runbooks/assembled-native-image.md)。

新建装配版本默认勾选「使用运行时原生能力」。同一版本可按本次需求直接答复、使用授权附件或交付文件。实际使用的工具由节点上的 Codex 决定，中台保留会话回执和归档证据。[原生会话、资源权限与验收](docs/runbooks/assembled-native-runtime.md)

`corepack pnpm test` 需要将 `TEST_DATABASE_URL` 指向**专用、可清空的测试数据库**。部分集成测试会清空并重新创建表。真实 Codex、互联网和知识库的运行验证见 [smoke 测试说明](scripts/smoke/README.md)。

研究任务保留来源与引用。中台对照用户原话区分必需项和补充项，记录每轮核验结果；有缺项时，管理员可以接受当前答复，或携已有证据继续补查，原结果和归档文件保留。

## 开发与运维文档

- [智能体管理与开发总览](docs/AGENT_MANAGEMENT_AND_DEVELOPMENT_GUIDE.md) · 包生命周期、审批、调度、协议与开发原则
- [编写、登记与编排智能体](docs/runbooks/agent-orchestration.md) · [运行时](packages/agent-runtime/README.md)
- [任务私有附件](docs/runbooks/task-private-inputs.md) · [人工交互与恢复](docs/runbooks/task-human-interaction.md)
- [监控与排障](docs/runbooks/task-observability.md) · [停止任务](docs/runbooks/task-intent-and-stop.md)
- [交付验收与补查](docs/runbooks/task-delivery-acceptance.md) · [数据库设计与字段说明](apps/control-plane/src/database/README.md)
