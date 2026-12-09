/**
 * 表态同步的编排：找到锚点评论、读表态、写入三态。
 *
 * 每条记录单独捕获错误，一条失败不影响其余，失败原因随结果一起返回给面板。
 */
import type { Store } from './store.ts'
import type { ReactionState } from '../review/reactions.ts'
import type { ReviewFindingRecord } from '../review/records.ts'
import type { SourceContext } from '../sources/host.ts'
import { findReviewComment, readCommentReactions } from './review-reactions.ts'
import { listPosted } from './review-posting.ts'
import { closedAtOf, listReviewFindings } from './views/review-findings.ts'
import { saveReviewComment, syncFindingReactions, syncReviewReactions } from './views/review-reactions.ts'

/** 一条记录的同步结果。 */
export interface SyncOutcome {
  repo: string
  pr: number
  head: string
  /** 算出的赞与踩票数。 */
  like: number
  dislike: number
  state: ReactionState
  added: number
  removed: number
  /** 失败原因；成功时不写。 */
  error?: string
}

/**
 * 同步一条评审记录的表态。
 * @param store 存储
 * @param source 来源上下文
 * @param record 评审记录
 * @param now 观察时刻，便于测试注入
 */
export async function syncOne(store: Store, source: SourceContext, record: ReviewFindingRecord, now = Date.now()): Promise<SyncOutcome> {
  const base = { repo: record.repo, pr: record.pr, head: record.head }
  // 一个来源可以监听多个仓库，命令必须按记录自己的仓库取，否则会读部署配置里那一个仓库的同号请求。
  const scoped: SourceContext = { ...source, commands: source.commandsFor?.(record.repo) ?? source.commands.forRepository(record.repo) }
  let commentId = record.review?.commentId
  // 已绑的编号可能来自创建接口的返回值，未必是看得见的那条评论；每次同步都按列表重新确认一次。
  const listed = await listPosted(scoped, record.pr, record.head)
  if (listed.anchor && listed.anchor !== commentId) {
    saveReviewComment(store, { ...base, commentId: listed.anchor, now })
    commentId = listed.anchor
  }
  if (!commentId) {
    const found = await findReviewComment(scoped, record.pr, record.head)
    if (!found) return { ...base, state: 'pending', like: 0, dislike: 0, added: 0, removed: 0, error: '没有找到这次评审的评论' }
    saveReviewComment(store, { ...base, commentId: found.commentId, ...(found.url ? { url: found.url } : {}), now })
    commentId = found.commentId
  }
  const items = await readCommentReactions(scoped, commentId)
  const result = syncReviewReactions(store, { ...base, items, closedAt: closedAtOf(store, record.repo, record.pr), now })
  // 逐条发现的评论各读一次，让表态落到单条；任一条失败不影响整批。
  for (const finding of record.findings) {
    const bound = listed.findings.get(finding.fingerprint) ?? finding.commentId
    if (!bound) continue
    try {
      syncFindingReactions(store, { ...base, fingerprint: finding.fingerprint,
        items: await readCommentReactions(scoped, bound), now })
    } catch { /* 单条失败只影响这一条 */ }
  }
  return { ...base, state: result.state, like: result.like, dislike: result.dislike, added: result.added, removed: result.removed }
}

/**
 * 同步最近若干条评审记录的表态。
 * @param limit 最多处理多少条，避免一次轮询打太多请求
 */
export async function syncAll(store: Store, source: SourceContext, limit = 20, now = Date.now()): Promise<SyncOutcome[]> {
  const rows = listReviewFindings(store).slice(0, limit)
  const results: SyncOutcome[] = []
  for (const row of rows) {
    try {
      results.push(await syncOne(store, source, row, now))
    } catch (failure) {
      results.push({ repo: row.repo, pr: row.pr, head: row.head, state: 'pending', like: 0, dislike: 0, added: 0, removed: 0,
        error: failure instanceof Error ? failure.message : String(failure) })
    }
  }
  return results
}
