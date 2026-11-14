---
name: dsh-superagent-pipeline
description: Use tokens-worktable pipelines from Superagent to find or create definitions, submit runs, inspect status, and read live or archived stage logs.
---

工作台流水线指 tokens-worktable 的「流水线」项目页。创建请求的交付物是工作台中保存的定义及其 id/name；只有请求同时要求改仓库代码时才需要代码 PR。

工具只在 worker Session 注册：pipeline_list、pipeline_get、pipeline_save、pipeline_run、pipeline_wait、pipeline_status、pipeline_log。主 Session 把具体操作交给工单 worker；管理面板关闭「流水线验证」时这些工具均不可用。同进程优先使用 worktable-pipeline 服务，否则宿主通过面板配置的 pipeline.auth 登录 HTTP API；skill 不需要也不应携带口令或令牌。

## 查找流水线与运行

先 pipeline_list 查 id、name、stageCount、defaults，再 pipeline_get 读取选中流水线的完整定义。pipeline_get/pipeline_run 的 pipeline 参数接受 id 或唯一的精确名称；同名有多条时用 id，不按模糊名称猜选。列表不含阶段脚本正文、节点清单或仓库清单；绑定信息从完整定义读取，未查到的节点/脚本不能自造。

区分三个标识：流水线 id 标识定义；pipeline_run 返回的 runId 标识一次运行；执行记录分享文本中的运行编号可能是序号，不能当作 runId 调 pipeline_status。已有 runId 时直接查状态，不必重新运行。未提供 runId 时先找本工单的工具返回、来源消息中的运行分享，或工作台「执行记录」；这套工具没有枚举运行历史的接口。找不到时报告缺少 runId，请求具体记录，不猜“最近一次”。

## 创建或修改定义

1. 查重并读取可复用的定义。新建用未占用的小写 slug；修改时先 pipeline_get，保留无关字段，再提交完整定义。pipeline_save 对相同 id 是整条替换，不是局部补丁。
2. 设置 name 和运行 defaults，新建时 owner 固定填 superagent——superagent 创建的流水线拥有者与创建者都是 superagent，不填请求者的名字；修改时保留原 owner，除非请求要求变更。createdBy/updatedBy 由服务端按配置的运行署名账号（默认 superagent）填写。复用已有阶段的真实脚本或服务绑定，按需求安排顺序与参数；详细字段和陷阱见 [阶段定义参考](references/stages.md)。
3. 调 pipeline_save，然后 pipeline_get 回读核验。保存成功只说明定义已落盘。复制内置/可信流水线时用新 id，去掉 builtIn/trusted 标志，owner 固定填 superagent；403 不提升权限重试。409 冲突先重新读取，与本次意图合并后再保存，保留他人更新。
4. 请求包含执行验证时，对刚保存的 id 调 pipeline_run，再 pipeline_wait；只要求创建/保存或明确不执行时，交付“已保存、未运行”。运行前核对实际节点、分支、部署策略和阶段作用；仅允许在请求授权范围内执行。simulate 成功只验证编排通路，不证明真实测试或部署通过。

缺少真实绑定时说明缺少哪些脚本、节点或任务信息。不要用模拟阶段替代用户要求的测试，也不要直接改工作台存储文件绕过接口。旧 worktable 服务即使能 list/run，也可能缺 get/save：以工具错误为准，报告需要升级的能力，不声称已经创建。

## 运行与等待

pipeline_run 参数：pipeline、branch、presets、environments、strategy。未传 pipeline 只选面板配置的 defaultPipeline，不会自动选列表首项；验证新定义时显式传其 id，避免跑成另一条默认流水线。

节点与策略优先级为：调用参数 > 面板 defaultEnvironments/defaultStrategy（非空时）> 流水线 defaults。branch/presets 未传时取流水线 defaults。environments 使用节点 id，显式 `[]` 表示不选节点；presets 显式 `[]` 表示不添加预设任务。repositoryId/weightsPath 应保存在定义 defaults 中，pipeline_run 不接受这两个参数。不选节点仍可能执行宿主脚本和全局清理任务，不能据此断言没有副作用。

拿到 runId/accepted 仅表示入队。记录它，用 pipeline_wait 等待；timeout_seconds 为 1–1800，省略时取面板 waitTimeoutSeconds。不要循环轮询 pipeline_status。timeout:true 或 aborted:true 只代表本次等待结束，不代表运行失败或取消；需要继续时对同一 runId 再 wait，不要重复 pipeline_run。提交时断网、结果不明则先核对执行记录，避免重复执行。

403 reserved 表示目标节点被他人预留：不换账号绕过，在允许等待的情况下按返回窗口重试一次，无法等待则报告 blocked。其他失败先定位原因，只在修复后重跑；同一失败反复出现时停止自动重试并说明原因。这套 worker 工具没有取消运行接口；人员可在工作台对有权限的运行执行中止。

## 状态与日志

pipeline_status 单次查询已有 runId；pipeline_wait 返回相同状态信息及等待结果。

| state | 含义与下一步 |
| --- | --- |
| queued | 已排队，继续等待同一 runId |
| running | 执行中，可按 stages 取阶段日志 |
| finished | 终态；检查 status 为 success、failure 或 cancelled |
| missing | 当前后端未找到；核对 runId 和执行记录，不能当作成功 |

只有 state 为 finished 且 status 为 success 才能报告运行成功，还需检查要求的阶段是否实际执行，不能把 skipped 当作测试通过。stages 行包含阶段 id（存在时）、stage 名称、status、dur。短期内存窗口过后状态会回退落盘历史，source 标明 live/history；HTTP 回退仅检索最近 100 条历史，较旧运行可能返回 missing。

pipeline_log 不论运行中或结束后均返回整个运行的 logs_archive 归档目录；只传 run_id 时返回 {logs_archive, state}，无需指定阶段或读取实时日志，没有归档记录时 logs_archive 为 null。需要阶段日志时，stage 优先传 stages 中的 id，也可传精确名称；tail_lines 为 1–2000，默认 200。available:false 表示没有实时日志，不代表没有执行。结束后从 status 或 log 返回的 logs_archive（归档目录）及阶段 logFile 找完整日志，优先读取返回的准确路径；目录通常有 `run-<tag>-NN-<阶段名>.log`、汇总 `run-<tag>.log` 和 profile JSON。每阶段一个日志文件，不自行猜测文件名或路径。

logs_archive/logFile 属于工作台服务端；只有 worker 可访问该文件系统时才用文件工具读取。远程 HTTP 后端路径不能当作本机路径；无法读取时给出 runId/路径及限制，请有权限的人从执行记录取日志，不编造内容。失败先读失败阶段日志，判断需要修定义、脚本还是仓库代码；按已授权范围修复后重跑。

## 调用示例

以下是工具名与 JSON 参数。最小示例只验证编排，不代替真实业务阶段；实际执行前把示例 id 换成已查重的唯一 id，owner 保持 superagent，并核对全局清理任务。只查询时执行 list/get/status/log 即可，不调用 save/run。

```text
pipeline_list({})
pipeline_save({"pipeline":{"id":"agent-smoke-demo","name":"Agent 编排冒烟","owner":"superagent","defaults":{"environmentIds":[],"presets":[]},"stages":[{"id":"smoke","name":"编排冒烟","kind":"simulate","dur":1,"skip":false,"timeout":30,"parallel":false,"sub":[],"sched":{}}]}})
pipeline_get({"pipeline":"agent-smoke-demo"})
pipeline_run({"pipeline":"agent-smoke-demo","environments":[],"presets":[]})
pipeline_status({"run_id":"<runId>"})
pipeline_log({"run_id":"<runId>","stage":"smoke","tail_lines":200})
pipeline_wait({"run_id":"<runId>","timeout_seconds":60})
pipeline_status({"run_id":"<runId>"})
pipeline_log({"run_id":"<runId>","stage":"编排冒烟","tail_lines":200})
```

`<runId>` 必须替换成 pipeline_run 的实际返回值。历史阶段行可能只有 stage 名称，因此最后一条日志示例按名称查询。真实分支验证可在 run 时加 `branch`；自定义业务流水线先读取已有定义，复用真实阶段绑定，修改 id/name/defaults（owner 固定 superagent）和必要阶段后保存，不能直接把本例改名当成交付。

## 交付

报告流水线 id/name、创建或修改结果、runId（已运行时）、state/status、失败或跳过阶段、日志证据与未验证部分。运行分享内容由 pipeline_run 的宿主观察器尽力回评来源会话；复用已有链接，不捏造链接也不为获取链接重跑。工具不可用、认证失败或版本缺能力时，明确区分“未保存”“已保存未运行”“已运行但未验证成功”，按工单流程报告。
