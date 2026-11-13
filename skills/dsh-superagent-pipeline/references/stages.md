# 阶段定义参考

用于创建或修改 tokens-worktable 流水线。先用 pipeline_get 查看实际定义，保留未修改字段；以下字段说明不提供脚本或节点清单。

## 定义与默认值

顶层包含 id、name、owner、stages（执行顺序）、defaults。defaults 可包含 environmentIds（节点 id 数组）、repositoryId（已有仓库 id）、branch、strategy、weightsPath、presets（已配置预设任务 key）。这些都是保存值；运行时节点/策略还可能被面板默认值覆盖，见 [skill 的运行规则](../SKILL.md#运行与等待)。

新 id 创建副本，原 id 替换原定义。复制时删除 builtIn/trusted，owner 固定填 superagent，省略 createdBy/updatedBy 让后端署名。不要复制凭据到定义、skill 或交付报告。

## 阶段公共字段

| 字段 | 用法 |
| --- | --- |
| id / name | 流水线内稳定唯一 id / 展示名；状态和日志以阶段 id 关联 |
| kind | simulate、shell、python、http 或 evaltokens |
| skip | true 跳过，不构成测试通过 |
| timeout | 阶段超时，单位秒；继承可用模板值，避免无限等待 |
| parallel | 连续标为 true 的普通阶段组成并行组；有依赖的阶段应串行 |
| sub | 子步骤展示名称数组，复用模板，不作为嵌套阶段数组 |
| sched | 定时设置；普通即时流水线可取 {}，保存它不会自动创建定时计划 |

## 绑定具体任务

- simulate：dur 是模拟时长，服务端约束在 1–60 秒；仅用于编排示例。
- shell/python：script 为 `{name, path, lang, params, values, outVars}`。path 是工作台宿主可访问的既有脚本路径；不是 worker 工单目录，也不支持把内联 shell 代码写入 path。lang 取 sh/py。params 为参数定义数组，常见项 `{kind:"env", key, label, def, required, dyn}`；values 按模板给这些参数赋值。缺失脚本绑定的阶段可能退化为模拟执行，不能只看整体 success 判断真实测试通过。
- http：url 为 `{url, outVars}`；使用已验证的 HTTP/Jenkins 阶段及其变量写法，不猜内部服务地址或认证信息。
- evaltokens：evaltokens 为 `{taskId, taskName, outVars, collectReport, values}`；taskId 对应服务里已存在的任务，不是流水线阶段 id。

outVars 沿用模板约定，例如 `IMAGE_URL=image, ARCH=*`；脚本输出的 KEY=VALUE、JSON 标量及映射变量可供后续阶段使用。修改绑定时同步检查参数值、依赖顺序与后续变量引用，避免把未设置的变量误当作有效参数。

## 从真实模板创建业务流水线

先 pipeline_list 找功能相近模板，再 pipeline_get 取完整定义。保留所需阶段真实 script/url/evaltokens 绑定和参数定义；选择请求所需阶段，更新 id/name/defaults（新建的 owner 固定 superagent），核对脚本在工作台宿主可访问、节点与仓库 id 真实存在。然后 pipeline_save 并回读；授权执行时用新 id 运行，检查要求的任务在日志中实际执行。不要仅凭模板名称推断脚本做了什么。
