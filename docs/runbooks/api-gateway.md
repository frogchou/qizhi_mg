# 栖知 API 网关运行指南

对接方可直接使用[工单 API 接入指南](../api-gateway.md)。网关从发布目录读取这份文件，`/info` 与 `/api/v1/info` 在中台离线时也能返回说明。编辑说明后重启网关，让两个入口同时更新。

## 部署方式

- 同时发布 `apps/api-gateway`、`apps/control-plane`、`packages`、`docs/api-gateway.md` 和现有运行依赖。使用仓库根目录的 `pnpm install --frozen-lockfile` 安装锁定版本。
- 按原方式启动中台。启动过程自动执行迁移 0035，新增 `api_gateway_orders` 表与索引。迁移不转换历史工单，无需清空已有数据。
- 配置示例位于 [api-gateway.env.example](../../infra/env/api-gateway.env.example)。`MG_API_CONTROL_PLANE_URL` 指向本机中台的协议、主机和端口。示例使用 3010，需与实际 `MG_PORT` 一致。开发环境未设置中台端口时使用 3000。
- 在仓库根目录启动独立 HTTP 进程。默认监听 `127.0.0.1:3014`，可通过 `MG_API_GATEWAY_HOST` 和 `MG_API_GATEWAY_PORT` 调整。该进程无需数据库连接、管理员凭据或服务令牌。

```bash
MG_API_CONTROL_PLANE_URL=http://127.0.0.1:3010 \
  node node_modules/tsx/dist/cli.mjs apps/api-gateway/src/main.ts
```

Linux 部署可使用 [mg-api-gateway.service](../../infra/systemd/mg-api-gateway.service)。其工作目录默认为 `/opt/qizhi-factory/current`，配置文件为 `/etc/qizhi-factory/api-gateway.env`。安装单元后执行 `systemctl daemon-reload` 和 `systemctl enable --now mg-api-gateway`。后续发布时先升级中台，再重启网关。

对第三方仅开放网关的 HTTPS 地址，保留 Authorization 和 Idempotency-Key 请求头。反向代理应允许上传所需的请求体大小和处理时间，并关闭对凭据及正文的日志记录。不要将控制平面的 `/v1`、`/internal` 直接转发到对接方。访问控制、知识库和工单权限沿用现有中台 Token。

## 运行与恢复

- 独立网关只转发五种业务操作至控制平面的 `/v1/intake/api/orders`，不转发客户端任意路径。创建和登记在同一个事务中完成，记录工单号、账号内部 ID、去重键摘要及请求摘要，不保存原始 Token。
- 网关的后台处理器运行在中台进程中，直接复用工单服务。即使网关重启或无人查询，已受理工单仍可继续处理。每次只处理在新表登记、归属匹配且 Token 有效的工单。普通 API、桌面、飞书和邮件历史工单不会被接管。
- 正常轮询间隔约 2 秒。多个进程通过数据库行锁认领待处理项。处理异常后保留 1 分钟的临时认领，到期重新检查实际状态，已回答的问题从保存的答案继续恢复。
- 规则位于 `apps/api-gateway/src/answers.ts`。普通确认、明确标注的单个推荐项、开放式补充说明按约定回答。最多自动回答 5 次。无法表示的必填字段、需要额外授权或超过上限时请求停止，在网关返回明确的业务失败码。中台执行器和知识库授权仍然决定实际可执行的动作。
- 工单使用 `platform_auto`。核验后尚在 `awaiting_review` 的单据自动接收该版本交付，保留质量核验记录。操作记录中的 `api_interaction_answered` 和 `api_auto_accepted` 表示网关代答和代验收。已经由平台直接验收的工单不重复验收。
- 停止公开入口只需停止 `mg-api-gateway`。它不会取消已受理的工单。需要中止指定工单时先使用停止接口。若要回退程序，应保留登记表和原有权限保护，先处理完在途工单，避免回退后失去自动处理和附件归属检查。

## 验证

```bash
curl -fsS http://127.0.0.1:3014/info | jq '.endpoints'
curl -sS -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:3014/api/v1/orders
```

第一条命令应显示五种业务操作，第二条应返回 401。两条只检查网关进程。使用普通测试账号按接入指南提交“中台有哪些智能体？”并轮询至成功，验证中台连接、工单归属与交付。重复相同键和内容应得到相同工单号。

开发验证可运行 `pnpm typecheck` 和 `pnpm test apps/api-gateway tests/control-plane/api-orders.e2e-spec.ts`。数据库测试会清空专用测试库，务必使用单独的 `TEST_DATABASE_URL`。
