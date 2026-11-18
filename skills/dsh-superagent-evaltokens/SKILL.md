---
name: dsh-superagent-evaltokens
description: Use EvalTokens HTTP APIs to discover saved evaluation, performance and fault tasks, start authorized runs, poll status and inspect results.
---

# EvalTokens API

用户通过 EvalTokens 查询评测任务、启动精度/性能/故障测试或读取执行结果时使用。本技能面向服务 HTTP API，不是被测模型的 OpenAI API。主 Session 把实际操作交给工单 worker，worker 使用 bash 中的 HTTP 客户端，不假设存在 evaltokens_* 工具。

## 地址与认证

从用户或环境配置确定 EVALTOKENS_BASE_URL（服务根地址，无末尾斜杠）和 EVALTOKENS_API_TOKEN。不猜端口、目标环境或默认任务；工作台 iframe 地址未必是 API 根地址，代理部署需保留路径前缀。缺少地址/token 时说明缺失项，不启动服务或修改设置来绕过认证。

开放前缀为 /api/open/v1。每次带 Authorization: Bearer <token>，也支持 X-API-Token。凭据来自 EvalTokens 设置，不是 GitCode token、登录密码或被测模型 api_key。不为找凭据而读取可能包含完整密钥的设置响应。关闭 shell tracing；不将真实凭据写入 skill、提交或工单回复。

## 操作流程

1. GET /api/open/v1/tasks 返回 {"tasks":[...]}，没有 data 包装。检查 task_id、name、category、config、input 字段说明，选择符合请求的确切 task_id；同名多条不猜选。只查询时不启动任务。
2. 确认目标、模型地址、负载及副作用后，POST /api/open/v1/tasks/<task_id>/run。空对象 {} 使用保存配置；非 fault 任务可用 {"input":{"model":"实际模型标识","api_url":"实际模型完整接口地址"},"overrides":{}} 覆盖本次配置。只改用户要求的字段。响应 HTTP 202 和运行记录，保存返回的 run_id；task_id 标识定义，run_id 标识一次执行。
3. GET /api/open/v1/tasks/runs/<run_id>/status，按 5–10 秒间隔、有截止时间地查询。queued/running 继续等待，success/failed/stopped 是终态。202/HTTP 200 不等于测试通过。等待超时报告仍在执行或状态未知，继续查同一 run_id，不重提任务。
4. GET /api/open/v1/tasks/runs?task_id=<task_id> 返回 {"runs":[...]}，新记录在前。精确匹配 run_id 后读取 error、work_dir、config、baseline_comparison 等实际返回字段；status 接口没有错误详情。已有 run_id 直接查，不重新运行。POST 断网且结果不明时先核对历史、时间及配置，无法排除已提交时停止并报告，不自动重发。

非 fault 任务中 input.url 优先于 input.api_url；perf 写入 config.url，其他类别写入 config.api_url。input.model 同时设置模型标识和 model_endpoint 请求头；已有 judge 配置时还会覆盖第一个 judge 的地址和标识，先确认符合意图。input 的其他字段合入本次配置，优先于 overrides 的同名字段；不修改保存的定义。

性能测试保留请求要求的 parallel、number、rate、duration、缓存形态和 clear_cache/clear_ssd，不擅自缩小负载或启用清缓存。fault 分支仅按保存配置的字段类型解析 input，不依赖 overrides；先读字段说明，仅在已授权的服务和故障注入范围内执行。

## 请求示例

环境变量必须来自当前配置，TASK_ID/RUN_ID 必须来自真实 API 返回；特殊路径段先 URL 编码。

```bash
set +x
: "${EVALTOKENS_BASE_URL:?missing base URL}" "${EVALTOKENS_API_TOKEN:?missing API token}"
curl --fail-with-body --silent --show-error --connect-timeout 10 --max-time 30 \
  -H "Authorization: Bearer ${EVALTOKENS_API_TOKEN}" \
  "${EVALTOKENS_BASE_URL}/api/open/v1/tasks"
```

选定任务并核对执行范围后，只提交一次：

```bash
: "${TASK_ID:?select a saved task first}"
curl --fail-with-body --silent --show-error --connect-timeout 10 --max-time 30 \
  -H "Authorization: Bearer ${EVALTOKENS_API_TOKEN}" \
  -H 'Content-Type: application/json' -d '{}' \
  "${EVALTOKENS_BASE_URL}/api/open/v1/tasks/${TASK_ID}/run"
```

记录返回的 run_id 后查询：

```bash
: "${RUN_ID:?use the returned run_id}"
curl --fail-with-body --silent --show-error --max-time 30 \
  -H "Authorization: Bearer ${EVALTOKENS_API_TOKEN}" \
  "${EVALTOKENS_BASE_URL}/api/open/v1/tasks/runs/${RUN_ID}/status"
curl --fail-with-body --silent --show-error --max-time 30 --get \
  -H "Authorization: Bearer ${EVALTOKENS_API_TOKEN}" \
  --data-urlencode "task_id=${TASK_ID}" \
  "${EVALTOKENS_BASE_URL}/api/open/v1/tasks/runs"
```

401 表示 token 缺失或错误；503 表示服务未配置 API token；400 检查 JSON 和字段类型；404 核对地址、ID 和版本；409 阅读冲突原因。认证失败不换账号绕过，不修改服务 token。旧版本缺 status 路由时，用 runs 精确匹配同一 run_id；目录缺项不一定代表接口不存在。

## 日志、报告与交付

开放 API 仅有上述四类路由，没有公开的创建/修改/删除任务、停止运行或日志/报告接口。不要将开放 token 当作 dashboard 登录态，也不要简单替换前缀假定权限相同。

已具备 dashboard 访问权限时，可 GET /api/v1/report?task_id=<run_id> 读取通用 HTML 报告：这里参数名是 task_id，值却是执行 run_id。日志按类别 GET /api/v1/eval/log、/api/v1/perf/log 或 /api/v1/fault/log，同样传 task_id=<run_id>，读取实际响应。报告 404 可能表示尚未生成，不代表运行不存在或失败。work_dir 属于服务端，仅在 worker 确实能访问该文件系统时读取。

交付服务地址（不含凭据）、task_id/name/category、run_id、状态、实际指标与失败请求数、错误/日志证据及报告位置。success 仅表示执行成功，精度是否达标、吞吐是否满足 SLA 需读报告或基线比较。无指标时明确“执行成功，指标未验证”；不把入队、空报告、失败请求或跳过阶段当作有效测量。
