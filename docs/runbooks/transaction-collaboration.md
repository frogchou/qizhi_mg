# 中台事务协作

打开控制台的「事务」页，按[控制台操作说明](../../apps/console/README.md#事务协作)创建或加入项目。每位同事使用自己的账号。中台目前按单组织部署，一个 console_tokens.id 代表一个账号，续期保留原归属。请勿共用同一个令牌，也不要以姓名识别同名账号。

| 范围 | 可以进入事务及开单的人 | 参与人变化 |
| --- | --- | --- |
| 仅自己 personal | 负责人 | 扩大范围时确认历史内容 |
| 指定成员 members | 负责人和名单中的成员 | 负责人增删成员，可只保留自己 |
| 组织全员 organization | 该中台所有有效账号，含管理员 | 新账号自动加入，停用或到期即不能再访问 |

负责人默认是创建人。移交后创建人保持不变，原负责人保留参与资格。请在负责人停用前移交，个人事务需先改为协作范围。已完成的事务可查询和移交，恢复后才能开单、发布内容。改变范围需先结束进行中的工单。仅调整名单时，移除者若有未完工单，先让其完成或停止。被移除者仍能在「任务执行」查看本人的历史工单，无法重新启动。

## 参与人会看到什么

- 事务名称、说明、资料目录、每张工单的原始目标、发起人及进度对所有当前和未来的参与人可见。工单操作、修订指令、交互、过程日志、个人工作笔记由发起人管理。负责人或管理员不会因此取得他人的验收权限。
- 所有参与人可以直接下载事务内各工单已上传的附件、已生成的文件及已归档的验收成果，包括加入事务前的历史文件。原件和产物入库即可使用，未验收的文件仍需核实。敏感资料请放在独立工单或个人事务里。当前成员可添加资料目录、编辑用途、把原始附件归入目录。移除后不能再通过该事务获取资料，已下载的副本和本人原有工单记录会保留。
- 负责人维护正式记忆，更新会产生新条目并保留旧记录。后续工单可以使用有效的记忆和事务文件。工作笔记不会随文件一起共享。
- 工作文件为授权智能体共同编辑的项目文件。各工单按签出版本提交，冲突需重新读取并合并。勿将密码、令牌或个人草稿写入共享工作文件。
- 飞书群事务仍按原群身份和投递回执处理，独立邮件工单和装配试跑不加入成员目录。非事务普通工单仍保留原有下载链接规则。

## API

沿用 Bearer 认证。下表路径均相对 `/v1/transactions`。新客户端在修改成员、移交、发单、归类资料和变更正式记忆时都传入最近一次详情的 `version`。遇到 409 请重新读取并核实范围和修订号。

| 方法与路径 | 参数与行为 |
| --- | --- |
| GET /people | 可选择的有效账号，仅返回 id 和 name |
| GET / 或 GET /:id | 列表或详情。详情含 creator、owner、canManage、members、tasks、memory、decisions |
| POST / | name、description、directories、scope，指定成员时传 memberIds，不含本人。省略 scope 默认仅自己 |
| PATCH /:id | 完整 scope、memberIds、version，扩围或新增成员还需 confirmSharing 为 true。单独交接用 transferTo 和 version。单独修改状态或目录用 status 或 directories |
| POST /:id/tasks | 兼容原工单请求，按发起人授权，Idempotency-Key 在同事务、同发起人内有效 |
| GET /:id/files/:taskId | 当前成员查询工单附件和产物，canClassify 标识是否为可归类的原始上传件 |
| GET /:id/files/:taskId/:kind/:fileId | 下载该工单的 inputs 或 artifacts 中的文件 |
| POST /:id/materials | taskId、inputId、directory、version。任何参与人均可在进行中的事务里归类原始附件，不涉及共享确认 |
| POST /:id/publish | 保留旧客户端的幂等调用，新客户端无需发起该请求 |
| POST /:id/decisions | summary 最长 4000 字，可附来源 taskId。修订须传 replacesId |
| POST /:id/decisions/:memoryId/revoke | 废止当前有效条目 |
| GET /:id/pages/:kind/:cursor | 按详情的 nextTasks 或 nextMemory 翻页，kind 为 tasks 或 memory |
| GET /:id/results/:memoryId/:index | 下载本人或已分享的归档内容，index 从 0 开始 |

## 升级与验证

1. 备份数据库，确认没有正在运行的节点。先更新节点管理器，再启动控制平面。两者使用同一版本。控制面自动应用 0033 迁移。既有个人事务保留原负责人，旧的无归属记录不会自动公开。
2. 0034 建立文件索引视图，并使历史已验收成果对事务参与人可见。普通事务的成员边界也适用于这些历史资料。飞书群、装配试跑和独立工单保持原有规则。节点管理器仅在控制面明确授予个人归档访问时绑定原始目录，协作事务通过索引取用文件。
3. 验证使用专用临时 PostgreSQL 数据库。测试会清空所连接的数据库。设置 TEST_DATABASE_URL 后运行以下命令。Linux 上真实挂载用例需 systemd 和非 root 的 MG_NODE_WORKER_USER。

```sh
pnpm run typecheck
pnpm run console:build
pnpm test tests/control-plane/transaction-collaboration.e2e-spec.ts tests/control-plane/transaction-execution.e2e-spec.ts tests/control-plane/console-tokens.e2e-spec.ts tests/node-manager/feishu-workspace.e2e-spec.ts apps/console/src/Transactions.spec.tsx
```

若已有多人事务，旧版控制面无法隔离不同成员的归档。回退前须保护新增数据并恢复与旧版匹配的备份，切勿直接启动旧版读取新数据。
