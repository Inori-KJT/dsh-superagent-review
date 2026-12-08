/**
 * 从来源读一个合并请求的评论，挑出评审之后的追问并计数。
 *
 * 只做读取与计数；写库由 `views/review-findings.ts` 负责，于是这条链路可以在没有库的情况下单测。
 */
import type { ReviewFollowups } from '../review/records.ts'
import { collectFollowups, type FollowupComment } from '../review/followups.ts'
import { CommentSchema, isHumanLogin } from '../sources/github-trigger.ts'
import type { SourceContext } from '../sources/host.ts'

/**
 * 读取一个合并请求的会话评论，返回评审之后的追问计数。
 * @param source 已解析部署的来源上下文，命令与平台身份都在其中
 * @param pr 合并请求编号
 * @param since 评审入库的时间；只有这之后的评论才算追问
 * @param agent 评审账号，它自己的评论不算
 * @throws 当平台读取失败时抛出，消息来自命令行
 */
export async function readReviewFollowups(source: SourceContext, pr: number, since: string, agent: string): Promise<ReviewFollowups> {
  const comments = await source.commands.pages(CommentSchema, `pulls/${pr}/comments?per_page=100`)
  const followups: FollowupComment[] = comments
    .filter(comment => comment.user && isHumanLogin(comment.user))
    .map(comment => ({
      author: comment.user.login,
      at: comment.created_at ?? '',
      text: comment.body ?? '',
    }))
  return collectFollowups(followups, { since, agent })
}
