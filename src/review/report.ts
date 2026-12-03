/**
 * 一页汇报：把库里的评审记录整理成一段 Markdown，供人读，也供贴到周报里。
 *
 * 这里只做排版与措辞，数字全部来自 `reviewFindingMetrics`，与面板共用一套口径。
 * 未采集的指标照实写未采集，样本不足的写样本不足，不出现估计值。
 */
import { reviewFindingMetrics, REVIEW_WINDOWS } from './metrics.ts'
import { OUTCOME_METRICS, OUTCOME_WINDOWS, type OutcomeMetric } from './outcomes.ts'
import type { ReviewFollowups, ReviewUsage, StoredReviewFinding } from './records.ts'
import type { OutcomeObservation } from './outcomes.ts'

/** 汇报所需的一行：与库里的评审记录同形，只取汇报要用的字段。 */
export interface ReportRow {
  repo: string
  pr: number
  head: string
  verdict: 'needs_fix' | 'approve' | 'needs_human'
  mode: 'full' | 'incremental'
  round?: number
  findings: readonly StoredReviewFinding[]
  followups?: ReviewFollowups
  usage?: ReviewUsage
  outcomes?: readonly OutcomeObservation[]
  storedAt: string
}

export interface ReportOptions {
  rows: readonly ReportRow[]
  now?: number
  title?: string
}

const percent = (value: number | null): string => value === null ? '无样本' : `${Math.round(value * 100)}%`
const minutes = (ms: number | null): string => ms === null ? '无样本' : `${(ms / 60_000).toFixed(1)} 分钟`
const metricLabel: Record<OutcomeMetric, string> = {
  recurrence: '同一问题再被提出', regression: '回归', rollback: '回滚', incident: '事故',
}

/**
 * 生成一页 Markdown 汇报。
 * @param options 行数据、生成时刻与标题
 */
export function reviewReport(options: ReportOptions): string {
  const now = options.now ?? Date.now()
  const rows = options.rows
  const metrics = reviewFindingMetrics(rows)
  const lines: string[] = []
  const at = new Date(now)
  const stamp = `${at.toISOString().slice(0, 10)} ${at.toISOString().slice(11, 16)}`

  lines.push(`# ${options.title ?? '评审运营汇报'}`, '')
  lines.push(`生成于 ${stamp} UTC。数据来自本机评审记录，未采集的项不填估计值。`, '')

  lines.push('## 总览', '', '| 项 | 值 |', '| --- | --- |')
  lines.push(`| 评审次数 | ${metrics.reviews} |`)
  lines.push(`| 发现条数 | ${metrics.findings} |`)
  lines.push(`| 已判 / 待判 / 暂缓 | ${metrics.judged} / ${metrics.pending} / ${metrics.deferred} |`)
  lines.push(`| 采纳率 | ${percent(metrics.acceptance)}（成立 ${metrics.confirmed}，共 ${metrics.dispositions ?? 0} 条已判非暂缓） |`)
  lines.push(`| 处置覆盖率 | ${percent(metrics.coverage)}（已判 ${metrics.judged} / 全部 ${metrics.findings}） |`)
  lines.push(`| 追问率 | ${percent(metrics.followups.rate)}（采集 ${metrics.followups.collectedReviews} 次，追问 ${metrics.followups.total} 条，质疑 ${metrics.followups.challenge} 条） |`)
  lines.push(`| 耗时中位数 | ${minutes(metrics.cost.medianDurationMs)}（记账 ${metrics.cost.collectedReviews} 次，平均 ${metrics.cost.meanSessions ?? '无样本'} 个会话，token ${metrics.cost.tokensCollected ? String(Math.round(metrics.cost.meanTokens ?? 0)) : '未采集'}） |`)
  lines.push('')

  lines.push('## 结果指标', '')
  lines.push('| 指标 | 样本 | 结论 | 窗口 |', '| --- | --- | --- | --- |')
  for (const metric of OUTCOME_METRICS) {
    const value = metrics.outcomes[metric]
    const conclusion = value.conclusion === 'no-data' ? '无样本'
      : value.conclusion === 'insufficient' ? `样本不足（${value.observations}/${REVIEW_WINDOWS.minDispositions}）`
        : `${percent(value.rate)}（${value.hits}/${value.observations} 发生）`
    lines.push(`| ${metricLabel[metric]} | ${value.observations} | ${conclusion} | ${OUTCOME_WINDOWS[metric]} 天 |`)
  }
  lines.push('')

  if (metrics.uncollected.length > 0) {
    lines.push('## 尚未采集', '', '| 指标 | 窗口 | 最小样本 |', '| --- | --- | --- |')
    for (const item of metrics.uncollected) {
      lines.push(`| ${item.key} | ${item.windowDays === null ? '每次运行' : `${item.windowDays} 天`} | ${item.minimum} |`)
    }
    lines.push('')
  }

  lines.push('## 按合并请求', '', '| 请求 | head | 结论 | 模式 | 发现 | 已判 | 追问 | 耗时 |', '| --- | --- | --- | --- | --- | --- | --- | --- |')
  for (const row of rows) {
    const judged = row.findings.filter(finding => finding.verdict !== undefined && finding.verdict !== 'pending').length
    lines.push([
      `| ${row.repo} #${row.pr}`,
      row.head.slice(0, 8),
      row.verdict,
      row.mode,
      String(row.findings.length),
      String(judged),
      row.followups ? String(row.followups.total) : '未采集',
      row.usage ? `${(row.usage.durationMs / 60_000).toFixed(1)} 分钟` : '未记账',
    ].join(' | ') + ' |')
  }
  lines.push('')

  lines.push('## 口径', '')
  lines.push(`- 采纳率只算有判定的发现，待判与暂缓不进分母。`)
  lines.push(`- 处置覆盖率把暂缓算作已判，因为它已经被人看过。`)
  lines.push(`- 追问率只在采集过追问的评审上算，未采集的不进分母；判定窗口 ${REVIEW_WINDOWS.followupDays} 天。`)
  lines.push(`- 结果指标窗口：回滚 ${OUTCOME_WINDOWS.rollback} 天、回归与再提 ${OUTCOME_WINDOWS.regression} 天、事故 ${OUTCOME_WINDOWS.incident} 天；样本少于 ${REVIEW_WINDOWS.minDispositions} 条不给结论。`)
  lines.push(`- 待判提醒阈值 ${REVIEW_WINDOWS.pendingHours} 小时，暂缓不催。`)
  return lines.join('\n')
}
