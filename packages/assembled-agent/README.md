# 装配智能体执行器

这个包将一份工作说明生成独立的 TypeScript 业务模块。库存核对、写作、检索等委托共用同一个受信任的 Node 入口。控制面保存草稿修订、用户样例和发布记录，节点持有 Docker 启动权限。

## 生成与封存

- `proposeConfig` 使用现有 Codex CLI 的只读结构化输出。它接收描述、已有配置、对话和工厂目录，返回一个澄清问题或可编辑的工作说明。资源建议会匹配本次提供的目录。
- `generateCandidate` 接收确认后的 `AssemblyConfig`、冻结的 Skill/MCP 版本、操作工作目录及一个新的候选目录。Codex 提交 TypeScript、输入输出字段和固定自动用例。平台在临时目录检查格式、转译、写入声明并按目录原子封存，返回 `packageDigest` 和 `buildEnvironment`。生成阶段仅解析和转译业务源码。
- `verifyCandidate` 需要平台记录的外部摘要。校验涵盖文件的相对路径和字节，包括清单、业务代码、可执行 JavaScript、SDK、测试样例、Schema、选择的知识库和资源版本。`seal.json` 保存计算结果。执行使用完成同一次校验的内存副本。管理员可通过 `sourceFiles` 检查源码及随包资料。

生成和运行时模型请求都经过本地已登录的 Codex CLI，使用空工具选择，关闭 Shell、网页、继承的 MCP 和项目指令。运行时模型收到当前步骤的提示和已选 Skill 文本。MCP、能力调用和人工补充由受信任的执行器分别处理。

修订或升级时，生成器可读取上一候选的源码、实际封存的输入输出 Schema、用例、断言结果、样例验收和用户反馈的有界摘录。它根据这些记录定位需要修订的声明和业务分支。已选 MCP 的公开输入输出定义、操作效果和目的地随资源锁保存，用于生成匹配实际提供方的调用。

`inputFields` 和 `resultFields` 中每个字段都有 `name` 和 `description`。简单字段可使用原有 `type`，其中 `strings` 表示字符串数组，`object` 表示开放对象。有结构的字段使用 `schemaJson`，其内容是序列化的 JSON Schema。下面的声明可表达一组归一化矩形，每个矩形含四个 0 到 1 的数值。

```json
{
  "type": "array",
  "items": {
    "type": "array",
    "minItems": 4,
    "maxItems": 4,
    "items": { "type": "number", "minimum": 0, "maximum": 1 }
  }
}
```

数组的 `items` 也可以是包含 `properties`、`required` 和布尔值 `additionalProperties` 的对象。可用类型包括 string、integer、number、boolean、array 和 object。字符串支持长度范围，数值支持取值范围，数组支持数量范围。声明中未支持的关键字、相互冲突的上下限和未定义的必填字段会触发具体位置的生成错误。工单输入的 `brief` 与 `referenceMaterials` 由平台提供。

所选就绪业务能力的输入输出 Schema 也会进入生成上下文。每份 Skill 可带最多 16 个文件，原始字节合计不超过 256 KiB。快照校验同时覆盖正文、附件相对路径和具体字节。业务模块可读取 `job.resources.skills[].files[].contentBase64`。模型提示包含文件路径、摘要和有界的 UTF-8 摘录。

新快照的 `build.json.capabilityCatalog` 保留所选业务能力的公开标识、用途、输入输出 Schema 和操作效果。自动用例使用封存目录。实际调用结合当前租约的授权和输入约定，提交文件时先用平台材料化的文件路径检查目标数组和其余必填参数。真实检索、人工补充、只读工具与模拟写入分别按各自回执解释。

## 业务模块

`src/sdk.d.ts` 是生成器和候选共用的接口。业务模块以 `export function run(job: Job): Action` 或异步函数导出。每次调用收到业务输入、已核验的资料、可请求的资源、上次保存的状态和刚返回的答复。文本文件以 UTF-8 传入，二进制文件使用 Base64。`job.files` 保留原资料名、节点相对路径和 SHA-256。

| 业务决定 | 节点行为 |
| --- | --- |
| `finish` | 校验结构化输出和制品名，把内容写入工单 `outputs` 子目录，按实际字节计算 SHA-256。 |
| `fail` | 提交带具体原因的失败结果。 |
| `user` | 把 `state` 封存为当前工单、节点、候选和轮次的检查点，提交原生 `needs_user_input`。收到补充后从 `job.reply.value.answer` 获取用户回答。 |
| `capability` | 检查版本和当前工单双重授权，按需准备 `outgoing` 文件，返回原生 `needs_capability`。再次启动时验证检查点和对应的能力回执，提供已核验的子调用制品与证据。 |
| `model` | 由节点代办只读模型请求，在下一轮返回文本。 |
| `mcp` | 通过当前实例租约向控制面申请冻结版本的具体工具，返回真实、模拟或未验证回执。写操作使用可重试的逻辑请求编号，试跑与正式授权由控制面按租约认定。 |

租约、回调地址和宿主目录保留在入口进程内。候选每个计算步骤使用独立容器和只读根文件系统，镜像通过不可变 SHA-256 指定。Docker 关闭网络、丢弃 Linux capabilities，以 UID/GID 65534 启动并限制 CPU、内存、进程数、打开文件数和运行时间。输入与结果使用标准输入输出传递。超时、取消或无效输出会终止本步。

单次工单最多接收 12 MiB 授权文件。每个步骤的制品总量最多 3 MiB，状态与平台上下文写入有界检查点。一个工单最多执行 48 个业务步骤，含暂停和恢复。返回的文件应使用单段文件名，如 `差异.csv`。

## 自动用例与人工样例

`runAssertions` 在同一个固定镜像内运行 `tests/cases.json` 中的每个例子。每项事先记录 `name`、`required`、输入、文件、可选的跨轮预设回执及 JSON Pointer 断言。必需用例至少检查一个具体业务结果、请求参数或制品内容。失败报告给出字段路径、预期值和实际值。自动用例可使用封存的回执测试条件分支，报告会注明这类回执。用户样例通过真实工单协议生成独立记录。

生成器在封存前用即将写入的 Schema 检查每个固定输入与 `/output` 断言，包括继承的必需用例。断言涉及的顶层输出要在 `resultFields` 中声明。`equals` 检查整个预期值，数组的 `contains` 检查一个元素，字符串的 `contains` 检查非空子串。开放对象的动态字段在执行时按实际值逐条断言。固定测试、试跑和正式执行都按候选自己的 Schema 检查完整输入及每次 `finish.output`。遇到不匹配时，报告给出具体字段或数组下标、预期类型或范围，以及实际类型、数值或数量。修正声明或业务代码会生成具有新摘要的候选。

控制面可以通过 `regressionCases` 指定此前已通过且仍然适用的测试基线。再次封存时，既有必需用例保留原始输入、文件、预设回执与全部断言。在同一输入上可增加互补断言，新场景单独命名。每个快照最多保存 32 个用例。字段断言失败时，报告还会标出程序的实际决定、失败或提问原因、调用目标或已产生的制品。

运行宿主需要设置 `MG_ASSEMBLY_IMAGE=sha256:<64 位小写十六进制摘要>`。镜像内的 `/usr/local/bin/node` 应为 Node 22 或更高版本。控制面与节点使用相同的 SDK、编译器和离线镜像。调度器用 `MG_ASSEMBLY_DATASET_IDS` 传入有效知识库 ID 的 JSON 数组，省略时本次授权为空。

`compatibleEnvironment` 用于发布时检查候选的构建环境。支持 Skill 附件的 SDK 可以执行原纯正文 SDK 的已知快照，前提是镜像、编译器文件和容器入口仍与记录匹配。节点启动时另外验证封存的 SDK 全文和整包摘要。

正式启动由节点给固定的 `packages/assembled-agent/src/main.ts` 传入 `--package <绝对路径> --digest <摘要>`。试跑额外使用 `--trial`，正式自检额外使用 `--self-check`。也可通过服务环境的 `MG_ASSEMBLY_PACKAGE_PATH` 和 `MG_ASSEMBLY_PACKAGE_DIGEST` 传递固定身份。自检核对整个包和构建环境，在镜像内运行平台探针。

本地协议测试使用 `pnpm test tests/agents/assembled-runtime.spec.ts`。在具有固定镜像的节点设置 `MG_ASSEMBLY_TEST_DOCKER=1` 后，同一命令还会实际运行封存源码，验证正反例、容器隔离和取消。
