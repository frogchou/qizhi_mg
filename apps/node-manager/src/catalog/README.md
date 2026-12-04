# 节点管理能力目录

节点管理服务不接受调用方提供的任意启动命令。中台只有在智能体通过审批和自检后，才会调用内部 `POST /internal/v1/catalog/ready-versions` 同步一条就绪记录：智能体 ID、版本、包路径与审核过的 `entryCommand`。

实例启动由 `SystemdSupervisor` 以确定性的 `mg-agent-<instance-id>` transient unit 提交。systemd 执行账号登录引导程序后返回启动回执。控制面以 Agent Protocol 首次心跳和后续心跳监测业务进程。节点管理服务把启动接受、启动失败及停止请求写入 journald 的结构化 JSON，便于和控制面按 `instanceId` 对照排查。

`PackageCatalogService` 将目录持久化在 `/home/middleground/data/node-manager/ready-catalog.json`，服务重启时恢复。启动实例时 `ControlService` 只能按 `agentId + version` 查找这份目录；未知、未就绪或未同步的版本会被拒绝。相对命令路径在同步时按智能体包路径解析，避免任务工作目录改变后执行到错误程序。

节点按部署账号的登录环境启动。systemd `EnvironmentFile=` 单独载入业务协议参数，节点进程在任务目录中读写信封和结果。账号与目录配置见[节点管理器说明](../../README.md)。
