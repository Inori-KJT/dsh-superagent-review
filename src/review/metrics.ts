/**
 * 评审发现的过程指标与结果指标窗口。纯函数，面板与服务端共用，避免两边口径各写一份。
 *
 * 口径来自预注册：采纳率只看已判（待判与暂缓不进分母），覆盖率看已判占全部，
 * 结果类指标（复提、回归、回滚、事故、追问、成本）需要事后窗口与人工处置，当前标为未采集。
 */
import type { StoredReviewFinding } from './records.ts'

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
  pending: number
  deferred: number
  confirmed: number
  incorrect: number
  intentional: number
  preexisting: number
  /** 采纳率 = 成立 ÷（成立+误报+有意为之+既有问题）；无样本为 null。 */
  acceptance: number | null
  /** 覆盖率 = 已判 ÷ 全部发现；无发现为 null。 */
  coverage: number | null
  bySeverity: Record<Severity, number>
  /** 平均每次评审的发现条数；无评审为 null。 */
  findingsPerReview: number | null
  uncollected: Uncollected[]
}

const severityOf = (finding: StoredReviewFinding): Severity =>
  (SEVERITIES as readonly string[]).includes(finding.severity) ? finding.severity as Severity : 'nit'

/**
 * 由已入库的发现算出过程指标。
 * @param rows 每次评审一条记录
 */
export function reviewFindingMetrics(rows: ReadonlyArray<{ findings: readonly StoredReviewFinding[] }>): ReviewFindingMetrics {
  const findings = rows.flatMap(row => row.findings)
  const bySeverity: Record<Severity, number> = { blocker: 0, major: 0, minor: 0, nit: 0 }
  const count = { pending: 0, deferred: 0, confirmed: 0, incorrect: 0, intentional: 0, preexisting: 0 }
  for (const finding of findings) {
    bySeverity[severityOf(finding)] += 1
    count[finding.verdict ?? 'pending'] += 1
  }
  const judged = count.confirmed + count.incorrect + count.intentional + count.preexisting + count.deferred
  const dispositions = count.confirmed + count.incorrect + count.intentional + count.preexisting
  return {
    reviews: rows.length,
    findings: findings.length,
    judged,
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
    uncollected: [
      { key: 'recurrence', windowDays: REVIEW_WINDOWS.regressionDays, minimum: REVIEW_WINDOWS.minDispositions },
      { key: 'regression', windowDays: REVIEW_WINDOWS.regressionDays, minimum: REVIEW_WINDOWS.minDispositions },
      { key: 'rollback', windowDays: REVIEW_WINDOWS.rollbackDays, minimum: REVIEW_WINDOWS.minDispositions },
      { key: 'incident', windowDays: REVIEW_WINDOWS.incidentDays, minimum: REVIEW_WINDOWS.minDispositions },
      { key: 'followups', windowDays: REVIEW_WINDOWS.followupDays, minimum: REVIEW_WINDOWS.minDispositions },
      { key: 'cost', windowDays: null, minimum: REVIEW_WINDOWS.minCostRuns },
    ],
  }
}

/** 是否已判：有判定且不是待判。暂缓算已判。 */
export const isJudged = (finding: StoredReviewFinding): boolean =>
  finding.verdict !== undefined && finding.verdict !== 'pending'
