/**
 * 追问：审核评论发出之后，人在同一线程里又说了什么。
 *
 * 分类是关键词规则，不是语义理解：它只回答"这条追问大概在问什么"，并允许把判不准的归到澄清。
 * 这个局限写在模块里，也写在面板的指标说明里，免得把它当成结论。
 */
import type { ReviewFollowups } from './records.ts'

export type FollowupKind = 'clarification' | 'challenge' | 'addition'

/** 一条人的追问，只留判分类需要的三项。 */
export interface FollowupComment {
  author: string
  at: string
  text: string
}

/** 判定顺序即数组顺序：先看是否质疑，再看是否补充，最后归为澄清。 */
export const FOLLOWUP_PATTERNS: ReadonlyArray<{ kind: FollowupKind; pattern: RegExp }> = [
  { kind: 'challenge', pattern: /不成立|不对|误报|错了|搞错|不同意|质疑|真的吗|是不是错|wrong|incorrect|disagree|are you sure|false positive/i },
  { kind: 'addition', pattern: /补充|还有一点|还有一处|另外|顺便|再加|也算|也看看|also|additionally|besides|one more|another/i },
  { kind: 'clarification', pattern: /什么意思|怎么理解|是指|哪一行|在哪里|怎么复现|怎么会|为什么|怎么判断|how (do|does|can)|what do you mean|where|which line|why|could you explain/i },
]

/**
 * 按关键词判断一条追问属于哪一类。
 * @param text 评论正文
 * @returns 三类之一；三类都不命中时归为澄清，因为提问是最常见的追问形态。
 */
export function classifyFollowup(text: string): FollowupKind {
  for (const rule of FOLLOWUP_PATTERNS) if (rule.pattern.test(text)) return rule.kind
  return 'clarification'
}

/**
 * 数出一批评审评论里的追问，并按类累加。
 * @param comments 同一个合并请求的评论，顺序不限
 * @param since 只数这个时刻之后产生的评论，通常是评审入库的时间
 * @param agent 评审账号本身，它的评论不算追问
 * @returns 总数、三类计数与最近一次追问时间
 */
export function countFollowups(comments: readonly FollowupComment[], options: { since: string; agent: string }): ReviewFollowups {
  const since = Date.parse(options.since)
  const agent = options.agent.toLowerCase()
  const counted: FollowupComment[] = []
  for (const comment of comments) {
    if (comment.author.toLowerCase() === agent) continue
    const at = Date.parse(comment.at)
    if (!Number.isFinite(at) || !Number.isFinite(since) || at <= since) continue
    counted.push(comment)
  }
  const total = counted.length
  const tally: Record<FollowupKind, number> = { clarification: 0, challenge: 0, addition: 0 }
  for (const comment of counted) tally[classifyFollowup(comment.text)] += 1
  const lastAt = counted.map(comment => comment.at).sort().at(-1)
  return {
    total,
    clarification: tally.clarification,
    challenge: tally.challenge,
    addition: tally.addition,
    ...(lastAt ? { lastAt } : {}),
  }
}

/** 是否已经有追问采集结果。没有采集时整块缺省，指标里按未采集处理。 */
export const hasFollowups = (value: ReviewFollowups | undefined): value is ReviewFollowups => value !== undefined

/**
 * 数出追问，并把这批追问的原文一并带出，供面板显示。
 *
 * 计数与分类的规则和 `countFollowups` 完全一致，只是额外保留正文（每条截断五百字、最多二十条）。
 * @param comments 同一个合并请求的评论
 * @param options 起始时间与评审账号
 */
export function collectFollowups(comments: readonly FollowupComment[], options: { since: string; agent: string }): ReviewFollowups {
  const counts = countFollowups(comments, options)
  const since = Date.parse(options.since)
  const agent = options.agent.toLowerCase()
  const items = comments
    .filter(comment => comment.author.toLowerCase() !== agent)
    .filter(comment => {
      const at = Date.parse(comment.at)
      return Number.isFinite(at) && Number.isFinite(since) && at > since
    })
    .sort((left, right) => left.at.localeCompare(right.at))
    .slice(-20)
    .map(comment => ({ author: comment.author, at: comment.at, kind: classifyFollowup(comment.text),
      text: comment.text.length > 500 ? `${comment.text.slice(0, 500)}…` : comment.text }))
  return { ...counts, ...(items.length ? { items } : {}) }
}