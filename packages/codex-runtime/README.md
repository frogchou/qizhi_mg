# Codex 运行时适配层

`CodexCliRunner` 在中台分配的任务目录中运行本机已登录的 Codex CLI，并把最终文本保存到该目录。

运行时以 `--output-last-message` 写入的非空最终消息作为已完成标志。CLI 正常退出时直接返回；若 CLI 在最终消息落盘后仍未退出，适配层会给予 500ms 收尾时间，然后终止该残留进程并把已落盘的最终消息交给调用方。取消请求优先于该收尾机制。

Codex 调用没有隐式的总时限：只有调用方明确传入 `timeoutMs` 才会启用硬超时。每个 Codex 子进程启动后立即、并在运行期间默认每 10 秒通过 `onStatus` 报告 `started` / `running`、已运行时长、是否产生输出和距最近输出的时长。PPT 与质量智能体把这些报告变成协议 `heartbeat`；中台规划器把它们写为 `planning_codex_status` 活动。两者都会持久化并经 SSE 推送到控制台。因此“进程仍在运行但暂无输出”和“进程已失联”可以被明确区分；前者不会被适配层按固定时长终止。

启动 CLI 时只传递本机登录、路径、区域、临时目录、XDG 配置目录和证书相关环境变量。中台的数据库、节点管理、RAGFlow 和管理令牌等变量不会继承到 Codex 子进程；业务凭据必须由对应的独立智能体在其受控执行路径中获取。

调用方必须把业务输入转成明确提示词，并自行校验 Codex 生成的业务产物。该适配层不保存令牌，也不记录提示词内容。
资料正文和历轮反馈进入提示时，运行器通过标准输入传给 `codex exec -`，以完整传递多字节文本，并避免命令行参数长度限制。附件的选择、读取权限、格式校验与可处理尺寸由对应业务智能体负责。

## 原生图片会话

`native-image-session.ts` 通过本机 Codex 的 app-server 使用现有登录和模型提供方。`probeNativeImageSkill` 读取功能开关、登录状态、MCP 配置和当前工作目录中已启用的系统 `imagegen` 技能。检查只使用本地控制协议。发起生成使用单独的 `runNativeImage`。

调用方为每次获准的图片请求分配一个私有目录，重试和服务重启后继续使用原目录和原提示词。`runNativeImage` 在提交 `turn/start` 前独占写入请求摘要与会话号。Codex 确认轮次后补记轮次号。成功时另存校验后的 PNG 和含文件摘要、字节数、会话号、轮次号、工具项目号的回执。重试会核对回执并复用图片。已有提交记录但缺少有效完成回执时，适配层返回 `NativeImageSessionError`，其 `retrySafe` 为 `false`。调用方可据原会话和轮次核查状态。提交前的可用性故障允许在原目录重试。

每次生成在独立的工作目录中以只读权限启动临时会话，并显式选中系统技能。会话关闭 shell、网页搜索、插件、应用、钩子和继承的 MCP 服务。只有本轮 `imageGeneration` 项目完成、报告保存路径并收到本轮成功终态后，适配层才读取原图。允许的位置为本次工作目录，或 `CODEX_HOME/generated_images/<本次会话号>/` 下的直接子文件。文件须通过路径、普通单链接文件、新鲜度和单帧非隔行 PNG 解码检查。原图上限为 12 MiB。节点图像预算默认支持 16,777,216 像素和 80 MiB 解压扫描线。解析器在分配像素缓冲区前检查预算，并校验完整的压缩数据和扫描线。[节点图像配置](../../docs/runbooks/assembled-native-image.md)

调用方用 `AbortSignal` 取消任务，并负责定时心跳。`onEvent` 提供阶段和关联编号。适配层为启动协议应答设置 30 秒上限，等待作图时由调用方管理生命周期。退出时关闭会话进程并清理临时工作目录。

图片会话保留 Codex 的原生工具调度，并加载本次选中的系统技能说明。在 219 的版本上，本机 `code_mode_host` 参与真正的图像生成。仅收到文字回合完成时，节点会提示检查工具调度。读取新图片时允许文件系统时间戳有一秒精度差，同时核对发起前为空的会话目录、工具回执中的文件位置和原图字节。

## 通用原生工单会话

`native-task-session.ts` 的 `runNativeTask` 把本次说明作为文字交给 Codex。Codex 按任务选择可用的内置工具和 Skill，可以在一轮中多次使用它们，并交回文字、文件或两者。调用方传入的资料出现在只读的 `inputs/<相对路径>`。经本次授权并校验的企业 Skill 以独立名称安装在任务目录的 `.agents/skills/`，其随包脚本和参考文件也可读取。系统 Skill 由节点 Codex 提供。附带的 `tools` 通过 `middleground` 命名空间注册，每次企业调用都核对工单线程、轮次、工具名、参数和调用号。相同调用号复用本次结果。[Codex 原生协议](https://learn.chatgpt.com/docs/app-server)

普通文件从 `outputs/` 交付，保留相对路径。输入和输出各限 32 个文件，单个最多 24 MiB，合计最多 48 MiB。原生图片还需同一线程和轮次的 `imageGeneration` 成功回执、提供方私有原图目录中的普通单链接文件、文件时间检查及完整 PNG 解码。输出中的 PNG 与本次原图字节一致时可以保留用户指定的文件名和原图回执。绘图程序生成的 PNG、排版后的图片和其他格式以普通产物记录。`allowImage: false` 同时关闭原生图片工具、系统 imagegen 的发现和其技能文件的读取权限。

若已授权 `ask_user` 工单回调，Codex 原生的用户提问也会经该回调登记。客户端在本轮返回空答案，随后由工单接收用户的真实答复。命令、文件或新增权限的审批请求会被拒绝，并产生待核对的授权事件。

每个逻辑请求使用独占的宿主目录。同一请求重试必须使用原目录，回合启动前先持久化请求摘要和线程号，收到应答后记录轮次号。成功时保存文字、每个文件的原始字节、SHA-256 和原图关联标识。重复提交核验并读取已完成的结果。有提交却没有完整回执时，`NativeTaskError.retrySafe` 为 `false`，操作员可据已有事件核查。原生事件包含工具或项目类型、开始与结束阶段、线程号、轮次号和项目号。取消会中断当前轮次并终止该任务的进程树。协议应答有 30 秒上限，等待原生回合由工单生命周期控制。

### Linux 节点

219 使用 Codex CLI 0.167.0 自带的 bubblewrap。任务的 app-server 在独立用户、进程和挂载命名空间中运行。里面有本次工作目录、临时 Codex home、系统命令、运行库、字体和证书。管理员一侧用本机登录向 app-server 的内存登录接口传递短期账号凭证。原账号文件和刷新凭证保留在宿主。工单子进程可以读取已绑定的资料和技能，并写入本次工作目录。每次启动用真实的 `command/exec` 检查进程与文件隔离和所选网络模式。探测或执行遇到不支持的内核、CLI、Python 环境或登录时返回具体阶段的原因。[Codex 权限配置](https://developers.openai.com/blog/securing-persistent-agents-like-openclaw-at-openai) · [内存登录与续期协议](https://learn.chatgpt.com/docs/app-server)

| 可信节点配置 | 行为 |
| --- | --- |
| `MG_NATIVE_WEB_SEARCH` | 默认 `live` 请求实时搜索。`cached` 使用提供方的缓存索引，`disabled` 关闭托管网页搜索。 |
| `MG_NATIVE_NETWORK_MODE` | `proxy`（默认）通过工单代理访问公开站点。`host` 使用节点已有的网络地址、出口和获准的内网范围。`direct` 支持命名空间及原有直连配置。 |
| `MG_NATIVE_NETWORK_NAMESPACE` | 直连模式下使用管理员预先配置的 Linux 网络命名空间。设置名称并将两个地址清单留空时，工单的可达范围由该网络的路由和防火墙决定。DNS 优先采用 `/etc/netns/<名称>/resolv.conf` 普通文件，缺省时沿用节点的解析器。 |
| `MG_NATIVE_ALLOWED_DESTINATIONS` | 直连模式的目标清单，用逗号分隔 IPv4、IPv6 主机地址和 CIDR。可在命名网络或共享宿主网络单独使用。填写后，仅放行命中的 IPv4、IPv6 目标，须包含工作所需的 DNS 和公网服务地址。共享宿主上的本机及保留地址仍受保护。 |
| `MG_NATIVE_LAN_HOSTS` | 本机网络可在公网之外访问的 RFC 1918 IPv4 或 IPv6 ULA 地址、网段。在 `host` 模式，目标清单留空时沿用此范围；填写后进一步收窄。在 `direct` 模式，非空值与命名空间、目标清单互斥。[节点配置与探测](../../docs/runbooks/assembled-native-runtime.md) |
| `MG_NATIVE_CODEX_VENDOR` | 可选，指向含 `bin/codex`、`bin/codex-code-mode-host` 和 `codex-resources/bwrap` 的安装目录。219 可从已安装的 npm CLI 自动发现。 |
| `MG_NATIVE_CODEX_MODEL` | 可选的已授权模型名。未设置时由当前账号、节点 Codex 和提供方选择。 |
| `CODEX_HOME` | 宿主侧已登录 Codex 的文件凭据目录，默认使用服务账号的 `.codex`。任务工作进程的 Codex home 由宿主另行分配。 |

企业应用、宿主插件、钩子、技能依赖自动安装和跨任务记忆都在工单外。浏览、看图、命令及其他内置工具沿用节点可用的后端。独立子线程会产生自己的回合和回执，CLI 0.167.0 默认 V1 新子线程继承文件权限，但其全新上下文不继承宿主注入的企业工具。工单内需要委派的操作因此经本工单获准的业务回调办理。[0.167.0 的子线程权限](https://github.com/openai/codex/blob/rust-v0.167.0/codex-rs/core/src/agent/child_config.rs) · [0.167.0 的动态工具继承](https://github.com/openai/codex/blob/rust-v0.167.0/codex-rs/core/src/agent/control/spawn.rs)

`probeNativeTask({workspacePath})` 运行实际文件隔离、内存登录和技能发现检查，不创建线程或模型回合。219 的独立协议验收还分别创建了采用三种网页模式的临时线程，确认原生图片开关、已授权企业 Skill 和命名工具均进入预期范围。实际模型调用和对应产物由工单回执核验。
