/**
 * 从来源读写评审评论的表态。
 *
 * 读：按结构块标记找到这次评审的锚点评论，再按评论编号读表态列表。
 * 写：行内评论由工具在保存结论时发出，字段名在这里只做一次尝试与回落。
 */
import { z } from 'zod'
import { MARKER, parseReviewComment } from '../review/findings.ts'
import { parseReactionItems, type ReactionItem } from '../review/reactions.ts'
import { CommentSchema } from '../sources/github-trigger.ts'
import type { SourceContext } from '../sources/host.ts'

/** 找到的那条评审评论。 */
export interface ReviewComment {
  commentId: string
  url?: string
}

/**
 * 在该合并请求的会话评论里找到本次评审的锚点评论。
 *
 * 先按结构块里的 head 精确匹配，找不到时退回最近一条带标记的评论；
 * 这样同一次评审被重发过也能取到最新那条。
 * @param source 来源上下文
 * @param pr 合并请求编号
 * @param head 本次评审针对的提交
 */
export async function findReviewComment(source: SourceContext, pr: number, head: string): Promise<ReviewComment | undefined> {
  const comments = await source.commands.pages(CommentSchema, `pulls/${pr}/comments?per_page=100`)
  const marked = comments.filter(comment => (comment.body ?? '').includes(MARKER))
  const exact = marked.find(comment => {
    const parsed = parseReviewComment(comment.body ?? '')
    return parsed.ok && parsed.value.review.head === head
  })
  const picked = exact ?? [...marked].sort((left, right) => (left.created_at ?? '').localeCompare(right.created_at ?? '')).at(-1)
  if (!picked) return undefined
  return { commentId: String(picked.id), ...(picked.html_url ? { url: picked.html_url } : {}) }
}

/**
 * 读一条评论上的表态。
 * @param commentId 评论编号
 */
export async function readCommentReactions(source: SourceContext, commentId: string): Promise<ReactionItem[]> {
  // commands.api 会补上仓库前缀，并把路径限制在配置的仓库内。
  const raw = await source.commands.api(z.array(z.unknown()), `pulls/comment/${commentId}/user_reactions`)
  return parseReactionItems(raw)
}
