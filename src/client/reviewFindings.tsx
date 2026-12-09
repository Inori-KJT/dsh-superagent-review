/**
 * 评审运营页的发现工作台。
 *
 * 排版原则：一行只管一个维度（严重度、判定、视图各占一行），一条发现一张卡，
 * 判决先选再写备注再提交，提交后显示已过时长并可撤销，每次改判都留历史。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ReviewFindingsRow } from '../app/views/review-findings.ts'
import { REVIEW_WINDOWS, reviewFindingMetrics } from '../review/metrics.ts'
import type { FindingVerdict, StoredReviewFinding, VerdictChange } from '../review/records.ts'
import { OUTCOME_METRICS, latestOutcome, type OutcomeMetric } from '../review/outcomes.ts'
import type { ReactionState } from '../review/reactions.ts'
import { roundDiffs } from '../review/thread.ts'
import { usePoll } from './api.ts'
import { Button, Icon, Pill, SegmentedControl, Tag, type TagTone } from './controls.tsx'
import { usePanel, usePanelData } from './provider.tsx'
import { Section } from './widgets.tsx'

const JUDGEABLE: FindingVerdict[] = ['confirmed', 'incorrect', 'intentional', 'preexisting', 'deferred']
const ALL_ATTITUDES: ReactionState[] = ['accepted', 'rejected', 'pending']
const SEVERITIES = ['blocker', 'major', 'minor', 'nit'] as const
type Severity = typeof SEVERITIES[number]
type View = 'byPr' | 'byReview'

const PENDING: FindingVerdict = 'pending'
/** 三态的色调：认同为成功，不认同为危险，尚未反馈为空心。 */
const STATE_TONE: Record<'accepted' | 'rejected' | 'pending', TagTone> = { accepted: 'success', rejected: 'danger', pending: 'outline' }
const SEVERITY_TONE: Record<Severity, TagTone> = { blocker: 'danger', major: 'warning', minor: 'info', nit: 'outline' }
const VERDICT_TONE: Record<FindingVerdict, TagTone> = {
  confirmed: 'success', incorrect: 'danger', intentional: 'neutral', preexisting: 'warning', deferred: 'info', pending: 'outline',
}

/** 中间省略的长路径：保留末两段，完整值放 title。 */
export function elidePath(path: string, limit = 52): string {
  if (path.length <= limit) return path
  const parts = path.split('/')
  const tail = parts.slice(-2).join('/')
  return tail.length + 2 <= limit ? `…/${tail}` : `…/${parts.at(-1)}`
}

const severityOf = (finding: StoredReviewFinding): Severity =>
  (SEVERITIES as readonly string[]).includes(finding.severity) ? finding.severity as Severity : 'nit'
const attitudeOf = (finding: StoredReviewFinding): ReactionState => finding.reaction?.state ?? 'pending'
const timeOf = (iso?: string) => (iso ?? '').slice(11, 16)

/** 从提交时刻起持续走动的已过时长，形如 00:03:12。 */
function useElapsed(at: string | undefined): string {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!at) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [at])
  if (!at) return ''
  const seconds = Math.max(0, Math.floor((now - Date.parse(at)) / 1000))
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor((seconds % 3600) / 60))}:${pad(seconds % 60)}`
}

/** 一段可能很长的正文：默认截断，可展开。 */
function Long({ text, limit = 120 }: { text: string; limit?: number }) {
  const { t } = usePanel()
  const [open, setOpen] = useState(false)
  const long = text.length > limit
  return (
    <span className="dt-rf-long">
      {open || !long ? text : `${text.slice(0, limit)}…`}
      {long && <button type="button" className="dt-rf-link" onClick={() => setOpen(!open)}>
        {t(open ? 'reviewFindings.collapse' : 'reviewFindings.expand')}
      </button>}
    </span>
  )
}

/** 判决历史：每次改判一条，最新的在前。 */
function History({ changes }: { changes: VerdictChange[] }) {
  const { t } = usePanel()
  return (
    <ul className="dt-rf-history">
      {[...changes].reverse().map((change, index) => (
        <li key={`${change.at}-${index}`}>
          <span className="dt-rf-history-time">{timeOf(change.at)}</span>
          <Tag tone={VERDICT_TONE[change.verdict]}>{t(`reviewFindings.${change.verdict}` as 'reviewFindings.confirmed')}</Tag>
          <span className="dt-rf-history-by">{change.by}</span>
          {change.note ? <span className="dt-rf-history-note">{change.note}</span> : null}
        </li>
      ))}
    </ul>
  )
}

function FindingCard({ finding, busy, judge, url }: {
  url?: string
  finding: StoredReviewFinding
  busy: boolean
  judge: (finding: StoredReviewFinding, verdict: FindingVerdict, note?: string) => Promise<void>
}) {
  const { t, notify } = usePanel()
  const [draft, setDraft] = useState<{ verdict: FindingVerdict; note: string }>()
  const [showHistory, setShowHistory] = useState(false)
  const severity = severityOf(finding)
  // 旧判定只用于历史区配色；对外状态看 attitude（评论区赞踩的多数决）。
  const verdict: FindingVerdict = finding.verdict ?? PENDING
  const location = `${finding.file}:${finding.line}`
  const elapsed = useElapsed(finding.verdictAt)
  const history = finding.history ?? []
  const copy = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text)
      notify(t('reviewFindings.copied', { what: label }))
    } catch {
      notify(t('reviewFindings.copyFailed'))
    }
  }
  return (
    <article className="dt-rf-card" data-severity={severity} data-verdict={verdict}>
      <header className="dt-rf-card-head">
        <Tag tone={SEVERITY_TONE[severity]}>{t(`reviewFindings.${severity}` as 'reviewFindings.blocker')}</Tag>
        {finding.category ? <Tag tone="quiet">{finding.category}</Tag> : null}
        {finding.confidence === 'low' ? <Tag tone="outline" title={t('reviewFindings.lowHint')}>{t('reviewFindings.low')}</Tag> : null}
        {verdict !== PENDING ? <Tag tone={VERDICT_TONE[verdict]}>{t(`reviewFindings.${verdict}` as 'reviewFindings.confirmed')}</Tag> : null}
        <h4 className="dt-rf-title">{finding.title}</h4>
      </header>
      <p className="dt-rf-state">
        <span className="dt-rf-state-label">{t('reviewFindings.findingLabel')}</span>
        <Tag tone={STATE_TONE[finding.reaction?.state ?? 'pending']}>
          {t(`reviewFindings.state.${finding.reaction?.state ?? 'pending'}` as 'reviewFindings.state.pending')}
        </Tag>
        <span className="dt-hint">
          {finding.reaction
            ? t('reviewFindings.stateHint.by', {
              by: finding.reaction.by ?? '?',
              at: finding.reaction.at
                ? new Date(finding.reaction.at).toLocaleString(undefined, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
                : '?',
            })
            : t('reviewFindings.stateHint.none')}
        </span>
      </p>
      <p className="dt-rf-location">
        <code title={location}>{elidePath(location)}</code>
        <button type="button" className="dt-rf-link" onClick={() => { void copy(location, t('reviewFindings.location')) }}>
          {t('reviewFindings.copy')}
        </button>
      </p>
      <dl className="dt-rf-body">
        {finding.trigger ? (<><dt>{t('reviewFindings.trigger')}</dt><dd><Long text={finding.trigger} /></dd></>) : null}
        {finding.outcome ? (<><dt>{t('reviewFindings.outcome')}</dt><dd><Long text={finding.outcome} /></dd></>) : null}
        {finding.detail ? (<><dt>{t('reviewFindings.detail')}</dt><dd><Long text={finding.detail} limit={160} /></dd></>) : null}
        {finding.evidence ? (<><dt>{t('reviewFindings.evidence')}</dt><dd><Long text={finding.evidence} limit={160} /></dd></>) : null}
        {finding.introducedByChange ? (<><dt>{t('reviewFindings.introduced')}</dt><dd>{finding.introducedByChange}</dd></>) : null}
        {finding.warnings.length ? (<><dt>{t('reviewFindings.warnings')}</dt><dd className="dt-rf-warn">{finding.warnings.join('；')}</dd></>) : null}
      </dl>
      {finding.verdict ? (
        <details className="dt-rf-legacy">
          <summary>{t('reviewFindings.legacyVerdict')}</summary>
          <p>
            <Tag tone={VERDICT_TONE[finding.verdict]}>{t(`reviewFindings.${finding.verdict}` as 'reviewFindings.confirmed')}</Tag>
            {finding.verdictBy ? (
              <span className="dt-rf-followup-meta">
                {t('reviewFindings.legacyBy', {
                  by: finding.verdictBy,
                  at: finding.verdictAt
                    ? new Date(finding.verdictAt).toLocaleString(undefined, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
                    : '?',
                })}
              </span>
            ) : null}
          </p>
          {finding.verdictReason ? <p>{finding.verdictReason}</p> : null}
        </details>
      ) : null}
      <footer className="dt-rf-actions">
        {finding.commentId ? (
          <span className="dt-rf-counts">
            {t('reviewFindings.votes', {
              like: String(finding.reaction?.like ?? 0),
              dislike: String(finding.reaction?.dislike ?? 0),
            })}
          </span>
        ) : <span className="dt-hint">{t('reviewFindings.noComment')}</span>}
        {finding.commentId ? (
          <a className="dt-rf-link" href={`${url ?? ''}#note_${finding.commentId}`} target="_blank" rel="noreferrer">
            {t('reviewFindings.commentLink', { id: finding.commentId })}
          </a>
        ) : null}
        <span className="dt-hint">{t('reviewFindings.panelReadOnly')}</span>
        {history.length > 0 ? (
          <button type="button" className="dt-rf-link dt-rf-history-toggle" onClick={() => setShowHistory(!showHistory)}>
            {t('reviewFindings.history', { count: String(history.length) })}
          </button>
        ) : null}
      </footer>
      {showHistory && history.length > 0 ? <History changes={history} /> : null}
    </article>
  )
}

function FindingList({ row, busyKey, judge, filtered }: {
  row: ReviewFindingsRow
  busyKey: string
  judge: (row: ReviewFindingsRow, finding: StoredReviewFinding, verdict: FindingVerdict, note?: string) => Promise<void>
  filtered: (finding: StoredReviewFinding) => boolean
}) {
  const { t } = usePanel()
  const visible = row.findings.filter(filtered)
  if (row.findings.length === 0) return <p className="dt-hint">{t('reviewFindings.noFindings')}</p>
  if (visible.length === 0) return <p className="dt-hint">{t('reviewFindings.noMatch')}</p>
  return (
    <>
      {visible.map(finding => (
        <FindingCard key={finding.fingerprint} finding={finding} url={row.url} busy={busyKey === finding.fingerprint}
          judge={(item, verdict, note) => judge(row, item, verdict, note)} />
      ))}
    </>
  )
}

/** 一次评审的抬头信息与它的检查与缺口。 */
function ReviewHead({ row, onCollected }: { row: ReviewFindingsRow; onCollected: () => Promise<void> }) {
  const { t, navigate, call, notify } = usePanel()
  const [metaOpen, setMetaOpen] = useState(false)
  const [closing, setClosing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [collecting, setCollecting] = useState(false)
  const collect = async () => {
    setCollecting(true)
    try {
      await call('POST review-findings/followups', { body: { repo: row.repo, pr: row.pr, head: row.head } })
      notify(t('reviewFindings.followupCollected'))
      await onCollected()
    } catch (failure) {
      notify(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setCollecting(false)
    }
  }
  const close = async () => {
    setBusy(true)
    try {
      await call('POST tickets/:id/stop', { id: row.ticketId! })
      notify(t('reviewFindings.ticketEnded'))
    } catch (failure) {
      notify(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
      setClosing(false)
    }
  }
  return (
    <header className="dt-rf-review-head">
      <div className="dt-rf-review-title">
        <strong className="dt-rf-repo">{row.repo}</strong>
        <span className="dt-rf-number">#{row.pr}</span>
        {row.url ? <a className="dt-rf-link" href={row.url} target="_blank" rel="noreferrer">{t('reviewFindings.openPr')}</a> : null}
        <span className="dt-rf-state-label">{t('reviewFindings.modelVerdictLabel')}</span>
        <Tag tone={row.verdict === 'approve' ? 'success' : row.verdict === 'needs_fix' ? 'danger' : 'warning'}>
          {t(`reviewFindings.reviewVerdict.${row.verdict}` as 'reviewFindings.reviewVerdict.approve')}
        </Tag>
        <Tag tone={row.mode === 'incremental' ? 'info' : 'neutral'}>{t(row.mode === 'incremental' ? 'reviewFindings.incremental' : 'reviewFindings.full')}</Tag>
        {row.round === undefined ? null : <Tag tone="outline">{t('reviewFindings.round', { round: String(row.round) })}</Tag>}
        <span className="dt-rf-head-sha" title={row.head}>{t('reviewFindings.head', { sha: row.head.slice(0, 8) })}</span>
        {row.usage ? <Tag tone="neutral">{t('reviewFindings.durationTag', { minutes: (row.usage.durationMs / 60_000).toFixed(1) })}</Tag> : null}
        {row.ticketId ? <Button variant="ghost" size="sm" onClick={() => navigate({ page: 'execution', id: row.ticketId! })}>{t('term.ticket')}</Button> : null}
        {row.ticketId ? (closing ? (
          <span className="dt-rf-confirm">
            <span className="dt-hint">{t('reviewFindings.endConfirm')}</span>
            <Button variant="outline" size="sm" disabled={busy} onClick={() => { void close() }}>{t('reviewFindings.endTicket')}</Button>
            <Button variant="ghost" size="sm" onClick={() => setClosing(false)}>{t('reviewFindings.cancel')}</Button>
          </span>
        ) : <Button variant="ghost" size="sm" onClick={() => setClosing(true)}>{t('reviewFindings.endTicket')}</Button>) : null}
        {/* 结果补录属于面板写入，第一阶段锁死，留到第二阶段再开。 */}
        <Button variant="ghost" size="sm" onClick={() => setMetaOpen(!metaOpen)}>
          {t('reviewFindings.checks', { count: String(row.checks.length + row.gaps.length) })}
        </Button>
        {row.followups ? (
          <Tag tone={row.followups.total > 0 ? 'warning' : 'outline'}>
            {t('reviewFindings.followupSummary', { total: String(row.followups.total), challenge: String(row.followups.challenge) })}
          </Tag>
        ) : <Tag tone="quiet">{t('reviewFindings.followupNone')}</Tag>}
        {row.followups?.items?.length ? (
          <details className="dt-rf-followups">
            <summary>{t('reviewFindings.followupList', { count: String(row.followups.items.length) })}</summary>
            <ul>
              {row.followups.items.map((item, index) => (
                <li key={`${item.at}-${index}`}>
                  <Tag tone={item.kind === 'challenge' ? 'warning' : item.kind === 'addition' ? 'info' : 'outline'}>
                    {t(`reviewFindings.followup.${item.kind}` as 'reviewFindings.followup.challenge')}
                  </Tag>
                  <span className="dt-rf-followup-meta">{item.author} · {new Date(item.at).toLocaleString(undefined, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}</span>
                  <p>{item.text}</p>
                </li>
              ))}
            </ul>
          </details>
        ) : null}
        <span className="dt-rf-state-label">{t('reviewFindings.attitudeLabel')}</span>
        <Tag tone={STATE_TONE[row.review?.state ?? 'pending']}
          title={row.stateAtMerge ? t('reviewFindings.stateAtMerge', { state: t(`reviewFindings.state.${row.stateAtMerge}` as 'reviewFindings.state.pending') }) : undefined}>
          {t(`reviewFindings.state.${row.review?.state ?? 'pending'}` as 'reviewFindings.state.pending')}
          {row.review ? ` · ${row.review.like ?? 0}👍 ${row.review.dislike ?? 0}👎` : ''}
        </Tag>
        <span className="dt-hint">{t('reviewFindings.panelReadOnly')}</span>
        <Button variant="ghost" size="sm" disabled={collecting} onClick={() => { void collect() }}>
          {collecting ? t('reviewFindings.saving') : t('reviewFindings.followupRefresh')}
        </Button>
      </div>
      {metaOpen ? (
        <div className="dt-rf-meta">
          <p><strong>{t('reviewFindings.checksTitle')}</strong></p>
          {row.checks.length ? <ul>{row.checks.map((check, index) => <li key={index}><code>{check}</code></li>)}</ul>
            : <p className="dt-hint">{t('reviewFindings.none')}</p>}
          <p><strong>{t('reviewFindings.gapsTitle')}</strong></p>
          {row.gaps.length ? <ul>{row.gaps.map((gap, index) => <li key={index}>{gap}</li>)}</ul>
            : <p className="dt-hint">{t('reviewFindings.none')}</p>}
        </div>
      ) : null}
    </header>
  )
}

/** 过程指标与未采集清单。口径写在块里，避免读者猜。 */
function MetricsBlock({ rows }: { rows: ReviewFindingsRow[] }) {
  const { t } = usePanel()
  const m = useMemo(() => reviewFindingMetrics(rows), [rows])
  const values = m
  const percent = (value: number | null) => value === null ? t('reviewFindings.noData') : `${Math.round(value * 100)}%`
  const dispositions = m.confirmed + m.incorrect + m.intentional + m.preexisting
  return (
    <details className="dt-rf-metrics" open>
      <summary>{t('reviewFindings.metrics')}</summary>
      <div className="dt-rf-metric-grid">
        <div>
          <b>{percent(values.attitude)}</b>
          <span>{t('reviewFindings.attitude')}</span>
          <small>{t('reviewFindings.attitudeHint', { accepted: String(values.accepted), rejected: String(values.rejected) })}</small>
        </div>
        <div>
          <b>{percent(values.attitudeCoverage)}</b>
          <span>{t('reviewFindings.attitudeCoverage')}</span>
          <small>{t('reviewFindings.attitudeCoverageHint', { decided: String(values.accepted + values.rejected), total: String(values.findings) })}</small>
        </div>
        <div><b>{values.undecided}</b><span>{t('reviewFindings.pendingTotal')}</span></div>
        <div>
          <b>{m.findingsPerReview === null ? t('reviewFindings.noData') : m.findingsPerReview.toFixed(1)}</b>
          <span>{t('reviewFindings.perReview')}</span>
          <small>{t('reviewFindings.perReviewHint', { reviews: String(m.reviews) })}</small>
        </div>
        <div>
          <b>{values.followups.rate === null ? t('reviewFindings.noData') : `${Math.round(values.followups.rate * 100)}%`}</b>
          <span>{t('reviewFindings.followupRate')}</span>
          <small>{t('reviewFindings.followupHint', {
            reviews: String(values.followups.collectedReviews), total: String(values.followups.total),
            challenge: String(values.followups.challenge),
          })}</small>
        </div>
        <div>
          <b>{values.cost.collectedReviews === 0 ? t('reviewFindings.noData')
            : `${((values.cost.medianDurationMs ?? 0) / 60_000).toFixed(1)}`}</b>
          <span>{t('reviewFindings.costMedian')}</span>
          <small>{t('reviewFindings.costHint', {
            reviews: String(values.cost.collectedReviews),
            sessions: values.cost.meanSessions === null ? '—' : values.cost.meanSessions.toFixed(1),
            tokens: values.cost.tokensCollected ? String(Math.round(values.cost.meanTokens ?? 0)) : t('reviewFindings.notCollected'),
          })}</small>
        </div>
        <div>
          <b>{SEVERITIES.map(severity => `${t(`reviewFindings.${severity}` as 'reviewFindings.blocker')} ${values.bySeverity[severity]}`).join(' · ')}</b>
          <span>{t('reviewFindings.bySeverity')}</span>
        </div>
      </div>
      <p className="dt-hint">{t('reviewFindings.windowsNote', {
        incident: String(REVIEW_WINDOWS.incidentDays), regression: String(REVIEW_WINDOWS.regressionDays),
        rollback: String(REVIEW_WINDOWS.rollbackDays), minimum: String(REVIEW_WINDOWS.minDispositions),
        cost: String(REVIEW_WINDOWS.minCostRuns), hours: String(REVIEW_WINDOWS.pendingHours),
      })}</p>
      <div className="dt-rf-outcome-summary">
        {OUTCOME_METRICS.map(metric => (
          <span key={metric}>
            {t(`reviewFindings.outcome.${metric}` as 'reviewFindings.outcome.recurrence')}：
            {values.outcomes[metric].conclusion === 'no-data' ? t('reviewFindings.outcomeNone')
              : values.outcomes[metric].conclusion === 'insufficient'
                ? t('reviewFindings.outcomeInsufficient', { count: String(values.outcomes[metric].observations), minimum: String(REVIEW_WINDOWS.minDispositions) })
                : t('reviewFindings.outcomeRate', { hits: String(values.outcomes[metric].hits), observations: String(values.outcomes[metric].observations) })}
          </span>
        ))}
      </div>
      <table className="dt-rf-uncollected">
        <thead>
          <tr>
            <th>{t('reviewFindings.uncollected')}</th>
            <th>{t('reviewFindings.window')}</th>
            <th>{t('reviewFindings.minimum')}</th>
          </tr>
        </thead>
        <tbody>
          {m.uncollected.map(item => (
            <tr key={item.key}>
              <td>{t(`reviewFindings.col.${item.key}` as 'reviewFindings.col.cost')}</td>
              <td>{item.windowDays === null ? t('reviewFindings.windowNone') : t('reviewFindings.windowDays', { days: String(item.windowDays) })}</td>
              <td>{item.minimum}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </details>
  )
}

export function ReviewFindings({ focus }: { focus?: 'overdue' } = {}) {
  const { call, t, notify } = usePanel()
  const { state } = usePanelData()
  const pending = state?.reviewPending
  // 表态由服务后台每分钟采集；面板只读，不再承担采集，也不再写入。
  const { data, error, reload } = usePoll(() => call('GET review-findings'), [], 30000)
  const [saving, setSaving] = useState('')
  const [view, setView] = useState<View>('byPr')
  const [outcome, setOutcome] = useState<'all' | ReviewFindingsRow['verdict']>('all')
  const [repoFilter, setRepoFilter] = useState('')
  const [severities, setSeverities] = useState<Severity[]>([])
  const [attitudes, setAttitudes] = useState<ReactionState[]>([])
  const [onlyPending, setOnlyPending] = useState(focus === 'overdue')

  const judge = useCallback(async (row: ReviewFindingsRow, finding: StoredReviewFinding, verdict: FindingVerdict, note?: string) => {
    setSaving(finding.fingerprint)
    try {
      await call('PUT review-findings/verdict', {
        body: { repo: row.repo, pr: row.pr, head: row.head, fingerprint: finding.fingerprint, verdict, ...(note ? { note } : {}), revision: row.revision },
      })
      notify(t(verdict === PENDING ? 'reviewFindings.undone' : 'reviewFindings.saved',
        { verdict: t(`reviewFindings.${verdict}` as 'reviewFindings.confirmed') }))
      await reload()
    } catch (failure) {
      notify(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setSaving('')
    }
  }, [call, notify, reload, t])

  const rows = data ?? []
  // 监听列表里可能有多个仓库，这里按仓库分组，顶部给一组切换按钮。
  const repositories = [...new Set(rows.map(row => row.repo))].sort()
  const allFindings = rows.flatMap(row => row.findings)
  const filtered = useCallback((finding: StoredReviewFinding) => {
    if (severities.length && !severities.includes(severityOf(finding))) return false
    if (onlyPending && attitudeOf(finding) !== 'pending') return false
    if (attitudes.length && !attitudes.includes(attitudeOf(finding))) return false
    return true
  }, [severities, attitudes, onlyPending])
  const shown = rows.filter(row => (repoFilter === '' || row.repo === repoFilter)
    && (outcome === 'all' || row.verdict === outcome) && row.findings.some(filtered))
  const countSeverity = (severity: Severity) => allFindings.filter(finding => severityOf(finding) === severity).length
  const countAttitude = (state: ReactionState) => allFindings.filter(finding => attitudeOf(finding) === state).length
  const toggle = <T,>(list: T[], value: T): T[] => list.includes(value) ? list.filter(item => item !== value) : [...list, value]
  const groups = useMemo(() => {
    const map = new Map<string, ReviewFindingsRow[]>()
    for (const row of shown) {
      const key = `${row.repo}#${row.pr}`
      map.set(key, [...(map.get(key) ?? []), row])
    }
    // 串线视图按时间正序，最早在上、最新在下，和对话一样从上往下读。
    return [...map.entries()].map(([key, list]) => [key, [...list].sort((a, b) => a.storedAt.localeCompare(b.storedAt))] as const)
  }, [shown])
  const judged = allFindings.filter(finding => attitudeOf(finding) !== 'pending').length
  const copyAll = async () => {
    const lines = allFindings.filter(filtered).map(finding => `- ${finding.severity} \`${finding.file}:${finding.line}\` ${finding.title}`)
    try {
      await navigator.clipboard.writeText(lines.join('\n'))
      notify(t('reviewFindings.copied', { what: t('reviewFindings.finding') }))
    } catch {
      notify(t('reviewFindings.copyFailed'))
    }
  }

  return (
    <Section title={t('reviewFindings.title')}>
      <MetricsBlock rows={rows} />
      {pending && pending.overdue > 0 ? (
        <p className="dt-rf-due">
          {t('reviewDueLine', { count: String(pending.overdue), hours: String(pending.thresholdHours),
            oldest: pending.oldestAt ? pending.oldestAt.slice(11, 16) : '' })}
          {pending.deferred > 0 ? ` ${t('reviewDueDeferred', { count: String(pending.deferred) })}` : ''}
        </p>
      ) : null}
      <div className="dt-rf-toolbar">
        <span className="dt-hint">{t('reviewFindings.summary', {
          reviews: String(rows.length), findings: String(allFindings.length), pending: String(countAttitude('pending')),
        })}</span>
        <span className="dt-rf-progress">
          <span>{t('reviewFindings.judged', { judged: String(judged), total: String(allFindings.length) })}</span>
          <span className="dt-rf-bar" aria-hidden><i style={{ width: `${allFindings.length ? (100 * judged) / allFindings.length : 0}%` }} /></span>
        </span>
        <span className="dt-rf-spacer" />
        <SegmentedControl label={t('reviewFindings.view')} value={view} onChange={setView} options={[
          { value: 'byPr', label: t('reviewFindings.viewByPr') },
          { value: 'byReview', label: t('reviewFindings.viewByReview') },
        ]} />
        <Button variant="ghost" size="sm" icon={<Icon name="refresh" />} onClick={() => { void reload() }}>{t('reviewFindings.refresh')}</Button>
      </div>

      {repositories.length > 1 ? (
        <div className="dt-rf-filter-row">
          <span className="dt-rf-filter-label">{t('reviewFindings.filterRepo')}</span>
          <Pill active={repoFilter === ''} onClick={() => setRepoFilter('')}>
            {t('reviewFindings.all')} {rows.length}
          </Pill>
          {repositories.map(repo => (
            <Pill key={repo} active={repoFilter === repo} onClick={() => setRepoFilter(repo)}>
              {repo} {rows.filter(row => row.repo === repo).length}
            </Pill>
          ))}
        </div>
      ) : null}
      <div className="dt-rf-filter-row">
        <span className="dt-rf-filter-label">{t('reviewFindings.filterSeverity')}</span>
        {SEVERITIES.map(severity => (
          <Pill key={severity} active={severities.includes(severity)} onClick={() => setSeverities(toggle(severities, severity))}>
            {t(`reviewFindings.${severity}` as 'reviewFindings.blocker')} {countSeverity(severity)}
          </Pill>
        ))}
      </div>
      <div className="dt-rf-filter-row">
        <span className="dt-rf-filter-label">{t('reviewFindings.attitudeLabel')}</span>
        {ALL_ATTITUDES.map(status => (
          <Pill key={status} active={attitudes.includes(status)} onClick={() => setAttitudes(toggle(attitudes, status))}>
            {t(`reviewFindings.state.${status}` as 'reviewFindings.state.pending')} {countAttitude(status)}
          </Pill>
        ))}
        <Pill active={onlyPending} onClick={() => setOnlyPending(!onlyPending)}>{t('reviewFindings.onlyPending')}</Pill>
        <span className="dt-rf-spacer" />
        <Button variant="ghost" size="sm" icon={<Icon name="copy" />} onClick={() => { void copyAll() }}>{t('reviewFindings.copyComment')}</Button>
      </div>
      <div className="dt-rf-filter-row">
        <span className="dt-rf-filter-label">{t('reviewFindings.filterOutcome')}</span>
        {(['all', 'needs_fix', 'approve', 'needs_human'] as const).map(value => (
          <Pill key={value} active={outcome === value} onClick={() => setOutcome(value)}>
            {value === 'all' ? t('reviewFindings.all') : value}
          </Pill>
        ))}
      </div>

      {error ? <p role="alert" className="dt-error">{error.message}</p> : null}
      {!data ? <p>{t('loading')}</p> : shown.length === 0 ? <p className="dt-hint">{rows.length ? t('reviewFindings.noMatch') : t('reviewFindings.empty')}</p>
        : view === 'byReview' ? shown.map(row => (
          <section className="dt-rf-review" key={`${row.repo}#${row.pr}@${row.head}`}>
            <ReviewHead row={row} onCollected={reload} />
            <FindingList row={row} busyKey={saving} judge={judge} filtered={filtered} />
          </section>
        )) : groups.map(([key, list]) => (
          <section className="dt-rf-review" key={key}>
            <header className="dt-rf-thread-head">
              <strong className="dt-rf-repo">{list[0]!.repo}</strong>
              <span className="dt-rf-number">#{list[0]!.pr}</span>
              <span className="dt-hint">{t('reviewFindings.rounds', { count: String(list.length) })}</span>
            </header>
            <ol className="dt-rf-thread">
              {list.map((row, index) => (
                <li className="dt-rf-node" key={`${row.head}`} data-last={index === list.length - 1 || undefined}>
                  <span className="dt-rf-dot" aria-hidden />
                  <div className="dt-rf-node-body">
                    {(() => {
                      if (index === 0) return null
                      const diff = roundDiffs(list)[index]!
                      if (diff.added.length === 0 && diff.gone.length === 0) return null
                      return (
                        <p className="dt-rf-diff">
                          {diff.added.length > 0 ? <Tag tone="warning" title={diff.added.map(item => item.title).join(" ; ")}>+{diff.added.length} {t('reviewFindings.diffAdded')}</Tag> : null}
                          {diff.gone.length > 0 ? <Tag tone="success" title={diff.gone.map(item => item.title).join(" ; ")}>−{diff.gone.length} {t('reviewFindings.diffGone')}</Tag> : null}
                        </p>
                      )
                    })()}
                    <ReviewHead row={row} onCollected={reload} />
                    <FindingList row={row} busyKey={saving} judge={judge} filtered={filtered} />
                  </div>
                </li>
              ))}
            </ol>
          </section>
        ))}
    </Section>
  )
}

/** 合并之后的结果回看：四项各自记一次发生与否，窗口未满时服务端会拒绝并说明最早日期。 */
function OutcomeEntry({ row, onSaved }: { row: ReviewFindingsRow; onSaved: () => Promise<void> }) {
  const { t, call, notify } = usePanel()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState('')
  const record = (metric: OutcomeMetric, happened: boolean) => {
    setBusy(metric)
    void (async () => {
      try {
        await call('POST review-findings/outcome', { body: { repo: row.repo, pr: row.pr, head: row.head, metric, happened } })
        notify(t('reviewFindings.outcomeSaved'))
        await onSaved()
      } catch (failure) {
        notify(failure instanceof Error ? failure.message : String(failure))
      } finally {
        setBusy('')
      }
    })()
  }
  const latest = (metric: OutcomeMetric) => latestOutcome(row.outcomes, metric)
  return (
    <div className="dt-rf-outcomes">
      <button type="button" className="dt-rf-link" onClick={() => setOpen(!open)}>
        {t(open ? 'reviewFindings.collapse' : 'reviewFindings.outcomes')}
      </button>
      {open ? (
        <table className="dt-rf-outcome-table">
          <tbody>
            {OUTCOME_METRICS.map(metric => {
              const current = latest(metric)
              return (
                <tr key={metric}>
                  <td>{t(`reviewFindings.outcome.${metric}` as 'reviewFindings.outcome.recurrence')}</td>
                  <td>{current ? `${current.happened ? t('reviewFindings.outcomeHappened') : t('reviewFindings.outcomeNot')} · ${current.at.slice(5, 16).replace('T', ' ')}` : t('reviewFindings.outcomeNone')}</td>
                  <td>
                    <Pill active={false} onClick={() => { if (!busy) record(metric, true) }}>{t('reviewFindings.outcomeHappened')}</Pill>
                    <Pill active={false} onClick={() => { if (!busy) record(metric, false) }}>{t('reviewFindings.outcomeNot')}</Pill>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      ) : null}
    </div>
  )
}
