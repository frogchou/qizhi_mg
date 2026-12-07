/** Material paths are relative to the directory supplied with the current request. */
export const workOrderDirectories = {
  node: {
    inputs: {path:'input/', purpose:'读取本节点绑定的附件、上游结果和工单说明。具体文件见本单清单。'},
    outputs: {path:'outputs/', purpose:'节点在结果协议中登记需要交付的文件。'},
  },
  nativeCodex: {
    workspace: {path:'.', purpose:'本轮材料目录，也是 Codex 的起始目录。'},
    pathBase: '输入和交付路径相对于节点在本轮说明中提供的材料目录。',
    inputs: {path:'inputs/', purpose:'读取本轮绑定的材料副本。'},
    final: {path:'outputs/final/', purpose:'交给用户下载的最终文件，可使用子目录，格式由任务决定。', access:'read-write'},
  },
} as const;

export const nativeDirectoryGuide = 'Codex 从本轮材料目录启动。工单清单中的相对路径以本轮材料目录为基准。绑定材料在 inputs/，供下载的文件放入 outputs/final/ 或其子目录。文字成果可直接回复。';

export function nativeDirectoryGuideFor(materials: string) {
  return '本轮工作目录为 '+JSON.stringify(materials)+'。旧版智能体包中的 /work 指此目录。绑定材料在 inputs/，供下载的最终文件写入 outputs/final/ 或其子目录。需要用户预览、核对或确认时，先将本轮待确认的完整文件写入 outputs/final/，再调用 ask_user 并结束本轮。中台将该目录下的文件归档到「交付成果」并关联本次提问。说明需核对的文件名和事项，不要提供 sandbox: 链接或本机绝对路径。过程文件、原始素材和私密配置留在交付目录外。未经用户确认，不得执行需要确认的后续操作。文字成果可直接回复。';
}
