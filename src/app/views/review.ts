import { z } from 'zod'
import { KV } from '../../kv.ts'
import type { ObservedPull, ReviewRow, VerificationEvidence, SampleRecord, ReplayResult } from '../../review-operations.ts'
import { pullUrl } from '../../sources/review-evidence.ts'
import { SettingsConflict } from '../settings.ts'
import type { Store } from '../store.ts'

const number = z.number().finite().nonnegative().max(1e9)
const count = number.int().optional()
const model = z.string().trim().min(1).max(150).optional()
const sampleSchema = z
  .strictObject({
    findings: z
      .array(
        z.strictObject({
          location: z.string().trim().min(1).max(500),
          finding: z.string().trim().min(1).max(1000),
          verdict: z.enum(['pending', 'confirmed', 'incorrect', 'intentional', 'preexisting']),
        })
      )
      .min(1)
      .max(100)
      .optional(),
    fixed: z.boolean().optional(),
    risk: z.enum(['low', 'medium', 'high']).optional(),
    authorModel: model,
    reviewerModel: model,
    minutes: number.optional(),
    waitMinutes: number.optional(),
    valid: count,
    dismissed: count,
    pending: count,
    rounds: count,
    escalated: z.boolean().optional(),
    falseGreen: z.boolean().optional(),
    regression: z.boolean().optional(),
    rollback: z.boolean().optional(),
    incident: z.boolean().optional(),
    costUsd: number.optional(),
    evidence: z.string().trim().min(1).max(3000).optional(),
  })
  .refine(
    (s) =>
      [s.valid, s.dismissed, s.pending].every((x) => x === undefined) ||
      [s.valid, s.dismissed, s.pending].every((x) => x !== undefined),
    'Provide all three finding counts, including observed zeros'
  )
  .refine((s) => !Object.keys(s).length || !!s.evidence, 'Include supporting evidence for a sample')
const requestSchema = z.strictObject({
  url: z.string().max(2000),
  head: z.string().max(128),
  revision: number.int(),
  sample: sampleSchema,
})

/** Reads projections in bulk. Earlier installations can recover ticket-bound PR identity and merge time from stored follows. */
export function reviewRows(store: Store): ReviewRow[] {
  function records<T>(prefix: string): T[] {
    return store.db
      .prepare('SELECT value FROM kv WHERE key GLOB ?')
      .all(prefix + '*')
      .map((r) => JSON.parse(String(r.value)) as T)
  }
  const rows = new Map<string, ReviewRow>()
  for (const pull of records<ObservedPull>(KV.review.pulls.prefix)) rows.set(pull.url, { ...pull, runs: [] })
  const follows = store.db
    .prepare(
      `SELECT t.id, t.value ->> '$.title' title, h.value ->> '$.meta.url' url,
    h.value ->> '$.createdAt' openedAt, f.value ->> '$.closed.outcome' state, f.value ->> '$.closed.at' closedAt
    FROM ticket t, json_each(t.value, '$.follows') f JOIN thread h ON h.key = f.value ->> '$.thread'
    WHERE h.value ->> '$.meta.isPr' = 1 ORDER BY t.rowid DESC`
    )
    .all()
  for (const follow of follows) {
    const url = pullUrl(String(follow.url))
    if (!url) continue
    if (rows.get(url)?.ticketId) continue
    const row: ReviewRow = rows.get(url) ?? {
      url,
      openedAt: String(follow.openedAt),
      head: '',
      title: String(follow.title),
      state: follow.state === 'merged' ? 'merged' : follow.state === 'closed' ? 'closed' : 'open',
      ...(follow.closedAt ? { closedAt: String(follow.closedAt) } : {}),
      runs: [],
    }
    row.ticketId = String(follow.id)
    rows.set(url, row)
  }
  for (const workflow of records<import('../../review-workflow.ts').ReviewWorkflow>(KV.workflow.prefix)) {
    const row = rows.get(workflow.url)
    if (row && (!row.workflow || row.ticketId === workflow.ticketId)) row.workflow = workflow
  }
  for (const run of records<VerificationEvidence>(KV.review.runs.prefix)) rows.get(run.url)?.runs.push(run)
  for (const replay of records<ReplayResult>(KV.review.replay.prefix)) {
    const row = rows.get(replay.url)
    if (row) (row.replays ??= []).push(replay)
  }
  const samples = store.db.prepare('SELECT key,value FROM kv WHERE key GLOB ?').all(KV.review.samples.prefix + '*')
  for (const s of samples) {
    const row = rows.get(String(s.key).slice(KV.review.samples.prefix.length))
    if (row) row.assessment = JSON.parse(String(s.value)) as SampleRecord
  }
  return [...rows.values()].sort(
    (a, b) => (b.closedAt ?? b.openedAt).localeCompare(a.closedAt ?? a.openedAt) || a.url.localeCompare(b.url)
  )
}
/** Saves a human observation for exactly the reviewed head; conflicting edits require a refresh. */
export function saveReviewSample(store: Store, raw: unknown) {
  const { url, head, revision, sample } = requestSchema.parse(raw)
  return store.atomic(() => {
    const row = reviewRows(store).find((r) => r.url === url)
    if (!row || row.head !== head || (row.assessment?.revision ?? 0) !== revision)
      throw new SettingsConflict('Review evidence changed. Refresh the sample.')
    if (
      [sample.regression, sample.rollback, sample.incident].some((v) => v !== undefined) &&
      !(row.state === 'merged' && row.closedAt && Date.parse(row.closedAt) <= Date.now() - 7 * 86400000)
    ) {
      throw new SettingsConflict('Record post-merge outcomes after seven days.')
    }
    if (sample.findings) {
      sample.valid = sample.findings.filter((f) => f.verdict === 'confirmed').length
      sample.pending = sample.findings.filter((f) => f.verdict === 'pending').length
      sample.dismissed = sample.findings.length - sample.valid - sample.pending
    }
    store.set(KV.review.samples(url), { head, revision: revision + 1, sample })
    return { revision: revision + 1 }
  })
}

const replaySchema = z
  .strictObject({
    url: z.string().max(2000),
    revision: number.int(),
    head: z.string().trim().min(1).max(128),
    authorModel: model.unwrap(),
    reviewerModel: model.unwrap(),
    expected: number.int(),
    detected: number.int(),
    cleanBlocked: z.boolean().optional(),
    evidence: z.string().trim().min(1).max(3000),
  })
  .refine(
    (r) => r.detected <= r.expected && (r.cleanBlocked === undefined || r.expected === 0),
    'Check the labelled replay counts'
  )

/** Stores an offline replay separately from the observations on the actual pull request. */
export function saveReviewReplay(store: Store, raw: unknown) {
  const result = replaySchema.parse(raw)
  const key = KV.review.replay(JSON.stringify([result.url, result.head, result.authorModel, result.reviewerModel]))
  return store.atomic(() => {
    if (!reviewRows(store).some((r) => r.url === result.url) || (store.get(key)?.revision ?? 0) !== result.revision)
      throw new SettingsConflict('Replay case changed. Refresh before recording it.')
    const revision = result.revision + 1
    store.set(key, { ...result, revision })
    return { revision }
  })
}
