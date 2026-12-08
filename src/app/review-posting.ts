/**
 * 通过来源命令行发布评论：一条会话评论、若干条行内评论。
 *
 * 行内评论的写法是实测出来的：`commit_id` 加 `path` 加 `position`（目标提交上的行号）
 * 才会落成 diff_comment；只给 `line` 会变成普通会话评论。
 */
import { z } from 'zod'
import { MARKER, parseReviewComment } from '../review/findings.ts'
import { CommentSchema } from '../sources/github-trigger.ts'
import type { SourceContext } from '../sources/host.ts'

/** 平台创建评论后的返回；`note_id` 才是之后读表态要用的编号。 */
const CreatedComment = z.looseObject({ note_id: z.number(), id: z.string().optional() })

/** 一条已发布的评论编号。 */
export interface PostedComment {
  commentId: string
}

/**
 * 发一条会话评论。
 * @param pr 合并请求编号
 * @param body 评论正文
 */
export async function postAnchor(source: SourceContext, pr: number, body: string): Promise<PostedComment> {
  const created = await source.commands.api(CreatedComment, `pulls/${pr}/comments`, '-X', 'POST', '-f', `body=${body}`)
  return { commentId: String(created.note_id) }
}

/**
 * 发一条挂在代码行上的评论。
 * @param pr 合并请求编号
 * @param head 目标提交号
 * @param file 文件路径
 * @param line 目标提交上的行号
 * @param body 评论正文
 */
export async function postInline(source: SourceContext, pr: number, head: string, file: string, line: number, body: string): Promise<PostedComment> {
  const created = await source.commands.api(CreatedComment, `pulls/${pr}/comments`, '-X', 'POST',
    '-f', `body=${body}`, '-f', `commit_id=${head}`, '-f', `path=${file}`, '-f', `position=${line}`)
  return { commentId: String(created.note_id) }
}

/** 已经发布出去的评论：锚点一条，每条发现按指纹一条。 */
export interface PostedComments {
  anchor?: string
  findings: Map<string, string>
}

/**
 * 读该请求下的评论，找出这次评审已经发过的锚点与逐条评论。
 *
 * 认领优先于重发：同提交同指纹已有评论时复用它的编号，避免页面上出现两份同样的意见。
 * @param pr 合并请求编号
 * @param head 本次评审针对的提交
 */
export async function listPosted(source: SourceContext, pr: number, head: string): Promise<PostedComments> {
  const comments = await source.commands.pages(CommentSchema, `pulls/${pr}/comments?per_page=100`)
  const result: PostedComments = { findings: new Map() }
  for (const comment of comments) {
    const body = comment.body ?? ''
    if (body.includes(MARKER)) {
      const parsed = parseReviewComment(body)
      if (parsed.ok && parsed.value.review.head === head && result.anchor === undefined) result.anchor = String(comment.id)
    }
    const inline = /<!-- superagent-review-finding:v1 fingerprint=(\S+) review=(\S+) -->/.exec(body)
    if (inline && inline[2] === head && !result.findings.has(inline[1]!)) result.findings.set(inline[1]!, String(comment.id))
  }
  return result
}