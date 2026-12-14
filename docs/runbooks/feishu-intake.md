# 飞书需求接入大厅

一个企业自建应用对应一套大厅配置。部署同仓的控制平面和 `apps/intake-gateway`，分别运行。群通过飞书会话 ID 绑定事务。栖知工作台和工单详情继续使用原有登录入口。

## 群内共享范围

同一飞书应用、租户和群会话对应一个群事务。群里已绑定有效栖知账号的不同成员可以分别发起工单。群事务由 `owner_kind = 'channel_group'` 和飞书群映射识别，普通事务的 `scope` 不参与群权限判断。升级事务机制后，保留原群映射和记忆，不要把群迁移为组织公开事务。

新成员在群里发起的工单可以复用此前已经共享且未撤回的群资料和已成功交付的成果。邀请新人前请核对历史共享内容。私聊、个人附件、工单执行明细和验收权限仍受原发起人身份限制。退出群聊不会撤销个人名下的工单记录，也无法收回已下载的文件。

## 飞书应用

1. 给企业自建应用启用机器人。开启单聊事件 `im:message.p2p_msg:readonly`、全群事件 `im:message.group_msg`、以机器人发送消息 `im:message:send_as_bot`、更新消息 `im:message:update` 及消息资源 `im:resource`。候选提交前重新读取原消息、断线补收和发送回执核对还需要 `im:message:readonly` 或同等权限。群信息使用 `im:chat:read` 或同等读取权限。仅获批群 @ 权限时，请设置 `MG_FEISHU_GROUP_MESSAGES=mention_only`；群内普通讨论和无 @ 补料需要全群事件权限。[获取会话历史消息](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/list)
2. 在事件与回调中把订阅方式分别配置为长连接。订阅 `im.message.receive_v1`、`im.message.recalled_v1`、`im.chat.member.bot.added_v1`、`im.chat.member.bot.deleted_v1` 和 `im.chat.updated_v1`，回调选择 `card.action.trigger`。发布应用版本，确认试点成员在可用范围内，将机器人加入试点群。[群名变更事件](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/chat/events/updated)
3. 如果要读取飞书云文档，为应用授予文档正文及协作者列表的读取权限。知识空间链接还需要读取节点信息。使用的文档须向应用和本次接收方开放。无法证实该群或单聊用户可读时保留链接，可在群中上传导出文件。[飞书事件长连接](https://open.feishu.cn/document/ukTMukTMukTM/uYDNxYjL2QTM24iN0EjN/event-subscription-configure-) · [消息权限](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/guide/faq) · [卡片交互](https://open.feishu.cn/document/feishu-cards/configuring-card-interactions)

## 服务配置

按照[单机部署](../../README.md#单机部署)安装依赖和服务定义。用 `sudo useradd --system --no-create-home --shell /usr/sbin/nologin middleground-intake` 创建专用服务账号。将配置写入 `/etc/qizhi-factory/intake-gateway.env`，由 root 设置文件权限 `0600`，systemd 会将配置提供给进程。使用[环境模板](../../infra/env/intake-gateway.env.example)和[systemd 服务](../../infra/systemd/mg-intake-gateway.service)，按现场调整工作目录和 Node 路径。服务账号需要读仓库和依赖，以及连接飞书、专用数据库及内网中台的网络权限。

- 控制平面设置 `MG_FEISHU_APP_ID`、`MG_FEISHU_TENANT_KEY` 和 `MG_INTAKE_SERVICE_TOKEN_SHA256`。继续使用原控制平面连接执行数据库迁移。
- 大厅设置同一应用、租户以及 `MG_FEISHU_APP_SECRET`。两端配置一对随机服务凭证与摘要，原文只放在大厅的 `MG_INTAKE_SERVICE_TOKEN`。远端中台地址使用受保护的 HTTPS。用户 token 只参与栖知登录。
- 为大厅分配专用数据库和角色，连接写入 `MG_INTAKE_DATABASE_URL`。用数据库管理角色在该数据库建立 `intake_gateway` schema，所有者设为大厅角色。该角色需要在自己的 schema 建表、维护队列和候选。它无需连接中台业务库。先启动中台，再独立启动大厅，前台启动命令为 `pnpm --filter @qizhi/intake-gateway start`。
- 用户打开栖知控制台的「绑定飞书」，生成配对码，在飞书私聊机器人发送，再返回栖知核对身份并确认。配对码通过私聊传递。普通成员可直接向群内明确的待补项提供资料。

飞书单聊和群聊默认使用发起人绑定账号可访问的知识库。直接发送“查询知识库，介绍湾里庙”即可。要缩小范围，在需求末行填写“知识库 ID：库 ID”，多个 ID 用逗号分隔；填写“知识库 ID：无”可关闭本单检索。

群工单进入待验收时，原群所有成员都可以在飞书阅读本版成果，包括使用发起人知识库生成的正文和交付附件。长正文附完整文本文件。原始知识库、私聊补料和执行记录仍按各自的权限访问。

只有原发起人可以点击“验收并交付到本群”或“要求修改”。通过后，原卡显示“工单已验收”，已送达的正文和附件沿用各自的消息回执。要求修改后，旧卡退出验收，下一版就绪时会收到新卡。单聊按同样方式交付到原会话。

飞书与桌面共用已审核的智能体目录、调度器和节点管理器。节点用 `MG_NODE_WORKER_USER` 的登录环境启动普通包与封装包，如「定格动画制作」。升级时先更新节点管理器，再更新控制平面，核对两端的 `MG_WORKSPACE_ROOT` 和 `MG_INSTANCE_RUNTIME_ROOT`。如控制面自定义了知识库连接文件，节点管理器也需配置同一路径的 `MG_KNOWLEDGE_FILE`。升级前检查这个普通账号可使用原生运行时登录。原有工单及群快照可继续从原路径读取。发起人、知识库和群交付仍由中台按单授权。[节点配置与运行说明](../../apps/node-manager/README.md)

## 试点验收

使用两个测试账号和一个试点群。甲先绑定，乙起初没有栖知 token。甲在群里 @ 机器人提交需求，乙 @ 开单应获得“本次未创建工单”的提示。乙回复待补问题发送资料，查看原工单的资料来源。请乙先在群里阅读待验收卡正文并打开交付附件，再分别由乙和甲点击同一版验收卡。只有甲的决定应生效。验收后核对原消息已更新、按钮已移除，聊天中每份正文和文件均只出现一次。让乙完成绑定后重新开单，在下一张单选择结论候选并引用上次定稿。在两人的栖知工作台检查只出现各自的工单。

断开并恢复长连接，确认已接收的消息继续处理，重发相同消息只创建一张单。断线期间回复旧待补卡的话题并发送一份附件，核对恢复后是否入单。普通群历史不会完整列出所有话题回复，大厅会单独补查已知根消息和待补卡，对无法遍历的时间范围保留缺口。退回成果后点击旧版按钮，确认新版本保有原状态。用另一个群验证转发卡片不能代验收。逐项比对飞书实际显示的文件、修订版本和中台的投递回执。[飞书历史消息接口](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/list)

## 停用与回滚

停用 `mg-intake-gateway` 可停止新接单并保留收件、候选和投递状态。发起人仍可登录栖知处理已经创建的工单。恢复同一套应用、租户、数据库和凭证后再启动大厅。

本次共用执行器改造的回退源码为 `f5a550ec934fb1d2d866c9839f101dd57947386c`。上线前记录控制平面与节点管理器各自实际运行的发布目录。回滚时先停大厅接收新单，等待新版已绑定封装智能体的飞书工单完成，再依次恢复旧控制平面、旧节点管理器及原发布指针，核对服务后恢复大厅。数据库、工单卷与 token 可继续在原位使用。

首次引入飞书前的既有提交为 `98b81bc875a948705fd3f9402da58ceb69418504`。本地标签 `local/pre-feishu-intake-20261211` 指向 `074df9123a98bdbcfcdfdf43ef9b84f296a94aa8`，保留了当时未提交的个人 token 和事务归属代码。可用 `git show local/pre-feishu-intake-20261211` 核对，在新工作树检出该标签即可取回完整基线源码。源码回退与历史业务数据恢复是两项操作。上线前对中台库、大厅库和工单文件做一致性备份。已有真实飞书工单时，先停止大厅并保留新版的归属校验，完整回退在独立恢复副本上验证后再切换。
