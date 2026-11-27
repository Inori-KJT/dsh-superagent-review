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
