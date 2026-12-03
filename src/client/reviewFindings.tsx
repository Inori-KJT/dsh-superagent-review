/** 评审运营页顶部的发现清单：把 `orchestrator_review_result` 写进库的发现列出来，并让人逐条下判决。 */
import { useState } from 'react'
import type { ReviewFindingsRow } from '../app/views/review-findings.ts'
import type { FindingVerdict } from '../review/records.ts'
import { usePoll } from './api.ts'
import { useAction, usePanel } from './provider.tsx'
import { Section } from './widgets.tsx'

const VERDICTS: FindingVerdict[] = ['confirmed', 'incorrect', 'intentional', 'preexisting']

/** 一次评审对应的一行：标题行加发现清单。 */
function Row({ row, judge }: { row: ReviewFindingsRow; judge: (fingerprint: string, verdict: FindingVerdict) => Promise<unknown> }) {
  const { t } = usePanel()
  const [busy, setBusy] = useState('')
  const run = async (fingerprint: string, verdict: FindingVerdict) => {
    setBusy(fingerprint)
    try { await judge(fingerprint, verdict) } finally { setBusy('') }
  }
  return (
    <div className="dt-block">
      <p className="dt-hint">
        {row.repo} #{row.pr} · head {row.head.slice(0, 8)} · {row.verdict} · {row.mode}
        {row.round === undefined ? '' : ` · r${row.round}`}
        {` · ${t('reviewFindings.pending')} ${row.counts.pending}/${row.findings.length}`}
        {row.ticketId ? ` · ${row.ticketId.slice(0, 8)}` : ''}
      </p>
      {row.findings.length === 0 ? <p className="dt-hint">{t('reviewFindings.noFindings')}</p> : (
        <table className="dt-review-findings">
          <thead>
            <tr>
              <th>{t('reviewFindings.severity')}</th>
              <th>{t('reviewFindings.location')}</th>
              <th>{t('reviewFindings.finding')}</th>
              <th>{t('reviewFindings.verdict')}</th>
            </tr>
          </thead>
          <tbody>
            {row.findings.map(finding => (
              <tr key={finding.fingerprint}>
                <td className={`sev-${finding.severity}`}>{finding.severity}</td>
                <td>{finding.file}:{finding.line}</td>
                <td>
                  {finding.title}
                  {finding.detail ? <><br /><small className="dt-hint">{finding.detail}</small></> : null}
                  {finding.trigger ? <><br /><small className="dt-hint">{t('reviewFindings.trigger')}: {finding.trigger}</small></> : null}
                  {finding.outcome ? <><br /><small className="dt-hint">{t('reviewFindings.outcome')}: {finding.outcome}</small></> : null}
                </td>
                <td>
                  <div className="dt-review-verdicts">
                    {VERDICTS.map(verdict => (
                      <button type="button" key={verdict} disabled={busy === finding.fingerprint}
                        aria-pressed={finding.verdict === verdict}
                        onClick={() => { void run(finding.fingerprint, verdict) }}>
                        {t(`reviewFindings.${verdict}` as 'reviewFindings.confirmed')}
                      </button>
                    ))}
                  </div>
                  {finding.verdict ? <small className="dt-hint">{t(`reviewFindings.${finding.verdict}` as 'reviewFindings.confirmed')}</small> : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}

export function ReviewFindings() {
  const { call, t } = usePanel()
  const { data, error, reload } = usePoll(() => call('GET review-findings'), [], 30000)
  const judge = useAction(async (row: ReviewFindingsRow, fingerprint: string, verdict: FindingVerdict) => {
    await call('PUT review-findings/verdict', {
      body: { repo: row.repo, pr: row.pr, head: row.head, fingerprint, verdict, revision: row.revision },
    })
    await reload()
  })
  const rows = data ?? []
  return (
    <Section title={t('reviewFindings.title')}>
      {error ? <p role="alert" className="dt-error">{error.message}</p> : null}
      {!data ? <p>{t('loading')}</p> : rows.length === 0 ? <p className="dt-hint">{t('reviewFindings.empty')}</p> : rows.map(row => (
        <Row key={`${row.repo}#${row.pr}@${row.head}`} row={row}
          judge={(fingerprint, verdict) => judge.run(row, fingerprint, verdict)} />
      ))}
    </Section>
  )
}
