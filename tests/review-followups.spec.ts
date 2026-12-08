import { expect, it } from 'vitest'
import { classifyFollowup, collectFollowups, countFollowups } from '../src/review/followups.ts'
import { reviewFindingMetrics } from '../src/review/metrics.ts'
import type { StoredReviewFinding } from '../src/review/records.ts'

const finding = (): StoredReviewFinding => ({ file: 'a.ts', line: 1, severity: 'major', title: '一个发现', fingerprint: 'f1', warnings: [] })

it('按关键词分出三类追问，判不出的归到澄清', () => {
  expect(classifyFollowup('这条不成立吧，代码里已经有判空了')).toBe('challenge')
  expect(classifyFollowup('are you sure this is a false positive?')).toBe('challenge')
  expect(classifyFollowup('另外还有个地方也想看看')).toBe('addition')
  expect(classifyFollowup('one more thing: the retry path')).toBe('addition')
  expect(classifyFollowup('你指的是哪一行？')).toBe('clarification')
  expect(classifyFollowup('随便说一句')).toBe('clarification')
})

it('只数评审之后、非评审账号本人发的人类评论', () => {
  const comments = [
    { author: 'agent-bot', at: '2026-12-03T08:00:01Z', text: '这是机器人自己' },
    { author: 'alice', at: '2026-12-03T07:00:00Z', text: '评审之前的评论' },
    { author: 'alice', at: '2026-12-03T09:00:00Z', text: '这条不成立吧' },
    { author: 'bob', at: '2026-12-03T09:30:00Z', text: '你指的是哪一行？' },
  ]
  const counted = countFollowups(comments, { since: '2026-12-03T08:00:00Z', agent: 'Agent-Bot' })
  expect(counted).toMatchObject({ total: 2, challenge: 1, clarification: 1, addition: 0, lastAt: '2026-12-03T09:30:00Z' })
})

it('没有追问时返回全零，不写最近时间', () => {
  const counted = countFollowups([], { since: '2026-12-03T08:00:00Z', agent: 'agent-bot' })
  expect(counted).toEqual({ total: 0, clarification: 0, challenge: 0, addition: 0 })
})

it('追问采集过之后就不再算未采集，比例只在采集过的评审上算', () => {
  const rows = [
    { findings: [finding()], followups: { total: 2, clarification: 1, challenge: 1, addition: 0 } },
    { findings: [finding()], followups: { total: 0, clarification: 0, challenge: 0, addition: 0 } },
    { findings: [finding()] },
  ]
  const m = reviewFindingMetrics(rows)
  expect(m.followups).toMatchObject({ collectedReviews: 2, total: 2, challenge: 1, reviewsWithFollowups: 1 })
  expect(m.followups.rate).toBeCloseTo(1 / 2)
  expect(m.followups.perReview).toBeCloseTo(1)
  expect(m.uncollected.some(item => item.key === 'followups')).toBe(false)
  expect(m.uncollected.some(item => item.key === 'cost')).toBe(true)
})

it('有成本记账时未采集里不再列成本', () => {
  const m = reviewFindingMetrics([{ findings: [finding()], usage: { sessions: 2, durationMs: 1000 } }])
  expect(m.uncollected.some(item => item.key === 'cost')).toBe(false)
})

it('采集追问时把原话一并带出，每条截断五百字、最多二十条', () => {
  const comments = [
    { author: 'alice', at: '2026-12-03T09:00:00Z', text: '这条不成立吧' },
    { author: 'bob', at: '2026-12-03T09:10:00Z', text: '另外还想看看'.repeat(120) },
  ]
  const collected = collectFollowups(comments, { since: '2026-12-03T08:00:00Z', agent: 'agent-bot' })
  expect(collected.total).toBe(2)
  expect(collected.items).toHaveLength(2)
  expect(collected.items?.[0]).toMatchObject({ author: 'alice', kind: 'challenge' })
  expect(collected.items?.[1]?.text.length).toBe(501)
  expect(collected.items?.[1]?.text.endsWith('…')).toBe(true)
})
