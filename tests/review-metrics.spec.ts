import { expect, it } from 'vitest'
import { REVIEW_WINDOWS, isJudged, reviewFindingMetrics } from '../src/review/metrics.ts'
import type { StoredReviewFinding } from '../src/review/records.ts'

const finding = (severity: 'blocker' | 'major' | 'minor' | 'nit', verdict?: StoredReviewFinding['verdict']): StoredReviewFinding => ({
  file: `src/${severity}.ts`, line: 1, severity, title: `${severity} 的问题`, fingerprint: `${severity}-${verdict ?? 'none'}`,
  warnings: [], ...(verdict ? { verdict } : {}),
})

it('采纳率只把有判定的发现放进分母，待判与暂缓单独计数', () => {
  const m = reviewFindingMetrics([{ findings: [
    finding('major', 'confirmed'), finding('major', 'confirmed'), finding('minor', 'incorrect'),
    finding('nit', 'intentional'), finding('nit', 'preexisting'), finding('major'),
  ] }])
  expect(m).toMatchObject({ reviews: 1, findings: 6, judged: 5, pending: 1, confirmed: 2, incorrect: 1, intentional: 1, preexisting: 1 })
  expect(m.acceptance).toBeCloseTo(2 / 5)
  expect(m.coverage).toBeCloseTo(5 / 6)
  expect(m.bySeverity).toEqual({ blocker: 0, major: 3, minor: 1, nit: 2 })
})

it('暂缓算已判但不进采纳率分母', () => {
  const m = reviewFindingMetrics([{ findings: [finding('major', 'confirmed'), finding('minor', 'deferred')] }])
  expect(m.judged).toBe(2)
  expect(m.deferred).toBe(1)
  expect(m.acceptance).toBe(1)
  expect(m.coverage).toBe(1)
})

it('没有发现时各项比例返回空而不是零', () => {
  const m = reviewFindingMetrics([])
  expect(m).toMatchObject({ reviews: 0, findings: 0, acceptance: null, coverage: null, findingsPerReview: null })
})

it('把未采集的结果指标连同窗口与最小样本一起列出', () => {
  const keys = reviewFindingMetrics([]).uncollected.map(item => item.key)
  expect(keys).toEqual(['recurrence', 'regression', 'rollback', 'incident', 'followups', 'cost'])
  const cost = reviewFindingMetrics([]).uncollected.find(item => item.key === 'cost')
  expect(cost?.minimum).toBe(REVIEW_WINDOWS.minCostRuns)
  expect(reviewFindingMetrics([]).uncollected.find(item => item.key === 'incident')?.windowDays).toBe(REVIEW_WINDOWS.incidentDays)
})

it('isJudged 只认非待判的判定，暂缓也算已判', () => {
  expect(isJudged(finding('nit'))).toBe(false)
  expect(isJudged(finding('nit', 'pending'))).toBe(false)
  expect(isJudged(finding('nit', 'deferred'))).toBe(true)
  expect(isJudged(finding('nit', 'confirmed'))).toBe(true)
})
