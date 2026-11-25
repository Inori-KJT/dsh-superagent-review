import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { reviewRows, saveReviewReplay, saveReviewSample } from '../src/app/views/review.ts'
import { Store } from '../src/app/store.ts'
import { KV } from '../src/kv.ts'
import { reviewMetrics, type ReviewRow } from '../src/review-operations.ts'
import { pullUrl } from '../src/sources/review-evidence.ts'

const url = 'https://gitcode.com/acme/widget/merge_requests/7'
const now = Date.parse('2026-11-25T00:00:00Z')
const row: ReviewRow = { url, head: 'a', openedAt: '2026-10-01', state: 'merged', closedAt: '2026-11-01', runs: [] }
it('canonicalizes API and web URLs and keeps platforms distinct', () => {
  expect(pullUrl('https://gitcode.com/api/v5/repos/Acme/Widget/pulls/7')).toBe(url)
  expect(pullUrl('https://github.com/Acme/Widget/pull/7')).toBe('https://github.com/acme/widget/pull/7')
  expect(pullUrl('https://github.com/Acme/Widget/issues/7')).toBeUndefined()
})
it('excludes stale samples, counts measured zeroes, and uses mature adjudicated outcomes', () => {
  const assessment = {
    revision: 1,
    head: 'a',
    sample: {
      minutes: 0,
      valid: 2,
      dismissed: 1,
      pending: 3,
      expected: 2,
      detected: 1,
      rounds: 2,
      fixed: true,
      escalated: false,
      regression: true,
      falseGreen: false,
    },
  }
  const rs = [
    {
      ...row,
      assessment,
      replays: [
        {
          url,
          revision: 1,
          head: 'a',
          authorModel: 'author',
          reviewerModel: 'reviewer',
          expected: 2,
          detected: 1,
          evidence: 'case',
        },
      ],
    },
    { ...row, head: 'b', assessment },
    { ...row, closedAt: '2026-11-24', assessment: { ...assessment, sample: { minutes: 10, regression: true } } },
    row,
  ]
  expect(reviewMetrics(rs, now)).toMatchObject({
    merged: 4,
    minutes: { median: 5, p95: 10, n: 2 },
    valid: 2,
    dismissed: 1,
    pending: 3,
    expected: 2,
    detected: 1,
    fixes: 1,
    converged: 1,
    gateAudits: 1,
    falseGreen: 0,
    mature: 3,
    regression: [1, 1],
    rollback: [0, 0],
  })
})
it('persists PR samples across restart and checks revision, reviewed head, and evidence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'review-ops-')),
    path = join(dir, 'state.db')
  let db = new Store(path)
  try {
    db.set(KV.review.pulls(url), row)
    const request = { url, head: 'a', revision: 0, sample: { minutes: 15, evidence: 'Reviewer log' } }
    expect(saveReviewSample(db, request)).toEqual({ revision: 1 })
    expect(() => saveReviewSample(db, request)).toThrow(/changed/)
    expect(() => saveReviewSample(db, { ...request, revision: 1, head: 'old' })).toThrow(/changed/)
    expect(() => saveReviewSample(db, { ...request, revision: 1, sample: { valid: 1 } })).toThrow()
    const replay = {
      url,
      head: 'a',
      authorModel: 'writer',
      reviewerModel: 'other',
      expected: 2,
      detected: 1,
      evidence: 'incident #3',
      revision: 0,
    }
    saveReviewReplay(db, replay)
    saveReviewReplay(db, { ...replay, reviewerModel: 'same' })
    expect(() => saveReviewReplay(db, replay)).toThrow(/changed/)
    expect(reviewRows(db)[0]?.replays).toHaveLength(2)
    db.close()
    db = new Store(path)
    expect(reviewRows(db)[0]?.assessment?.sample.minutes).toBe(15)
    saveReviewSample(db, {
      ...request,
      revision: 1,
      sample: {
        evidence: 'PR discussions',
        findings: [
          { location: 'app.ts:1', finding: 'missed transition', verdict: 'confirmed' },
          { location: 'app.ts:7', finding: 'known behavior', verdict: 'intentional' },
        ],
      },
    })
    expect(reviewMetrics(reviewRows(db), now)).toMatchObject({ valid: 1, dismissed: 1, pending: 0 })
    db.set(KV.review.pulls(url), { ...row, head: 'b' })
    expect(reviewMetrics(reviewRows(db), now).minutes.n).toBe(0)
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
