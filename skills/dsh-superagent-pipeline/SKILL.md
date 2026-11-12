---
name: dsh-superagent-pipeline
description: Find, create, run and inspect tokens-worktable worktable pipelines, including run status and stage logs.
---

工作台流水线指 tokens-worktable 里的「流水线」（流水线页），不是在目标仓库里写编排脚本。执行器 Session 提供 pipeline_list、pipeline_get、pipeline_save、pipeline_run、pipeline_wait、pipeline_status、pipeline_log；管理面板关闭「流水线验证」时它们都不注册，此时如实说明即可。

## 查找

pipeline_list 返回每条流水线的 id、name、阶段数 stageCount 与运行默认值 defaults。多数工具接受 id，也接受唯一匹配的名称。要看阶段结构与脚本绑定，用 pipeline_get 读整条定义：stages 按执行顺序排列，每项带 id、name、kind 及绑定的 script 或 url。

## 创建或修改

创建和修改都用 pipeline_save，一次提交一条完整定义；同 id 已存在时整条覆盖。先 pipeline_get 读出原定义再改再存，避免丢字段。

- id：稳定小写 slug（如 `lmcache-ut`），改 id 等于另建一条；新建时选列表里没有的 id。
- name：给人看的名称，沿用请求里的写法。owner：设为提出请求的人（未指定时沿用原 owner）。createdBy/updatedBy 由服务端按运行署名账号写入，不要手填。
- defaults：`{environmentIds, repositoryId, branch, strategy, weightsPath, presets}`，可用值从现有流水线的 defaults 照抄。
- stages：按执行顺序的数组。每项带 id（流水线内唯一稳定，状态与日志靠它关联）、name、skip、timeout（秒）、parallel、sub 与 sched（`{}` 表示跟随定时计划），并按 kind 补充：
  - `simulate`：占位阶段，dur 秒后结束。
  - `shell` / `python`：`script: {name, path, lang, params, values, outVars}`；path 指向工作台 scripts 目录的既有脚本，从其他阶段的绑定照抄；lang 取 `sh` 或 `py`；params 项形如 `{kind:"env", key, label, def, required, dyn}`；outVars 如 `IMAGE_URL=image, ARCH=*`。
  - `http`：`url: {url, outVars}`，url 可引用运行变量。
  - `evaltokens`：`evaltokens: {taskId, taskName, outVars, collectReport, values}`，任务须已存在于 EvalTokens 服务。

复用既有脚本和既有阶段写法，不要自造编排脚本。内置或可信流水线拒绝写入：换新 id 存副本并说明原因。保存只落定义不执行，随后必须默认参数跑一次（pipeline_run 加 pipeline_wait），失败按日志修正再重跑，跑通后交付；报告里给出 id、name 与验证结果。

## 运行

pipeline_run 接受 pipeline（id 或唯一名称，省略用面板默认流水线）、branch、presets、environments（节点 id 数组，空数组表示不选节点）与 strategy；省略项取流水线 defaults 或面板默认值。runId 只表示已入队。节点被他人预留时返回 403 reserved 与预留窗口：窗口结束后重试一次，等不了报告 blocked。提交后一律用 pipeline_wait 等到终态，不要循环轮询 pipeline_status。

## 状态

pipeline_status 单次查询：state 为排队、运行中、已结束或找不到；结束时另有 success、failure、cancelled 与各阶段 id、名称、状态、耗时。已结束的运行只在内存保留约两分钟，之后改读落盘历史，阶段行仍带日志文件路径 logFile。

## 日志

运行中用 pipeline_log 拉阶段日志（stage 传 id 或名字，tail_lines 限行数）。结束后实时日志不可用：按 pipeline_status 的 archive（归档目录），用文件读取工具打开每阶段一行的 `run-<tag>-NN-<阶段名>.log` 与汇总的 `run-<tag>.log`；阶段行 logFile 即该阶段文件的绝对路径。失败先读失败阶段日志定位原因，再决定修定义（pipeline_save 后重跑）还是改仓库代码。

工具不可用（未注册、认证失败或插件过旧）时，说明本次未做流水线验证并按原流程报告，不要走直接改工作台存储文件之类的旁路。