# 栖知智能体中台 · Qizhi

[单机部署](#单机部署) · [跑通第一张工单](#跑通第一张工单) · [桌面端](https://github.com/frogchou/qizhi#readme) · [第三方 API](docs/api-gateway.md) · [装配助手](https://github.com/frogchou/qizhi_agentsmaker#readme) · [排查问题](#排查问题)

栖知把团队提出的需求变成可以跟踪、补充资料、验收和交付的工单。例如，把会议纪要和项目资料交给中台，要求“核对公司制度，整理行动项并制作汇报 PPT”。中台按发起人的权限选择已就绪的智能体，安排检索、分析、制作和质检，保留每一步的依据、版本、执行记录和交付文件。

**一次性工作用独立工单，持续协作用事务。** 事务可以只对自己、指定成员或组织全员开放。成员可以复用原始附件、生成文件和已验收成果，负责人维护正式记忆。新成员加入后也能看到历史共享资料，请在扩大范围前复核。操作工单和验收仍由发起人负责。[事务和工单文件权限](docs/runbooks/transaction-collaboration.md)

## 选择入口

| 入口 | 用户怎么用 | 补充资料与验收 |
| --- | --- | --- |
| Web 控制台 | 用浏览器登录，创建工单、管理事务。管理员还可分配 Token、授权知识库、批准智能体 | 可选择人工验收，查看过程、要求修改和下载文件 |
| [定时任务](docs/runbooks/scheduled-orders.md) | 在控制台设置北京时间的五段式 crontab、工单内容和反馈方式 | 固定为[完全自主](docs/runbooks/autonomous-orders.md)，邮件和飞书私聊推送答复或失败原因。在执行记录中查看工单和下载文件 |
| [栖知桌面](https://github.com/frogchou/qizhi) | 在 Windows 或 macOS 收集本地和知识库资料，从智能工厂下单、查看编排与成果 | 普通和事务工单可选人工验收、平台自动验收或[完全自主](docs/runbooks/autonomous-orders.md)，默认人工验收 |
| [飞书](docs/runbooks/feishu-intake.md) | 绑定身份后私聊或在群里 @ 机器人，群成员可以协助补资料 | 群内待验收正文和附件对全群可见。发起人验收后原卡更新，避免重复发送 |
| [电子邮件](docs/runbooks/email-intake.md) | 从登记邮箱发送正文和附件，回复通知邮件继续办理 | 通过邮件补充与验收，接收排版后的正文和交付附件 |
| [第三方系统](docs/api-gateway.md) | 用现有中台 Token 提交、查询、停止或下载结果，`GET /info` 免认证 | 仅此网关登记的工单按固定规则代答，进入待验收后自动接收。需要额外授权或无法代答时可能失败 |

各入口共用中台的调度器、节点管理器和审核后的能力目录。具体能调用什么，取决于账号授权、工单范围和就绪版本。**从控制面直接调用 `/v1/tasks` 不会启用第三方网关的自动应答。**

```mermaid
flowchart LR
  Desktop[桌面端与 Web 控制台] --> Control[中台控制面]
  Feishu[飞书网关] --> Control
  Mail[邮件网关] --> Control
  API[第三方 API 网关] --> Control
  Studio[独立装配助手] -->|试跑与送审| Control
  Control -->|规划与调度| Node[节点管理器]
  Node -->|systemd| Agents[已就绪智能体]
  Agents -->|心跳与交付| Control
  Control --> DB[(PostgreSQL)]
  Control --> Files[工单与事务文件]
  Agents --> Tools[Codex / 授权知识库 / 业务工具]
```

## 单机部署

下面从一台**全新的 Linux 服务器**开始，先打通控制台和工单执行，再按需启用网关。基础部署只需要本仓库。已有实例请先读[升级与数据](#升级与数据)，保留原有账号、配置、数据和发布路径。

| 组件 | 模板监听地址 | 用途 |
| --- | --- | --- |
| PostgreSQL 16 | `127.0.0.1:5433` | 保存账号、工单、版本、事务和审计记录 |
| 节点管理器 | `127.0.0.1:3001` | 本机内部调用，按审核记录启动独立 systemd 单元 |
| 控制面 | `127.0.0.1:3010` | 同源提供 `/console/`、`/v1` 和 SSE 实时更新 |
| 可选 API 网关 | `127.0.0.1:3014` | 对接第三方系统，提供 `/info` 和 `/api/v1/orders` |

### 1. 准备主机和服务账号

以启用 systemd 的 Ubuntu 主机、Bash 和有 sudo 权限的普通部署账号为例。准备 Git、curl、Python 3、Node.js 22 的最新补丁版或 Node.js 24、Corepack、[Docker Engine 和 Compose 插件](https://docs.docker.com/engine/install/ubuntu/)。请将 Node 和 [Codex CLI](https://developers.openai.com/codex/cli/) 安装到系统服务可访问的路径，如 `/usr/local/bin` 或 `/usr/bin`。如使用 npm 安装 Codex，可执行 `sudo npm install -g @openai/codex`。如果要在远程服务器使用设备码登录，请先阅读下方说明。

```bash
systemctl --version
node --version
command -v node
corepack --version
sudo docker compose version
sudo docker info >/dev/null
sudo useradd --create-home --user-group --shell /bin/bash middleground
sudo install -d -m 0700 -o middleground -g middleground \
  /home/middleground/data /home/middleground/data/workspaces \
  /home/middleground/data/runtime /home/middleground/data/runtime/instances
sudo -iu middleground bash -lc 'command -v node && codex --version'
sudo -iu middleground codex login
sudo -iu middleground codex login status
```

没有图形界面的服务器可将上面的登录命令换成 `sudo -iu middleground codex login --device-auth`，按终端提示在自己的浏览器中完成授权，再执行 `login status`。如果账号不支持设备码，请按[认证指南](https://developers.openai.com/codex/auth/)选择其他登录方式。

控制面和工单以 `middleground` 身份运行。请确认该账号能访问模型服务。若工具仅安装在部署者私有目录中，服务可能启动失败。节点管理器以 root 调用 systemd，业务程序由 `MG_NODE_WORKER_USER` 指定的普通账号执行。

### 2. 构建并安装程序

在部署账号有写权限的空目录中执行。后续命令均在克隆的 `qizhi_mg` 根目录运行。Corepack 会读取仓库锁定的 pnpm 10.26.1。运行时依赖 `tsx`，请保留开发依赖。

```bash
umask 022
git clone https://github.com/frogchou/qizhi_mg.git
cd qizhi_mg
corepack pnpm install --frozen-lockfile
corepack pnpm run typecheck
corepack pnpm run console:build
test -s apps/console/dist/index.html
test -f node_modules/tsx/dist/cli.mjs
```

确认以上命令成功后，将这份干净的构建复制到 [systemd 模板](infra/systemd/)使用的路径。首次安装使用 `mkdir` 拒绝覆盖已有目录。服务代码由 root 管理，给控制面写入新智能体包的目录权限。

```bash
(
  set -eu
  app=/opt/qizhi-factory/current
  sudo install -d -m 0755 /opt/qizhi-factory
  sudo mkdir -m 0755 "$app"
  sudo cp -R agents apps docs infra packages scripts node_modules \
    package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig*.json "$app/"
  sudo chown middleground:middleground "$app/agents"
  sudo -u middleground test -r "$app/apps/console/dist/index.html"
  sudo -u middleground test -x "$app/node_modules/.bin/tsx"
)
```

### 3. 初始化私有配置

用密码管理器生成并保存一个 **32 到 128 位**的随机管理员 Token，只用英文字母、数字、下划线和短横线。下面的命令会请你输入两次。控制面仅保存管理员 Token 的 SHA-256 摘要，登录时需要原文。

配置从[控制面模板](infra/env/control-plane.env.example)和[节点模板](infra/env/node-manager.env.example)生成。数据库密码和内部通信令牌分别随机生成，配置文件仅 root 可读，已有文件会阻止初始化。请在交互式终端中执行。

```bash
sudo install -d -m 0700 /etc/qizhi-factory
sudo python3 -I - <<'PY'
from getpass import getpass
from hashlib import sha256
from pathlib import Path
from secrets import token_hex
import os, re

os.umask(0o077)
dest = Path("/etc/qizhi-factory")
files = ["control-plane.env", "node-manager.env", "postgres.env"]
if any((dest / name).exists() for name in files):
    raise SystemExit("配置已存在。请保留原值并按升级说明处理。")

admin = getpass("输入新管理员 Token（不回显） ")
if not re.fullmatch(r"[a-zA-Z0-9_-]{32,128}", admin) or admin != getpass("再输入一次 "):
    raise SystemExit("Token 格式有误或两次输入不同。")
db, internal = token_hex(32), token_hex(32)

def digest(value):
    return sha256(value.encode()).hexdigest()

def render(name, values):
    text = Path("infra/env", name + ".example").read_text(encoding="utf-8")
    for key, value in values.items():
        text, count = re.subn("^" + key + "=.*$", key + "=" + value, text, flags=re.M)
        if count != 1:
            raise SystemExit("请核对模板字段 " + key)
    return text

control = render(files[0], {
    "DATABASE_URL": f"postgresql://middleground:{db}@127.0.0.1:5433/middleground",
    "MG_ADMIN_TOKEN_HASH": digest(admin),
    "MG_NODE_INTERNAL_TOKEN": internal,
})
node = render(files[1], {"MG_NODE_INTERNAL_TOKEN_HASH": digest(internal)})
for name, content in zip(files, [control, node, f"MG_POSTGRES_PASSWORD={db}\n"]):
    with (dest / name).open("x", encoding="utf-8") as f:
        f.write(content)
print("配置已创建")
PY
```

- `postgres.env` 给 Compose 提供初始密码，`control-plane.env` 的 `DATABASE_URL` 使用同一密码。已有数据库改密码需要同步修改数据库角色。
- `MG_NODE_INTERNAL_TOKEN` 原文只放在控制面，节点读取 `MG_NODE_INTERNAL_TOKEN_HASH`。两端的 `MG_WORKSPACE_ROOT`、`MG_INSTANCE_RUNTIME_ROOT` 必须指向同一实际路径。
- 首次部署可以让 `RAGFLOW_BASE_URL`、`RAGFLOW_API_KEY`、`RAGFLOW_DATASET_IDS` 全部留空。配置其中一项后，地址和密钥都要填写。

### 4. 启动数据库和服务

先用 [Compose 文件](infra/compose/postgres.compose.yaml)启动 PostgreSQL。请使用支持 `--wait` 的 Compose 插件。等待 `ps` 显示 `healthy` 再启动控制面，首次启动会自动执行数据库迁移并发现 `agents/` 下的包。

```bash
sudo docker compose --env-file /etc/qizhi-factory/postgres.env \
  -f infra/compose/postgres.compose.yaml up -d --wait
sudo docker compose --env-file /etc/qizhi-factory/postgres.env \
  -f infra/compose/postgres.compose.yaml ps
```

下面将五份服务定义安装到系统目录，并替换 Node 路径。默认只启动节点管理器和控制面，三个网关可独立启用。要求 `command -v node` 指向系统级安装，避免服务引用个人目录。

```bash
(
  set -euo pipefail
  node_bin=$(command -v node)
  case "$node_bin" in
    /usr/local/bin/node|/usr/bin/node) ;;
    *) echo "请先将 Node 安装到 /usr/local/bin 或 /usr/bin"; exit 1 ;;
  esac
  for unit in infra/systemd/mg-*.service
  do
    sed "s|^ExecStart=/usr/local/bin/node |ExecStart=$node_bin |" "$unit" \
      | sudo tee "/etc/systemd/system/$(basename "$unit")" >/dev/null
  done
  sudo systemctl daemon-reload
  sudo systemctl enable --now mg-node-manager
  sudo systemctl enable --now mg-control-plane
)
```

### 5. 检查服务并打开控制台

```bash
sudo systemctl is-active mg-node-manager mg-control-plane
curl -fsS --retry 20 --retry-connrefused --retry-delay 1 \
  -o /dev/null -w 'console %{http_code}\n' http://127.0.0.1:3010/console/
curl -sS -o /dev/null -w 'session %{http_code}\n' http://127.0.0.1:3010/v1/session
```

正常时依次看到两个 `active`、`console 200`、`session 401`。最后一次请求故意不带 Token，用于验证身份检查。若连接失败，请先看[排查问题](#排查问题)。

从自己的电脑访问远端服务器时，在**本机**运行下列命令，把 `deploy@server.example.com` 改成实际 SSH 用户和主机。保持这个终端打开。

```bash
ssh -N -L 127.0.0.1:3010:127.0.0.1:3010 deploy@server.example.com
```

打开 [http://127.0.0.1:3010/console/](http://127.0.0.1:3010/console/)，输入第 3 步保存的管理员 Token 原文。团队长期使用时，可用 HTTPS 反向代理向受信任的用户提供 `/console/` 和所需 `/v1/` 路由，保留认证请求头、上传大小和 SSE 长连接，关闭事件流缓冲。请保持数据库、节点服务和内部回调仅供服务端访问。

## 跑通第一张工单

建议分两步验证。查询能力只验证登录、目录和工单流程，实际执行还需要可用的模型和智能体。

1. **准备能力。** 管理员在控制台左侧「待审批智能体」核对包名和版本。可先选择[文件内容分析](agents/document-analysis/README.md)和[质量管理与验收](agents/quality-management/README.md)，点击「批准」。节点完成自检且版本进入 `ready` 后才可调度。工作区需要其他能力时再逐项审核。
2. **分配个人身份。** 在「Token 管理」新建一个普通用户，填写用途、有效期和可访问的知识库。新令牌原文只在创建时展示一次。将它交给对应用户，不要共享管理员令牌。
3. **检查目录。** 用普通用户登录，点「新建任务」，输入“你能帮我做什么？”。核对返回的能力是否包含刚批准的版本。知识库页只列出此 Token 可访问的库。
4. **验证真实交付。** 创建一份无敏感信息的 `周报.md`，写入几条进展。新建任务，附上文件，勾选「完成后由人工确认验收」，提交“请根据附件整理三条进展和一个待确认事项，交付 Markdown 报告”。在执行记录确认实际智能体、心跳与结果。如果出现待补充问题，回答后继续。检查待验收正文和附件，确认后下载交付物。
5. **接入桌面。** [安装栖知桌面](https://github.com/frogchou/qizhi#readme)，打开「设置 → 智能工厂 → 实时工厂」。使用隧道时输入 `http://127.0.0.1:3010`，使用代理时输入 HTTPS 根地址。填同一普通用户 Token，依次「测试工厂连接」「保存工厂设置」，在「我的工单」核对刚才的工单。地址不要包含 `/console/`。

## 按需接入

### 第三方 API

在第 4 步安装过服务定义的主机上运行。下面的配置沿用 `3010` 控制面和 `3014` 网关端口。

```bash
sudo install -m 0600 infra/env/api-gateway.env.example /etc/qizhi-factory/api-gateway.env
sudo systemctl enable --now mg-api-gateway
curl -fsS --retry 15 --retry-connrefused --retry-delay 1 \
  -H 'Accept: text/markdown' http://127.0.0.1:3014/info
```

`GET /info` 和 `GET /api/v1/info` 均可匿名读取。业务接口复用中台 Token，无需单独的 API Key。`POST /api/v1/orders` 返回 `202` 和 `orderId`，客户端按工单号查状态，成功后取正文与文件。建议为同一请求复用 `Idempotency-Key`。对外只转发网关所需路径并使用 HTTPS。

自动应答由控制面后台处理，调用方可以断开连接。网关工单最多自动回答 5 次，无法确定必填内容或需要额外授权时会停止并给出失败原因。进入待验收的版本会被自动接收，质检记录仍保留。**自动接收不代表成果已经通过人工核实。**

[接口说明、示例和错误码](docs/api-gateway.md) · [运行与恢复](docs/runbooks/api-gateway.md)

### 飞书和邮件

两个网关都需要在控制面配置对应服务凭据的 SHA-256 摘要，网关保存原文。服务凭据与个人 Token 分开保管。配置文件放在 `/etc/qizhi-factory/`，由 root 管理，权限 `0600`。修改控制面配置后，在合适的维护时间重启 `mg-control-plane`。

| 入口 | 首次准备 | 启用与验证 |
| --- | --- | --- |
| [飞书部署](docs/runbooks/feishu-intake.md) | 创建专用系统账号 `middleground-intake`，给网关分配独立 PostgreSQL 库、角色和 `intake_gateway` schema。配置应用、租户、事件和卡片回调，将[模板](infra/env/intake-gateway.env.example)填入 `intake-gateway.env` | `sudo systemctl enable --now mg-intake-gateway`。用户在控制台生成配对码，私聊机器人发送，再回控制台核对确认。先试私聊，再试群聊 |
| [邮件部署](docs/runbooks/email-intake.md) | 用专用邮箱开通 IMAP 和 SMTP。控制面 `MG_EMAIL_ACCOUNT` 与网关 `EMAIL_ACCOUNT` 一致。按[模板](infra/env/email-gateway.env.example)填写 `email-gateway.env` | `sudo systemctl enable --now mg-email-gateway`。由管理员登记工单邮箱，或用户在「绑定邮箱」完成验证。用已登记邮箱发送一封带附件的需求 |

### 知识库与智能体装配

- **企业知识库**　可在 `control-plane.env` 设置 RAGFlow 服务根地址、API 密钥和逗号分隔的数据集 ID。重启控制面后核对可用目录，再向普通用户分配具体知识库。工单还可进一步限制本次范围。自定义 `MG_KNOWLEDGE_FILE` 时，两端配置同一路径。[知识库接口](docs/runbooks/knowledge-query-api.md)
- **制作新智能体**　独立部署 [qizhi_agentsmaker](https://github.com/frogchou/qizhi_agentsmaker#readme)。单套中台启用 `MG_ASSEMBLY_PLATFORM_ROLE=unified`，`MG_ASSEMBLY_PLATFORM_TOKEN_SHA256` 保存装配服务所持 `STUDIO_MIDDLE_KEY` 的 SHA-256 摘要。另设至少 32 字节的私有 `MG_ASSEMBLY_PLATFORM_PROMOTION_KEY` 用于签发回执。桌面连接装配服务使用 `STUDIO_API_KEY`。试跑和封存包还需核对 Docker 镜像及运行权限。[装配协议](docs/runbooks/assembly-platform-http-v1.md) · [运行时说明](docs/runbooks/assembled-native-runtime.md)

## 排查问题

```bash
sudo journalctl -u mg-node-manager -u mg-control-plane -n 100 --no-pager
sudo systemctl show mg-control-plane mg-node-manager -p WorkingDirectory -p User
sudo -iu middleground codex login status
```

| 现象 | 检查顺序 |
| --- | --- |
| 控制面反复启动 | 先看数据库健康和连接串，再核对两端内部令牌、端口、环境文件路径以及知识库配置。模板使用 3010，未设置 `MG_PORT` 时程序回退到 3000 |
| `/console/` 返回 404 | 检查结尾斜杠和实际工作目录中的 `apps/console/dist/index.html`，完成构建和部署后重启控制面 |
| 桌面登录失败 | 检查 SSH 隧道、HTTPS 证书和中台根地址，再核对 Token 原文、启用状态、有效期和权限 |
| 能登录但没有就绪能力 | 核对 `MG_AGENT_PACKAGE_ROOT`、包声明和待审批版本。检查 `middleground` 的 Node、Codex、登录状态和所需业务依赖 |
| 工单停在执行中或读不到附件 | 查看工单执行时间线、节点日志、两个服务的工作区和实例目录、执行账号读写权限。升级时先更新节点管理器 |
| 网关说明能打开但下单失败 | `/info` 可在控制面离线时返回。再检查 `MG_API_CONTROL_PLANE_URL`、普通用户 Token 和控制面服务 |

## 升级与数据

- 本指南的 `/opt/qizhi-factory/current` 和 `/etc/qizhi-factory/` 用于新部署。旧模板可能使用 `/home/middleground/.worktrees/`、`.secrets/` 或 `/etc/qizhi/`。升级时先检查现有单元和覆盖配置，保留实际路径、Token、知识库及网关凭据，按差异补字段。
- PostgreSQL 数据默认在 `/home/middleground/data/postgres`。还要保留 `/home/middleground/data/` 下的事务、工单工作区、知识库连接和装配状态、已登记的智能体包及其原路径。使用邮件时保留 `/var/lib/qizhi-email-gateway/`，使用飞书时保留独立网关数据库。
- 更新前确认有可恢复的数据副本，停止接收新任务，处理在途工单。在新目录构建并验证同一提交的组件，先更新节点管理器，再更新控制面和网关。控制面会自动迁移数据库，回退代码前需核对数据兼容性。不要用新包覆盖已审核的同版本目录。

## 开发与运维

`corepack pnpm run test:config` 可检查环境变量解析。完整的 `corepack pnpm test` 需要把 `TEST_DATABASE_URL` 指向**独立且允许清空的测试库**。部分用例会删除并重建数据库对象，禁止使用业务库。

- [控制面](apps/control-plane/README.md) · [节点管理器](apps/node-manager/README.md) · [控制台](apps/console/README.md) · [数据库](apps/control-plane/src/database/README.md)
- [智能体管理与开发](docs/AGENT_MANAGEMENT_AND_DEVELOPMENT_GUIDE.md) · [注册与编排](docs/runbooks/agent-orchestration.md) · [协议](packages/agent-protocol/README.md) · [运行时](packages/agent-runtime/README.md)
- [知识检索](agents/ragflow-knowledge-v1.1.0/README.md) · [互联网研究](agents/web-research-v2/README.md) · [PPT 制作](agents/ppt-maker/README.md) · [能力调用](docs/runbooks/task-capability-calls.md)
- [资料授权](docs/runbooks/task-private-inputs.md) · [人工交互](docs/runbooks/task-human-interaction.md) · [停止工单](docs/runbooks/task-intent-and-stop.md) · [验收与补查](docs/runbooks/task-delivery-acceptance.md) · [运行监控](docs/runbooks/task-observability.md)
- [原生图像工单](docs/runbooks/assembled-native-image.md) · [真实运行验证](scripts/smoke/README.md)
