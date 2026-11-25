# 在工厂组装写作智能体

登录 Web 控制台，打开「智能体组装」。选择「新建智能体」，描述文稿的读者、用途和交付要求。例如「面向采购委员会撰写调研报告，用已授权资料核对事实，交付前统计篇幅」。点「生成配置草案」。组装助手需要更多信息时会提出一个问题。生成后，表单会显示可编辑的标识、名称、版本、能力说明、写作职责和资源选择。也可以直接填写表单。

「能力说明」供任务规划器匹配工单。「写作职责」和所选技能进入写作上下文。每个版本对外提供 `enterprise.<标识>.write`，其中标识中的连字符会转换为下划线。版本可以使用三类资源。

| 选择 | 发布和运行行为 |
| --- | --- |
| 技能（Skills） | 工厂把已登记的 `SKILL.md` 正文复制到版本目录。运行前核对摘要，随后加载选中的正文。 |
| MCP 工具 | 工厂保存工具标识和已审核部署配置的摘要。自检和每次启动均确认所选工具可用。随项目提供的 `writing.measure_text` 通过 MCP 统计中文字词、非空白字符和段落。 |
| 业务能力偏好 | 写作智能体可按需申请目录中已就绪的能力。实际调用取决于工单授权、当前就绪版本、输入约束、深度和剩余次数。 |

点「提交版本审核」会登记一个待审版本。批准并通过节点自检后，任务规划器才能选用该版本。升级时选择「升级已有版本」，表单会恢复最近一次托管版本的配置。修改后提交更高版本号。已审核启动命令固定配置文件的 SHA-256。模板会拒绝加载被修改的配置或技能，工具配置改变需要重新发布。凭据文件内容可以轮换。

## 服务端资源目录

生成草案时可点击「停止生成草案」，已输入的对话仍可编辑。关闭组装页也会中止这次 Codex 调用。正常运行的模型可以继续工作直到返回草案或补充问题。

默认提供 `editorial` 和 `writing.measure_text`。前者来自 `agents/longform-writer-v1/skills/editorial/SKILL.md`。需要扩展资源时，由部署人员在平台安装目录的 `.secrets/writing-resources.json` 建立目录文件。该位置已由版本控制忽略。也可用绝对路径环境变量 `MG_WRITING_RESOURCE_CATALOG` 覆盖位置。控制面、节点自检服务和执行实例均须能读取同一目录及其引用的文件。使用默认位置可避免为临时 systemd 单元额外设置变量。

```json
{
  "skills": [
    {
      "id": "house-style",
      "label": "编辑部体例",
      "description": "按编辑部规则统一标题和引文。",
      "file": "reviewed-skills/house-style/SKILL.md"
    }
  ],
  "mcpTools": [
    {
      "id": "archive.search",
      "label": "历史选题检索",
      "description": "查找已批准的历史选题摘要。",
      "access": "read",
      "revision": "2026.11",
      "name": "search_topics",
      "command": "/opt/enterprise-mcp/bin/archive",
      "args": ["--stdio"],
      "credentialFiles": { "ARCHIVE_TOKEN": "credentials/archive-token" }
    }
  ]
}
```

上述路径和工具名是配置示例。程序必须已由部署人员安装，`command` 使用绝对路径。技能、凭据文件的相对路径以目录文件所在目录为基准。目录限定为文字技能和经过管理员审核的只读 stdio 工具。对外发布等有业务副作用的操作应登记为受工单授权控制的业务能力。外部工具程序以服务账号运行，部署人员需要核实程序行为、安装目录权限和凭据范围。

外部 MCP 程序由部署人员独立维护。升级其实现时应同时更新目录的 `revision`，使引用旧配置的智能体在复核前停止使用该工具。

网页和对话只接收资源 ID、名称和说明。选定工具由本次写作专用的 MCP 服务公开，其他工具名称、资源读取、采样和远端发起的交互均被过滤。凭据由这个服务读取，并仅传给对应的已登记程序。技能正文上限每项 48 KiB，总计 192 KiB。首版支持独立的 UTF-8 文字技能。

资源范围依赖支持 `codex exec --ignore-user-config` 的 CLI，本机已核对 `0.144.5`。工厂的写作运行使用只读模式，忽略用户配置、关闭插件，显式禁用从主机配置发现的 MCP 服务器。相应 CLI/资源缺失会导致自检或任务失败。部署使用服务账号的 Codex 登录。官方说明覆盖 stdio 传输、允许的工具名称和必需服务的启动行为。[Codex MCP](https://developers.openai.com/codex/mcp/) · [Codex 配置参考](https://developers.openai.com/codex/config-reference/)

## 管理接口

所有接口沿用现有管理员鉴权。

| 接口 | 用途 |
| --- | --- |
| `GET /v1/factory/assembly-options` | 取得可选技能、MCP、就绪业务能力和最近可升级的托管写作配置。 |
| `POST /v1/factory/assembly-drafts` | 输入 `intent`、对话 `messages`，升级时附 `agentId`。成功返回 `kind=clarification` 与一个问题，或 `kind=draft` 与待编辑的 `draft`。此步骤不登记版本。 |
| `POST /v1/factory/releases` | 使用既有 `template: "codex-text"` 和 `intent: "create" / "upgrade"`，可附 `resources: {skills, mcpTools, preferredCapabilities}`。各数组只接受已登记的 ID。 |

运行中，托管写作者将配置偏好和 `delegation.capabilities` 取交集。它可以直接交付，也可以保存经摘要固定的检查点并返回 `needs_capability`。恢复时会核对平台封存的检查点，在后续写作中使用成功回执、证据和经过校验的文本制品。能力被拒绝或失败时保留风险说明，已有资料仍可用于交付。
