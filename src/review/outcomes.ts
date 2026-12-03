/**
 * 结果指标的窗口与录入。
 *
 * 四项结果（同一问题再被提出、回归、回滚、事故）只能等合并之后按窗口回看，
 * 因此这里只提供两件纯逻辑：窗口是否已满，以及最早可录入的时刻。
 * 录入本身在 views 里做，因为它要读合并时间。
 */
export type OutcomeMetric = 'recurrence' | 'regression' | 'rollback' | 'incident'

export const OUTCOME_METRICS: readonly OutcomeMetric[] = ['recurrence', 'regression', 'rollback', 'incident']

/** 各自的回看窗口，单位天。改这里等于改预注册的统计口径。 */
export const OUTCOME_WINDOWS: Record<OutcomeMetric, number> = {
  recurrence: 14,
  regression: 14,
  rollback: 7,
  incident: 30,
}

/** 一条人工回看记录：某一项在窗口内是否发生。 */
export interface OutcomeObservation {
  metric: OutcomeMetric
  happened: boolean
  /** 录入时刻。 */
  at: string
  /** 录入人。 */
  by: string
  note?: string
}

/** 某一项最早可以录入的时刻；合并时间不可解析时返回 undefined。 */
export function earliestOutcomeAt(metric: OutcomeMetric, closedAt: string): string | undefined {
  const closed = Date.parse(closedAt)
  if (!Number.isFinite(closed)) return undefined
  return new Date(closed + OUTCOME_WINDOWS[metric] * 86_400_000).toISOString()
}

/**
 * 窗口是否已满。
 * @param metric 哪一项结果
 * @param closedAt 合并或关闭的时刻
 * @param now 当前时刻，便于测试注入
 */
export function outcomeWindowOpen(metric: OutcomeMetric, closedAt: string, now = Date.now()): boolean {
  const earliest = earliestOutcomeAt(metric, closedAt)
  return earliest !== undefined && now >= Date.parse(earliest)
}

/** 某一项最近一条录入；没有录入时为 undefined。 */
export function latestOutcome(observations: readonly OutcomeObservation[] | undefined, metric: OutcomeMetric): OutcomeObservation | undefined {
  return [...(observations ?? [])].reverse().find(item => item.metric === metric)
}
