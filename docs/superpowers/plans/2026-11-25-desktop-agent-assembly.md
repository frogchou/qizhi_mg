# 栖知桌面端与中台智能体装配实施计划

依据[已确认的设计](../specs/2026-11-25-desktop-agent-assembly-design.md)，交付在真实工厂可使用的桌面装配入口、持久化装配服务、候选隔离试跑和同包发布。两个项目沿用 React/Tauri、NestJS、PostgreSQL、TypeScript 和现有任务协议。

## 实施顺序与验收

- [x] 在中台 `apps/control-plane/src/assembly/`、数据库迁移中实现草稿、带修订的操作、候选、试跑、源代码与测试记录。用独立 PostgreSQL 测试并发修订、幂等、停止及重启。
- [x] 在 `packages/assembled-agent/` 实现自然语言说明及专用代码生成、受信任入口、包摘要、自动用例和 Docker 试跑。先验证同名不同内容、错误边界断言、失败/取消及跨工单文件不可访问。让报价对账用例实际读两份文件和交付差异文件。
- [x] 在中台实现精选资源目录、冻结版本、调用管理和单版本退役。覆盖停用、被占用、历史保留及受工单约束的选择。旧托管包、软件包登记和原 Web 接口继续支持。
- [x] 在栖知 `apps/desktop/src/features/factory/` 和 Tauri 工厂路由实现装配主界面、按版本管理弹窗、资源选择、文件试跑和正式任务授权。通过桌面入口操作，验证失联恢复、隔离修订和保留未保存输入。
- [x] 联通候选任务、已审核能力、人工补充、正式审批和节点启动。以数据库和文件中的同一摘要串起测试与发布。运行两端回归，构建桌面程序，在 219 独立实例验收，再更新正式服务并记录实测结果。

## 跨端接口

装配接口基址为 `/v1/factory/assemblies`。列表和详情供断线重连，用户操作通过 POST，沿用桌面工厂代理既有方法。草稿 `{id,revision,description,config,messages,operations,candidates,runs}`。配置字段为 `agentId,displayName,version,capability,description,workflow,criteria,skills,mcpTools,datasetIds,capabilities`，各资源列表为已确认标识。草稿修订和候选摘要由服务端产生。管理资源接口基址 `/v1/factory/assembly-resources`，单版本删除使用 `POST /v1/factory/agents/:id/versions/:version/delete`。

试跑用普通任务资料、活动、停止、验收与下载接口。候选代码只交给固定测试执行器，普通自然语言任务通过现有审核目录调度。资源目录、草稿选项、试跑动作和页面的数据字段在两个项目的模块文档中逐项对应。
