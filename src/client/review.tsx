import { useRef, useState, type FormEvent } from 'react'
import { operatingSample as sampleOf, reviewMetrics, type ReviewRow, type ReviewSample, type FindingVerdict, type Verdict } from '../review-operations.ts'
import { usePoll } from './api.ts'
import { useAction, usePanel } from './provider.tsx'
import { Button, Icon, Tag } from './controls.tsx'
import { Section } from './widgets.tsx'
import { ReviewFindings } from './reviewFindings.tsx'
import type { DshSuperagentKey } from './locales.ts'

const deliveryMetrics = new Set(['prs', 'merged', 'humanTime', 'wait'])
const numberFields = ['minutes', 'waitMinutes', 'valid', 'dismissed', 'pending', 'rounds', 'costUsd'] as const
const booleanFields = ['fixed', 'escalated', 'falseGreen', 'regression', 'rollback', 'incident'] as const
const key = (field: string) => ('review.' + field) as DshSuperagentKey
const day = 86400000
const dateOf = (r: ReviewRow) => r.closedAt ?? r.openedAt
const repo = (r: ReviewRow) => new URL(r.url).host + '/' + new URL(r.url).pathname.split('/').slice(1, 3).join('/')
const ratio = (a: number, b: number) => (b ? `${Math.round((100 * a) / b)}% (${a}/${b})` : '—')
const format = (v: number | null) => (v === null ? '—' : Number(v.toFixed(2)).toString())
function week(row: ReviewRow) {
  const d = new Date(dateOf(row))
  if (!Number.isFinite(d.getTime())) return '—'
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7))
  return d.toISOString().slice(0, 10)
}
function groupBy(rows: ReviewRow[], value: (row: ReviewRow) => string) {
  const map = new Map<string, ReviewRow[]>()
  for (const row of rows) {
    const name = value(row)
    const group = map.get(name) ?? []
    group.push(row)
    map.set(name, group)
  }
  return [...map]
}
function SampleForm({ row, close, refresh }: { row: ReviewRow; close: () => void; refresh: () => Promise<void> }) {
  const { t, call } = usePanel()
  // Pin the revision and head the editor opened on, even when polling updates the underlying row.
  const [original] = useState(row)
  const sample = (original.assessment?.head === original.head ? original.assessment?.sample : undefined) ?? {}
  const [findings, setFindings] = useState<FindingVerdict[]>(sample.findings ?? [])
  function changeFinding(index: number, change: Partial<FindingVerdict>) {
    setFindings((current) => current.map((item, i) => (i === index ? { ...item, ...change } : item)))
  }
  const save = useAction(async (event: FormEvent<HTMLFormElement>) => {
    const fields = new FormData(event.currentTarget)
    const changes: Record<string, string | number | boolean> = {}
    for (const [name, raw] of fields) {
      const value = String(raw).trim()
      if (!value) continue
      if (numberFields.some((f) => f === name)) changes[name] = Number(value)
      else if (booleanFields.some((f) => f === name)) changes[name] = value === 'yes'
      else changes[name] = value
    }
    await call('PUT review-operations/sample', {
      body: {
        url: original.url,
        head: original.head,
        revision: original.assessment?.revision ?? 0,
        sample: { ...(changes as ReviewSample), ...(findings.length && { findings }) },
      },
    })
    await refresh()
    close()
  })
  return (
    <form
      className="dt-form dt-block"
      onSubmit={(e) => {
        e.preventDefault()
        void save.run(e)
      }}
    >
      <p className="dt-hint">{t(key('sampleHint'))}</p>
      <div className="dt-review-fields">
        {(['authorModel', 'reviewerModel'] as const).map((f) => (
          <label key={f}>
            {t(key(f))}
            <input name={f} maxLength={150} defaultValue={sample[f]} />
          </label>
        ))}
        <label>
          {t(key('risk'))}
          <select name="risk" defaultValue={sample.risk}>
            <option value="">—</option>
            {['low', 'medium', 'high'].map((v) => (
              <option value={v} key={v}>
                {t(key(v))}
              </option>
            ))}
          </select>
        </label>
        {numberFields.map((f) => (
          <label key={f}>
            {t(key(f))}
            <input
              name={f}
              disabled={!!findings.length && ['valid', 'dismissed', 'pending'].includes(f)}
              type="number"
              min="0"
              step={['minutes', 'waitMinutes', 'costUsd'].includes(f) ? 'any' : 1}
              defaultValue={sample[f]}
            />
          </label>
        ))}
        {booleanFields.map((f) => (
          <label key={f}>
            {t(key(f))}
            <select name={f} defaultValue={sample[f] === undefined ? '' : sample[f] ? 'yes' : 'no'}>
              <option value="">—</option>
              <option value="yes">{t(key('yes'))}</option>
              <option value="no">{t(key('no'))}</option>
            </select>
          </label>
        ))}
      </div>
      {findings.map((item, i) => (
        <fieldset key={i} className="dt-review-fields">
          <legend>
            {t(key('finding'))} {i + 1}
          </legend>
          <label>
            {t(key('location'))}
            <input
              required
              maxLength={500}
              value={item.location}
              onChange={(e) => changeFinding(i, { location: e.target.value })}
            />
          </label>
          <label>
            {t(key('finding'))}
            <input
              required
              maxLength={1000}
              value={item.finding}
              onChange={(e) => changeFinding(i, { finding: e.target.value })}
            />
          </label>
          <label>
            {t(key('verdict'))}
            <select value={item.verdict} onChange={(e) => changeFinding(i, { verdict: e.target.value as Verdict })}>
              {(['pending', 'confirmed', 'incorrect', 'intentional', 'preexisting'] as const).map((v) => (
                <option key={v} value={v}>
                  {t(key(v))}
                </option>
              ))}
            </select>
          </label>
          <Button variant="ghost" size="sm" type="button" onClick={() => setFindings(findings.filter((_, j) => j !== i))}>
            {t(key('remove'))}
          </Button>
        </fieldset>
      ))}
      <Button variant="outline" size="sm"
        type="button"
        disabled={findings.length >= 100}
        onClick={() => setFindings([...findings, { location: '', finding: '', verdict: 'pending' }])}
      >
        {t(key('addFinding'))}
      </Button>
      <label>
        {t(key('evidence'))}
        <textarea name="evidence" maxLength={3000} defaultValue={sample.evidence} />
      </label>
      <div>
        <Button type="submit" variant="primary" disabled={save.busy}>
          {t(key('save'))}
        </Button>{' '}
        <Button type="button" onClick={close}>
          {t('cancel')}
        </Button>
      </div>
    </form>
  )
}
function ReplayForm({ row, close, refresh }: { row: ReviewRow; close: () => void; refresh: () => Promise<void> }) {
  const { t, call } = usePanel()
  const [original] = useState(row)
  const save = useAction(async (event: FormEvent<HTMLFormElement>) => {
    const form = new FormData(event.currentTarget)
    const field = (name: string) => String(form.get(name) ?? '').trim()
    const head = field('head'),
      authorModel = field('authorModel'),
      reviewerModel = field('reviewerModel')
    const prior = original.replays?.find(
      (c) => c.head === head && c.authorModel === authorModel && c.reviewerModel === reviewerModel
    )
    const verdict = field('cleanBlocked')
    await call('PUT review-operations/replay', {
      body: {
        url: original.url,
        head,
        authorModel,
        reviewerModel,
        revision: prior?.revision ?? 0,
        expected: Number(field('expected')),
        detected: Number(field('detected')),
        ...(verdict && { cleanBlocked: verdict === 'yes' }),
        evidence: field('evidence'),
      },
    })
    await refresh()
    close()
  })
  return (
    <form
      className="dt-form dt-block"
      onSubmit={(e) => {
        e.preventDefault()
        void save.run(e)
      }}
    >
      <div className="dt-review-fields">
        {(['head', 'authorModel', 'reviewerModel'] as const).map((f) => (
          <label key={f}>
            {t(key(f))}
            <input required name={f} defaultValue={f === 'head' ? original.head : sampleOf(original)?.[f]} />
          </label>
        ))}
        {['expected', 'detected'].map((f) => (
          <label key={f}>
            {t(key(f))}
            <input required type="number" min="0" step="1" name={f} />
          </label>
        ))}
        <label>
          {t(key('cleanBlocked'))}
          <select name="cleanBlocked">
            <option value="">—</option>
            <option value="yes">{t(key('yes'))}</option>
            <option value="no">{t(key('no'))}</option>
          </select>
        </label>
      </div>
      <label>
        {t(key('evidence'))}
        <textarea required maxLength={3000} name="evidence" />
      </label>
      <div>
        <Button type="submit" variant="primary" disabled={save.busy}>
          {t(key('saveReplay'))}
        </Button>{' '}
        <Button type="button" onClick={close}>
          {t('cancel')}
        </Button>
      </div>
    </form>
  )
}
export function ReviewPage({ focus }: { focus?: 'overdue' } = {}) {
  const { call, t, navigate } = usePanel()
  const { data, error, reload } = usePoll(() => call('GET review-operations'), [], 60000)
  const [days, setDays] = useState('30'),
    [filters, setFilters] = useState<Record<string, string>>({})
  const [detail, setDetail] = useState('all'),
    [edit, setEdit] = useState('')
  const retry = useAction(async (id:string,challenge:string) => { await call('POST review-operations/:id/retry-pipeline',{id,body:{challenge}}); await reload() })
  const [pilotStart, setPilotStart] = useState('')
  const [limit, setLimit] = useState(30)
  const evidence = useRef<HTMLDivElement>(null)
  const now = Date.now()
  const dimensions: Record<string, (row: ReviewRow) => string> = {
    repo,
    risk: (r) => sampleOf(r)?.risk ?? '',
    size: (r) => (r.lines === undefined ? '' : r.lines < 100 ? '<100' : r.lines < 500 ? '100–499' : '500+'),
    authorModel: (r) => sampleOf(r)?.authorModel ?? '',
    reviewerModel: (r) => sampleOf(r)?.reviewerModel ?? '',
  }
  const cohort = (data ?? []).filter(
    (r) =>
      (!Number(days) || Date.parse(dateOf(r)) >= now - Number(days) * day) &&
      Object.entries(filters).every(
        ([f, v]) => !v || f === 'authorModel' || f === 'reviewerModel' || dimensions[f]?.(r) === v
      )
  )
  const matchesModels = (s?: { authorModel?: string; reviewerModel?: string }) =>
    (!filters.authorModel || filters.authorModel === s?.authorModel) &&
    (!filters.reviewerModel || filters.reviewerModel === s?.reviewerModel)
  const rows = cohort.filter((r) => matchesModels(sampleOf(r)))
  const replayRows = cohort.map((r) => ({ ...r, replays: r.replays?.filter(matchesModels) })).filter((r) => r.replays?.length)
  const replayTotals = reviewMetrics(replayRows, now)
  const m = reviewMetrics(rows, now)
  const mature = (r: ReviewRow) => r.state === 'merged' && !!r.closedAt && Date.parse(r.closedAt) <= now - 7 * day
  const metrics: Array<[string, string, (r: ReviewRow) => boolean]> = [
    ['prs', String(rows.length), () => true],
    ['merged', String(m.merged), (r) => r.state === 'merged'],
    [
      'humanTime',
      `${format(m.minutes.median)} / ${format(m.minutes.p95)}`,
      (r) => r.state === 'merged' && sampleOf(r)?.minutes !== undefined,
    ],
    [
      'wait',
      `${format(m.wait.median)} / ${format(m.wait.p95)}`,
      (r) => sampleOf(r)?.waitMinutes !== undefined,
    ],
    [
      'precision',
      ratio(m.valid, m.valid + m.dismissed),
      (r) => (sampleOf(r)?.valid ?? 0) + (sampleOf(r)?.dismissed ?? 0) > 0,
    ],
    ['coverage', ratio(m.valid + m.dismissed, m.valid + m.dismissed + m.pending), (r) => sampleOf(r)?.valid !== undefined],
    ['recall', ratio(replayTotals.detected, replayTotals.expected), (r) => !!r.replays?.some(c => c.expected > 0)],
    [
      'cleanRate',
      ratio(replayTotals.cleanBlocked, replayTotals.cleanCases),
      (r) => !!r.replays?.some((c) => c.cleanBlocked !== undefined),
    ],
    [
      'converged',
      ratio(m.converged, m.fixes),
      (r) =>
        (sampleOf(r)?.valid ?? 0) > 0 &&
        sampleOf(r)?.rounds !== undefined &&
        sampleOf(r)?.escalated !== undefined &&
        sampleOf(r)?.fixed !== undefined,
    ],
    ['manual', String(m.escalated), (r) => !!sampleOf(r)?.escalated],
    ['gate', ratio(m.falseGreen, m.gateAudits), (r) => sampleOf(r)?.falseGreen !== undefined],
    ...(['regression', 'rollback', 'incident'] as const).map((f): [string, string, (r: ReviewRow) => boolean] => [
      f,
      ratio(m[f][0]!, m[f][1]!),
      (r) => mature(r) && sampleOf(r)?.[f] !== undefined,
    ]),
    [
      'unknownCheckout',
      String(rows.filter((r) => r.runs.some((run) => run.runId)).length),
      (r) => r.runs.some((run) => run.runId),
    ],
    [
      'timeouts',
      String(rows.filter((r) => r.runs.some((run) => run.state === 'timeout')).length),
      (r) => r.runs.some((run) => run.state === 'timeout'),
    ],
  ]
  const visible = (['recall', 'cleanRate'].includes(detail) ? replayRows : rows).filter(
    metrics.find(([f]) => f === detail)?.[2] ?? (() => true)
  )
  const weeks = groupBy(rows, week).sort(([a], [b]) => b.localeCompare(a))
  const replayCases = replayRows.flatMap((r) => r.replays ?? [])
  const replayPairs = [...new Set(replayCases.map((c) => JSON.stringify([c.authorModel, c.reviewerModel])))].sort()
  const roundBuckets = ['0', '1', '2', '3+']
  const bucket = (n: number) => (n >= 3 ? '3+' : String(n))
  const peakWeek = weeks.reduce((peak, [, batch]) => Math.max(peak, batch.length), 1)
  const pairs = groupBy(
    rows.filter((r) => sampleOf(r)?.authorModel && sampleOf(r)?.reviewerModel),
    (r) => JSON.stringify([sampleOf(r)?.authorModel, sampleOf(r)?.reviewerModel])
  )
  function options(field: string, get: (r: ReviewRow) => string) {
    const values = (data ?? []).map(get)
    if (field === 'authorModel' || field === 'reviewerModel')
      for (const row of data ?? []) {
        for (const replay of row.replays ?? []) values.push(replay[field])
      }
    return [...new Set(values.filter(Boolean))].sort()
  }
  const metricButton = ([field, value]: typeof metrics[number]) => {
    const samples = field === 'humanTime' ? m.minutes.n : field === 'wait' ? m.wait.n : undefined
    return <button type="button" key={field} aria-pressed={detail === field} onClick={() => {
      setDetail(detail === field ? 'all' : field)
      setLimit(30)
    }}>
      <span>{t(key(field))}</span>
      {samples === 0 ? <small className="dt-review-no-samples">{t(key('noSamples'))}</small>
        : <strong>{value}{samples !== undefined && <small> (n={samples})</small>}</strong>}
    </button>
  }
  return (
    <>
      {error && (
        <p role="alert" className="dt-error">
          {error.message}
        </p>
      )}
      <ReviewFindings focus={focus} />
      {!data ? (
        !error && <p>{t('loading')}</p>
      ) : (
        <div className="dt-review-page">
          <div className="dt-review-heading">
            <h2>{t(key('delivery'))}</h2>
            <details className="dt-review-scope">
              <summary>{t(key('scopeLabel'))}</summary>
              <p className="dt-hint">{t(key('scope'))}</p>
            </details>
          </div>
          <div className="dt-review-fields dt-review-filters">
            <label>
              {t(key('period'))}
              <select value={days} onChange={(e) => setDays(e.target.value)}>
                {['7', '30', '90', '0'].map((d) => (
                  <option key={d} value={d}>
                    {d === '0' ? t(key('all')) : d}
                  </option>
                ))}
              </select>
            </label>
            {Object.entries(dimensions).map(([f, get]) => (
              <label key={f}>
                {t(key(f))}
                <select value={filters[f] ?? ''} onChange={(e) => setFilters({ ...filters, [f]: e.target.value })}>
                  <option value="">{t(key('all'))}</option>
                  {options(f, get).map((v) => (
                    <option key={v} value={v}>
                      {f === 'risk' ? t(key(v)) : v}
                    </option>
                  ))}
                </select>
              </label>
            ))}
          </div>
          <div className="dt-review-scoreboard">
            <div className="dt-review-metrics dt-review-delivery">
              {metrics.filter(([field]) => deliveryMetrics.has(field)).map(metricButton)}
            </div>
            <details className="dt-review-quality">
              <summary>{t(key('qualityMetrics'))}</summary>
              <div className="dt-review-metrics">
                {metrics.filter(([field]) => !deliveryMetrics.has(field)).map(metricButton)}
              </div>
            </details>
            {detail !== 'all' && <button type="button" className="dt-review-jump" onClick={() => evidence.current?.focus()}>
              {t(key(detail))} · {t(key('details'))} ({visible.length})<Icon name="chevron-right" size={14} />
            </button>}
          </div>
          <div className="dt-review-analysis">
            <Section title={t(key('trend'))}>
              <div className="dt-review-scroll">
                <table>
                  <thead>
                    <tr>
                      {['week', 'prs', 'merged', 'humanTime', 'precision'].map((f) => (
                        <th key={f}>{t(key(f))}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {weeks.map(([w, rs]) => {
                      const s = reviewMetrics(rs, now)
                      return (
                        <tr key={w}>
                          <td>{w}</td>
                          <td>
                            <span className="dt-review-volume"><span aria-hidden="true"><i style={{ width: `${100 * rs.length / peakWeek}%` }} /></span>{rs.length}</span>
                          </td>
                          <td>{s.merged}</td>
                          <td>
                            {format(s.minutes.median)} / {format(s.minutes.p95)} (n={s.minutes.n})
                          </td>
                          <td>{ratio(s.valid, s.valid + s.dismissed)}</td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </Section>
            <Section title={t(key('distribution'))}>
              <dl className="dt-review-rounds">
                {roundBuckets.map((b) => {
                  const count = rows.filter(
                    (r) => sampleOf(r)?.rounds !== undefined && bucket(sampleOf(r)!.rounds!) === b
                  ).length
                  return (
                    <div key={b}>
                      <dt>{t(key('rounds'))} {b}</dt><dd>{count}</dd>
                    </div>
                  )
                })}
              </dl>
            </Section>
          </div>
          <Section title={t(key('baseline'))}>
            <label className="dt-review-date">
              {t(key('pilotDate'))} <input type="date" value={pilotStart} onChange={(e) => setPilotStart(e.target.value)} />
            </label>
            {pilotStart && (
              <div className="dt-review-scroll">
                <table>
                  <thead>
                    <tr>
                      {['cohort', 'prs', 'humanTime', 'regression', 'rollback'].map((f) => (
                        <th key={f}>{t(key(f))}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {['before', 'after'].map((period) => {
                      const group = rows.filter((r) => dateOf(r).slice(0, 10) < pilotStart === (period === 'before'))
                      const s = reviewMetrics(group, now)
                      return (
                        <tr key={period}>
                          <td>{t(key(period))}</td>
                          <td>{group.length}</td>
                          <td>
                            {format(s.minutes.median)} / {format(s.minutes.p95)} (n={s.minutes.n})
                          </td>
                          <td>{ratio(s.regression[0]!, s.regression[1]!)}</td>
                          <td>{ratio(s.rollback[0]!, s.rollback[1]!)}</td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Section>
          <Section title={t(key('pairs'))}>
            {pairs.length > 0 && <div className="dt-review-scroll">
              <table>
                <thead>
                  <tr>
                    {['authorModel', 'reviewerModel', 'prs', 'precision', 'converged', 'humanTime', 'meanCost'].map((f) => (
                      <th key={f}>{t(key(f))}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {pairs.map(([pair, rs]) => {
                    const s = reviewMetrics(rs, now)
                    const [a, b] = JSON.parse(pair) as [string, string]
                    return (
                      <tr key={pair}>
                        <td>{a}</td>
                        <td>{b}</td>
                        <td>{rs.length}</td>
                        <td>{ratio(s.valid, s.valid + s.dismissed)}</td>
                        <td>{ratio(s.converged, s.fixes)}</td>
                        <td>
                          {format(s.minutes.median)} / {format(s.minutes.p95)} (n={s.minutes.n})
                        </td>
                        <td>
                          {format(s.cost)} (n={s.costSamples})
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>}
            {!pairs.length && <p className="dt-hint">{t(key('noPairs'))}</p>}
          </Section>
          {replayPairs.length > 0 && (
            <Section title={t(key('replayPairs'))}>
              <div className="dt-review-scroll">
                <table>
                  <thead>
                    <tr>
                      {['authorModel', 'reviewerModel', 'cases', 'recall', 'cleanRate'].map((f) => (
                        <th key={f}>{t(key(f))}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {replayPairs.map((pair) => {
                      const [a, b] = JSON.parse(pair) as [string, string]
                      const cases = replayCases.filter((c) => c.authorModel === a && c.reviewerModel === b)
                      const clean = cases.filter((c) => c.cleanBlocked !== undefined)
                      return (
                        <tr key={pair}>
                          <td>{a}</td>
                          <td>{b}</td>
                          <td>{cases.length}</td>
                          <td>
                            {ratio(
                              cases.reduce((n, c) => n + c.detected, 0),
                              cases.reduce((n, c) => n + c.expected, 0)
                            )}
                          </td>
                          <td>{ratio(clean.filter((c) => c.cleanBlocked).length, clean.length)}</td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </Section>
          )}
          <div className="dt-review-evidence" ref={evidence} tabIndex={-1} role="region" aria-label={t(key('details'))}>
            <Section title={t(key('details'))} count={visible.length}>
              {detail !== 'all' && <Button variant="outline" size="sm" className="dt-review-clear" onClick={() => setDetail('all')}>
                {t(key(detail))}<Icon name="close" size={12} />
              </Button>}
              {!visible.length && <p className="dt-hint">{t(key('empty'))}</p>}
              {visible.slice(0, limit).map((r) => (
                <details key={r.url} className="dt-review-record">
                  <summary>
                    <Icon name="chevron-right" size={14} />
                    <span className="dt-review-pr-title">{r.title || r.url}</span>
                    <time dateTime={dateOf(r)}>{dateOf(r).slice(0, 10)}</time>
                    <Tag tone={r.state === 'merged' ? 'success' : r.state === 'open' ? 'info' : 'neutral'}>{t(key(r.state))}</Tag>
                  </summary>
                  <div className="dt-review-record-body">
                    <p>
                      <a href={r.url} target="_blank" rel="noreferrer">
                        {r.url}
                      </a>{' '}
                      · {r.head || t(key('unknownSha'))}
                    </p>
                    {r.ticketId && (
                      <Button variant="outline" size="sm" onClick={() => navigate({ page: 'execution', id: r.ticketId! })}>{t('term.ticket')}</Button>
                    )}
                    <ul>
                      {r.runs.map((run) => (
                        <li key={JSON.stringify([run.sha, run.runId ?? run.state])}>
                          {run.sha || '—'} · {t(key(run.state))}{' '}
                          {run.link && /^https?:\/\//i.test(run.link) ? (
                            <a href={run.link} target="_blank" rel="noreferrer">
                              {run.runId}
                            </a>
                          ) : (
                            run.runId
                          )}
                        </li>
                      ))}
                    </ul>
                    {!!r.replays?.length && (
                      <ul>
                        {r.replays.map((c) => (
                          <li key={JSON.stringify([c.head, c.authorModel, c.reviewerModel])}>
                            {t(key('recall'))} · {c.head} · {c.authorModel} → {c.reviewerModel} · {c.detected}/{c.expected} ·{' '}
                            {c.evidence}
                          </li>
                        ))}
                      </ul>
                    )}
                    {r.workflow && <section>
                      <strong>{t('reviewWorkflow')} · {t(r.workflow.phase === 'manual' ? 'reviewNeedsManual' : r.workflow.phase === 'approval' && !r.workflow.required ? 'reviewNeedsCi' : key(r.workflow.phase))}</strong>
                      <p>{r.workflow.model.provider} / {r.workflow.model.model} · {r.workflow.approvals.length}/{r.workflow.required} {t(key('signoffs'))}</p>
                      {r.workflow.lastError && <p className="dt-error">{r.workflow.lastError}</p>}
                      {r.workflow.pipeline && <p>{r.workflow.pipeline.id} · {r.workflow.pipeline.state} · {r.workflow.pipeline.runId}</p>}
                      {r.workflow.pipeline && ['failed','submitting'].includes(r.workflow.pipeline.state) && <Button disabled={retry.busy}
                        onClick={()=>void retry.run(r.workflow!.ticketId,r.workflow!.challenge)}>{t('reviewRetryPipeline')}</Button>}
                      <pre style={{whiteSpace:'pre-wrap'}}>{r.workflow.reason}</pre>
                      {r.workflow.rounds.map((round,i)=><details key={i}><summary>{round.head} · {round.at} · {round.findings.length} {t(key('blocking'))}</summary>
                        <p>{round.checks.join(' · ')}</p>{round.findings.map((f,j)=><p key={j}>{f.file}:{f.line} · {f.problem} · {f.consequence}</p>)}</details>)}
                      {r.workflow.approvals.map(a=><p key={a.login}>{a.login} · {a.evidence}</p>)}
                    </section>}
                    {r.assessment && (
                      <>
                        <p>
                          {r.assessment.head !== r.head && t(key('stale'))} {r.assessment.head}
                        </p>
                        <dl className="dt-review-fields">
                          {Object.entries(r.assessment.sample)
                            .filter(([f]) => f !== 'findings')
                            .map(([f, v]) => (
                              <div key={f}>
                                <dt>{t(key(f))}</dt>
                                <dd>{typeof v === 'boolean' ? t(key(v ? 'yes' : 'no')) : String(v)}</dd>
                              </div>
                            ))}
                        </dl>
                        {r.assessment.sample.findings?.map((f, i) => (
                          <p key={i}>
                            {f.location} · {f.finding} · {t(key(f.verdict))}
                          </p>
                        ))}
                      </>
                    )}
                    {edit === r.url ? (
                      <SampleForm row={r} refresh={reload} close={() => setEdit('')} />
                    ) : (
                      <Button onClick={() => setEdit(r.url)}>{t(key('sample'))}</Button>
                    )}
                    {edit === r.url + '#replay' ? (
                      <ReplayForm row={r} refresh={reload} close={() => setEdit('')} />
                    ) : (
                      <Button onClick={() => setEdit(r.url + '#replay')}>{t(key('saveReplay'))}</Button>
                    )}
                  </div>
                </details>
              ))}
              {visible.length > limit && <Button onClick={() => setLimit(limit + 30)}>{t('loadMore')}</Button>}
            </Section>
          </div>
        </div>
      )}
    </>
  )
}
