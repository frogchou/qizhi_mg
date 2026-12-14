# 栖知工单 API 接入指南

第三方系统提交一次需求，保存返回的 `orderId`，按工单号查询状态。中台异步执行，网关在后台处理确认和验收。即使客户端断开连接，工单也会继续运行。

## 1. 获取说明与准备 Token

向栖知管理员获取网关地址和现有中台 Token。下文使用 Bash、curl 和 jq。将 `BASE` 换成网关地址，请勿在命令历史、源码、URL 和日志中填写真实 Token。生产接入请使用 HTTPS。

```bash
BASE='https://gateway.example.com'
curl -fsS "$BASE/api/v1/info"
curl -fsS -H 'Accept: text/markdown' "$BASE/info"
read -rs -p '栖知 Token ' TOKEN
echo
```

`GET /api/v1/info` 与 `GET /info` 免认证，默认返回 JSON，包含接口清单、状态、示例和本文全文。请求头 `Accept: text/markdown` 可直接获取本文。以下所有业务请求均须携带 `Authorization: Bearer <中台 Token>`，包括文件下载。无需注册应用或申请 API Key。

工单归创建它的 Token 所有，知识库访问范围与该账号一致。仅可通过网关查询该 Token 从网关创建的工单。使用同一 Token 的多个业务程序会共享这个账号的权限。

| 方法 | 路径 | 成功响应 |
| --- | --- | --- |
| POST | `/api/v1/orders` | 202，已受理，返回工单号和当前状态 |
| GET | `/api/v1/orders/{orderId}` | 200，返回状态 |
| GET | `/api/v1/orders/{orderId}/result` | 200，返回本次验收的正文及文件清单 |
| GET | `/api/v1/orders/{orderId}/files/{fileId}` | 200，返回文件二进制内容 |
| POST | `/api/v1/orders/{orderId}/stop` | 200，已停止 |

## 2. 提交工单

请求使用 UTF-8。`requirement` 必填，去掉首尾空白后不得为空，原文最多 32000 个 UTF-16 代码单元。请一次写清目标、范围、交付格式和已知约束。直接提交 JSON 时只传这个字段。

```bash
KEY="erp-$(date +%s)-$$"
RECEIPT=$(curl -fsS "$BASE/api/v1/orders" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Idempotency-Key: $KEY" \
  -H 'Content-Type: application/json' \
  --data '{"requirement":"查阅公司制度知识库，整理员工请假流程，注明出处并交付 Word 文件。"}')
ORDER_ID=$(printf '%s' "$RECEIPT" | jq -er '.orderId')
printf '%s\n' "$ORDER_ID"
```

返回示例

```json
{
  "orderId": "a4fd48cf-f967-48bb-a60f-c5cf8a8d6258",
  "status": "running",
  "createdAt": "2026-12-14T02:00:00.000Z",
  "updatedAt": "2026-12-14T02:00:00.500Z"
}
```

推荐每个业务请求使用一个持久保存的 `Idempotency-Key`，长度 1 到 160，可用英文字母、数字、点、下划线和短横线。相同 Token、相同键和相同内容重试会返回原工单的当前状态。内容变化会返回 409。附件按顺序、文件名、媒体类型和内容摘要比较。省略键时每次提交都会创建新单。示例中的 KEY 只生成一次，网络中断后请复用原值。

### 附带文件的另一个示例

使用 `multipart/form-data`，每份文件重复一个 `file` 字段，文本字段 `requirement` 只提交一次。由客户端生成带 boundary 的 Content-Type。以下请求会另建一张工单。

```bash
curl -fsS "$BASE/api/v1/orders" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Idempotency-Key: $KEY-files" \
  --form-string 'requirement=对比两个版本的制度，列出差异并生成报告。' \
  -F 'file=@old.pdf' -F 'file=@new.pdf'
```

中台默认单文件最大 100 MiB，最多 25 份，合计最大 500 MiB，实际限制以部署配置为准。文件不能为空。文件已随工单保存，重试时仍需提交相同文件。

## 3. 查询状态

```bash
curl -fsS "$BASE/api/v1/orders/$ORDER_ID" -H "Authorization: Bearer $TOKEN"
```

建议每 3 到 5 秒查询一次。读取 `status` 决定下一步，时间为 ISO 8601 格式，`Z` 表示 UTC。

| 状态 | 客户端动作 |
| --- | --- |
| `queued` | 已收单，等待调度，继续查询 |
| `running` | 规划、执行、自动应答或验收中，继续查询 |
| `succeeded` | 已接收交付，获取结果后停止轮询 |
| `failed` | 停止轮询，读取 `error.code` 和 `error.message` |
| `cancelled` | 已停止，结束轮询 |

网关按固定规则确认普通方案，把未指定的偏好交给中台结合已有资料处理。中台质量检查照常执行。凡进入最终待验收的网关工单均自动接收，即使核验中有保留意见。`succeeded` 表示流程完成，不保证内容准确、资料完整或一定包含文件。执行失败会如实返回。客户端无需调用确认或验收接口。

下面的示例使用前面取得的 `ORDER_ID`，每 4 秒查询一次，最多查询 150 次。达到次数上限时保留工单号，之后仍可继续查询。

```bash
for i in {1..150}; do
  STATE=$(curl -fsS "$BASE/api/v1/orders/$ORDER_ID" \
    -H "Authorization: Bearer $TOKEN") || break
  case "$(printf '%s' "$STATE" | jq -r '.status')" in
    queued|running) sleep 4 ;;
    succeeded) echo '可以获取结果'; break ;;
    failed|cancelled) printf '%s\n' "$STATE"; break ;;
    *) echo '请检查状态响应'; break ;;
  esac
done
```

## 4. 获取结果与下载文件

```bash
RESULT=$(curl -fsS "$BASE/api/v1/orders/$ORDER_ID/result" \
  -H "Authorization: Bearer $TOKEN")
printf '%s' "$RESULT" | jq -r '.result.text'
FILE_PATH=$(printf '%s' "$RESULT" | jq -r '.result.files[0].downloadUrl // empty')
if [ -n "$FILE_PATH" ]; then
  curl -fsS "$BASE$FILE_PATH" -H "Authorization: Bearer $TOKEN" -o delivery.bin
fi
```

```json
{
  "orderId": "a4fd48cf-f967-48bb-a60f-c5cf8a8d6258",
  "status": "succeeded",
  "result": {
    "text": "请假流程见附件。",
    "format": "markdown",
    "answers": [{"title":"流程说明","format":"markdown","body":"请假流程见附件。"}],
    "files": [{
      "fileId": "0ca19634-9840-4540-a9ff-823d0ff9bd09",
      "name": "请假制度.docx",
      "sizeBytes": 32768,
      "downloadUrl": "/api/v1/orders/a4fd48cf-f967-48bb-a60f-c5cf8a8d6258/files/0ca19634-9840-4540-a9ff-823d0ff9bd09"
    }]
  }
}
```

`text` 是各段正文的合并内容。需要逐段展示时使用 `answers`，依据各段 `format` 区分 `text` 或 `markdown`，渲染 Markdown 时禁用原始 HTML。正文可以为空，`files` 可以是空数组。遍历文件并将相对路径拼到同一网关地址后下载。用安全的本地文件名保存，避免同名覆盖。

## 5. 停止工单

```bash
curl -fsS -X POST "$BASE/api/v1/orders/$ORDER_ID/stop" \
  -H "Authorization: Bearer $TOKEN"
```

请求无需正文。已经停止的工单可重复调用。已经验收或已失败的工单不能再停止。停止不会撤销已经发生的外部操作。

## 6. 异常与重试

业务失败时，查询状态仍为 HTTP 200，响应中会有 `"status":"failed"` 和 `error` 对象。

| error.code | 建议处理 |
| --- | --- |
| `PLANNING_FAILED` | 需求无法形成可执行计划，请检查需求和可用能力 |
| `EXECUTION_FAILED` | 执行异常，保留工单号供管理员核查 |
| `MISSING_INPUT` | 必填信息无法自动提供，补充资料后用新键重新下单 |
| `AUTHORIZATION_REQUIRED` | 操作需要额外授权，请改用有人值守的入口 |
| `INTERACTION_LIMIT` | 自动回答已达上限，完善需求后用新键重新下单 |

HTTP 请求失败时，先判断 HTTP 状态码，错误描述见 `message`。

| HTTP 状态 | 建议处理 |
| --- | --- |
| 400、413、415 | 检查字段、文件大小和请求类型 |
| 401 | 检查 Token 是否缺失、无效、已停用或过期 |
| 404 | 检查接口路径、工单归属或文件是否属于交付清单 |
| 409 | 相同键用于不同内容、成果尚不可取或工单状态不允许停止。先查询状态 |
| 502、网络超时 | 间隔递增重试。建单必须复用原键和原内容，避免重复执行 |

调用方可按自身业务设置轮询截止时间。停止轮询不会停止工单。如需取消，请调用停止接口。
