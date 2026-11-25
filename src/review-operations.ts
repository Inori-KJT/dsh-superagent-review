/** Review operations evidence shared by the source, management API and panel. Empty sample fields mean unknown. */
export interface ObservedPull {
  url: string
  title?: string
  openedAt: string
  head: string
  state: 'open' | 'merged' | 'closed'
  closedAt?: string
  lines?: number
}
export interface VerificationEvidence {
  url: string
  sha: string
  at: string
  state: 'submitted' | 'timeout' | 'success' | 'failed' | 'missing' | 'reserved' | 'unavailable'
  runId?: string
  link?: string
}
export type Verdict = 'pending' | 'confirmed' | 'incorrect' | 'intentional' | 'preexisting'
export interface FindingVerdict {
  location: string
  finding: string
  verdict: Verdict
}
export interface ReviewSample {
  findings?: FindingVerdict[]
  fixed?: boolean
  risk?: 'low' | 'medium' | 'high'
  authorModel?: string
  reviewerModel?: string
  minutes?: number
  waitMinutes?: number
  valid?: number
  dismissed?: number
  pending?: number
  rounds?: number
  escalated?: boolean
  falseGreen?: boolean
  regression?: boolean
  rollback?: boolean
  incident?: boolean
  costUsd?: number
  evidence?: string
}
export interface SampleRecord {
  revision: number
  head: string
  sample: ReviewSample
}
export interface ReviewRow extends ObservedPull {
  ticketId?: string
  runs: VerificationEvidence[]
  replays?: ReplayResult[]
  assessment?: SampleRecord
}
/** A labelled replay result, keyed by PR, head and model pair so rerunning a case updates that observation. */
export interface ReplayResult {
  revision: number
  url: string
  head: string
  authorModel: string
  reviewerModel: string
  expected: number
  detected: number
  cleanBlocked?: boolean
  evidence: string
}
/** Sample-only aggregates carry their own denominators. The post-merge cohort uses a fixed seven-day follow-up. */
export function reviewMetrics(rows: ReviewRow[], now: number) {
  const current = (r: ReviewRow) => (r.assessment?.head === r.head ? r.assessment?.sample : undefined)
  const merged = rows.filter((r) => r.state === 'merged')
  const mature = merged.filter((r) => r.closedAt && Date.parse(r.closedAt) <= now - 7 * 86400000)
  const samples = rows.flatMap((r) => current(r) ?? [])
  const values = (group: ReviewRow[], field: 'minutes' | 'waitMinutes' | 'costUsd') =>
    group.flatMap((r) => current(r)?.[field] ?? []).sort((a, b) => a - b)
  const duration = (v: number[]) => ({
    n: v.length,
    median: v.length ? (v[Math.floor((v.length - 1) / 2)]! + v[Math.floor(v.length / 2)]!) / 2 : null,
    p95: v[Math.ceil(v.length * 0.95) - 1] ?? null,
  })
  const replays = rows.flatMap((r) => r.replays ?? [])
  const clean = replays.filter((r) => r.expected === 0 && r.cleanBlocked !== undefined)
  const sum = (field: 'valid' | 'dismissed' | 'pending') => samples.reduce((n, s) => n + (s[field] ?? 0), 0)
  const followup = (field: 'regression' | 'rollback' | 'incident') => {
    const observed = mature.map(current).filter((s) => s?.[field] !== undefined)
    return [observed.filter((s) => s?.[field]).length, observed.length]
  }
  const fixes = samples.filter(
    (s) => (s.valid ?? 0) > 0 && s.rounds !== undefined && s.escalated !== undefined && s.fixed !== undefined
  )
  const cost = values(rows, 'costUsd')
  return {
    merged: merged.length,
    minutes: duration(values(merged, 'minutes')),
    wait: duration(values(rows, 'waitMinutes')),
    valid: sum('valid'),
    dismissed: sum('dismissed'),
    pending: sum('pending'),
    expected: replays.reduce((n, r) => n + r.expected, 0),
    detected: replays.reduce((n, r) => n + r.detected, 0),
    cleanCases: clean.length,
    cleanBlocked: clean.filter((r) => r.cleanBlocked).length,
    fixes: fixes.length,
    converged: fixes.filter((s) => s.fixed === true && !s.escalated && s.rounds! <= 2).length,
    escalated: samples.filter((s) => s.escalated).length,
    falseGreen: samples.filter((s) => s.falseGreen).length,
    gateAudits: samples.filter((s) => s.falseGreen !== undefined).length,
    mature: mature.length,
    regression: followup('regression'),
    rollback: followup('rollback'),
    incident: followup('incident'),
    cost: cost.length ? cost.reduce((a, b) => a + b, 0) / cost.length : null,
    costSamples: cost.length,
  }
}
