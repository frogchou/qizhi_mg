# 智能体包测试与工单验收记录

| 记录 | 含义 |
|---|---|
| `assembly_drafts.config` | 用途、工作步骤、资源和当前用户期望。编辑草稿时用修订号避免覆盖并发改动。 |
| `assembly_candidates.config` | 生成该版本时的配置快照。候选编号和 `package_digest` 标识实际运行的包。 |
| `assembly_runs.assertions` | 固定用例名称、结果和原因。新结果用 `category` 区分平台契约和用户期望，用 `expectations` 关联所测试的期望。 |
| `task_acceptance_rounds.criteria` | 从本次工单需求提取的原文及优先级。试跑使用提交该样例时填写的需求。 |
| `task_acceptance_rounds.assessment` | 本次交付、证据及逐项判定。`met` 表示已满足，`missing` 表示有缺项，`uncertain` 表示有待核实。 |
| `assembly_runs.accepted`、`assembly_releases` | 用户认可的测试及对应发布版本、候选和包摘要。 |

旧版本的阶段、依据和固定用例原样保存在历史记录中。新工单按自己的需求验收，智能体在工作期间自行选择检查方式。工单成果与记忆沿用工单所属事务的归档规则。
