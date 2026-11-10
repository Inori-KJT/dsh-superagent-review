// @vitest-environment jsdom
import { beforeEach, expect, it } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { all, click, field, find, remount, settle, text, type, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()
beforeEach(() => localStorage.clear())

function newerRelease(assetAvailable = true) {
  server.release = { currentVersion: '0.1.0', latestVersion: '0.2.0', tag: 'v0.2.0', notes: '## 改进\n- 更安全的更新',
    url: 'https://gitcode.test/releases/v0.2.0', updateAvailable: true, assetAvailable }
}

it('shows the installed version and checks immediately on demand', async () => {
  await remount()
  expect(text()).toContain('v0.1.0')
  expect(text()).toContain(zh['update.upToDate'])
  const before = server.requests.filter(request => request.path === 'update/check').length
  await click(zh['update.checkNow'])
  expect(server.requests.filter(request => request.path === 'update/check').length).toBe(before + 1)
})

it('shows release notes, confirms an update, and reports a required restart', async () => {
  newerRelease()
  await remount()
  expect(text()).toContain(zh['update.available'].replace('{version}', '0.2.0'))
  expect(text()).toContain('更安全的更新')
  expect(document.querySelector<HTMLAnchorElement>('a[href="https://gitcode.test/releases/v0.2.0"]')?.textContent)
    .toBe(zh['update.releaseLink'])
  await click(zh['update.applyNow'])
  expect(text()).toContain(zh['update.applyInterrupts'].replace('{count}', '2'))
  await click(zh.confirm)
  expect(server.requests.find(request => request.path === 'update/apply')).toMatchObject({ method: 'POST', body: { tag: 'v0.2.0' } })
  expect(text()).toContain(zh['update.applyRestart'])
})

it('skips only the current release and disables one-click update when its package is missing', async () => {
  newerRelease()
  await remount()
  await click(zh['update.skip'])
  expect(localStorage.getItem('dsh.superagent.skipVersion.v1')).toBe('0.2.0')
  expect(text()).toContain(zh['update.skipped'].replace('{version}', '0.2.0'))
  expect(all('button').some(button => button.textContent === zh['update.applyNow'])).toBe(false)
  localStorage.clear()
  newerRelease(false)
  await remount()
  expect(text()).toContain(zh['update.noAsset'])
  expect(all('button').some(button => button.textContent === zh['update.applyNow'])).toBe(false)
})

it('saves release settings, tests the connection, and clears only the token', async () => {
  server.updateError = { status: 403, code: 'missing-token', operation: 'check' }
  await remount()
  expect(text()).toContain(zh['update.needToken'])
  await click(zh['update.settings'])
  await type(field<HTMLInputElement>(zh['update.token']), 'new-secret-token')
  await type(field<HTMLInputElement>(zh['update.repository']), 'Acme/superagent-releases')
  await type(field<HTMLInputElement>(zh['update.interval']), '6')
  await click(find(zh['update.prerelease'], '[role="switch"]'))
  await click(zh['update.testConnection'])
  expect(text()).toContain(zh['update.testOk'].replace('{repo}', 'TokensService/dsh-superagent-prototype'))
  await click(zh['update.save'])
  expect(server.requests.find(request => request.path === 'update/settings' && request.method === 'PUT')).toMatchObject({ body: {
    token: 'new-secret-token', repo: 'Acme/superagent-releases', checkIntervalHours: 6, includePrerelease: true,
  } })
  expect(text()).toContain(zh['update.upToDate'])
  await click(zh['update.clearToken'])
  expect(server.update.settings).toMatchObject({ tokenSet: false, repo: 'Acme/superagent-releases', checkIntervalHours: 6,
    includePrerelease: true })
  expect(text()).toContain(zh['update.needToken'])
})

it('distinguishes a bad token and a missing release from a network failure', async () => {
  server.updateError = { status: 403, code: 'bad-token', operation: 'check' }
  await remount()
  expect(text()).toContain(zh['update.badToken'])
  server.updateError = { status: 404, code: 'no-release', operation: 'check' }
  localStorage.clear()
  await remount()
  expect(text()).toContain(zh['update.noRelease'])
  server.updateError = { status: 500, code: 'release-request-failed', operation: 'check' }
  localStorage.clear()
  await remount()
  expect(text()).toContain(zh['update.checkFailed'])
  expect(text()).toContain('release-request-failed')
})

it('shows the manual installation command when the host cannot apply a downloaded update', async () => {
  newerRelease()
  server.updateError = { status: 500, code: 'install-unavailable', operation: 'apply', tgzPath: '/srv/update/dsh-superagent-0.2.0.tgz' }
  await remount()
  await click(zh['update.applyNow'])
  await click(zh.confirm)
  expect(text()).toContain('install-unavailable')
  expect(document.querySelector('.dt-update-command')?.textContent)
    .toBe('dsh plugin --profile web add "/srv/update/dsh-superagent-0.2.0.tgz"')
})

it('can disable and re-enable automatic checks', async () => {
  await remount()
  await click(zh['update.settings'])
  await click(find(zh['update.autoCheck'], '[role="switch"]'))
  expect(localStorage.getItem('dsh.superagent.updateCheck.v1')).toBe('0')
  const before = server.requests.filter(request => request.path === 'update/check').length
  await settle()
  expect(server.requests.filter(request => request.path === 'update/check').length).toBe(before)
  await click(find(zh['update.autoCheck'], '[role="switch"]'))
  expect(localStorage.getItem('dsh.superagent.updateCheck.v1')).toBe('1')
  expect(server.requests.filter(request => request.path === 'update/check').length).toBe(before + 1)
})
