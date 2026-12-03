/**
 * 评审运营页顶部的发现工作台。
 *
 * 形态上按"一条发现一张卡"排，不按表格排：发现正文长、路径长，表格会把两者都挤成一团。
 * 每张卡自带位置、触发条件、错误结果、证据与四个判决按钮；判决写入后当场回显判定人与时间，
 * 因此点完按钮不会只剩一个按下去的状态。
 */
import { useCallback, useMemo, useState } from 'react'
import type { ReviewFindingsRow } from '../app/views/review-findings.ts'
import type { FindingVerdict, StoredReviewFinding } from '../review/records.ts'
import { usePoll } from './api.ts'
import { Button, Icon, Pill, Tag, type TagTone } from './controls.tsx'
import { usePanel } from './provider.tsx'
import { Section } from './widgets.tsx'

const VERDICTS: FindingVerdict[] = ['confirmed', 'incorrect', 'intentional', 'preexisting']
const SEVERITIES = ['blocker', 'major', 'minor', 'nit'] as const
type Severity = typeof SEVERITIES[number]

const SEVERITY_TONE: Record<Severity, TagTone> = { blocker: 'danger', major: 'warning', minor: 'info', nit: 'outline' }
const VERDICT_TONE: Record<FindingVerdict, TagTone> = {
  confirmed: 'success', incorrect: 'danger', intentional: 'neutral', preexisting: 'warning', pending: 'outline',
}
const PENDING: FindingVerdict = 'pending'
/** 一次评审自己的结论，与单条发现的判决不是同一组枚举。 */
type ReviewOutcome = ReviewFindingsRow['verdict']

/** 中间省略的长路径：保留末两段文件名，前面用省略号，完整值放 title。 */
export function elidePath(path: string, limit = 52): string {
  if (path.length <= limit) return path
  const parts = path.split('/')
  const tail = parts.slice(-2).join('/')
  return tail.length + 2 <= limit ? `…/${tail}` : `…/${parts.at(-1)}`
}

function severityOf(finding: StoredReviewFinding): Severity {
  return (SEVERITIES as readonly string[]).includes(finding.severity) ? finding.severity as Severity : 'nit'
}

const verdictOf = (finding: StoredReviewFinding): FindingVerdict => finding.verdict ?? PENDING

/** 一段可能很长的正文：默认截断，给出展开与收起。 */
function Long({ text, limit = 120 }: { text: string; limit?: number }) {
  const { t } = usePanel()
  const [open, setOpen] = useState(false)
  const long = text.length > limit
  return (
    <span className="dt-rf-long" data-open={open || undefined}>
      {open || !long ? text : `${text.slice(0, limit)}…`}
      {long && (
        <button type="button" className="dt-rf-link" onClick={() => setOpen(!open)}>
          {t(open ? 'reviewFindings.collapse' : 'reviewFindings.expand')}
        </button>
      )}
    </span>
  )
}

function FindingCard({ finding, busy, judge }: {
  finding: StoredReviewFinding
  busy: boolean
  judge: (finding: StoredReviewFinding, verdict: FindingVerdict) => Promise<void>
}) {
  const { t, notify } = usePanel()
  const severity = severityOf(finding)
  const verdict = verdictOf(finding)
  const location = `${finding.file}:${finding.line}`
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
      <footer className="dt-rf-actions">
        {VERDICTS.map(item => (
          <Pill key={item} active={verdict === item} onClick={() => { if (!busy) void judge(finding, item) }}>
            {t(`reviewFindings.${item}` as 'reviewFindings.confirmed')}
          </Pill>
        ))}
        {busy ? <span className="dt-rf-saving">{t('reviewFindings.saving')}</span>
          : finding.verdict ? (
            <span className="dt-rf-judged">
              {t('reviewFindings.judgedBy', { by: finding.verdictBy ?? '-', at: (finding.verdictAt ?? '').slice(11, 16) })}
            </span>
          ) : <span className="dt-rf-judged">{t('reviewFindings.notJudged')}</span>}
      </footer>
    </article>
  )
}

function ReviewCard({ row, judge, busyKey }: {
  row: ReviewFindingsRow
  judge: (row: ReviewFindingsRow, finding: StoredReviewFinding, verdict: FindingVerdict) => Promise<void>
  busyKey: string
}) {
  const { t, navigate, notify } = usePanel()
  const [severityFilter, setSeverityFilter] = useState<Severity[]>([])
  const [statusFilter, setStatusFilter] = useState<FindingVerdict[]>([])
  const [onlyPending, setOnlyPending] = useState(false)
  const [metaOpen, setMetaOpen] = useState(false)
  const findings = row.findings
  const visible = findings.filter(finding => {
    if (severityFilter.length && !severityFilter.includes(severityOf(finding))) return false
    if (onlyPending && verdictOf(finding) !== PENDING) return false
    if (statusFilter.length && !statusFilter.includes(verdictOf(finding))) return false
    return true
  })
  const judged = findings.filter(finding => verdictOf(finding) !== PENDING).length
  const bySeverity = (severity: Severity) => findings.filter(finding => severityOf(finding) === severity).length
  const toggle = <T,>(list: T[], value: T): T[] => list.includes(value) ? list.filter(item => item !== value) : [...list, value]
  const copyAll = async () => {
    const lines = visible.map(finding => `- ${finding.severity} \`${finding.file}:${finding.line}\` ${finding.title}`)
    try {
      await navigator.clipboard.writeText([`${row.repo} #${row.pr} · ${row.verdict} · head ${row.head.slice(0, 8)}`, '', ...lines].join('\n'))
      notify(t('reviewFindings.copied', { what: t('reviewFindings.finding') }))
    } catch {
      notify(t('reviewFindings.copyFailed'))
    }
  }
  return (
    <section className="dt-rf-review">
      <header className="dt-rf-review-head">
        <div className="dt-rf-review-title">
          <strong className="dt-rf-repo">{row.repo}</strong>
          <span className="dt-rf-number">#{row.pr}</span>
          {row.url ? <a className="dt-rf-link" href={row.url} target="_blank" rel="noreferrer">{t('reviewFindings.openPr')}</a> : null}
          <Tag tone={row.verdict === 'approve' ? 'success' : row.verdict === 'needs_fix' ? 'danger' : 'warning'}>{row.verdict}</Tag>
          <Tag tone={row.mode === 'incremental' ? 'info' : 'neutral'}>{row.mode === 'incremental' ? t('reviewFindings.incremental') : t('reviewFindings.full')}</Tag>
          {row.round === undefined ? null : <Tag tone="outline">{t('reviewFindings.round', { round: String(row.round) })}</Tag>}
          {row.ticketId ? <Button variant="ghost" size="sm" onClick={() => navigate({ page: 'execution', id: row.ticketId! })}>{t('term.ticket')}</Button> : null}
        </div>
        <div className="dt-rf-progress">
          <span className="dt-rf-head-sha" title={row.head}>{t('reviewFindings.head', { sha: row.head.slice(0, 8) })}</span>
          <span>{t('reviewFindings.judged', { judged: String(judged), total: String(findings.length) })}</span>
          <span className="dt-rf-bar" aria-hidden><i style={{ width: `${findings.length ? (100 * judged) / findings.length : 0}%` }} /></span>
        </div>
      </header>
      <div className="dt-rf-filters">
        <span className="dt-rf-filter-label">{t('reviewFindings.filterSeverity')}</span>
        {SEVERITIES.map(severity => (
          <Pill key={severity} active={severityFilter.includes(severity)} onClick={() => setSeverityFilter(toggle(severityFilter, severity))}>
            {t(`reviewFindings.${severity}` as 'reviewFindings.blocker')} {bySeverity(severity)}
          </Pill>
        ))}
        <span className="dt-rf-filter-label">{t('reviewFindings.filterVerdict')}</span>
        {([PENDING, ...VERDICTS] as FindingVerdict[]).map(status => (
          <Pill key={status} active={statusFilter.includes(status)} onClick={() => setStatusFilter(toggle(statusFilter, status))}>
            {t(`reviewFindings.${status}` as 'reviewFindings.pending')}
          </Pill>
        ))}
        <Pill active={onlyPending} onClick={() => setOnlyPending(!onlyPending)}>{t('reviewFindings.onlyPending')}</Pill>
        <span className="dt-rf-spacer" />
        <Button variant="ghost" size="sm" icon={<Icon name="copy" />} onClick={() => { void copyAll() }}>{t('reviewFindings.copyComment')}</Button>
        <Button variant="ghost" size="sm" icon={<Icon name={metaOpen ? 'chevron-up' : 'chevron-down'} />} onClick={() => setMetaOpen(!metaOpen)}>
          {t('reviewFindings.checks', { count: String(row.checks.length + row.gaps.length) })}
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
      {findings.length === 0 ? <p className="dt-hint">{t('reviewFindings.noFindings')}</p>
        : visible.length === 0 ? <p className="dt-hint">{t('reviewFindings.noMatch')}</p>
          : visible.map(finding => (
            <FindingCard key={finding.fingerprint} finding={finding} busy={busyKey === finding.fingerprint}
              judge={(item, verdict) => judge(row, item, verdict)} />
          ))}
    </section>
  )
}

export function ReviewFindings() {
  const { call, t, notify } = usePanel()
  const { data, error, reload } = usePoll(() => call('GET review-findings'), [], 30000)
  const [saving, setSaving] = useState('')
  const [verdictFilter, setVerdictFilter] = useState<'all' | ReviewOutcome>('all')
  const judge = useCallback(async (row: ReviewFindingsRow, finding: StoredReviewFinding, verdict: FindingVerdict) => {
    setSaving(finding.fingerprint)
    try {
      await call('PUT review-findings/verdict', {
        body: { repo: row.repo, pr: row.pr, head: row.head, fingerprint: finding.fingerprint, verdict, revision: row.revision },
      })
      notify(t('reviewFindings.saved', { verdict: t(`reviewFindings.${verdict}` as 'reviewFindings.confirmed') }))
      await reload()
    } catch (failure) {
      notify(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setSaving('')
    }
  }, [call, notify, reload, t])
  const rows = useMemo(() => (data ?? []).filter(row => verdictFilter === 'all' || row.verdict === verdictFilter), [data, verdictFilter])
  const totals = useMemo(() => {
    const all = (data ?? []).flatMap(row => row.findings)
    return { findings: all.length, pending: all.filter(finding => verdictOf(finding) === PENDING).length }
  }, [data])
  return (
    <Section title={t('reviewFindings.title')}>
      <div className="dt-rf-toolbar">
        <span className="dt-hint">
          {t('reviewFindings.summary', { reviews: String((data ?? []).length), findings: String(totals.findings), pending: String(totals.pending) })}
        </span>
        <span className="dt-rf-spacer" />
        {(['all', 'needs_fix', 'approve', 'needs_human'] as const).map(value => (
          <Pill key={value} active={verdictFilter === value} onClick={() => setVerdictFilter(value)}>
            {value === 'all' ? t('reviewFindings.all') : value}
          </Pill>
        ))}
        <Button variant="ghost" size="sm" icon={<Icon name="refresh" />} onClick={() => { void reload() }}>{t('reviewFindings.refresh')}</Button>
      </div>
      {error ? <p role="alert" className="dt-error">{error.message}</p> : null}
      {!data ? <p>{t('loading')}</p> : rows.length === 0 ? <p className="dt-hint">{t('reviewFindings.empty')}</p>
        : rows.map(row => (
          <ReviewCard key={`${row.repo}#${row.pr}@${row.head}`} row={row} judge={judge} busyKey={saving} />
        ))}
    </Section>
  )
}
