/**
 * 通过来源命令行发布评论：一条会话评论、若干条行内评论。
 *
 * 行内评论的写法是实测出来的：`commit_id` 加 `path` 加 `position`（目标提交上的行号）
 * 才会落成 diff_comment；只给 `line` 会变成普通会话评论。
 */
import { z } from 'zod'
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
