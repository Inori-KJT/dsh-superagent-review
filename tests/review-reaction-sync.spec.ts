import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Store } from '../src/app/store.ts'
import { readReviewFindings, reviewPendingSummary, saveReviewFindings } from '../src/app/views/review-findings.ts'
import { saveReviewComment, syncFindingReactions, syncReviewReactions } from '../src/app/views/review-reactions.ts'
import { reactionTime } from '../src/review/reactions.ts'

const repo = 'TokensService/agentic-xds'
const head = 'ba4ac0adb6df9b45f801a49a323cd81fa72c4c1e'
const base = '95341af90570b2ab9779215123da35734646aa6f'

let directory: string
let store: Store
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'review-reactions-'))
  store = new Store(join(directory, 'orchestrator.sqlite'))
  saveReviewFindings(store, { repo, pr: 57, payload: { review: { head, base, verdict: 'needs_fix' },
    findings: [{ file: 'a.py', line: 3, severity: 'major', title: '金额等于门槛时被拒绝' }] } })
})
afterEach(() => {
  store.close()
  rmSync(directory, { recursive: true, force: true })
})

const item = (id: string, emojiName = 'like', login = 'Inori-KJT') =>
  ({ reactionId: id, emojiName, login, at: reactionTime(id) ?? '' })

it('没有锚点评论时拒绝同步，提示先刷新让程序找到评论', () => {
  expect(() => syncReviewReactions(store, { repo, pr: 57, head, items: [] })).toThrow(/先刷新/)
})

it('记下锚点评论后，赞变成认同并写一条历史', () => {
  saveReviewComment(store, { repo, pr: 57, head, commentId: '205724942', url: 'https://gitcode.com/x/merge_requests/57#note_1' })
  const like = item('6b166331fd132d559fe962b6')
  const result = syncReviewReactions(store, { repo, pr: 57, head, items: [like], now: Date.parse('2026-12-07T08:00:00.000Z') })
  expect(result).toMatchObject({ state: 'accepted', by: 'Inori-KJT', added: 1, removed: 0 })
  const [record] = readReviewFindings(store, repo, 57)
  expect(record?.review).toMatchObject({ commentId: '205724942', state: 'accepted', at: '2026-12-07T07:41:37.000Z' })
  expect(record?.review?.events).toHaveLength(1)
  expect(record?.review?.events?.[0]).toMatchObject({ kind: 'add', emojiName: 'like', observedAt: '2026-12-07T08:00:00.000Z' })
})

it('同一快照再同步一次不产生新历史，只有撤销才会产生', () => {
  saveReviewComment(store, { repo, pr: 57, head, commentId: '1' })
  const like = item('6b166331fd132d559fe962b6')
  syncReviewReactions(store, { repo, pr: 57, head, items: [like] })
  const again = syncReviewReactions(store, { repo, pr: 57, head, items: [like] })
  expect(again).toMatchObject({ added: 0, removed: 0, state: 'accepted' })
  const cancelled = syncReviewReactions(store, { repo, pr: 57, head, items: [] })
  expect(cancelled).toMatchObject({ added: 0, removed: 1, state: 'pending' })
  const [record] = readReviewFindings(store, repo, 57)
  expect(record?.review?.events?.map(event => event.kind)).toEqual(['add', 'remove'])
})

it('赞与踩并存时按多数决，平票回到待处理', () => {
  saveReviewComment(store, { repo, pr: 57, head, commentId: '1' })
  syncReviewReactions(store, { repo, pr: 57, head,
    items: [item('6b16633ce57c950ef3a6c097', 'like'), item('6b16648ed9bace0b1f5c2a80', 'dislike')] })
  let [record] = readReviewFindings(store, repo, 57)
  expect(record?.review).toMatchObject({ state: 'pending', like: 1, dislike: 1 })
  // 再来一个踩，踩多则回到不认同
  syncReviewReactions(store, { repo, pr: 57, head,
    items: [item('6b16633ce57c950ef3a6c097', 'like'), item('6b16648ed9bace0b1f5c2a80', 'dislike'),
      item('6b166490d3a3762bbd9783fa', 'dislike', 'bob')] })
  ;[record] = readReviewFindings(store, repo, 57)
  expect(record?.review).toMatchObject({ state: 'rejected', like: 1, dislike: 2 })
})

it('合并之后第一次同步冻结当时的三态，之后的新表态不改它', () => {
  saveReviewComment(store, { repo, pr: 57, head, commentId: '1' })
  syncReviewReactions(store, { repo, pr: 57, head, items: [item('6b166331fd132d559fe962b6')], closedAt: '2026-12-03T10:12:13.000Z' })
  let [record] = readReviewFindings(store, repo, 57)
  expect(record).toMatchObject({ mergedAt: '2026-12-03T10:12:13.000Z', stateAtMerge: 'accepted' })
  syncReviewReactions(store, { repo, pr: 57, head, items: [item('6b166490d3a3762bbd9783fa', 'dislike')], closedAt: '2026-12-03T10:12:13.000Z' })
  ;[record] = readReviewFindings(store, repo, 57)
  expect(record?.stateAtMerge).toBe('accepted')
  expect(record?.review?.state).toBe('rejected')
})

it('单条发现上的表态独立记账，不影响整批', () => {
  saveReviewComment(store, { repo, pr: 57, head, commentId: '1' })
  const [row] = readReviewFindings(store, repo, 57)
  const fingerprint = row!.findings[0]!.fingerprint
  const result = syncFindingReactions(store, { repo, pr: 57, head, fingerprint, items: [item('6b166490d3a3762bbd9783fa', 'dislike')] })
  expect(result).toMatchObject({ state: 'rejected', by: 'Inori-KJT' })
  const [after] = readReviewFindings(store, repo, 57)
  expect(after?.findings[0]?.reaction).toMatchObject({ state: 'rejected', emojiName: 'dislike' })
  expect(after?.review?.state).toBe('pending')
})

it('有了点赞的发现不再进入待判提醒', () => {
  // 刚入库时没有任何表态，算一条待处理
  expect(reviewPendingSummary(store).pending).toBe(1)
  saveReviewComment(store, { repo, pr: 57, head, commentId: '1' })
  const [row] = readReviewFindings(store, repo, 57)
  syncFindingReactions(store, { repo, pr: 57, head, fingerprint: row!.findings[0]!.fingerprint,
    items: [item('6b166331fd132d559fe962b6')] })
  // 点过赞之后，提醒不再催这一条
  expect(reviewPendingSummary(store).pending).toBe(0)
  // 平票回到待处理时，它又被算进来
  syncFindingReactions(store, { repo, pr: 57, head, fingerprint: row!.findings[0]!.fingerprint,
    items: [item('6b166331fd132d559fe962b6'), item('6b166490d3a3762bbd9783fa', 'dislike', 'bob')] })
  expect(reviewPendingSummary(store).pending).toBe(1)
})
