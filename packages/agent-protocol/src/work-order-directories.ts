/** Material paths are relative to the directory supplied with the current request. */
export const workOrderDirectories = {
  node: {
    inputs: {path:'input/', purpose:'读取本节点绑定的附件、上游结果和工单说明。具体文件见本单清单。'},
    outputs: {path:'outputs/', purpose:'节点在结果协议中登记需要交付的文件。'},
  },
  nativeCodex: {
    workspace: {path:'~', purpose:'节点执行账号的主目录，也是 Codex 的起始目录。'},
    pathBase: '输入和交付路径相对于节点在本轮说明中提供的材料目录。',
    inputs: {path:'inputs/', purpose:'读取本轮绑定的材料副本。'},
    final: {path:'outputs/final/', purpose:'交给用户下载的最终文件，可使用子目录，格式由任务决定。', access:'read-write'},
  },
} as const;

export const nativeDirectoryGuide = 'Codex 从节点执行账号的主目录启动。工单清单中的相对路径以本轮材料目录为基准。绑定材料在 inputs/，供下载的文件放入 outputs/final/ 或其子目录。文字成果可直接回复。';

export function nativeDirectoryGuideFor(materials: string) {
  return nativeDirectoryGuide+'\n本轮材料目录的绝对路径为 '+JSON.stringify(materials)+'。旧版智能体包中的 /work 指此材料目录。';
}
