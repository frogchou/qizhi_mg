# 长文撰写智能体

此包提供 document.longform.write 1.0.0。它将主题、读者、篇幅和写作目的编入大纲，再逐章决定已有材料是否足够。适用于产品介绍、白皮书、实施方案和其他需要证据的长文。包内 editorial 技能随版本发布，所有写作步骤均通过本机 Codex 只读综合模式执行。

## 委托与授权资料

唯一必填字段是 brief。可选的 referenceMaterials 是明确绑定给当前节点的相对路径数组，支持任务私有文本、上游证据 Markdown 和文本工件。智能体通过节点授权元数据核对原始字节摘要，支持 UTF-8 文本类文件。全部绑定资料合计上限为 192 KiB，最多 30 份。Office 文件或 PDF 可先通过文件分析能力生成可绑定的文字报告。

示例委托如下。

~~~json
{
  "brief": "为上线评审人员撰写产品介绍。说明适用人群、处理流程、部署边界和已验证的效果，每项数据都附出处。",
  "referenceMaterials": ["input/task-inputs/product-notes.md"]
}
~~~

中台可以授权 knowledge.datasets.list 和 knowledge.retrieve。智能体按本章缺口选择查询时间与问题，使用前一轮结果中的术语、日期和文件名补查。资料集 ID 只能来自本轮工单已返回的目录，并且目标能力的输入 Schema 须接受 datasetIds。未获得目录或可选范围时，检索请求只携带 query。单个文稿最多发起六次委托读取，实际可用次数以当前工单剩余额度为准。

## 恢复与交付

每章写完或需要调用能力时，智能体保存含大纲、已完成章节、检索经过、可用引文和当前请求的节点内检查点。中台通过 needs_capability 接收请求，批准的能力结果经 capabilityResume 返回。写作程序验证检查点摘要、输入身份和请求键，随后从当前章继续。一次执行中断后，重试可以复用在相同输入与授权范围内已完整保存的章节。模型心跳、写作阶段和章节完成事件可在工单中查看。

最终输出提供完整 Markdown 正文 answer、章节数 chapterCount、实际引用的 sources、仍需补充的 gaps 和 coverage。coverage 可为 complete、partial 或 insufficient。未取得可用事实时，仍交付与委托章节对应的资料缺口。来源编号连接正文、原文摘录和私有资料标识。资料相互冲突时，文章说明各方口径、版本或日期以及尚需确认的事项。

唯一交付工件为本次执行目录下的 article.md。其 UTF-8 内容与 answer 逐字一致。deliveryArtifactPaths 和协议 artifacts 提供实际节点相对路径，artifacts 同时记录 SHA-256。下游绑定该唯一工件时可省略 artifactPath。写作程序不执行对外发布。

## 运行与验收

将此目录作为独立包交由中台静态发现，审核该版本后执行自检。自检验证声明、Schema、包内技能和本机 Codex CLI 版本。运行时需有可用的本机 Codex 会话以及可写的节点工作目录。私有知识库连接由检索能力管理，长文撰写包无需获取其凭证。

可以在项目根目录执行以下校验。

~~~sh
corepack pnpm exec tsx agents/longform-writer-v1/src/self-check.ts
corepack pnpm exec vitest run tests/agents/longform-writer.spec.ts
~~~

人工验收时，打开 article.md，对照 answer，抽查正文数字、日期和出处是否与对应原文一致。确认章节围绕委托展开，建议和推论有恰当说明，未解决的缺口具体到所需材料。对于需要多轮检索的案例，可检查后一次查证是否采用前一次结果的线索，恢复后已写章节是否保留。资料越权、绑定摘要不符、检查点不匹配或 Codex 无法生成有效结构会产生执行错误。缺少可核验的证据则体现在正文、gaps 与 coverage 中。
