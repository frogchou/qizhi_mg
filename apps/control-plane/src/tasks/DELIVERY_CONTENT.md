# 可阅读的任务成果

用户请求文件分析时，交付应包含每份文件的内容总结和用途说明。节点返回成功、质检通过或生成 JSON 记录不等于已经交付这些内容。

## 数据约定

新智能体包用 `AgentResult.delivery` 列出交给用户审阅的内容。装配生成器将同一契约写进 SDK，业务程序从 `finish.delivery` 提交。一次可以交多段正文、多个文件以及操作结果。每个文件引用必须匹配本节点 `artifacts` 中的实际归档，其他工件归入辅助记录。文字按声明保留完整正文和格式。操作可以只交执行摘要，按需附业务回执编号。平台继续独立核验外部操作的执行证据。[字段定义](../../../../packages/agent-protocol/README.md#user-facing-delivery-content)

读取既有工单时，中台继续识别 `output.answer`、`output.text`、`output.deliveryArtifactPaths` 和旧版审阅结论。

`GET /v1/tasks/:id` 的 `delivery` 字段为权威展示模型：

| 字段 | 含义 |
| --- | --- |
| revisionNumber | 当前人工修订号，初始为 0 |
| answers[].nodeKey | 产出正文的节点键 |
| answers[].title | 可阅读的成果标题 |
| answers[].body | 未截断的完整正文 |
| answers[].format | Markdown 或纯文本 |
| artifactIds | 直接交付文件和当前待确认文件在 `artifacts` 列表中的 ID |
| supportingArtifactIds | 过程和质检附件的 ID |

原生会话调用 `ask_user` 前，将需要用户查看的文件写到 `outputs/final/`。中台只将本轮该目录内的文件归档为待确认文件，排除过程文件和自动保存的底图。`needs_user_input` 的可选 `artifacts` 使用 `outputs/review-<轮次>/<文件名>` 和 SHA-256。归档记录与提问在同一事务提交。工单详情中待回答的 `interactions[].previewArtifactIds` 按提问所属节点和执行尝试匹配，与 `delivery.artifactIds` 共用归档。答复后不再将这批文件作为待确认文件展示，最终交付由完成结果独立声明。

字段存在时前端必须采用它，包括空数组，不能又回退到旧计划中的结果。前端先展示正文，随后展示交付文件；辅助记录默认折叠。Markdown 不执行 HTML 或脚本，链接受安全协议限制。

## 筛选与历史兼容

`delivery-content.ts` 负责统一投影。工单详情和交付中心使用同一规则，自动验收也使用同一正文提取与节点选择逻辑，人工退回时保存相同的完整正文。

1. 只选当前计划中已成功完成的结果；新修订尚未得到计划时返回空成果，上一版仍留在历史记录。
2. 已被下游制作节点消费的检索笔记等不充当最终正文；并行的独立成果分别保留。
3. 制作成果优先，质检结论作为辅助。历史上只有审阅节点的任务，从完整 `findings[].message` 恢复分析正文，不以“审阅已完成”概述替代。
4. 根据当前结果的文件路径和 SHA-256 匹配归档；旧计划、失败尝试及不匹配的旧文件不会混入本次成果。
5. 仅质量能力产生的已知 `acceptance-criteria.json` 和 `quality-assessment.json` 默认属于辅助记录，不会把所有 JSON 视为过程文件。用户要求的 JSON 数据成果照常可下载。
6. 原始节点结果、验收记录和文件归档保持不变；本次无需数据库迁移。

## 验证

`tests/control-plane/delivery-content.spec.ts` 覆盖旧版两份同名 README 分析、长正文、制作和质检区分、合法 JSON 交付、旧计划/修订/尝试排除与并行叶子结果。`delivery-acceptance.spec.ts` 验证验收读取实际完整正文。`factory.e2e-spec.ts` 覆盖交付中心兼容与权限。独立测试数据库不得使用运行数据库。

新能力见 [文件内容分析智能体](../../../../agents/document-analysis/README.md)。旧工单无需重新执行，只要打开更新后的客户端，即可从既有完整结果中阅读分析内容；原有人工验收状态不变。
