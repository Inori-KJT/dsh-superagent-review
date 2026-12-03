// @vitest-environment jsdom
// 评审运营页上入库发现的那一块：卡片式排版、中文严重度、路径省略、判决回执。
import { expect, it } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { all, click, mount, settle, tab, text, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()

const path = 'src/inference/vllm_xds/vllm_xds_patch/vllm_xds_patch/vllm/v1/core/sched/scheduler.py'
const record = {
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
  revision: 2,
  ticketId: '7f3ead9b8b5c688b99540e8fb10b0126',
  counts: { pending: 1, confirmed: 0, incorrect: 0, intentional: 0, preexisting: 0 },
  findings: [{
    file: path, line: 1729, severity: 'major' as const,
    title: 'native_stop 分支缺少 num_computed_tokens 修正',
    trigger: 'deepseek_v4 与投机解码同时启用且一步返回多个 token',
    outcome: '被裁掉的 token 仍计入 num_computed_tokens',
    detail: '本仓库不创建可续跑会话，因此当前部署下不显现。'.repeat(12),
    fingerprint: 'd80504cffbe93715', warnings: [], confidence: 'high' as const,
  }],
}

usePanel()
it('以卡片列出发现：中文严重度、路径中间省略、长正文可展开，判决后给出回执', async () => {
  server.reviewFindings = [record]
  await mount()
  await click(tab(zh['tab.review']))
  await settle()
  expect(text()).toContain(zh['reviewFindings.title'])
  expect(text()).toContain('重要')
  expect(text()).toContain('…/sched/scheduler.py:1729')
  expect(all('.dt-rf-card')).toHaveLength(1)
  expect(all('.dt-rf-link').some(link => link.textContent === zh['reviewFindings.expand'])).toBe(true)
  await click(all('.dt-rf-actions .dt-pill').find(pill => pill.textContent === zh['reviewFindings.confirmed'])!)
  await settle()
  const put = server.requests.find(request => request.method === 'PUT' && request.path.includes('review-findings/verdict'))
  expect(put?.body).toMatchObject({
    repo: 'tokensservice/agentic-xds', pr: 53, fingerprint: 'd80504cffbe93715', verdict: 'confirmed', revision: 2,
  })
  expect(text()).toContain('已记为成立')
})

it('按严重度与待判筛选，筛不到时说明原因', async () => {
  server.reviewFindings = [record]
  await mount()
  await click(tab(zh['tab.review']))
  await settle()
  await click(all('.dt-rf-filters .dt-pill').find(pill => pill.textContent?.startsWith(zh['reviewFindings.blocker']))!)
  await settle()
  expect(all('.dt-rf-card')).toHaveLength(0)
  expect(text()).toContain(zh['reviewFindings.noMatch'])
})
