import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Store } from '../src/app/store.ts'
import { readReviewFindings, saveReviewFindings } from '../src/app/views/review-findings.ts'
import { reviewResultSchema } from '../src/app/tools/executor.ts'
import { parseReviewComment } from '../src/review/findings.ts'

const head = 'ba4ac0adb6df9b45f801a49a323cd81fa72c4c1e'
const base = '95341af90570b2ab9779215123da35734646aa6f'
const repo = 'TokensService/agentic-xds'

let directory: string
let store: Store

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'review-findings-'))
  store = new Store(join(directory, 'orchestrator.sqlite'))
})

afterEach(() => {
  store.close()
  rmSync(directory, { recursive: true, force: true })
})

const payload = (findings: unknown[], extra: Record<string, unknown> = {}) => ({
  review: { head, base, verdict: 'needs_fix', mode: 'full', round: 1, checks: ['bash -n 通过'], gaps: ['真实镜像未构建'], ...extra },
  findings,
})

const finding = {
  file: 'src/inference/scheduler.py',
  line: 1729,
  severity: 'major',
  title: 'native_stop 分支缺少 num_computed_tokens 修正',
  trigger: 'deepseek_v4 与投机解码同时启用',
  outcome: '续跑时 safe_frontier 偏大',
}

it('收下一条评审结果，发现带上指纹，返回的块能再被解析', () => {
  const saved = saveReviewFindings(store, { repo, pr: 53, ticketId: 't1', payload: payload([finding]) })
  expect(saved).toMatchObject({ stored: true, repository: repo.toLowerCase(), pr: 53, head, base, verdict: 'needs_fix', added: 1, findings: 1, revision: 1 })
  expect(saved.warnings).toEqual([])
  const [record] = readReviewFindings(store, repo, 53)
  expect(record?.findings[0]?.fingerprint).toMatch(/^[0-9a-f]{16}$/)
  expect(record?.ticketId).toBe('t1')
  const parsed = parseReviewComment(saved.block)
  expect(parsed.ok).toBe(true)
  if (!parsed.ok) return
  expect(parsed.value.findings).toHaveLength(1)
  expect(parsed.value.findings[0]?.line).toBe(1729)
})

it('同一份结果再提交一次只增加修订号，不重复记发现', () => {
  saveReviewFindings(store, { repo, pr: 53, payload: payload([finding]) })
  const again = saveReviewFindings(store, { repo, pr: 53, payload: payload([finding]) })
  expect(again).toMatchObject({ added: 0, findings: 1, revision: 2 })
  expect(readReviewFindings(store, repo, 53)[0]?.findings).toHaveLength(1)
})

it('同一次评审补交新发现时并入旧记录', () => {
  saveReviewFindings(store, { repo, pr: 53, payload: payload([finding]) })
  const second = { ...finding, line: 1770, title: '另一处同类问题' }
  const saved = saveReviewFindings(store, { repo, pr: 53, payload: payload([finding, second]) })
  expect(saved).toMatchObject({ added: 1, findings: 2, revision: 2 })
})

it('缺头部提交号的提交被拒绝，消息说明原因', () => {
  expect(() => saveReviewFindings(store, { repo, pr: 53, payload: { review: { base, verdict: 'approve' }, findings: [] } }))
    .toThrow(/评审结果不合法.*head/s)
})

it('缺 file 或 title 的发现被丢掉，其余照常收下', () => {
  const saved = saveReviewFindings(store, {
    repo, pr: 53, payload: payload([{ line: 1, severity: 'nit' }, finding]),
  })
  expect(saved.findings).toBe(1)
})

it('结论与发现不自洽时把提示带回来', () => {
  const saved = saveReviewFindings(store, { repo, pr: 53, payload: payload([finding], { verdict: 'approve' }) })
  expect(saved.warnings.join()).toContain('建议核对结论')
})

it('读取时按仓库、请求号与提交号收窄', () => {
  saveReviewFindings(store, { repo, pr: 53, payload: payload([finding]) })
  saveReviewFindings(store, { repo, pr: 54, payload: payload([finding]) })
  expect(readReviewFindings(store, repo)).toHaveLength(2)
  expect(readReviewFindings(store, repo, 53)).toHaveLength(1)
  expect(readReviewFindings(store, repo, 53, head)).toHaveLength(1)
  expect(readReviewFindings(store, repo, 53, base)).toHaveLength(0)
  expect(readReviewFindings(store, 'Other/repo')).toHaveLength(0)
})

it('工具形状接受最小提交，拒绝了非法的结论取值', () => {
  expect(reviewResultSchema.safeParse({ review: { head, base, verdict: 'needs_fix' }, findings: [{ file: 'a.ts', title: '一个题' }] }).success).toBe(true)
  expect(reviewResultSchema.safeParse({ review: { head, base, verdict: '合并' } }).success).toBe(false)
})
