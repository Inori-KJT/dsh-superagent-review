/**
 * 平台表态（点赞与点踩）如何变成我们的三态。
 *
 * 平台的表态接口只给出「谁点了哪个表情」，不给时间；但每条表态的编号是 ObjectId，
 * 前八位十六进制就是创建时刻的秒数，所以时间可以解出来，先后也能比较。
 * 三态只有认同、不认同、尚未反馈，文字判定不在此列，它走另一条通道。
 */
export type ReactionState = 'accepted' | 'rejected' | 'pending'

/** 平台返回的一条表态，已归一成我们需要的四项。 */
export interface ReactionItem {
  /** 平台表态编号，幂等键。 */
  reactionId: string
  /** 表情名，like 与 dislike 有语义，其余原样保留。 */
  emojiName: string
  /** 点赞人登录名。 */
  login: string
  /** 由 ObjectId 解出的时刻；解不出时为空串。 */
  at: string
}

/** 一条观察历史：这次同步看见了它出现，或者发现它消失。 */
export interface ReactionEvent extends ReactionItem {
  kind: 'add' | 'remove'
  /** 我们观察到这件事的时间。 */
  observedAt: string
}

/** 表情名到三态的映射；未列出的名字不改判定。 */
export const REACTION_STATES: Readonly<Record<string, ReactionState>> = { like: 'accepted', dislike: 'rejected' }

/** 全部三态，按从有表态到无表态排列。 */
export const REACTION_STATE_ORDER: readonly ReactionState[] = ['accepted', 'rejected', 'pending']

/**
 * 由 ObjectId 形式的编号解出创建时刻。
 * @param id 二十四位十六进制编号
 * @returns ISO 时刻；编号不是这个形态或前八位解不出合理时间时为 undefined
 */
export function reactionTime(id: string): string | undefined {
  if (!/^[0-9a-f]{24}$/i.test(id)) return undefined
  const seconds = Number.parseInt(id.slice(0, 8), 16)
  if (!Number.isFinite(seconds) || seconds < 1_000_000_000 || seconds > 4_000_000_000) return undefined
  return new Date(seconds * 1000).toISOString()
}

/** 平台原始数组里我们需要的字段；缺字段的条目丢弃，不猜。 */
function itemOf(raw: unknown): ReactionItem | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const value = raw as { id?: unknown; emoji_name?: unknown; user?: { login?: unknown } }
  if (typeof value.id !== 'string' || typeof value.emoji_name !== 'string') return undefined
  const login = typeof value.user?.login === 'string' ? value.user.login : ''
  return { reactionId: value.id, emojiName: value.emoji_name, login, at: reactionTime(value.id) ?? '' }
}

/**
 * 把平台返回的数组归一成条目列表。
 * @param raw 接口返回的原始值；不是数组时返回空列表
 */
export function parseReactionItems(raw: unknown): ReactionItem[] {
  if (!Array.isArray(raw)) return []
  return raw.map(itemOf).filter((item): item is ReactionItem => item !== undefined)
}

/**
 * 比较两次快照，得出这次新增与消失的表态。
 * @param previous 上一次见过的表态
 * @param current 这次读到的表态
 */
export function diffReactions(previous: readonly ReactionItem[], current: readonly ReactionItem[]): { added: ReactionItem[]; removed: ReactionItem[] } {
  const before = new Map(previous.map(item => [item.reactionId, item]))
  const now = new Map(current.map(item => [item.reactionId, item]))
  return {
    added: current.filter(item => !before.has(item.reactionId)),
    removed: previous.filter(item => !now.has(item.reactionId)),
  }
}

/**
 * 由当前表态算出三态。
 *
 * 同一条评论上赞与踩可以同时存在，所以取时间最晚的一条作为当前态度；
 * 时间解不出时按列表顺序取最后一条。表情名不在映射表里的表态被忽略。
 * @param items 当前读到的表态
 */
export function stateOf(items: readonly ReactionItem[]): { state: ReactionState; by?: string; at?: string; emojiName?: string } {
  const known = items.filter(item => REACTION_STATES[item.emojiName] !== undefined)
  if (known.length === 0) return { state: 'pending' }
  const latest = [...known].sort((left, right) => {
    if (left.at && right.at) return left.at.localeCompare(right.at)
    if (left.at) return 1
    if (right.at) return -1
    return 0
  }).at(-1)!
  return { state: REACTION_STATES[latest.emojiName]!, by: latest.login, at: latest.at, emojiName: latest.emojiName }
}

/**
 * 把这次快照追加进历史。
 * @param events 已有历史
 * @param diff 这次的新增与消失
 * @param observedAt 观察时刻
 */
export function appendEvents(events: readonly ReactionEvent[], diff: { added: readonly ReactionItem[]; removed: readonly ReactionItem[] }, observedAt: string): ReactionEvent[] {
  return [
    ...events,
    ...diff.added.map(item => ({ ...item, kind: 'add' as const, observedAt })),
    ...diff.removed.map(item => ({ ...item, kind: 'remove' as const, observedAt })),
  ]
}

/** 历史里出现过的表态条数，不含撤销，用于面板上显示「几经变更」。 */
export function addedCount(events: readonly ReactionEvent[]): number {
  return events.filter(event => event.kind === 'add').length
}
