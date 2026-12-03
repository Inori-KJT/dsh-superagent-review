import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Store } from '../src/app/store.ts'
import { readReviewFindings, saveReviewFindings, listReviewFindings, saveReviewVerdict } from '../src/app/views/review-findings.ts'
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

it('面板给一条发现下判决后，计数与修订号都跟着变', () => {
  const saved = saveReviewFindings(store, { repo, pr: 53, payload: payload([finding]) })
  const [before] = listReviewFindings(store, repo)
  expect(before?.counts.pending).toBe(1)
  const fingerprint = before!.findings[0]!.fingerprint
  const result = saveReviewVerdict(store, { repo, pr: 53, head, fingerprint, verdict: 'confirmed', by: 'panel', revision: saved.revision })
  expect(result.revision).toBe(saved.revision + 1)
  const [after] = listReviewFindings(store, repo)
  expect(after?.counts.confirmed).toBe(1)
  expect(after?.counts.pending).toBe(0)
  expect(after?.findings[0]).toMatchObject({ verdict: 'confirmed', verdictBy: 'panel' })
})

it('版本对不上时拒绝写入，提示刷新', () => {
  saveReviewFindings(store, { repo, pr: 53, payload: payload([finding]) })
  const [row] = listReviewFindings(store, repo)
  expect(() => saveReviewVerdict(store, { repo, pr: 53, head, fingerprint: row!.findings[0]!.fingerprint,
    verdict: 'incorrect', by: 'panel', revision: 99 })).toThrow(/刷新/)
})

it('指纹不在记录里时拒绝写入', () => {
  const saved = saveReviewFindings(store, { repo, pr: 53, payload: payload([finding]) })
  expect(() => saveReviewVerdict(store, { repo, pr: 53, head, fingerprint: 'deadbeefdeadbeef',
    verdict: 'incorrect', by: 'panel', revision: saved.revision })).toThrow(/不在当前记录/)
})

it('没有记录时拒绝写入', () => {
  expect(() => saveReviewVerdict(store, { repo, pr: 9, head, fingerprint: 'x', verdict: 'confirmed', by: 'panel', revision: 1 }))
    .toThrow(/没有这次评审的记录/)
})

it('不传预留字段时记录形状与旧版一致，不出现空对象', () => {
  const saved = saveReviewFindings(store, { repo, pr: 53, payload: payload([finding]) })
  expect(saved.findings).toBe(1)
  const [row] = readReviewFindings(store, repo, 53)
  expect(row && 'since' in row).toBe(false)
  expect(row && 'usage' in row).toBe(false)
  expect(row && 'followups' in row).toBe(false)
})

it('预留字段可写入，且之后的提交不会再带上时保留旧值', () => {
  saveReviewFindings(store, { repo, pr: 53, payload: payload([finding]),
    since: 'aaaaaaaabbbbbbbb', usage: { sessions: 3, durationMs: 90_000 }, followups: { total: 2, clarification: 1, challenge: 1, addition: 0 } })
  let [row] = readReviewFindings(store, repo, 53)
  expect(row?.since).toBe('aaaaaaaabbbbbbbb')
  expect(row?.usage).toMatchObject({ sessions: 3, durationMs: 90_000 })
  expect(row?.followups).toMatchObject({ total: 2, challenge: 1 })
  saveReviewFindings(store, { repo, pr: 53, payload: payload([finding]) })
  ;[row] = readReviewFindings(store, repo, 53)
  expect(row?.since).toBe('aaaaaaaabbbbbbbb')
  expect(row?.usage?.sessions).toBe(3)
  expect(row?.followups?.total).toBe(2)
})

it('判决接口的判定人可传入，写了谁就记谁', () => {
  const saved = saveReviewFindings(store, { repo, pr: 53, payload: payload([finding]) })
  const [row] = listReviewFindings(store, repo)
  saveReviewVerdict(store, { repo, pr: 53, head, fingerprint: row!.findings[0]!.fingerprint,
    verdict: 'confirmed', by: 'alice', note: '看过上游源码', revision: saved.revision })
  const [after] = listReviewFindings(store, repo)
  expect(after?.findings[0]?.verdictBy).toBe('alice')
  expect(after?.findings[0]?.history?.[0]?.by).toBe('alice')
})
