/** 评审发现的入库形态。与 src/review/findings.ts 的解析结果共用字段，另外带稳定身份与轮次信息。 */
import type { ParsedFinding, ParsedReview } from './findings.ts'

/** 一条发现的人工判定。没有判决时视为待定。 */
export type FindingVerdict = 'pending' | 'confirmed' | 'incorrect' | 'intentional' | 'preexisting' | 'deferred'

/** 一次判决变更，按时间累积，最新的在后。 */
export interface VerdictChange {
  verdict: FindingVerdict
  by: string
  at: string
  /** 判定人写的备注，可空。 */
  note?: string
}

/** 入库的一条发现：解析结果加上指纹，以及人的判决与判决历史。 */
export interface StoredReviewFinding extends ParsedFinding {
  fingerprint: string
  /** 人的判定；缺省表示还没有人看。 */
  verdict?: FindingVerdict
  /** 判定人，由面板写入。 */
  verdictBy?: string
  verdictAt?: string
  verdictReason?: string
  /** 每次改判都追加一条，撤销也记一条。 */
  history?: VerdictChange[]
  /** 这条发现那条行内评论的编号。 */
  commentId?: string
  /** 第三阶段预留：这条发现所在的代码位置后来是否被提交改动。 */
  fix?: { commit?: string; at?: string; state?: 'changed' | 'unchanged' | 'unknown' }
  /** 这条发现自己那条行内评论上的表态（第三个时段起有值）。 */
  reaction?: ReactionSummary
}

/** 三态表态的合成结果与观察历史。 */
export interface ReactionSummary {
  /** 当前的合成状态：赞多认同、踩多不认同、相等待处理。 */
  state: import('./reactions.ts').ReactionState
  /** 赞的票数；早期记录没有这个字段，按 0 处理。 */
  like?: number
  /** 踩的票数；早期记录没有这个字段，按 0 处理。 */
  dislike?: number
  /** 最后一次起作用的表态人。 */
  by?: string
  /** 由表态编号解出的时刻。 */
  at?: string
  /** 原始表情名，便于将来扩展。 */
  emojiName?: string
  /** 我们最后一次观察到它的时刻。 */
  observedAt: string
  /** 每次出现与消失都记一条。 */
  events: import('./reactions.ts').ReactionEvent[]
  /** 上一次读到的表态快照，用来算增量；不写进面板。 */
  items?: import('./reactions.ts').ReactionItem[]
}

/** 评审锚点评论：一次评审在会话层的入口，表态挂在它上面即视为整批。 */
export interface ReviewCommentRef extends ReactionSummary {
  /** 锚点评论编号。 */
  commentId: string
  /** 锚点评论地址。 */
  url?: string
}

/** 一次评审的成本记账。取不到的项不写，读的一方按未采集处理。 */
export interface ReviewUsage {
  /** 这次评审起的 DSH 会话数。 */
  sessions: number
  /** 累计回合数；宿主不提供时不写。 */
  turns?: number
  /** 从开工到收工的毫秒数。 */
  durationMs: number
  /** 模型 token 用量；宿主不提供时不写。 */
  tokens?: number
}

/** 追问：审核评论发出之后，人在同一线程里的消息。 */
export interface ReviewFollowups {
  total: number
  /** 澄清事实的追问。 */
  clarification: number
  /** 质疑结论的追问。 */
  challenge: number
  /** 要求补充证据或扩大范围的追问。 */
  addition: number
  /** 最近一次追问的时间。 */
  lastAt?: string
  /** 追问原文，按时间正序，最多二十条，每条截断五百字。 */
  items?: FollowupItem[]
}

/** 一条追问的正文与分类。 */
export interface FollowupItem {
  author: string
  at: string
  /** 分类：澄清、质疑、补充。 */
  kind: string
  /** 原文，可能被截断。 */
  text: string
}

/** 一次评审在库里的形态：一个仓库加一个请求号加一个提交号对应一条记录。 */
export interface ReviewFindingRecord {
  repo: string
  pr: number
  head: string
  base: string
  /** 增量复审的起点：上一轮的 head。大点五只留字段，不参与计算，也不在页面展示。 */
  since?: string
  /** 成本记账；没有采集时整块缺省。 */
  usage?: ReviewUsage
  /** 追问计数；没有采集时整块缺省。 */
  followups?: ReviewFollowups
  /** 锚点评论与整批表态。 */
  review?: ReviewCommentRef
  /** 观察到的合并或关闭时刻。 */
  mergedAt?: string
  /** 合并那一刻的三态快照，之后的新表态不再改动它。 */
  stateAtMerge?: import('./reactions.ts').ReactionState
  /** 第二阶段预留：风险分档与质量闸结果。当前不写入，只留形状。 */
  quality?: { level?: 'low' | 'medium' | 'high'; passed?: boolean; reasons?: string[] }
  /** 第三阶段预留：这次评审关联到的修复提交。当前不写入。 */
  fix?: { commit?: string; at?: string; state?: 'changed' | 'unchanged' | 'unknown' }
  /** 合并之后的人工回看记录：四项结果各自是否在窗口内发生。 */
  outcomes?: import('./outcomes.ts').OutcomeObservation[]
  /** 合并请求的网页地址，面板用它做跳转；来源没有给出时可缺省。 */
  url?: string
  verdict: ParsedReview['review']['verdict']
  mode: ParsedReview['review']['mode']
  round?: number
  checks: string[]
  gaps: string[]
  findings: StoredReviewFinding[]
  ticketId?: string
  storedAt: string
  revision: number
}
