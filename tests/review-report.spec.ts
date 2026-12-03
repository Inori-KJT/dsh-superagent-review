import { expect, it } from 'vitest'
import { reviewReport } from '../src/review/report.ts'
import type { StoredReviewFinding } from '../src/review/records.ts'

const finding = (fingerprint: string, verdict?: StoredReviewFinding['verdict']): StoredReviewFinding => ({
  file: `${fingerprint}.ts`, line: 1, severity: 'major', title: `问题 ${fingerprint}`, fingerprint, warnings: [],
  ...(verdict ? { verdict } : {}),
})

const row = (pr: number) => ({
  repo: 'TokensService/agentic-xds', pr, head: 'abcdef1234', verdict: 'needs_fix' as const, mode: 'full' as const,
  findings: [finding('a', 'confirmed'), finding('b')], storedAt: '2026-12-03T08:00:00.000Z',
})

it('总览用的是与面板同一套口径，未采集与无样本照实写', () => {
  const text = reviewReport({ rows: [row(57)], now: Date.parse('2026-12-03T10:00:00.000Z') })
  expect(text).toContain('# 评审运营汇报')
  expect(text).toContain('| 评审次数 | 1 |')
  expect(text).toContain('| 发现条数 | 2 |')
  expect(text).toContain('| 已判 / 待判 / 暂缓 | 1 / 1 / 0 |')
  expect(text).toContain('| 采纳率 | 100%（成立 1，共 1 条已判非暂缓） |')
  expect(text).toContain('| 处置覆盖率 | 50%')
  expect(text).toContain('追问率 | 无样本')
  expect(text).toContain('耗时中位数 | 无样本')
  expect(text).toContain('token 未采集')
})

it('结果指标按窗口与样本给结论，未采集项单独列一张表', () => {
  const text = reviewReport({ rows: [row(57)], now: Date.parse('2026-12-03T10:00:00.000Z') })
  expect(text).toContain('| 回滚 | 0 | 无样本 | 7 天 |')
  expect(text).toContain('| 事故 | 0 | 无样本 | 30 天 |')
  expect(text).toContain('## 尚未采集')
  expect(text).toContain('| recurrence | 14 天 | 20 |')
})

it('按合并请求逐行列出结论、发现、已判、追问与耗时', () => {
  const text = reviewReport({
    rows: [{ ...row(57), followups: { total: 2, clarification: 1, challenge: 1, addition: 0 },
      usage: { sessions: 1, durationMs: 600_000 } }],
    now: Date.parse('2026-12-03T10:00:00.000Z'),
  })
  expect(text).toContain('| TokensService/agentic-xds #57 | abcdef12 | needs_fix | full | 2 | 1 | 2 | 10.0 分钟 |')
})

it('没有记录时也生成一页，不出现除零与空值错误', () => {
  const text = reviewReport({ rows: [], now: Date.parse('2026-12-03T10:00:00.000Z') })
  expect(text).toContain('| 评审次数 | 0 |')
  expect(text).toContain('采纳率 | 无样本')
  expect(text).not.toContain('NaN')
})
