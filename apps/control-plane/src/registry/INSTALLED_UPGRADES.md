# 已安装智能体的版本升级

生产线可以从任一仍保留的已安装版本发布独立副本。内置知识查询、PPT 制作、长文写作等智能体继续使用各自的程序和契约。装配生成的智能体沿用装配草稿、候选和试跑记录。

`GET /v1/factory/agents/:agentId/versions/:version/upgrade` 读取所选版本的登记快照，核对部署目录、清单、输入及输出 Schema，并返回以下字段。

| 字段 | 内容 |
| --- | --- |
| `kind` | `package` 为安装包，`writing` 为平台托管写作模板 |
| `agentId`、`version`、`nextVersion` | 所选身份、原版本及高于全部历史的建议版本，历史包含已删除版本 |
| `displayName`、`runtime`、`capabilities` | 该版名称、运行时及每项能力的 `name`、`description` 与已声明的 `effect` |
| `resources` | 版本声明的 `skills`、`mcpTools`、`connections` 和 `preferredCapabilities` 标识列表 |
| `inputFields`、`outputFields` | 两份 Schema 各自最多 128 个直接属性名 |
| `instructions` | 仅托管写作版本提供其实际配置中的职责正文 |
| `availablePackages` | 可登记的同身份新版实现，每项包含 `packageName`、`version`、`displayName`。目录监听先登记的最高待审核版本也可选 |

`POST /v1/factory/releases` 接受 `intent=upgrade`、`agentId`、`baseVersion`、`version`、`displayName`、完整的 `capabilities` 数组，以及写作模板可选的 `instructions`。数组内提交原有能力的 `name` 与新版 `description`。提交成功返回 `{agentId,version,status}`。首次发布的状态为 `pending_review`。运营人员批准该精确版本后，节点执行自检，通过后才可处理任务。

复制会保留所选包的程序、二进制文件、权限、技能内容、资源锁、Schema、能力效果和协议特性。引用包内文件的绝对启动参数改为引用新目录。托管写作版本以独立的 `profile.json` 为准，重新绑定配置摘要。需要改变安装包的程序逻辑时，可先部署同一 `agentId` 的更高版本，再以 `{intent:"upgrade",agentId,packageName}` 登记该实现。

控制面从登记快照定位包目录，复制只读取该目录中的普通文件和子目录。每个发布请求独占新的同级目录。数据库以智能体标识加锁，并在同一事务内保存新版本、包摘要、原版本及 `agent.package_upgraded` 审计事件。目录监听只接纳已经登记的 `mg-upgrade-` 目录。中断发生在提交前时，重试可重新构建。提交后重发相同请求会核对已发布的文件并返回现有状态。

旧登记可能仅保存清单和 Schema。首次复制时会核对它们并记录现存文件摘要。新发现的可独立复制的包在登记时即记录源文件摘要。对生产线发布的独立副本和显式登记的实现，登记复查、审核和启动目录恢复均核对整个包。文件或绑定发生变化时记录 `agent.package_digest_mismatch`，隔离版本并撤销启动资格。
