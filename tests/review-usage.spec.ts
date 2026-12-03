import { expect, it } from 'vitest'
import { reviewUsageOf } from '../src/app/review-usage.ts'
import { reviewFindingMetrics } from '../src/review/metrics.ts'
import type { StoredReviewFinding } from '../src/review/records.ts'

const finding = (): StoredReviewFinding => ({ file: 'a.ts', line: 1, severity: 'major', title: '一个发现', fingerprint: 'f1', warnings: [] })

it('没有执行记录时不给成本，表示这轮无法记账', () => {
  expect(reviewUsageOf({ assignments: [] })).toBeUndefined()
})

it('有执行开始时间时记一个会话与耗时', () => {
  const now = Date.parse('2026-12-03T10:00:00.000Z')
  const usage = reviewUsageOf({ assignments: [{ startedAt: '2026-12-03T09:58:00.000Z' }] as never }, now)
  expect(usage).toEqual({ sessions: 1, durationMs: 120_000 })
})

it('开始时间晚于当前时刻时耗时为 0，不出现负数', () => {
  const usage = reviewUsageOf({ assignments: [{ startedAt: '2026-12-03T10:00:05.000Z' }] as never }, Date.parse('2026-12-03T10:00:00.000Z'))
  expect(usage?.durationMs).toBe(0)
})

it('成本只在记过账的评审上聚合，token 缺失不补零', () => {
  const m = reviewFindingMetrics([
    { findings: [finding()], usage: { sessions: 1, durationMs: 60_000 } },
    { findings: [finding()], usage: { sessions: 3, durationMs: 180_000 } },
    { findings: [finding()] },
  ])
  expect(m.cost).toMatchObject({ collectedReviews: 2, sessions: 4, tokensCollected: 0, meanTokens: null })
  expect(m.cost.meanSessions).toBe(2)
  expect(m.cost.medianDurationMs).toBe(120_000)
  expect(m.uncollected.some(item => item.key === 'cost')).toBe(false)
})

it('有 token 时一并统计，未采集清单里不再出现成本', () => {
  const m = reviewFindingMetrics([{ findings: [finding()], usage: { sessions: 1, durationMs: 1000, tokens: 4200 } }])
  expect(m.cost).toMatchObject({ tokensCollected: 1, meanTokens: 4200 })
  expect(m.uncollected.some(item => item.key === 'cost')).toBe(false)
})

it('同一张工单上的第二轮以最近一次投递为起算点，避免把整张工单的寿命算成一轮耗时', () => {
  const now = Date.parse('2026-12-03T10:40:00.000Z')
  const usage = reviewUsageOf({ assignments: [{
    startedAt: '2026-12-03T09:32:00.000Z',
    deliveredAt: '2026-12-03T10:32:00.000Z',
  }] as never }, now)
  expect(usage).toEqual({ sessions: 1, durationMs: 8 * 60_000 })
})
