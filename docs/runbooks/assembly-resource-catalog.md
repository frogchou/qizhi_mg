# 装配用 Skill 和 MCP

桌面和控制台从中台读取同一份精选目录。一个资源版本由类型、标识和版本号共同确定。选择项使用 `id@version`，例如 `editorial@1.0.0` 和 `writing.measure_text@1.0.0`。保存新版本后，原有草稿、候选包和工单继续引用各自的版本。

## 资源登记

以下接口沿用工厂管理员 Bearer 登录。

| 方法和路径 | 用途 |
| --- | --- |
| `GET /v1/factory/assembly-resources` | 返回 `items` 和 `providers`。条目含版本、摘要、启停状态及已发布的引用关系。Skill 的 `fileCount` 是随包文件数量。工具还含效果、参数和已声明的输出 Schema。 |
| `GET /v1/factory/assembly-resources/:kind/:id/:version` | 返回指定版本的公开详情，Skill 附带封存的 Markdown 正文与 `files:[{path,sha256,contentBase64}]`。可从中复制并编辑下一版本。 |
| `POST /v1/factory/assembly-resources` | 登记一版 Skill 或 MCP。相同内容重复登记可取回已有条目。相同版本号提交不同内容返回 409。 |
| `POST /v1/factory/assembly-resources/:kind/:id/:version/state` | 传入 `{"state":"active"}`、`{"state":"unlisted"}` 或 `{"state":"disabled"}`。 |

登记 Skill 时发送 `kind:"skill"`、`id`、`version`、`label`、`description` 和 `content`。正文使用 UTF-8 Markdown，单个文件最多 48 KiB，每个候选所选正文合计最多 192 KiB。既有写作目录指向的 Skill 首次导入时会复制实际文件内容。

可用 `files:[{path,contentBase64}]` 随 Skill 一起登记规则表、模板和图片。最多 16 个普通文件，解码后合计最多 256 KiB。文件名采用从 Skill 根目录出发的相对路径，以 `/` 分隔，`SKILL.md` 已由正文占用。中台拒绝绝对路径、目录越界、文件与目录重名、路径别名及符号链接。附件按相对路径和原始字节一同封存，更新文件名或内容都需要新版本。纯正文的旧摘要继续有效。

例如，`{"path":"rules/currencies.csv","contentBase64":"Q05ZLFVTRAo="}` 保存一份内容为 `CNY,USD` 并以换行结束的规则表。详情和候选的资源锁会返回该文件的路径、单文件 SHA-256 和原始内容。无附件的候选继续使用原有 Skill 锁结构。

登记 MCP 时发送 `kind:"mcp"`、`id`、`version`、`label`、`description` 和已安装的 `toolId`。可传入原工具声明的 `effect`。外部写入工具可另选 `simulationToolId`。中台在登记时连接已安装服务，通过 MCP 初始化与工具枚举核实指定工具的名称、输入输出约定及读写提示。业务调用前重新比对绑定摘要。

| 状态 | 新候选选择 | 已封存版本运行 |
| --- | --- | --- |
| `active` | 可选择 | 可调用 |
| `unlisted` | 隐藏并拒绝新选择 | 既有锁仍可调用 |
| `disabled` | 隐藏并拒绝新选择 | 检查及后续调用报告停用原因 |

## 安装工具提供方

中台继续使用 `MG_WRITING_RESOURCE_CATALOG` 中登记的只读 stdio 工具。平台另提供 `assembly.simulate_receipt`，返回模拟标记与请求摘要。可在测试中用它检查流程和回执处理。

外部写入或专用模拟提供方由运维在中台主机安装程序，然后将 `MG_ASSEMBLY_MCP_CATALOG` 指向一份使用绝对路径的 JSON 配置。下面的配置演示已安装发布服务的登记格式。

```json
{
  "mcpTools": [{
    "id": "enterprise.delivery",
    "label": "交付确认单",
    "description": "把用户确认的交付单提交给企业归档服务",
    "access": "external_write",
    "destination": "企业归档服务的交付确认单",
    "revision": "2.1.0",
    "name": "submit_delivery",
    "command": "/usr/bin/node",
    "args": ["/home/middleground/services/delivery/server.mjs"],
    "credentialFiles": {"DELIVERY_TOKEN": "credentials/delivery-token"}
  }]
}
```

`name` 是上游服务公布的具体工具名。`access` 使用 `read`、`simulate` 或 `external_write`。写入工具的 `destination` 向授权者说明该适配器实际控制的目的地。针对可分别授权的多个目的地，运维可安装独立绑定。修改已安装程序或远端服务版本时应更新 `revision` 并登记资源新版本。若提供可分发的程序文件，可在安装条目中用 `files` 数组逐项指定 `file` 和 `sha256`。中台在打开适配器前逐个验算。凭据文件和校验文件的相对路径以配置所在目录为基准。

设置 `MG_ASSEMBLY_RESOURCE_ROOT` 可指定 Skill 仓库。默认位置是工单工作区根目录的同级 `assembly-resources` 目录。正文保存在 `skills/<正文摘要>.md`，二进制附件按单文件 SHA-256 保存在 `files/<文件摘要>`。PostgreSQL 表 `assembly_resource_versions` 保存不可变版本定义、各附件的相对路径与摘要、工具绑定和可更新的启停状态。运维备份应同时覆盖数据库、资源目录和受保护的工具安装配置。

## 工单授权与回执

正式工单以 `POST /v1/tasks` 的 `authorizedMcpTools` 明确授权本次可执行的外部写入版本。执行时中台先验证实例租约、任务状态和候选摘要，再从数据库解析该节点的资源锁。真实外部写入须同时出现在资源锁与本工单的授权列表。试跑工单及其中的装配子节点改为调用已登记的模拟适配器，缺少适配器时记录 `unverified`。

每次请求在 `assembly_tool_receipts` 中以工单、节点和逻辑请求号共同标识。同一请求号重试会取回已有成功回执，参数或目标变化返回 409。服务端记录实际提供方、资源版本、执行效果和 `real`、`simulated` 或 `unverified`。外部写入已经发起但丢失确认时会记录待核对状态，需先核对目标系统中的记录。进程在提交实际回执前中断时，持久化的发送标记也会阻止重发。工具凭据仅在中台打开的适配器中使用。
