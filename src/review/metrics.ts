/**
 * 评审发现的过程指标与结果指标窗口。纯函数，面板与服务端共用，避免两边口径各写一份。
 *
 * 口径来自预注册：采纳率只看已判（待判与暂缓不进分母），覆盖率看已判占全部，
 * 结果类指标（复提、回归、回滚、事故、追问、成本）需要事后窗口与人工处置，当前标为未采集。
 */
import type { ReviewFollowups, ReviewUsage, StoredReviewFinding } from './records.ts'
import { OUTCOME_METRICS, latestOutcome, type OutcomeMetric, type OutcomeObservation } from './outcomes.ts'

/** 采集口径。改这里等于改预注册，必须同步页面说明。 */
export const REVIEW_WINDOWS = {
  incidentDays: 30,
  regressionDays: 14,
  rollbackDays: 7,
  /** 处置样本少于这个数量时只报无结论。 */
  minDispositions: 20,
  /** 待判提醒的阈值，小时。 */
  pendingHours: 6,
  /** 追问率窗口，天。 */
  followupDays: 3,
  /** 成本样本的最小次数。 */
  minCostRuns: 10,
} as const

const SEVERITIES = ['blocker', 'major', 'minor', 'nit'] as const
type Severity = typeof SEVERITIES[number]

/** 尚未采集的结果指标，以及它将来要用的窗口与最小样本。 */
export interface Uncollected {
  key: 'recurrence' | 'regression' | 'rollback' | 'incident' | 'followups' | 'cost'
  windowDays: number | null
  minimum: number
}

export interface ReviewFindingMetrics {
  reviews: number
  findings: number
  /** 已判：有判定且不是待判，含暂缓。 */
  judged: number
  /** 已判且不是暂缓的条数：采纳率的分母。 */
  dispositions: number
  pending: number
  deferred: number
  confirmed: number
  incorrect: number
  intentional: number
  preexisting: number
  /** 评论区点赞点踩的多数决结果：认同条数。 */
  accepted: number
  /** 评论区多数决为不认同的条数。 */
  rejected: number
  /** 既无认同也无多数不认同的条数。 */
  undecided: number
  /** 态度采纳率 = 认同 ÷（认同+不认同）；无样本为 null。这一条是第一阶段之后的主口径。 */
  attitude: number | null
  /** 态度覆盖率 = （认同+不认同）÷ 全部发现。 */
  attitudeCoverage: number | null  /** 采纳率 = 成立 ÷（成立+误报+有意为之+既有问题）；无样本为 null。 */
  acceptance: number | null
  /** 覆盖率 = 已判 ÷ 全部发现；无发现为 null。 */
  coverage: number | null
  bySeverity: Record<Severity, number>
  /** 平均每次评审的发现条数；无评审为 null。 */
  findingsPerReview: number | null
  /** 追问采集结果；一次都没采集过时 `collectedReviews` 为 0。 */
  followups: FollowupMetrics
  /** 成本：只记会话数与耗时；token 宿主不给就为 null。 */
  cost: CostMetrics
  /** 四项结果指标的人工回看汇总。 */
  outcomes: Record<OutcomeMetric, OutcomeMetricMetrics>
  uncollected: Uncollected[]
}

/** 一项结果指标的样本与结论；样本不足时 conclusion 为 insufficient。 */
export interface OutcomeMetricMetrics {
  observations: number
  hits: number
  conclusion: 'no-data' | 'insufficient' | 'rate'
  rate: number | null
}

/** 成本聚合：只在记过账的评审上算，没记账的不进分母。 */
export interface CostMetrics {
  collectedReviews: number
  /** 会话数合计，用于算平均。 */
  sessions: number
  meanSessions: number | null
  /** 耗时的中位数，毫秒。 */
  medianDurationMs: number | null
  /** 有 token 记录的评审数；为 0 时面板显示未采集。 */
  tokensCollected: number
  meanTokens: number | null
}

/** 追问的聚合：只在采集过的评审上算比例，没采集的不进分母。 */
export interface FollowupMetrics {
  /** 采集过追问的评审次数。 */
  collectedReviews: number
  /** 追问总条数。 */
  total: number
  clarification: number
  challenge: number
  addition: number
  /** 有追问的评审次数。 */
  reviewsWithFollowups: number
  /** 追问率 = 有追问的评审次数 ÷ 采集过的评审次数；无样本为 null。 */
  rate: number | null
  /** 平均每次采集到的追问条数；无样本为 null。 */
  perReview: number | null
}

const severityOf = (finding: StoredReviewFinding): Severity =>
  (SEVERITIES as readonly string[]).includes(finding.severity) ? finding.severity as Severity : 'nit'

/**
 * 由已入库的发现算出过程指标。
 * @param rows 每次评审一条记录
 */
export function reviewFindingMetrics(rows: ReadonlyArray<{ findings: readonly StoredReviewFinding[]; followups?: ReviewFollowups; usage?: ReviewUsage; outcomes?: readonly OutcomeObservation[] }>): ReviewFindingMetrics {
  const findings = rows.flatMap(row => row.findings)
  const bySeverity: Record<Severity, number> = { blocker: 0, major: 0, minor: 0, nit: 0 }
  const count = { pending: 0, deferred: 0, confirmed: 0, incorrect: 0, intentional: 0, preexisting: 0 }
  for (const finding of findings) {
    bySeverity[severityOf(finding)] += 1
    count[finding.verdict ?? 'pending'] += 1
  }
  const judged = count.confirmed + count.incorrect + count.intentional + count.preexisting + count.deferred
  const dispositions = count.confirmed + count.incorrect + count.intentional + count.preexisting
  const attitude = { accepted: 0, rejected: 0, undecided: 0 }
  for (const finding of findings) {
    const state = finding.reaction?.state
    if (state === 'accepted') attitude.accepted += 1
    else if (state === 'rejected') attitude.rejected += 1
    else attitude.undecided += 1
  }
  const followups = followupMetrics(rows)
  const cost = costMetrics(rows)
  const outcomes = outcomeMetrics(rows)
  const uncollected: Uncollected[] = [
    { key: 'recurrence', windowDays: REVIEW_WINDOWS.regressionDays, minimum: REVIEW_WINDOWS.minDispositions },
    { key: 'regression', windowDays: REVIEW_WINDOWS.regressionDays, minimum: REVIEW_WINDOWS.minDispositions },
    { key: 'rollback', windowDays: REVIEW_WINDOWS.rollbackDays, minimum: REVIEW_WINDOWS.minDispositions },
    { key: 'incident', windowDays: REVIEW_WINDOWS.incidentDays, minimum: REVIEW_WINDOWS.minDispositions },
  ]
  // 有回看记录的项算已采集，不再列进未采集清单；样本够不够另由 outcomes 的结论表达。
  for (let index = uncollected.length - 1; index >= 0; index -= 1) {
    if (outcomes[uncollected[index]!.key as OutcomeMetric].observations > 0) uncollected.splice(index, 1)
  }
  // 采集到就不再列入未采集；取不到就留着，不拿估计值补。
  if (followups.collectedReviews === 0) {
    uncollected.push({ key: 'followups', windowDays: REVIEW_WINDOWS.followupDays, minimum: REVIEW_WINDOWS.minDispositions })
  }
  if (!rows.some(row => row.usage !== undefined)) {
    uncollected.push({ key: 'cost', windowDays: null, minimum: REVIEW_WINDOWS.minCostRuns })
  }
  return {
    reviews: rows.length,
    findings: findings.length,
    accepted: attitude.accepted,
    rejected: attitude.rejected,
    undecided: attitude.undecided,
    attitude: attitude.accepted + attitude.rejected > 0 ? attitude.accepted / (attitude.accepted + attitude.rejected) : null,
    attitudeCoverage: findings.length ? (attitude.accepted + attitude.rejected) / findings.length : null,
    judged,
    dispositions,
    pending: count.pending,
    deferred: count.deferred,
    confirmed: count.confirmed,
    incorrect: count.incorrect,
    intentional: count.intentional,
    preexisting: count.preexisting,
    acceptance: dispositions ? count.confirmed / dispositions : null,
    coverage: findings.length ? judged / findings.length : null,
    bySeverity,
    findingsPerReview: rows.length ? findings.length / rows.length : null,
    followups,
    cost,
    outcomes,
    uncollected,
  }
}

/** 只在采集过追问的评审上算比例，没采集的不进分母。 */
function followupMetrics(rows: ReadonlyArray<{ followups?: ReviewFollowups }>): FollowupMetrics {
  const collected = rows.filter(row => row.followups !== undefined)
  const sum = (pick: (value: ReviewFollowups) => number) => collected.reduce((total, row) => total + pick(row.followups!), 0)
  const total = sum(value => value.total)
  const withFollowups = collected.filter(row => (row.followups?.total ?? 0) > 0).length
  return {
    collectedReviews: collected.length,
    total,
    clarification: sum(value => value.clarification),
    challenge: sum(value => value.challenge),
    addition: sum(value => value.addition),
    reviewsWithFollowups: withFollowups,
    rate: collected.length ? withFollowups / collected.length : null,
    perReview: collected.length ? total / collected.length : null,
  }
}

/** 是否已判：有判定且不是待判。暂缓算已判。 */
export const isJudged = (finding: StoredReviewFinding): boolean =>
  finding.verdict !== undefined && finding.verdict !== 'pending'

/** 只在记过账的评审上算成本；token 缺失不补零。 */
function costMetrics(rows: ReadonlyArray<{ usage?: ReviewUsage }>): CostMetrics {
  const collected = rows.filter(row => row.usage !== undefined)
  const durations = collected.map(row => row.usage!.durationMs).sort((a, b) => a - b)
  const tokens = collected.map(row => row.usage!.tokens).filter((value): value is number => typeof value === 'number')
  const median = durations.length
    ? (durations[Math.floor((durations.length - 1) / 2)]! + durations[Math.floor(durations.length / 2)]!) / 2
    : null
  const sessions = collected.reduce((total, row) => total + row.usage!.sessions, 0)
  return {
    collectedReviews: collected.length,
    sessions,
    meanSessions: collected.length ? sessions / collected.length : null,
    medianDurationMs: median,
    tokensCollected: tokens.length,
    meanTokens: tokens.length ? tokens.reduce((a, b) => a + b, 0) / tokens.length : null,
  }
}

/** 四项结果指标：一件发现之后是否再被提出、是否回归、是否回滚、是否出事。 */
function outcomeMetrics(rows: ReadonlyArray<{ outcomes?: readonly OutcomeObservation[] }>): Record<OutcomeMetric, OutcomeMetricMetrics> {
  const result = {} as Record<OutcomeMetric, OutcomeMetricMetrics>
  for (const metric of OUTCOME_METRICS) {
    const observations = rows
      .map(row => latestOutcome(row.outcomes, metric))
      .filter((item): item is OutcomeObservation => item !== undefined)
    const hits = observations.filter(item => item.happened).length
    const conclusion: OutcomeMetricMetrics['conclusion'] = observations.length === 0 ? 'no-data'
      : observations.length < REVIEW_WINDOWS.minDispositions ? 'insufficient' : 'rate'
    result[metric] = {
      observations: observations.length,
      hits,
      conclusion,
      rate: conclusion === 'rate' ? hits / observations.length : null,
    }
  }
  return result
}
