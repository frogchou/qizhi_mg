/** Paths published for the two workspace views. Node paths are relative to the node workspace. */
export const workOrderDirectories = {
  node: {
    inputs: {path:'input/', purpose:'读取本节点绑定的附件、上游结果和工单说明。具体文件见本单清单。'},
    outputs: {path:'outputs/', purpose:'节点在结果协议中登记需要交付的文件。'},
  },
  nativeCodex: {
    workspace: {path:'/work', purpose:'本轮工作区，可在此处理材料、保存过程文件。'},
    inputs: {path:'/work/inputs/', purpose:'读取本轮绑定的材料。', access:'read-only'},
    final: {path:'/work/outputs/final/', purpose:'交给用户下载的最终文件，可使用子目录，格式由任务决定。', access:'read-write'},
  },
} as const;

const native = workOrderDirectories.nativeCodex;
export const nativeDirectoryGuide = [
  native.workspace.path+' 是本轮工作区。绑定材料位于 '+native.inputs.path+'（只读）。',
  '最终文件放入 '+native.final.path+' 或其子目录，完成后进入工单下载清单。过程文件放在交付目录外。文字成果可直接回复。',
].join('');
