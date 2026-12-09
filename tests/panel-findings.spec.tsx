// @vitest-environment jsdom
// 评审运营页上入库发现的那一块：卡片、分维度筛选、先选再备注再提交、撤销与改判历史。
import { expect, it } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { all, click, mount, settle, tab, text, type, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()

const path = 'src/inference/vllm_xds/vllm_xds_patch/vllm_xds_patch/vllm/v1/core/sched/scheduler.py'
const base = {
  repo: 'tokensservice/agentic-xds',
  pr: 53,
  head: 'ba4ac0adb6df9b45f801a49a323cd81fa72c4c1e',
  base: '95341af90570b2ab9779215123da35734646aa6f',
  verdict: 'needs_fix' as const,
  mode: 'incremental' as const,
  round: 2,
  checks: ['bash -n 11/11 通过'],
  gaps: ['真实 buildx 未在本环境验证'],
  storedAt: '2026-12-03T08:00:00Z',
  ticketId: '7f3ead9b8b5c688b99540e8fb10b0126',
}
const finding = {
  file: path, line: 1729, severity: 'major' as const,
  title: 'native_stop 分支缺少 num_computed_tokens 修正',
  trigger: 'deepseek_v4 与投机解码同时启用且一步返回多个 token',
  outcome: '被裁掉的 token 仍计入 num_computed_tokens',
  detail: '本仓库不创建可续跑会话，因此当前部署下不显现。'.repeat(12),
  fingerprint: 'd80504cffbe93715', warnings: [], confidence: 'high' as const,
}
const open = { ...base, revision: 2, counts: { pending: 1, confirmed: 0, incorrect: 0, intentional: 0, preexisting: 0, deferred: 0 },
  findings: [finding] }
const judged = { ...base, revision: 3, counts: { pending: 0, confirmed: 1, incorrect: 0, intentional: 0, preexisting: 0, deferred: 0 },
  findings: [{ ...finding, verdict: 'confirmed' as const, verdictBy: 'panel', verdictAt: '2026-12-03T08:05:00.000Z',
    verdictReason: '按上游源码复核成立',
    history: [{ verdict: 'confirmed' as const, by: 'panel', at: '2026-12-03T08:05:00.000Z', note: '按上游源码复核成立' }] }] }

it('面板不再提供任何批复控件，只展示票数与评论编号', async () => {
  server.reviewFindings = [{ ...open, findings: [{ ...finding, commentId: '207650858',
    reaction: { state: 'pending' as const, like: 0, dislike: 0, observedAt: '2026-12-08T02:00:00.000Z', events: [] } }] }]
  await mount()
  await click(tab(zh['tab.review']))
  await settle()
  // 没有任何判定按钮、备注框或提交按钮
  expect(all('.dt-rf-actions .dt-pill')).toHaveLength(0)
  expect(document.querySelector('.dt-rf-note textarea')).toBeNull()
  // 显示票数与只读说明
  expect(text()).toContain('赞 0 · 踩 0')
  expect(text()).toContain(zh['reviewFindings.panelReadOnly'])
  expect(text()).toContain(zh['reviewFindings.attitudeLabel'])
  expect(text()).toContain(zh['reviewFindings.modelVerdictLabel'])
  // 有评论编号时给出跳转链接
  expect(all('.dt-rf-actions a').some(link => link.textContent?.includes('207650858'))).toBe(true)
})

it('已判的卡片仍显示判定历史，但不提供撤销与改判入口', async () => {
  server.reviewFindings = [judged]
  await mount()
  await click(tab(zh['tab.review']))
  await settle()
  expect(all('.dt-rf-actions .dt-pill')).toHaveLength(0)
  expect(all('.dt-rf-actions button').some(button => button.textContent === zh['reviewFindings.undo'])).toBe(false)
  // 老判定收进历史区，且没有行内评论时说清无法表态
  expect(text()).toContain(zh['reviewFindings.legacyVerdict'])
  expect(text()).toContain(zh['reviewFindings.noComment'])
  await click(all('.dt-rf-history-toggle')[0]!)
  await settle()
  expect(text()).toContain('按上游源码复核成立')
})

it('严重度与判定分两行筛选，筛不到时说明原因', async () => {  server.reviewFindings = [open]
  await mount()
  await click(tab(zh['tab.review']))
  await settle()
  const rows = all('.dt-rf-filter-row')
  expect(rows.length).toBe(3)
  await click(all('.dt-rf-filter-row')[0]!.querySelectorAll<HTMLElement>('.dt-pill')[0]!)
  await settle()
  expect(all('.dt-rf-card')).toHaveLength(0)
  expect(text()).toContain(zh['reviewFindings.noMatch'])
})

it('首页顶部提示超过六小时未判的发现，并说明暂缓的不催', async () => {
  server.reviewPending = { pending: 2, deferred: 1, overdue: 1, oldestAt: '2026-12-03T08:00:00.000Z', thresholdHours: 6 }
  await mount()
  expect(text()).toContain(zh['reviewDueTitle'])
  expect(text()).toContain('超过 6 小时没有判决')
  expect(text()).toContain('暂缓')
  expect(all('.dt-rf-due')).toHaveLength(1)
})

it('过程指标只报已采集的量，未采集的结果指标列出窗口与最小样本', async () => {
  server.reviewFindings = [open]
  await mount()
  await click(tab(zh['tab.review']))
  await settle()
  expect(text()).toContain(zh['reviewFindings.metrics'])
  expect(text()).toContain(zh['reviewFindings.noData'])
  expect(text()).toContain('0%')
  const rows = document.querySelectorAll('.dt-rf-uncollected tbody tr')
  expect(rows).toHaveLength(6)
  expect(text()).toContain('30 天')
  expect(text()).toContain('14 天')
})

it('发现行头显示追问采集结果或未采集状态', async () => {
  server.reviewFindings = [{ ...open, followups: { total: 2, clarification: 1, challenge: 1, addition: 0 } }]
  await mount()
  await click(tab(zh['tab.review']))
  await settle()
  expect(text()).toContain('追问 2 · 质疑 1')
  expect(all('.dt-rf-actions').length).toBeGreaterThan(0)
})

it('按仓库筛选：两个仓库时出现切换按钮，点一个只剩那个仓库的记录', async () => {
  const other = { ...open, repo: 'inori-kjt/review-test-for-codex-on-ttdev', pr: 18, head: '2150ab880a932e699e784587099585f1a86ebef2' }
  server.reviewFindings = [open, other]
  await mount()
  await click(tab(zh['tab.review']))
  await settle()
  const chips = all('.dt-rf-filter-row')[0]!.querySelectorAll<HTMLElement>('.dt-pill')
  expect([...chips].map(chip => chip.textContent)).toEqual([
    `${zh['reviewFindings.all']} 2`,
    'inori-kjt/review-test-for-codex-on-ttdev 1',
    'tokensservice/agentic-xds 1',
  ])
  await click([...chips][1]!)
  await settle()
  expect(text()).toContain('inori-kjt/review-test-for-codex-on-ttdev')
  expect(text()).not.toContain('tokensservice/agentic-xds #53')
})
