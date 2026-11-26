# 智能体注册与审核

注册服务读取智能体的 `agent.yaml`、输入 Schema 和结果 Schema，将声明快照登记为 `pending_review`。对于装配生成的包，服务还核对全部封存文件的内容和相对路径摘要。首次执行发生在审核后的节点自检。

发现和批准都会对输入、结果 Schema 做语义校验，确保其能转换为中台和 Agent Protocol 使用的受支持 Schema 子集。例如，数组必须声明 `items`。这样有问题的候选包不会在真实任务规划时才暴露错误；发现失败会记录 `agent.discovery_failed` 审计事件，已有的待审批旧版本会被隔离为 `self_check_failed` 并记录 `agent.pending_schema_quarantined`，也不能绕过校验被批准。

管理员通过 `POST /v1/agents/:agentId/versions/:version/approve` 批准某一精确版本后，状态才变为 `self_checking` 并请求节点管理器自检；节点管理器确认后才可变为 `ready`。发现、批准及自检结果都写入 `audit_events`。

控制面启动后调用 `RegistryService.synchronizeReadyCatalog()` 恢复已审核的就绪启动记录。同步前再次校验数据库中保存的声明快照。旧版本的 Schema 失效时记录 `agent.ready_schema_quarantined` 并隔离。装配包还须通过发布摘要校验，发现内容变更时状态转为 `self_check_failed`，记录 `agent.assembly_digest_mismatch` 并撤销该版的节点启动资格。节点接收的自检和目录同步请求都携带已发布的包摘要。

`AgentPackageDiscoveryService` 扫描并监听 `MG_AGENT_PACKAGE_ROOT`，默认是控制面进程工作目录下的 `agents/`。发现包含 `agent.yaml` 的一级目录时，它以 `system` 身份验证声明。装配包同时验证发布记录中的标识、目录和摘要。未发布快照、改名复制的封存包和系统试跑入口均不能通过常规包登记。管理员批准精确版本后会触发自检和就绪同步。

扫描按目录名稳定排序并且逐包隔离：一个包的清单或 Schema 无效时，控制面向 `audit_events` 写入 `agent.discovery_failed`（包路径和截断后的原因），同时继续扫描后续目录。启动日志会输出成功/失败数量；失败包不会让已经正确部署的其他智能体从待审批列表中消失。

受审核版本的包目录必须保持不变。发布代码或清单变更时，应创建新的一级版本目录（例如 `ragflow-knowledge-v1.0.1/`），再登记和审核新版本；注册服务拒绝将一个已经分配给 `ready` 或 `self_checking` 版本的目录复用于另一版本。尚未审核版本如果被重新发布到新的目录，发现服务会刷新其声明快照，仍保持 `pending_review`。

外部 API 采用固定管理员 Bearer token。服务只保存其 SHA-256 哈希，比较使用恒定时间算法。

## 栖知生产线管理

从历史安装版本复制独立程序、修改能力说明和托管写作职责，以及登记新版实现的接口见[已安装智能体的版本升级](INSTALLED_UPGRADES.md)。

管理员通过 `GET /v1/factory/packages` 查看服务端已部署的声明包。使用 `POST /v1/factory/releases` 传入 `intent=create|upgrade` 和 `packageName` 可登记已有包，也可传 `template=codex-text`、`agentId`、`displayName`、`version`、`description`、`instructions` 创建文本智能体。每个新版本先进入 pending_review；版本的首次运行由已有的 approve 接口触发。模板细节见 [文本智能体](../../../../packages/managed-text/README.md)。

`POST /v1/factory/agents/:agentId/versions/:version/offline` 将 ready 版本置为 draining，随后撤销节点管理器的启动记录并置为 offline。已取得执行资格的任务可继续完成。可重试中断的下线；服务启动时会恢复中断的下线并将中断的审核退回待审核。已下线版本通过 approve 重新自检后才可用于新任务。升级创建独立待审版本，操作员可选择旧版本的下线时机。

## 删除与重建

管理员使用 `POST /v1/factory/agents/:agentId/delete` 删除整个智能体。成功返回 HTTP 200 和 `{agentId,status:"deleted",versionCount}`，其中 versionCount 是本次处理的版本总数。重复请求返回同一结果。身份尚未登记时返回 404。读取 `GET /v1/factory/agents/:agentId/status` 可查看 active、deleting 或 deleted 和对应版本数。

删除前检查未结束的工单、当前编译计划中尚未生成实例的节点、人工决定的补查，以及持有租约或正在停止的实例。有依赖时返回 409，code 为 agent_in_use，taskCount 给出总数，taskIds 提供最多八个关联工单。完成或停止这些工单后可以重试。正在自检或下线的版本返回 409 和 agent_busy。

控制面先在事务中将身份及当前全部版本置于 deleting，再逐项撤销节点管理器的持久化启动资格。中途失败返回 503 和 agent_delete_incomplete，刷新生产线可以继续同一次删除。服务启动时也重试未完成的删除。所有启动资格撤销后事务写入 deleted；注册目录、已部署包选择器和工厂计数随即移除对应项。

历史节点、执行尝试、清单快照、验收决定、交付物与包文件可继续追溯。自动扫描及服务重启均遵守已删除身份。恢复同一个 ID 时，管理员在新建发布中显式登记严格高于所有已删除版本的新版本，使用独立目录并再次审核。已经删除的版本号永久保留。审计动作 agent.delete_requested、agent.deleted 和 agent.restored 可在工厂变更接口中回放。

### 删除指定版本

`POST /v1/factory/agents/:agentId/versions/:version/delete` 仅处理选中的版本。删除前会锁定版本并检查工单冻结的 `capability_versions`、当前计划与补查、运行租约、质量返工及等待回执的动态调用。有依赖时返回 409 和 `agent_version_in_use`，同时列出 `taskIds` 和 `taskCount`。自检或下线中的版本返回 `agent_version_busy`。

控制面先把该版本持久化为 `deleting`，再撤销精确的节点启动资格。遇到节点服务中断时返回 503 和 `agent_version_delete_incomplete`。重试同一接口或重启控制面会继续撤销。完成后返回 HTTP 200 与 `{agentId,version,status:"deleted"}`。版本号永久保留，其他已登记版本继续独立工作。删除最后一个版本后，身份仍为 `active`、版本数为零，可登记高于历史的新版本。审计动作是 `agent.version_delete_requested` 和 `agent.version_deleted`。
