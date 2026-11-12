---
name: dsh-superagent-pipeline
description: Use tokens-worktable pipelines from Superagent to find or create definitions, submit runs, inspect status, and read live or archived stage logs.
---

工作台流水线指 tokens-worktable 里的「流水线」（流水线页），不是在目标仓库里写编排脚本。执行器 Session 提供 pipeline_list、pipeline_get、pipeline_save、pipeline_run、pipeline_wait、pipeline_status、pipeline_log；管理面板关闭「流水线验证」时它们都不注册，此时如实说明即可。工具仅在 worker Session 提供；主 Session 应把流水线工作交给对应工单的 worker。优先走同进程 worktable-pipeline 服务；宿主负责 HTTP 认证回退，技能内无需口令或令牌。

## 查找

pipeline_list 返回每条流水线的 id、name、阶段数 stageCount 与运行默认值 defaults。多数工具接受 id，也接受唯一匹配的名称。要看阶段结构与脚本绑定，用 pipeline_get 读整条定义：stages 按执行顺序排列，每项带 id、name、kind 及绑定的 script 或 url。

## 创建或修改

创建和修改都用 pipeline_save，一次提交一条完整定义；同 id 已存在时整条覆盖。先 pipeline_get 读出原定义再改再存，避免丢字段。

- id：稳定小写 slug（如 `lmcache-ut`），改 id 等于另建一条；新建时选列表里没有的 id。
- name：给人看的名称，沿用请求里的写法。owner：设为提出请求的人（未指定时沿用原 owner）。createdBy/updatedBy 由服务端按运行署名账号写入，不要手填。
- defaults：`{environmentIds, repositoryId, branch, strategy, weightsPath, presets}`，可用值从现有流水线的 defaults 照抄。
- stages：按执行顺序的数组。每项带 id（流水线内唯一稳定，状态与日志靠它关联）、name、skip、timeout（秒）、parallel、sub 与 sched（`{}` 表示跟随定时计划），并按 kind 补充：
  - `simulate`：占位阶段，dur 秒后结束。
  - `shell` / `python`：`script: {name, path, lang, params, values, outVars}`；path 是工作台 scripts 目录内既有脚本的绑定路径，从其他阶段的绑定照抄（不是 worker worktree 中任意脚本的路径）；lang 取 `sh` 或 `py`；params 项形如 `{kind:"env", key, label, def, required, dyn}`；outVars 如 `IMAGE_URL=image, ARCH=*`。
  - `http`：`url: {url, outVars}`，url 可引用运行变量。
  - `evaltokens`：`evaltokens: {taskId, taskName, outVars, collectReport, values}`，任务须已存在于 EvalTokens 服务。

复用既有脚本和既有阶段写法，不要自造编排脚本。内置或可信流水线拒绝写入：换新 id 存副本并说明原因。保存只落定义不执行。请求包含运行或验证时，保存后 pipeline_get 回读定义，再 pipeline_run 加 pipeline_wait；仅要求创建时回读即交付，不擅自执行部署阶段。simulate 成功只证明编排通路，不代表代码、部署或推理验证通过。

## 运行

pipeline_run 接受 pipeline（id 或唯一名称，省略用面板默认流水线）、branch、presets、environments（节点 id 数组，空数组表示不选节点）与 strategy；优先级：调用参数 > 面板默认节点/策略 > 流水线 defaults；branch/presets 未传时沿用流水线 defaults。省略 pipeline 仅使用面板默认流水线，不会自动选列表第一条。显式 environments: [] 表示不选节点，与省略不同。runId 只表示已入队。节点被他人预留时返回 403 reserved 与预留窗口：窗口结束后重试一次，等不了报告 blocked。提交后记录 runId，用 pipeline_wait 等到终态，不要循环轮询 pipeline_status。wait 的 timeout_seconds 取 1–1800；timeout:true 或 aborted:true 仅表示此次等待结束，不表示流水线失败或已取消。需续查时对同一 runId 再 wait，不要重复 pipeline_run。运行提交遇到连接中断而结果不明时先核对工作台执行记录，不盲目重提；本套工具没有列出历史运行或取消运行的工具。

## 状态

pipeline_status 单次查询：state 为 queued（排队）、running（运行中）、finished（终态）或 missing（未找到）；finished 的 status 为 success、failure 或 cancelled，各阶段行给出 id、stage（名称）、status、dur。只有 state 为 finished 且 status 为 success 才是成功；missing 不是成功。已结束的运行只在内存保留约两分钟，之后改读落盘历史，阶段行仍带日志文件路径 logFile。

## 日志

运行中用 pipeline_log 拉阶段日志（stage 传 id 或名字，tail_lines 限行数）。结束后实时日志不可用：按 pipeline_status 的 archive（归档目录），用文件读取工具打开每阶段一行的 `run-<tag>-NN-<阶段名>.log` 与汇总的 `run-<tag>.log`；阶段行 logFile 即该阶段文件的绝对路径。archive/logFile 属于工作台服务端；仅当 worker 可访问同一文件系统时用文件工具读取。远程 HTTP 工作台的路径不可当成本机路径，读不到时说明日志未取得并给出 runId，请有权限的人从执行记录取日志，不虚构内容。失败先读失败阶段日志定位原因，再决定修定义（pipeline_save 后重跑）还是改仓库代码；只在修复明确原因后重跑，重复同一失败则停止自动重试并报告。

工具不可用（未注册、认证失败或插件过旧）时，说明本次未做流水线验证并按原流程报告，不要走直接改工作台存储文件之类的旁路。

## 调用示例

以下为工具名与 JSON 参数，实际 id、阶段名、分支和节点以查询结果及用户授权为准。

```text
pipeline_list({})
pipeline_get({"pipeline":"ci-smoke"})
pipeline_run({"pipeline":"ci-smoke","branch":"feat/fix"})
pipeline_wait({"run_id":"<返回的 runId>","timeout_seconds":600})
pipeline_status({"run_id":"<返回的 runId>"})
pipeline_log({"run_id":"<返回的 runId>","stage":"<stages 中的 id>","tail_lines":200})
```

新建可验证的最小编排示例（仅模拟，不消耗部署节点）：先查重，确认 id 未使用后保存；实际任务应复用查询得到的真实脚本或 HTTP 阶段。

```text
pipeline_save({"pipeline":{"id":"agent-smoke-<唯一后缀>","name":"Agent 编排冒烟","defaults":{"environmentIds":[]},"stages":[{"id":"smoke","name":"编排冒烟","kind":"simulate","dur":1,"skip":false,"timeout":30,"parallel":false,"sub":[],"sched":{}}]}})
pipeline_get({"pipeline":"agent-smoke-<唯一后缀>"})
```

若用户授权运行上述示例，调用 pipeline_run 时显式传 environments: []，避免面板默认节点意外生效。没有任务绑定信息时先查现有定义，不把模拟阶段当作真实验证的替代品。

交付至少包含流水线 id/name、已做的创建或修改、runId（若已运行）、state/status、失败阶段及可取得的日志证据、仍未验证的部分。pipeline_run 可能已自动回评来源会话的运行分享内容；需要附链接时复用已有分享，不捏造 URL，也不重复提交运行。
