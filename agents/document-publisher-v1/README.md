# 文档模拟发布 1.0.0

`document-publisher@1.0.0` 提供 Native 能力 `document.publish.simulate`。它把已交付的文章排版为可离线打开的 HTML，并签发可核对的本地回执。预览、回执和节点结果均标记为 **SIMULATED**。模拟目的地仅是名称。包运行所需的通信只有公共运行时与控制平面的租约回调。

## 给发布节点绑定文章

下面的节点接收 `writer` 的唯一文章工件。对于产生多个工件的上游，请在绑定中填入中台记录的准确 `artifactPath`。

```json
{
  "type": "agent_call",
  "id": "preview",
  "capability": "document.publish.simulate",
  "dependsOn": ["writer"],
  "workspace": { "mode": "isolated" },
  "input": { "articleFiles": [], "destination": "内部简报" },
  "inputBindings": [
    { "target": "articleFiles", "fromNode": "writer", "source": "artifact", "format": "artifact_paths" }
  ]
}
```

若文章来自工单上传文件，使用 `taskInputBindings`，绑定目标同为 `articleFiles`，格式为 `task_input_paths`。调度器将副本和授权摘要写入本节点的执行信封。智能体逐份核对文件的路径、摘要及上传文件的大小。只有经过授权的 `input/` 普通文件才能作为正文。符号链接、硬链接、路径回退、缺少材料或摘要不符都会使模拟失败。

支持 UTF-8 Markdown 和纯文本，每次最多 30 份，源文件合计不超过 256 KiB。多份材料按输入次序合并，同一路径重复绑定仅展示一次。默认标题取第一份文章的首个一级标题，没有一级标题时使用“文章”。可传单行 `title`。默认模拟目的地为 `local-preview`。

## 交付与复核

| 交付 | 内容 |
| --- | --- |
| `simulated-publication-preview.html` | 离线排版的文章。支持标题、段落、列表、引用、强调和代码块。用户 HTML 作为文字显示，链接和图片显示为文字，页面使用内置样式。 |
| `simulated-publication-receipt.json` | `mode: "SIMULATED"`、`published: false`、工单 ID、目的地、标题、各份原文摘要、组合文档摘要、预览 SHA-256 和回执号。 |
| `output` | `answer` 提供模拟回执号及全文，`summary` 说明本次模拟的材料数，`deliveryArtifactPaths` 指向上述文件。协议 `artifacts` 声明两份文件及其 SHA-256。 |

同一工单、目的地、标题和按序相同的源文件字节产生相同的回执号及文件内容。两份文件位于节点内以回执号命名的目录，完整相对路径见 `output.deliveryArtifactPaths`。下游也可以用表中的唯一文件名绑定工件。新租约、尝试编号和材料化路径不会改变回执。每份输出先写至临时文件，写完后原子替换，两份均写妥才提交结果。不同输入的执行即使重叠，也各自保留完整的文件对。前次已经接受的交付由中台按版本归档。

审核此独立版本前，先部署支持 `artifactInputs` 的调度器及协议。审批自检只检查本地 SHA-256 和 UTF-8 支持。人工验收时，打开 HTML 检查正文、标题和模拟标识，核对 JSON 内的 `previewSha256` 与实际 HTML。用相同输入重试，再修改正文或模拟目的地，分别核对回执号。包级测试可运行 `pnpm exec vitest run tests/agents/document-publisher-v1.spec.ts`。
