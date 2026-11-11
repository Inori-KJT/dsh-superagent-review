import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { execFile } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { compareVersions, PluginUpdater, UpdateError, type PluginUpdateOptions } from '../src/app/updates.ts'

const GZIP = Buffer.from([0x1f, 0x8b, 0x08, 0, 0, 0, 0, 0, 0, 3])
const BYTES = Buffer.concat([GZIP, Buffer.alloc(700_000, 7)])
const digest = (bytes: Buffer) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
let directory: string
let profileDirectory: string
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'superagent-updates-'))
  profileDirectory = join(directory, 'profile')
})
afterEach(async () => { await rm(directory, { recursive: true, force: true }); vi.restoreAllMocks() })
function updater(options: Partial<PluginUpdateOptions> = {}) {
  return new PluginUpdater({ directory, profileDirectory, currentVersion: '0.1.0', ...options })
}
async function saveToken(instance: PluginUpdater): Promise<void> {
  await instance.save({ token: 'gitcode-secret-123456' })
}
function release(version = '0.2.0', bytes = BYTES) {
  return { tag_name: `v${version}`, body: '## Changes\n- safer updates', html_url: `https://gitcode.test/releases/v${version}`,
    assets: [{ name: `dsh-superagent-${version}.tgz`, browser_download_url: 'https://gitcode.test/download', size: bytes.length,
      digest: digest(bytes) }] }
}

describe('update settings and release checks', () => {
  it('stores tokens with mode 0600, returns only a mask, and preserves preferences when clearing', async () => {
    const instance = updater()
    expect(await instance.view()).toMatchObject({ currentVersion: '0.1.0', settings: { tokenSet: false,
      repo: 'TokensService/dsh-superagent-prototype', checkIntervalHours: 24, includePrerelease: false } })
    const saved = await instance.save({ token: 'gitcode-secret-123456', repo: 'Acme/superagent', checkIntervalHours: 6,
      includePrerelease: true })
    expect(saved.settings).toEqual({ tokenSet: true, tokenMasked: '••••3456', repo: 'Acme/superagent', checkIntervalHours: 6,
      includePrerelease: true })
    expect(JSON.stringify(saved)).not.toContain('gitcode-secret')
    expect(JSON.parse(await readFile(join(directory, 'update-settings.json'), 'utf8')).token).toBe('gitcode-secret-123456')
    if (process.platform !== 'win32') expect((await stat(join(directory, 'update-settings.json'))).mode & 0o777).toBe(0o600)
    expect((await instance.clearToken()).settings).toMatchObject({ tokenSet: false, repo: 'Acme/superagent', checkIntervalHours: 6,
      includePrerelease: true })
    await expect(instance.save({})).rejects.toThrow()
    await expect(instance.save({ checkIntervalHours: 0 })).rejects.toThrow()
  })

  it('tests an unsaved token without persisting it and distinguishes token and repository failures', async () => {
    const requests: string[] = []
    const instance = updater({ fetchImpl: vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      requests.push(url)
      if (url.endsWith('/repos/Acme/missing')) return json({}, 404)
      return json({ full_name: 'Acme/superagent' })
    }) as typeof fetch })
    await expect(instance.test({})).rejects.toMatchObject({ code: 'missing-token' })
    expect(await instance.test({ token: 'unsaved-secret' })).toEqual({ ok: true, repo: 'TokensService/dsh-superagent-prototype',
      fullName: 'Acme/superagent' })
    expect(requests).toHaveLength(1)
    await expect(instance.view()).resolves.toMatchObject({ settings: { tokenSet: false } })
    await instance.save({ repo: 'Acme/missing', token: 'gitcode-secret-123456' })
    await expect(instance.test({})).rejects.toMatchObject({ code: 'repo-not-found' })
    const denied = updater({ fetchImpl: vi.fn(async () => json({}, 403)) as typeof fetch })
    await saveToken(denied)
    await expect(denied.check()).rejects.toMatchObject({ status: 403, code: 'bad-token' })
  })

  it('checks stable and prerelease channels and computes semantic-version precedence', async () => {
    const paths: string[] = []
    const instance = updater({ fetchImpl: vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input); paths.push(url)
      return json([{ ...release('0.1.0'), created_at: '2026-11-10T23:52:41+08:00' },
        { ...release('0.2.0-beta.2'), prerelease: true, created_at: '2026-11-11T10:00:00+08:00' }])
    }) as typeof fetch })
    await saveToken(instance)
    expect(await instance.check()).toMatchObject({ latestVersion: '0.1.0', updateAvailable: false, assetAvailable: true })
    await instance.save({ includePrerelease: true })
    expect(await instance.check()).toMatchObject({ latestVersion: '0.2.0-beta.2', updateAvailable: true })
    expect(paths.every(path => path.endsWith('/releases?per_page=100'))).toBe(true)
    expect(compareVersions('0.2.0-beta.2', '0.2.0-beta.11')).toBe(-1)
    expect(compareVersions('0.2.0', '0.2.0-rc.1')).toBe(1)
    expect(compareVersions('0.2.0-alpha.1', '0.2.0-beta.1')).toBe(-1)
  })

  it('picks the newest release regardless of GitCode list order and creation dates', async () => {
    const lists: [unknown[], string][] = [
      [[release('0.1.0'), release('0.1.2'), release('0.1.1')], '0.1.2'],
      [[release('0.1.1'), release('0.1.2'), release('0.1.0')], '0.1.2'],
      // A re-created older release must not outrank a higher version released earlier.
      [[{ ...release('0.1.0'), created_at: '2026-11-11T00:00:00Z' }, { ...release('0.1.1'), created_at: '2026-11-10T00:00:00Z' }], '0.1.1'],
    ]
    for (const [list, latest] of lists) {
      const instance = updater({ fetchImpl: vi.fn(async () => json(list)) as typeof fetch })
      await saveToken(instance)
      expect(await instance.check()).toMatchObject({ latestVersion: latest, updateAvailable: true, assetAvailable: true })
    }
  })

  it('recognizes rcN-style tags, matches their bare-version assets, and applies them', async () => {
    const bareAsset = { name: 'dsh-superagent-0.1.2.tgz', browser_download_url: 'https://gitcode.test/download',
      size: BYTES.length, digest: digest(BYTES) }
    const suffixed = { ...release('0.1.2rc1'), assets: [bareAsset] }
    const instance = updater({ fetchImpl: vi.fn(async () => json([release('0.1.1'), suffixed])) as typeof fetch })
    await saveToken(instance)
    expect(await instance.check()).toMatchObject({ latestVersion: '0.1.2rc1', updateAvailable: true, assetAvailable: true })
    expect(compareVersions('0.1.2rc1', '0.1.1')).toBe(1)
    expect(compareVersions('0.1.2rc1', '0.1.2')).toBe(-1)
    expect(compareVersions('0.1.2.dev1', '0.1.2')).toBe(-1)

    const installBundle = vi.fn(async () => ({ application: 'applied' }))
    const applies = updater({ fetchImpl: vi.fn(async (input: RequestInfo | URL) => String(input).endsWith('/releases/tags/v0.1.2rc1')
      ? json(suffixed) : new Response(BYTES)) as typeof fetch, installBundle })
    await saveToken(applies)
    await expect(applies.apply({ tag: 'v0.1.2rc1' })).resolves.toMatchObject({ ok: true, application: 'applied', version: '0.1.2rc1' })
    expect(installBundle).toHaveBeenCalledOnce()
  })

  it('reports an empty release list and a release without an installable asset honestly', async () => {
    const empty = updater({ fetchImpl: vi.fn(async () => json([])) as typeof fetch })
    await saveToken(empty)
    await empty.save({ includePrerelease: true })
    await expect(empty.check()).rejects.toMatchObject({ status: 404, code: 'no-release' })
    const noAsset = updater({ fetchImpl: vi.fn(async () => json([{ ...release(), assets: [] }])) as typeof fetch })
    await saveToken(noAsset)
    await noAsset.save({ includePrerelease: false })
    expect(await noAsset.check()).toMatchObject({ updateAvailable: true, assetAvailable: false })
  })
})

describe('release installation', () => {
  it('downloads a direct asset once, validates it, installs it, and reuses the cache', async () => {
    let downloads = 0
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/releases/tags/')) return json(release())
      downloads++
      return new Response(BYTES, { status: 200 })
    }) as typeof fetch
    const installBundle = vi.fn(async () => ({ application: 'applied' }))
    const instance = updater({ fetchImpl, installBundle })
    await saveToken(instance)
    const result = await instance.apply({ tag: '0.2.0' })
    expect(result).toMatchObject({ ok: true, application: 'applied', tag: 'v0.2.0', version: '0.2.0' })
    expect(await readFile(result.tgzPath)).toEqual(BYTES)
    await instance.apply({ tag: 'v0.2.0' })
    expect(downloads).toBe(1)
    expect(installBundle).toHaveBeenCalledTimes(2)
  })

  it('resumes short CDN chunks with Range requests and rejects a digest mismatch before installation', async () => {
    const ranges: string[] = []
    let first = true
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/releases/tags/')) return json(release())
      if (url.includes('/attach_files/')) return new Response(null, { status: 302, headers: { location: 'https://cdn.test/package' } })
      const range = String(init?.headers && (init.headers as Record<string, string>).range)
      ranges.push(range)
      const [start, end] = /bytes=(\d+)-(\d+)/.exec(range)!.slice(1).map(Number) as [number, number]
      const actualEnd = first ? start + 99 : end
      first = false
      return new Response(BYTES.subarray(start, actualEnd + 1), { status: 206 })
    }) as typeof fetch
    const installBundle = vi.fn(async () => ({ application: 'applied' }))
    const instance = updater({ fetchImpl, installBundle })
    await saveToken(instance)
    await instance.apply({ tag: 'v0.2.0' })
    expect(ranges[0]).toBe('bytes=0-524287')
    expect(ranges[1]).toBe('bytes=100-524287')
    expect(ranges.at(-1)).toBe(`bytes=524288-${BYTES.length - 1}`)
    expect(installBundle).toHaveBeenCalledOnce()

    const invalid = updater({ fetchImpl: vi.fn(async (input: RequestInfo | URL) => String(input).includes('/releases/tags/')
      ? json({ ...release(), assets: [{ ...release().assets[0]!, digest: digest(Buffer.from('wrong')) }] }) : new Response(BYTES)) as typeof fetch,
      installBundle })
    await saveToken(invalid)
    await expect(invalid.apply({ tag: 'v0.2.0' })).rejects.toMatchObject({ status: 502, code: 'download-failed' })
    expect(installBundle).toHaveBeenCalledOnce()
  })

  it('returns the downloaded path when the host cannot install and rejects concurrent applies', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => String(input).includes('/releases/tags/')
      ? json(release()) : new Response(BYTES)) as typeof fetch
    const unavailable = updater({ fetchImpl })
    await saveToken(unavailable)
    await expect(unavailable.apply({ tag: 'v0.2.0' })).rejects.toMatchObject({ status: 501, code: 'install-unavailable',
      tgzPath: expect.stringMatching(/dsh-superagent-0\.2\.0\.tgz$/) })

    let finish: ((result: { application: string }) => void) | undefined
    let markStarted: () => void = () => {}
    const started = new Promise<void>(resolve => { markStarted = resolve })
    const instance = updater({ fetchImpl, installBundle: () => {
      markStarted()
      return new Promise<{ application: string }>(done => { finish = done })
    } })
    await saveToken(instance)
    const first = instance.apply({ tag: 'v0.2.0' })
    await started
    await expect(instance.apply({ tag: 'v0.2.0' })).rejects.toMatchObject({ status: 409, code: 'apply-in-progress' })
    finish?.({ application: 'applied' })
    await expect(first).resolves.toMatchObject({ application: 'applied' })
  })

  it('surfaces host installation failure and handles a Windows link update with post-install verification', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => String(input).includes('/releases/tags/')
      ? json(release()) : new Response(BYTES)) as typeof fetch
    const failed = updater({ fetchImpl, installBundle: async () => ({ application: 'failed', error: { diagnostic: 'pnpm rejected it' } }) })
    await saveToken(failed)
    await expect(failed.apply({ tag: 'v0.2.0' })).rejects.toMatchObject({ status: 500, code: 'install-failed',
      message: expect.stringContaining('pnpm rejected it') })

    await mkdir(profileDirectory, { recursive: true })
    await writeFile(join(profileDirectory, 'package.json'), JSON.stringify({ dependencies: { 'dsh-superagent': 'link:C:/old' } }))
    await writeFile(join(profileDirectory, 'pnpm-lock.yaml'), 'old-lock')
    const commands: string[][] = []
    const execFileImpl = ((_command: string, args: string[], _options: object,
      callback: (error: Error | null, stdout: string, stderr: string) => void) => {
      commands.push(args)
      callback(null, '', '')
    }) as typeof execFile
    const windows = updater({ fetchImpl, platform: 'win32', execFileImpl, installBundle: async () => {
      await mkdir(join(profileDirectory, 'node_modules', 'dsh-superagent'), { recursive: true })
      await writeFile(join(profileDirectory, 'node_modules', 'dsh-superagent', 'package.json'), JSON.stringify({ version: '0.2.0' }))
      return { application: 'applied' }
    } })
    await saveToken(windows)
    await expect(windows.apply({ tag: 'v0.2.0' })).resolves.toMatchObject({ application: 'restart-required' })
    expect(commands).toEqual([['/d', '/s', '/c', 'pnpm', 'remove', 'dsh-superagent']])
  })

  it('validates tags before starting an installation', async () => {
    const instance = updater()
    await expect(instance.apply({ tag: 'v../../etc/passwd' })).rejects.toThrow()
    await expect(instance.view()).resolves.toMatchObject({ applying: false })
    expect(new UpdateError(409, 'apply-in-progress')).toMatchObject({ status: 409, code: 'apply-in-progress' })
  })
})
