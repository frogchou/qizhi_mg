import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ExecutionPanel, TaskComposer } from './App';
import { Decisions, Directories, Manage, OrderFileList, OrderRow, type TransactionDetail } from './Transactions';

const owner = {id:'original', name:'李工'};
const requester = {id:'other', name:'王工'};
const task = {
  id:'order', goal:'升级模块', state:'accepted', requester, mine:false, shared:false, revision:2,
  createdAt:'2026-12-14T00:00:00Z',
};
const tx: TransactionDetail = {
  id:'project', name:'研发', description:'版本迭代', scope:'members', status:'active',
  version:3, owner, creator:owner, members:[requester], canManage:true, archivePending:0,
  directories:[], memory:[], decisions:[], tasks:[task], nextTasks:null, nextMemory:null,
};
const people = [owner,requester];
const api = async () => { throw new Error('Unexpected network request'); };
const save = async () => true;
const onOpen = () => undefined;
const onDownload = async () => undefined;

describe('事务控制台', () => {
  it('每个参与人都能查看工单文件，仅发起人能打开详情，不需要手动分享', () => {
    for (const mine of [false, true]) {
      for (const status of ['active', 'completed'] as const) {
        const html = renderToStaticMarkup(<OrderRow tx={{...tx, status}} task={{...task, mine}} api={api}
          save={save} onOpen={onOpen} onDownload={onDownload}/>);
        expect(html).toContain('升级模块');
        expect(html).toContain('王工');
        expect(html).toContain('已验收');
        expect(html).toContain('工单文件');
        expect(html.includes('我的工单详情')).toBe(mine);
        expect(html).not.toMatch(/分享附件|分享验收成果|确认分享/);
      }
    }
  });
  it('所有参与人都能下载附件和产物，并可将任意工单的原始附件归类', () => {
    const files = {
      inputs: [{id:'in',displayName:'功能清单.docx',sizeBytes:200,mediaType:'text/plain',canClassify:true}],
      artifacts: [{id:'out',fileName:'结果.pdf',sizeBytes:800,mediaType:'application/pdf'}],
    };
    const render = (mine: boolean, completed = false, canClassify = true) => renderToStaticMarkup(
      <OrderFileList task={{...task,mine}} tx={{...tx,canManage:false,status:completed ? 'completed' : 'active',
        directories:[{path:'文档',purpose:'项目资料'}]}} save={save} onDownload={onDownload}
        files={{...files,inputs:[{...files.inputs[0],canClassify}]}}/>);
    for (const html of [render(false), render(true), render(true,true)]) {
      expect(html).toContain('功能清单.docx');
      expect(html).toContain('结果.pdf');
      expect(html.match(/>下载</g)).toHaveLength(2);
      expect(html).not.toContain('确认分享');
    }
    expect(render(true)).toContain('归入目录');
    expect(render(false)).toContain('归入目录');
    expect(render(false,true)).not.toContain('归入目录');
    expect(render(false,false,false)).not.toContain('归入目录');
    expect(render(true,true)).not.toContain('归入目录');
    expect(render(true,false,false)).not.toContain('归入目录');
  });
  it('资料目录对所有参与人可编辑，系统路径与已完成事务保持只读', () => {
    const render = (canManage: boolean, completed = false) => renderToStaticMarkup(
      <Directories tx={{...tx,canManage,status:completed ? 'completed' : 'active', directories:[
        {path:'memory',purpose:'系统目录'}, {path:'设计',purpose:'设计稿'},
      ]}} save={save}/>);
    for (const html of [render(false),render(true)]) {
      expect(html).toContain('设计稿');
      expect(html).not.toContain('系统目录');
      expect(html).toContain('添加目录');
      expect(html).toContain('编辑用途');
    }
    expect(render(false,true)).not.toMatch(/添加目录|编辑用途/);
  });
  it('成员可见负责人和参与人，只有负责人能修改参与范围与正式记忆', () => {
    const render = (project: TransactionDetail) => renderToStaticMarkup(<>
      <Manage tx={project} people={people} save={save}/>
      <Decisions tx={project} save={save}/>
    </>);
    const memberView = render({...tx,canManage:false});
    expect(memberView).toContain('李工');
    expect(memberView).toContain('王工');
    expect(memberView).not.toMatch(/移交负责人|保存参与范围|完成事务|新增正式记忆/);
    expect(render(tx)).toMatch(/完成事务.*保存参与范围.*移交负责人.*新增正式记忆/);
    expect(render({...tx, status:'completed'})).toContain('恢复事务');
    expect(render({...tx, scope:'personal', members:[]})).not.toContain('移交负责人');
  });
  it('事务工单的需求和附件控件与独立工单草稿互相隔离', () => {
    const props = {api, options:[], onCreated:async () => {}};
    const order = renderToStaticMarkup(<TaskComposer {...props} transactionId={tx.id} version={tx.version}/>);
    const standalone = renderToStaticMarkup(<TaskComposer {...props}/>);
    expect(order).toMatch(/id="order-goal".*id="order-files".*提交工单/);
    expect(standalone).toMatch(/id="goal".*id="task-input-files".*提交需求/);
    expect(order).toContain('自动共享');
    expect(standalone).not.toContain('自动共享');
  });
  it('任务详情只将普通事务工单的文件标为事务共享', () => {
    const render = (overrides: Partial<Parameters<typeof ExecutionPanel>[0]['detail']>) =>
      renderToStaticMarkup(<ExecutionPanel onApprove={onOpen} detail={{
        task:{id:'order',goal:'测试',state:'running',createdAt:task.createdAt,updatedAt:task.createdAt,transaction_id:'tx'},
        attempts:[],events:[],activities:[],workflow:[],nodes:[],inputs:[{id:'file',displayName:'需求清单'}], ...overrides,
      }}/>);
    expect(render({})).toContain('事务共享 · ');
    expect(render({})).not.toContain('任务私有');
    expect(render({intakeChatType:'group'})).not.toContain('事务共享 · ');
    expect(render({isAssemblyTrial:true})).not.toContain('事务共享 · ');
  });
});
