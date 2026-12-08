/**
 * 表态入库：把「谁点了赞或踩」变成记录上的三态，并留下每次出现与消失的历史。
 *
 * 平台取消点赞是删除，不留墓碑，所以撤销只能靠前后两次快照的差算出来；
 * 这一点写在这里，免得读的人以为我们能知道「他什么时候撤的」。
 */
import type { Store } from '../store.ts'
import type { ReactionItem, ReactionState } from '../../review/reactions.ts'
import { appendEvents, diffReactions, stateOf } from '../../review/reactions.ts'
import type { ReactionSummary, ReviewFindingRecord } from '../../review/records.ts'
import { reviewFindingsKey } from './review-findings.ts'

export interface SaveCommentInput {
  repo: string
  pr: number
  head: string
  /** 锚点评论编号。 */
  commentId: string
  url?: string
  now?: number
}

/**
 * 记下这次评审的锚点评论编号，之后就能按编号读表态。
 * @throws 当记录不存在时抛出
 */
export function saveReviewComment(store: Store, input: SaveCommentInput): { revision: number } {
  const key = reviewFindingsKey(input.repo, input.pr, input.head)
  const at = new Date(input.now ?? Date.now()).toISOString()
  return store.atomic(() => {
    const record = store.get(key)
    if (!record) throw new Error('没有这次评审的记录，请刷新页面')
    const previous = record.review
    const next: ReviewFindingRecord = {
      ...record,
      review: {
        commentId: input.commentId,
        ...(input.url ?? previous?.url ? { url: input.url ?? previous!.url! } : {}),
        like: 0,
        dislike: 0,
        state: previous?.state ?? 'pending',
        observedAt: previous?.observedAt ?? at,
        events: previous?.events ?? [],
        ...(previous?.items ? { items: previous.items } : {}),
      },
      revision: record.revision + 1,
    }
    store.set(key, next)
    return { revision: next.revision }
  })
}

export interface SyncReactionsInput {
  repo: string
  pr: number
  head: string
  /** 平台当前的整批表态。 */
  items: readonly ReactionItem[]
  /** 合并或关闭时刻；给了它才做合并快照。 */
  closedAt?: string
  now?: number
}

export interface SyncResult {
  revision: number
  /** 这次算出的赞与踩票数。 */
  like: number
  dislike: number
  state: ReactionState
  by?: string
  at?: string
  emojiName?: string
  added: number
  removed: number
  mergedAt?: string
}

/**
 * 用平台当前的表态覆盖记录上的整批三态，并把增量写进历史。
 *
 * 合并之后第一次同步会把当时的三态冻结成 `stateAtMerge`，此后新的表态只追加历史，
 * 不改动那个快照，于是「合并那一刻他怎么看」与「现在他怎么看」分得开。
 * @throws 当记录还没有锚点评论时抛出，调用方应先保存锚点
 */
export function syncReviewReactions(store: Store, input: SyncReactionsInput): SyncResult {
  const key = reviewFindingsKey(input.repo, input.pr, input.head)
  const observedAt = new Date(input.now ?? Date.now()).toISOString()
  return store.atomic(() => {
    const record = store.get(key)
    if (!record) throw new Error('没有这次评审的记录，请刷新页面')
    const review = record.review
    if (!review) throw new Error('还没有记下评审评论，先刷新一次让程序找到它')
    const diff = diffReactions(review.items ?? [], input.items)
    const events = appendEvents(review.events, diff, observedAt)
    const current = stateOf(input.items)
    const freezing = input.closedAt !== undefined && record.stateAtMerge === undefined
    // 没有新增、没有撤销、状态与合并快照都没变时直接返回，不写库也不抬修订号。
    const unchanged = diff.added.length === 0 && diff.removed.length === 0 && !freezing
      && review.state === current.state && review.by === current.by
      && review.at === current.at && review.emojiName === current.emojiName
      && (review.like ?? 0) === current.like && (review.dislike ?? 0) === current.dislike
      && (input.closedAt === undefined || record.mergedAt !== undefined)
    if (unchanged) {
      return { revision: record.revision, like: current.like, dislike: current.dislike, state: review.state, ...(review.by ? { by: review.by } : {}),
        ...(review.at ? { at: review.at } : {}), ...(review.emojiName ? { emojiName: review.emojiName } : {}),
        added: 0, removed: 0, ...(record.mergedAt ? { mergedAt: record.mergedAt } : {}) }
    }
    const next: ReviewFindingRecord = {
      ...record,
      review: {
        commentId: review.commentId,
        ...(review.url ? { url: review.url } : {}),
        like: current.like,
        dislike: current.dislike,
        state: current.state,
        ...(current.by ? { by: current.by } : {}),
        ...(current.at ? { at: current.at } : {}),
        ...(current.emojiName ? { emojiName: current.emojiName } : {}),
        observedAt,
        events,
        items: [...input.items],
      },
      ...(freezing ? { stateAtMerge: current.state } : {}),
      ...(input.closedAt !== undefined && record.mergedAt === undefined ? { mergedAt: input.closedAt } : {}),
      revision: record.revision + 1,
    }
    store.set(key, next)
    return {
      revision: next.revision, like: current.like, dislike: current.dislike, state: current.state, ...(current.by ? { by: current.by } : {}),
      ...(current.at ? { at: current.at } : {}), ...(current.emojiName ? { emojiName: current.emojiName } : {}),
      added: diff.added.length, removed: diff.removed.length,
      ...(next.mergedAt ? { mergedAt: next.mergedAt } : {}),
    }
  })
}

export interface SyncFindingInput {
  repo: string
  pr: number
  head: string
  /** 目标是哪条发现。 */
  fingerprint: string
  items: readonly ReactionItem[]
  now?: number
}

/**
 * 用某条行内评论上的表态覆盖该条发现的三态。
 * @throws 当记录或该条发现不存在时抛出
 */
export function syncFindingReactions(store: Store, input: SyncFindingInput): { revision: number } & ReactionSummary {
  const key = reviewFindingsKey(input.repo, input.pr, input.head)
  const observedAt = new Date(input.now ?? Date.now()).toISOString()
  return store.atomic(() => {
    const record = store.get(key)
    if (!record) throw new Error('没有这次评审的记录，请刷新页面')
    const finding = record.findings.find(item => item.fingerprint === input.fingerprint)
    if (!finding) throw new Error('这条发现不在当前记录里，请刷新页面')
    const diff = diffReactions(finding.reaction?.items ?? [], input.items)
    const events = appendEvents(finding.reaction?.events ?? [], diff, observedAt)
    const current = stateOf(input.items)
    const previous = finding.reaction
    // 与上次完全相同时不写库，避免每次轮询都把修订号顶上去。
    if (diff.added.length === 0 && diff.removed.length === 0
      && previous?.state === current.state && previous?.by === current.by && previous?.at === current.at
      && (previous?.like ?? 0) === current.like && (previous?.dislike ?? 0) === current.dislike) {
      return { revision: record.revision, ...(previous as ReactionSummary) }
    }
    const summary: ReactionSummary = {
      like: current.like,
      dislike: current.dislike,
      state: current.state,
      ...(current.by ? { by: current.by } : {}),
      ...(current.at ? { at: current.at } : {}),
      ...(current.emojiName ? { emojiName: current.emojiName } : {}),
      observedAt, events, items: [...input.items],
    }
    const next: ReviewFindingRecord = {
      ...record,
      findings: record.findings.map(item => item.fingerprint === input.fingerprint ? { ...item, reaction: summary } : item),
      revision: record.revision + 1,
    }
    store.set(key, next)
    return { revision: next.revision, ...summary }
  })
}
