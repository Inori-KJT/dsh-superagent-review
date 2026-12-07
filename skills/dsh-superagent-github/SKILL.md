---
name: dsh-superagent-github
description: 使用 gh 读取 GitHub 或 GitCode 的 Issue、PR、评论及平台支持的 CI 信息。
---

执行器可用 orchestrator_read 读取仓库上下文。github/issues/<number> 或 github/pulls/<number> 读取描述，github/issues/<number>/comments/1 读取会话评论，github/pulls/<number>/comments/1 读取评审评论，github/pulls/<number>/thread/<comment-id> 读取该评论所在的评审线程，github/pulls/<number>/reviews/1 读取评审，github/pulls/<number>/checks 读取 CI。每页最多 20 项，有后续页时返回 next_resource。评论或评审格式为 `{ id, from, at, text, reply_to?, path?, line?, url }`。id 是 GitHub 评论 ID，reply_to 是评审线程首条评论的 ID，path 和 line 指向评审评论的文件和行。bot: true 标记机器人或 GitHub App，其发言不授予执行权限。使用 next_offset 读完当前响应。偏移量 0 重新读取，后续偏移量沿用同一快照。读取不会创建工单或发送回复。获准的提及会订阅对应 Issue 或 PR。已订阅的评论和评审无需再次提及即可送达。部署所用 GitHub 账号创建的 PR 自动订阅，已订阅 PR 的 CI 状态变更也会送达。其他活动可按需查询。超出这些读取入口的上下文，按本技能的 CLI 用法通过 gh 获取。

开始处理人工新请求或评审评论前，即使已有工单，也要用原始触发器 ID 和简短、具体的 text 调用 orchestrator_ack。宿主会在来源线程确认一次。评审线程的回复另按下文处理。不要确认机器人或 CI 消息。

按「沟通」章节回复和解决评审线程。使用 GitHub GraphQL 的 resolveReviewThread 标记线程已解决。

评审评论链接以 #discussion_r<ID> 结尾时，读取 github/pulls/<PR>/thread/<ID>，以该线程首条评论的 ID 为根 ID。需要回复时，执行 `gh api repos/<OWNER>/<REPO>/pulls/<PR>/comments/<ROOT>/replies --method POST -f body=<text>`，其中 <OWNER>/<REPO> 取自执行环境中的 $DSH_SUPERAGENT_GITHUB_REPOSITORY。不要通过 gh pr comment 或 Issue 评论接口发送评审线程回复。通过 orchestrator_report 记录机器人运行标识、评审轮次和处理结果。PR 描述按「交付要求」填写，并保留最终实现、验证结果和重要限制。

宿主把已订阅的 PR 评论、评审和 CI 直接送到绑定的执行器。创建或接手工单 PR 后，立即调用 orchestrator_report，传入 state: progress 和 pr_number，无需等待 CI 或交接。在处理人工新请求前读取每个原始触发器并确认。执行器仍应向编排器报告，由编排器在来源会话中简洁交付。

当 DSH_SUPERAGENT_PLATFORM=gitcode 时，在 gitcode.com 使用相同的 gh 命令。通过 `gh api repos/<OWNER>/<REPO>/pulls/<PR>/comments` 发送 PR 会话评论。GitCode 缺少兼容的 CI、评审结论、评审线程回复、通知及自动合并 API。不要在那里请求 CI、调用 GitHub GraphQL 修改评审线程或启用自动合并。支持 gh pr create、gh pr view、gh pr list 和 gh pr close。PR 头引用为 refs/merge-requests/<number>/head。

GitCode 代码检视先读 `github/pulls/<PR>` 的 `head_sha`、`base_sha`，再读 `/files`、`/diff` 和 `/commits/1`（均接在同一 PR 路径后）。用 next_offset 读完当前快照，提交列表按 next_resource 翻页。diff 为空或 too_large 时，在工单目录 fetch 对应 MR head，核对 HEAD 与 head_sha，再用 git diff、git show 和项目测试命令检视完整变更。仅在实际运行测试后报告通过。

## 检视结论的结构块

对 PR 或 MR 做代码检视时，结论分两部分：人读的正文在前，结构块在最后。正文写结论档位与最该先看的三条，细节放进结构块；正文超过 500 字时，先确认细节是否已经进了结构块。

工作顺序是固定的：先把评审做完整，再调用 `orchestrator_review_result` 把结果交给宿主。这个工具会校验字段、按指纹去重、写进库，并且由它自己发布评论：一条会话层的锚点评论，外加每条发现一条挂在代码行上的评论。调用完不要再自己发评论，重复发布会在页面上留下两份同样的意见。工具返回错误时按其消息修正后重试，改不好就把问题写进正文的验证缺口，不要伪造字段。

结构块是消息的最后一段，先一行标记，再一个 json 代码块：

```
<!-- superagent-review:v1 -->
{"review":{...},"findings":[...]}
```

`review` 必须有 `head`、`base`、`verdict` 三个字段。`head` 与 `base` 取 `github/pulls/<PR>` 的 `head_sha` 与 `base_sha`。`verdict` 取 `needs_fix`、`approve`、`needs_human` 之一。可选 `mode`（`full` 或 `incremental`）、`round`、`checks`（实际跑过的命令与结果）、`gaps`（无法在本环境验证的事项）。

`findings` 每条必须有 `file`、`line`、`severity`、`title` 四个字段。`severity` 取 `blocker`、`major`、`minor`、`nit`。其余字段按需写：`category`、`trigger`、`outcome`、`evidence`、`introducedByChange`、`confidence`。**说不清触发条件与错误结果时，把那段自然语言写进 `detail`，并把 `confidence` 写 `low`；这比硬凑字段有用。** 没有发现时 `findings` 写空数组且 `verdict` 写 `approve`。最多 50 条。不要在块里写凭据、令牌、内网地址或用户家目录路径。读不到 `head_sha` 或 `base_sha` 时不要写这个块，改为在正文说明缺口。

示例：

```
<!-- superagent-review:v1 -->
{"review":{"head":"0bede5ddd1525b30d47bd26e0460d0a487930f8b","base":"22dd9d45624cd5ebd4dfe60bdce20229b711d67a","verdict":"needs_fix","checks":["bash -n 11/11 通过"],"gaps":["真实 buildx 直推未在本环境验证"]},"findings":[{"file":"ci/pipeline-build.sh","line":15,"severity":"major","title":"默认组件名仍固定为 xds，新默认命名在流水线入口不生效","trigger":"经流水线入口构建且未显式传 COMPONENT_NAME","outcome":"产物标签与推送仓库仍为旧名","evidence":"ci/pipeline-build.sh:15 与 README:3-8 对照","confidence":"high"},{"file":"build_x86_64.sh","line":372,"severity":"minor","title":"直推路径未加 --provenance=false，产物类型与旧路径不同","detail":"本机实测 buildx 0.30.1 默认生成 attestation，tag 指向 OCI index；需确认下游是否依赖单一 manifest。","confidence":"low"}]}
```

解析器对缺字段是宽容的：`file` 与 `title` 缺失才会丢弃该条，`line` 不合法按 1 处理，`severity` 缺省按 `minor`，其余缺失只记提示。因此把力气花在把问题说清楚上，不必为了形状完整而凑字段。
