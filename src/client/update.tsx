/** Installed-version display, release checks and operator-controlled bundle updates for the Overview. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ApiResponse } from '../app/api.ts'
import { ApiError } from './api.ts'
import { Button, Icon, Input, Switch, Tag } from './controls.tsx'
import { usePanel, usePanelData } from './provider.tsx'
import { ConfirmButton, ExternalLink, Hint, MarkdownLite, Section } from './widgets.tsx'

type UpdateView = ApiResponse<'GET update'>
type ReleaseCheck = ApiResponse<'GET update/check'>
type CheckState = 'loading' | 'idle' | 'checking' | 'current' | 'available' | 'skipped' | 'needToken' | 'badToken' | 'noRelease' | 'failed'
type Result = { kind: 'ok' | 'restart' | 'failed'; message: string; command?: string }
const AUTO_CHECK_KEY = 'dsh.superagent.updateCheck.v1'
const LAST_CHECK_KEY = 'dsh.superagent.lastUpdateCheck.v1'
const SKIP_VERSION_KEY = 'dsh.superagent.skipVersion.v1'

function updateCode(error: unknown): string {
  return error instanceof ApiError ? error.details.update?.code ?? '' : ''
}
function failureText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Shows release status without putting GitCode credentials or private downloads in the browser. */
export function UpdateSection() {
  const { t, call, notify } = usePanel()
  const { running } = usePanelData()
  const [info, setInfo] = useState<UpdateView>()
  const [release, setRelease] = useState<ReleaseCheck>()
  const [status, setStatus] = useState<CheckState>('loading')
  const [diagnostic, setDiagnostic] = useState('')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [autoCheck, setAutoCheck] = useState(() => localStorage.getItem(AUTO_CHECK_KEY) !== '0')
  const [token, setToken] = useState('')
  const [repo, setRepo] = useState('')
  const [hours, setHours] = useState(24)
  const [prerelease, setPrerelease] = useState(false)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [connection, setConnection] = useState<{ ok: boolean; text: string }>()
  const [applying, setApplying] = useState(false)
  const [result, setResult] = useState<Result>()
  const checking = useRef(false)
  const mounted = useRef(true)
  useEffect(() => () => { mounted.current = false }, [])

  const acceptInfo = useCallback((value: UpdateView) => {
    setInfo(value)
    setRepo(value.settings.repo)
    setHours(value.settings.checkIntervalHours)
    setPrerelease(value.settings.includePrerelease)
  }, [])
  const check = useCallback(async (force = false, current?: UpdateView) => {
    if (checking.current) return
    const settings = current?.settings ?? info?.settings
    const throttle = (settings?.checkIntervalHours ?? 24) * 3_600_000
    if (!force && Date.now() - Number(localStorage.getItem(LAST_CHECK_KEY) ?? 0) < throttle) {
      setStatus('idle')
      return
    }
    checking.current = true
    setStatus('checking')
    setDiagnostic('')
    try {
      const value = await call('GET update/check')
      if (!mounted.current) return
      localStorage.setItem(LAST_CHECK_KEY, String(Date.now()))
      setRelease(value)
      if (!value.updateAvailable) setStatus('current')
      else if (localStorage.getItem(SKIP_VERSION_KEY) === value.latestVersion) setStatus('skipped')
      else setStatus('available')
    } catch (error) {
      if (!mounted.current) return
      const code = updateCode(error)
      setStatus(code === 'missing-token' ? 'needToken' : code === 'bad-token' ? 'badToken' : code === 'no-release' ? 'noRelease' : 'failed')
      setDiagnostic(['missing-token', 'bad-token', 'no-release'].includes(code) ? '' : failureText(error))
    } finally { checking.current = false }
  }, [call, info?.settings])
  useEffect(() => {
    void call('GET update').then(value => {
      if (!mounted.current) return
      acceptInfo(value)
      setStatus('idle')
      if (localStorage.getItem(AUTO_CHECK_KEY) !== '0') void check(false, value)
    }).catch(error => {
      if (mounted.current) { setStatus('failed'); setDiagnostic(failureText(error)) }
    })
    // The initial settings load owns the first automatic check; later checks are explicit or follow a settings save.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const save = async () => {
    if (saving) return
    setSaving(true)
    setConnection(undefined)
    try {
      const value = await call('PUT update/settings', { body: {
        ...token.trim() ? { token: token.trim() } : {}, repo: repo.trim(), checkIntervalHours: hours, includePrerelease: prerelease,
      } })
      acceptInfo(value)
      setToken('')
      notify(t('update.saved'))
      await check(true, value)
    } catch (error) { setConnection({ ok: false, text: failureText(error) }) }
    finally { setSaving(false) }
  }
  const clearToken = async () => {
    if (saving) return
    setSaving(true)
    try {
      const value = await call('DELETE update/settings')
      acceptInfo(value)
      setToken('')
      setRelease(undefined)
      setStatus('needToken')
      setConnection(undefined)
    } catch (error) { setConnection({ ok: false, text: failureText(error) }) }
    finally { setSaving(false) }
  }
  const testConnection = async () => {
    if (testing) return
    setTesting(true)
    setConnection(undefined)
    try {
      const value = await call('POST update/test', { body: token.trim() ? { token: token.trim() } : {} })
      setConnection({ ok: true, text: t('update.testOk', { repo: value.fullName }) })
    } catch (error) {
      const code = updateCode(error)
      setConnection({ ok: false, text: code === 'missing-token' ? t('update.needToken') : code === 'bad-token' ? t('update.badToken')
        : code === 'repo-not-found' ? t('update.repoNotFound') : failureText(error) })
    } finally { setTesting(false) }
  }
  const apply = async () => {
    if (!release || applying) return
    setApplying(true)
    setResult(undefined)
    try {
      const value = await call('POST update/apply', { body: { tag: release.tag } })
      if (value.application === 'restart-required') {
        setResult({ kind: 'restart', message: t('update.applyRestart') })
      } else {
        setResult({ kind: 'ok', message: t('update.applyOk') })
        setTimeout(() => window.location.reload(), 1500)
      }
    } catch (error) {
      const tgzPath = error instanceof ApiError ? error.details.update?.tgzPath : undefined
      const detail = error instanceof ApiError ? error.details.update?.diagnostic : undefined
      const message = failureText(error)
      setResult({ kind: 'failed', message: detail && !message.includes(detail) ? `${message}: ${detail}` : message,
        ...tgzPath ? { command: `dsh plugin --profile web add "${tgzPath}"` } : {} })
    } finally { setApplying(false) }
  }
  const skip = () => {
    if (!release) return
    localStorage.setItem(SKIP_VERSION_KEY, release.latestVersion)
    setStatus('skipped')
  }
  const toggleAuto = (enabled: boolean) => {
    localStorage.setItem(AUTO_CHECK_KEY, enabled ? '1' : '0')
    setAutoCheck(enabled)
    if (enabled) void check(true)
  }
  const stateText = status === 'checking' ? t('update.checking') : status === 'current' ? t('update.upToDate')
    : status === 'available' && release ? t('update.available', { version: release.latestVersion })
    : status === 'skipped' && release ? t('update.skipped', { version: release.latestVersion })
    : status === 'needToken' ? t('update.needToken') : status === 'badToken' ? t('update.badToken')
    : status === 'noRelease' ? t('update.noRelease') : status === 'failed' ? t('update.checkFailed')
    : status === 'loading' ? t('loading') : ''
  const tone = status === 'available' ? 'info' : status === 'current' ? 'success'
    : ['needToken', 'badToken', 'noRelease', 'failed'].includes(status) ? 'warning' : 'neutral'
  return <Section title={t('update.title')} action={<div className="dt-actions">
    <Button variant="ghost" size="sm" icon={<Icon name="settings" size={14} />} aria-expanded={settingsOpen}
      onClick={() => setSettingsOpen(!settingsOpen)}>{t('update.settings')}</Button>
    <Button variant="outline" size="sm" icon={<Icon name="refresh" size={14} />} disabled={status === 'checking' || !info}
      onClick={() => { void check(true) }}>{status === 'checking' ? t('update.checking') : t('update.checkNow')}</Button>
  </div>}>
    <div className="dt-version-summary">
      <span className="dt-version-number">v{info?.currentVersion ?? '—'}</span>
      {stateText && <Tag tone={tone}>{stateText}</Tag>}
      {info?.settings.tokenSet && <span className="dt-row-meta">{t('update.tokenSet', { token: info.settings.tokenMasked })}</span>}
    </div>
    {diagnostic && <p className="dt-error" role="alert">{diagnostic}</p>}
    {release && (status === 'available' || status === 'skipped') && <div className="dt-release-card">
      <div className="dt-version-summary">
        <strong>{t('update.releaseVersion', { version: release.latestVersion })}</strong>
        {release.url && <ExternalLink href={release.url}>{t('update.releaseLink')}</ExternalLink>}
      </div>
      {release.notes && <MarkdownLite text={release.notes} />}
      {status === 'available' && <div className="dt-actions">
        {release.assetAvailable ? <ConfirmButton variant="outline" icon="refresh" label={applying ? t('update.applying') : t('update.applyNow')}
          title={t('update.applyNow')} message={running ? t('update.applyInterrupts', { count: running }) : t('update.applyConfirm')}
          onConfirm={apply} /> : <Hint>{t('update.noAsset')}</Hint>}
        <Button variant="ghost" size="sm" disabled={applying} onClick={skip}>{t('update.skip')}</Button>
      </div>}
    </div>}
    {result && <div className={result.kind === 'failed' ? 'dt-error' : 'dt-banner'} role="status">
      <div>{result.message}</div>
      {result.command && <code className="dt-code dt-update-command">{result.command}</code>}
    </div>}
    {settingsOpen && <div className="dt-update-settings">
      <div className="dt-switch-row"><span>{t('update.autoCheck')}</span><Switch checked={autoCheck} onChange={toggleAuto}
        label={t('update.autoCheck')} /></div>
      <label className="dt-field"><span>{t('update.token')}</span><Input type="password" value={token} autoComplete="off"
        aria-label={t('update.token')} placeholder={info?.settings.tokenSet ? info.settings.tokenMasked : t('update.tokenPlaceholder')}
        onChange={event => setToken(event.target.value)} /></label>
      <label className="dt-field"><span>{t('update.repository')}</span><Input value={repo} maxLength={128}
        aria-label={t('update.repository')} onChange={event => setRepo(event.target.value)} /></label>
      <label className="dt-field"><span>{t('update.interval')}</span><Input type="number" min={1} max={168} value={hours}
        aria-label={t('update.interval')} onChange={event => setHours(Number(event.target.value))} /></label>
      <div className="dt-switch-row"><span>{t('update.prerelease')}</span><Switch checked={prerelease} onChange={setPrerelease}
        label={t('update.prerelease')} /></div>
      <div className="dt-actions">
        <Button variant="outline" size="sm" disabled={testing || saving} onClick={() => { void testConnection() }}>{testing
          ? t('update.testing') : t('update.testConnection')}</Button>
        <Button variant="primary" size="sm" disabled={saving || testing || !repo.trim() || hours < 1 || hours > 168}
          onClick={() => { void save() }}>{saving ? t('update.saving') : t('update.save')}</Button>
        {info?.settings.tokenSet && <Button variant="ghost" size="sm" disabled={saving || testing}
          onClick={() => { void clearToken() }}>{t('update.clearToken')}</Button>}
      </div>
      {connection && <p className={connection.ok ? 'dt-hint' : 'dt-error'} role="status">{connection.text}</p>}
    </div>}
  </Section>
}
