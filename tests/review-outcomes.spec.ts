import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Store } from '../src/app/store.ts'
import { readReviewFindings, saveReviewFindings, saveReviewOutcome } from '../src/app/views/review-findings.ts'
import { reviewFindingMetrics } from '../src/review/metrics.ts'
import { OUTCOME_WINDOWS, earliestOutcomeAt, latestOutcome, outcomeWindowOpen } from '../src/review/outcomes.ts'

const head = 'ba4ac0adb6df9b45f801a49a323cd81fa72c4c1e'
const base = '95341af90570b2ab9779215123da35734646aa6f'
const repo = 'TokensService/agentic-xds'

let directory: string
let store: Store
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'review-outcomes-'))
  store = new Store(join(directory, 'orchestrator.sqlite'))
  saveReviewFindings(store, { repo, pr: 53, payload: { review: { head, base, verdict: 'needs_fix' }, findings: [] } })
})
afterEach(() => {
  store.close()
  rmSync(directory, { recursive: true, force: true })
})

it('窗口按合并时刻往后推：回滚七天、回归十四天、事故三十天', () => {
  expect(OUTCOME_WINDOWS).toEqual({ recurrence: 14, regression: 14, rollback: 7, incident: 30 })
  const closedAt = '2026-12-03T10:00:00.000Z'
  expect(earliestOutcomeAt('rollback', closedAt)).toBe('2026-12-10T10:00:00.000Z')
  expect(outcomeWindowOpen('rollback', closedAt, Date.parse('2026-12-10T09:59:59.000Z'))).toBe(false)
  expect(outcomeWindowOpen('rollback', closedAt, Date.parse('2026-12-10T10:00:00.000Z'))).toBe(true)
})

it('窗口未满时拒绝录入，消息写明最早可录日期', () => {
  expect(() => saveReviewOutcome(store, { repo, pr: 53, head, metric: 'incident', happened: false, by: 'panel',
    closedAt: '2026-12-03T10:00:00.000Z', now: Date.parse('2026-12-04T10:00:00.000Z') }))
    .toThrow(/2027-01-02/)
})

it('窗口满了之后可以录入，并按项取最近一条', () => {
  const closedAt = '2026-12-03T10:00:00.000Z'
  const now = Date.parse('2026-12-11T10:00:00.000Z')
  saveReviewOutcome(store, { repo, pr: 53, head, metric: 'rollback', happened: false, by: 'panel', closedAt, now })
  const saved = saveReviewOutcome(store, { repo, pr: 53, head, metric: 'rollback', happened: true, by: 'panel', note: '后来又回滚了', closedAt, now })
  expect(saved.revision).toBe(3)
  const [row] = readReviewFindings(store, repo, 53)
  expect(latestOutcome(row!.outcomes, 'rollback')).toMatchObject({ happened: true, note: '后来又回滚了' })
})

// 一条评审对同一项只算一次样本：多次录入取最近一条。
const row = (index: number) => ({
  findings: [] as const,
  outcomes: [
    { metric: 'regression' as const, happened: true, at: '2026-12-19T00:00:00.000Z', by: 'panel' },
    { metric: 'regression' as const, happened: index === 0, at: '2026-12-20T00:00:00.000Z', by: 'panel' },
  ],
})

it('样本不足时结论是 insufficient，达到二十条才给比例', () => {
  const three = reviewFindingMetrics([row(0), row(1), row(2)])
  expect(three.outcomes.regression).toEqual({ observations: 3, hits: 1, conclusion: 'insufficient', rate: null })
  expect(three.uncollected.some(item => item.key === 'regression')).toBe(false)
  expect(three.uncollected.some(item => item.key === 'incident')).toBe(true)

  const enough = reviewFindingMetrics(Array.from({ length: 20 }, (_, index) => row(index < 5 ? 0 : 1)))
  expect(enough.outcomes.regression.conclusion).toBe('rate')
  expect(enough.outcomes.regression.rate).toBeCloseTo(0.25)
})
