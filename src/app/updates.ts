/** GitCode release checks and verified local installation for the dsh-superagent bundle. */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'

const API_BASE = 'https://gitcode.com/api/v5'
const DEFAULT_REPOSITORY = 'TokensService/dsh-superagent-prototype'
const PACKAGE_NAME = 'dsh-superagent'
const MAX_ASSET_BYTES = 64 * 1024 * 1024
const CHUNK_BYTES = 512 * 1024
const API_TIMEOUT_MS = 15_000
const CHUNK_ATTEMPTS = 12
const SettingsInput = z.object({
  token: z.string().trim().min(1).max(256).optional(),
  repo: z.string().trim().max(128).regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/).optional(),
  checkIntervalHours: z.number().int().min(1).max(168).optional(),
  includePrerelease: z.boolean().optional(),
}).strict().refine(value => Object.keys(value).length > 0, 'No update settings supplied')
const TagInput = z.object({ tag: z.string().trim().regex(/^v?\d+\.\d+\.\d+(?:[-.]?[0-9A-Za-z.-]+)?$/) }).strict()
const TokenInput = z.object({ token: z.string().trim().max(256).optional() }).strict()

export interface UpdateSettings {
  tokenSet: boolean
  tokenMasked: string
  repo: string
  checkIntervalHours: number
  includePrerelease: boolean
}
interface StoredSettings { token: string; repo: string; checkIntervalHours: number; includePrerelease: boolean }
interface ReleaseAsset { name: string; size?: number; digest?: string }
interface Release { tag: string; notes: string; url: string; assets: ReleaseAsset[] }
interface InstallResult {
  application?: string
  error?: { diagnostic?: string }
  packageResult?: { output?: string }
}
interface PluginManager { installBundle(spec: string): Promise<InstallResult> }
type Installer = (file: string) => Promise<InstallResult>

/** A release failure with a stable machine-readable code for the localized panel. */
export class UpdateError extends Error {
  constructor(readonly status: number, readonly code: string, message = code, readonly tgzPath?: string,
    readonly diagnostic?: string) { super(message) }
}

export interface PluginUpdateOptions {
  directory: string
  profileDirectory: string
  currentVersion?: string
  fetchImpl?: typeof fetch
  installBundle?: Installer
  pluginManager?: () => PluginManager | undefined
  platform?: NodeJS.Platform
  execFileImpl?: typeof execFile
}

function packageVersion(): string {
  const manifest = createRequire(import.meta.url)('dsh-superagent/package.json') as { version?: string }
  return manifest.version ?? 'dev'
}
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
function defaults(): StoredSettings {
  return { token: '', repo: DEFAULT_REPOSITORY, checkIntervalHours: 24, includePrerelease: false }
}
function publicSettings(settings: StoredSettings): UpdateSettings {
  return {
    tokenSet: !!settings.token,
    tokenMasked: settings.token ? settings.token.length >= 12 ? `••••${settings.token.slice(-4)}` : '••••' : '',
    repo: settings.repo,
    checkIntervalHours: settings.checkIntervalHours,
    includePrerelease: settings.includePrerelease,
  }
}
function parseRelease(value: unknown): Release {
  const data = record(value)
  const assets = Array.isArray(data.assets) ? data.assets.flatMap(item => {
    const asset = record(item)
    if (typeof asset.name !== 'string' || !asset.name || typeof asset.browser_download_url !== 'string'
      || !asset.browser_download_url) return []
    return [{
      name: asset.name,
      ...typeof asset.size === 'number' && asset.size > 0 ? { size: asset.size } : {},
      ...typeof asset.digest === 'string' && asset.digest ? { digest: asset.digest } : {},
    }]
  }) : []
  return {
    tag: typeof data.tag_name === 'string' ? data.tag_name : '',
    notes: typeof data.body === 'string' ? data.body.slice(0, 4000) : '',
    url: typeof data.html_url === 'string' ? data.html_url : '',
    assets,
  }
}
function assetFor(release: Release, version: string): ReleaseAsset | undefined {
  // Tags may carry rcN/.postN/.devN suffixes while the packed asset keeps the bare version (build.sh bumps only X.Y.Z).
  const core = versionCore(version)
  for (const name of [`${PACKAGE_NAME}-${version}.tgz`, core ? `${PACKAGE_NAME}-${core}.tgz` : '', `${PACKAGE_NAME}.tgz`]) {
    const found = release.assets.find(asset => asset.name === name)
    if (found) return found
  }
  return undefined
}
function versionCore(value: string): string | undefined {
  return /(\d+\.\d+\.\d+)/.exec(value)?.[1]
}
function versionParts(value: string): { numbers: number[]; prerelease: (string | number)[] } | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-.]?([0-9A-Za-z.-]+))?$/.exec(value)
  if (!match) return undefined
  return {
    numbers: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4]?.split('.').map(part => /^\d+$/.test(part) ? Number(part) : part) ?? [],
  }
}
/** Compares semantic versions, including the precedence of prerelease identifiers. */
export function compareVersions(left: string, right: string): number {
  const a = versionParts(left), b = versionParts(right)
  if (!a || !b) return 0
  for (let index = 0; index < 3; index++) if (a.numbers[index] !== b.numbers[index]) return a.numbers[index]! > b.numbers[index]! ? 1 : -1
  if (!a.prerelease.length || !b.prerelease.length) return a.prerelease.length ? -1 : b.prerelease.length ? 1 : 0
  for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index++) {
    const x = a.prerelease[index], y = b.prerelease[index]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    if (typeof x === 'number' && typeof y === 'number') return x > y ? 1 : -1
    if (typeof x === 'number') return -1
    if (typeof y === 'number') return 1
    return x > y ? 1 : -1
  }
  return 0
}
/** Picks the newest release by semantic version; GitCode lists releases oldest-first, so array order is never trusted. */
function latestRelease(items: unknown[]): Release | undefined {
  let best: { release: Release; created: number } | undefined
  for (const item of items) {
    const release = parseRelease(item)
    if (!release.tag) continue
    const created = Date.parse(String(record(item).created_at ?? '')) || 0
    const order = best ? compareVersions(release.tag, best.release.tag) : 1
    if (order > 0 || (best && order === 0 && created > best.created)) best = { release, created }
  }
  return best?.release
}

/** Owns release credentials, downloads and the one-at-a-time installation lifecycle. */
export class PluginUpdater {
  readonly currentVersion: string
  private applying = false
  private readonly fetchImpl: typeof fetch
  private readonly execFileImpl: typeof execFile
  constructor(private readonly options: PluginUpdateOptions) {
    this.currentVersion = options.currentVersion ?? packageVersion()
    this.fetchImpl = options.fetchImpl ?? fetch
    this.execFileImpl = options.execFileImpl ?? execFile
  }
  private get settingsFile(): string { return join(this.options.directory, 'update-settings.json') }
  private async readSettings(): Promise<StoredSettings> {
    try {
      const parsed = record(JSON.parse(await readFile(this.settingsFile, 'utf8')))
      const base = defaults()
      const repo = typeof parsed.repo === 'string' && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(parsed.repo) ? parsed.repo : base.repo
      const hours = typeof parsed.checkIntervalHours === 'number' && Number.isFinite(parsed.checkIntervalHours)
        ? Math.min(168, Math.max(1, Math.round(parsed.checkIntervalHours))) : base.checkIntervalHours
      return {
        token: typeof parsed.token === 'string' ? parsed.token.trim() : '',
        repo,
        checkIntervalHours: hours,
        includePrerelease: parsed.includePrerelease === true,
      }
    } catch { return defaults() }
  }
  private async writeSettings(settings: StoredSettings): Promise<void> {
    await mkdir(dirname(this.settingsFile), { recursive: true, mode: 0o700 })
    const temporary = `${this.settingsFile}.${process.pid}.${Date.now()}.tmp`
    await writeFile(temporary, JSON.stringify(settings), { mode: 0o600 })
    await rename(temporary, this.settingsFile)
    try { await chmod(this.settingsFile, 0o600) } catch { /* chmod is unavailable on some Windows filesystems. */ }
  }
  /** Returns the installed version and non-secret update settings. */
  async view() {
    return { currentVersion: this.currentVersion, applying: this.applying, settings: publicSettings(await this.readSettings()) }
  }
  /** Saves a partial settings update without ever returning the token. */
  async save(input: unknown) {
    const patch = SettingsInput.parse(input)
    const current = await this.readSettings()
    const next = { ...current, ...patch }
    await this.writeSettings(next)
    return this.view()
  }
  /** Clears only the release token, preserving repository and check preferences. */
  async clearToken() {
    await this.writeSettings({ ...await this.readSettings(), token: '' })
    return this.view()
  }
  private async request(path: string, token: string): Promise<unknown> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS)
    try {
      const response = await this.fetchImpl(`${API_BASE}${path}`, {
        headers: { authorization: `Bearer ${token}`, accept: 'application/json' }, cache: 'no-store', signal: controller.signal,
      })
      if (response.status === 401 || response.status === 403) throw new UpdateError(403, 'bad-token')
      if (response.status === 404) throw new UpdateError(404, 'not-found')
      if (!response.ok) throw new UpdateError(502, 'release-request-failed', `GitCode API HTTP ${response.status}`)
      return await response.json()
    } finally { clearTimeout(timer) }
  }
  /** Verifies an unsaved or stored token against the configured private repository. */
  async test(input: unknown) {
    const body = TokenInput.parse(input)
    const settings = await this.readSettings()
    const token = body.token || settings.token
    if (!token) throw new UpdateError(403, 'missing-token')
    try {
      const value = record(await this.request(`/repos/${settings.repo}`, token))
      return { ok: true as const, repo: settings.repo, fullName: typeof value.full_name === 'string' ? value.full_name : settings.repo }
    } catch (error) {
      if (error instanceof UpdateError && error.code === 'not-found') throw new UpdateError(404, 'repo-not-found')
      throw error
    }
  }
  private async release(settings: StoredSettings, tag?: string): Promise<Release> {
    if (!settings.token) throw new UpdateError(403, 'missing-token')
    try {
      const path = tag ? `/repos/${settings.repo}/releases/tags/${encodeURIComponent(tag)}`
        : `/repos/${settings.repo}/releases?per_page=100`
      const answer = await this.request(path, settings.token)
      // The list endpoint returns releases oldest-first, so the newest is selected by version, not by position.
      const release = tag ? parseRelease(answer)
        : latestRelease(Array.isArray(answer) ? answer.filter(item => settings.includePrerelease
          || (record(item).prerelease !== true && record(item).draft !== true)) : [])
      if (!release?.tag) throw new UpdateError(404, 'no-release')
      return release
    } catch (error) {
      if (error instanceof UpdateError && error.code === 'not-found') throw new UpdateError(404, tag ? 'release-not-found' : 'no-release')
      throw error
    }
  }
  /** Finds the newest release and reports whether it can replace the installed version. */
  async check() {
    const settings = await this.readSettings()
    const release = await this.release(settings)
    const latestVersion = release.tag.replace(/^v/, '')
    return {
      currentVersion: this.currentVersion,
      latestVersion,
      tag: release.tag,
      notes: release.notes,
      url: release.url,
      updateAvailable: compareVersions(latestVersion, this.currentVersion) > 0,
      assetAvailable: !!assetFor(release, latestVersion),
    }
  }
  private installer(): Installer | undefined {
    if (this.options.installBundle) return this.options.installBundle
    const manager = this.options.pluginManager?.()
    return manager ? spec => manager.installBundle(spec) : undefined
  }
  private async validPackage(file: string, asset: ReleaseAsset): Promise<boolean> {
    try {
      const bytes = await readFile(file)
      if (bytes.length < 2 || bytes.length > MAX_ASSET_BYTES || bytes[0] !== 0x1f || bytes[1] !== 0x8b) return false
      if (asset.size && bytes.length !== asset.size) return false
      if (asset.digest?.startsWith('sha256:')) {
        if (createHash('sha256').update(bytes).digest('hex') !== asset.digest.slice(7)) return false
      }
      return true
    } catch { return false }
  }
  private async download(settings: StoredSettings, release: Release, asset: ReleaseAsset, destination: string): Promise<void> {
    const endpoint = `${API_BASE}/repos/${settings.repo}/releases/${encodeURIComponent(release.tag)}`
      + `/attach_files/${encodeURIComponent(asset.name)}/download`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS)
    let bytes: Buffer
    try {
      const response = await this.fetchImpl(endpoint, {
        headers: { authorization: `Bearer ${settings.token}` }, redirect: 'manual', signal: controller.signal,
      })
      if (response.status === 401 || response.status === 403) throw new UpdateError(403, 'bad-token')
      if (response.ok) bytes = Buffer.from(await response.arrayBuffer())
      else if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location')
        if (!location || new URL(location).protocol !== 'https:') throw new UpdateError(502, 'download-failed', 'Invalid release download redirect')
        if (!asset.size || asset.size > MAX_ASSET_BYTES) throw new UpdateError(502, 'download-failed', 'Invalid release asset size')
        bytes = Buffer.alloc(asset.size)
        let position = 0
        while (position < bytes.length) {
          const end = Math.min(position + CHUNK_BYTES, bytes.length) - 1
          let received = 0
          for (let attempt = 0; received < end - position + 1 && attempt < CHUNK_ATTEMPTS; attempt++) {
            const chunkController = new AbortController()
            const chunkTimer = setTimeout(() => chunkController.abort(), 30_000)
            try {
              const chunk = await this.fetchImpl(location, {
                headers: { range: `bytes=${position + received}-${end}` }, signal: chunkController.signal,
              })
              if (chunk.status !== 200 && chunk.status !== 206) throw new UpdateError(502, 'download-failed', `Release CDN HTTP ${chunk.status}`)
              const part = Buffer.from(await chunk.arrayBuffer())
              const offset = chunk.status === 200 ? position + received : 0
              const copied = Math.max(0, Math.min(part.length - offset, end - position + 1 - received))
              part.copy(bytes, position + received, offset, offset + copied)
              received += copied
              if (!copied) break
            } catch (error) {
              if (error instanceof UpdateError) throw error
              // A failed or timed-out chunk is retried from the bytes already received.
            } finally { clearTimeout(chunkTimer) }
          }
          if (received < end - position + 1) throw new UpdateError(502, 'download-failed', 'Release download ended before the asset was complete')
          position = end + 1
        }
      } else throw new UpdateError(502, 'download-failed', `Release download HTTP ${response.status}`)
    } finally { clearTimeout(timer) }
    const temporary = `${destination}.${process.pid}.${Date.now()}.tmp`
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 })
    await writeFile(temporary, bytes, { mode: 0o600 })
    if (!await this.validPackage(temporary, asset)) {
      await unlink(temporary).catch(() => {})
      throw new UpdateError(502, 'download-failed', 'Release asset failed gzip, size or sha256 validation')
    }
    await rename(temporary, destination)
  }
  private runPnpm(args: string[], cwd: string): Promise<void> {
    return new Promise((resolvePromise, reject) => {
      this.execFileImpl(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'pnpm', ...args], {
        cwd, windowsHide: true, timeout: 120_000, maxBuffer: 4 * 1024 * 1024,
      }, (error, stdout, stderr) => {
        if (error) reject(new UpdateError(500, 'install-failed', `pnpm ${args.join(' ')} failed: ${stderr || stdout || error.message}`))
        else resolvePromise()
      })
    })
  }
  private async prepareWindowsLink(): Promise<{ manifest: string; lockfile: string | null } | undefined> {
    if ((this.options.platform ?? process.platform) !== 'win32') return undefined
    const manifestFile = join(this.options.profileDirectory, 'package.json')
    let manifest: string
    try { manifest = await readFile(manifestFile, 'utf8') } catch { return undefined }
    const manifestData = record(JSON.parse(manifest))
    const dependencies = record(manifestData.dependencies)
    if (typeof dependencies[PACKAGE_NAME] !== 'string' || !dependencies[PACKAGE_NAME].startsWith('link:')) return undefined
    let lockfile: string | null = null
    try { lockfile = await readFile(join(this.options.profileDirectory, 'pnpm-lock.yaml'), 'utf8') } catch { /* No lockfile to restore. */ }
    await this.runPnpm(['remove', PACKAGE_NAME], this.options.profileDirectory)
    return { manifest, lockfile }
  }
  private async restoreWindowsLink(backup: { manifest: string; lockfile: string | null }): Promise<void> {
    await writeFile(join(this.options.profileDirectory, 'package.json'), backup.manifest, 'utf8')
    const lockfile = join(this.options.profileDirectory, 'pnpm-lock.yaml')
    if (backup.lockfile === null) await unlink(lockfile).catch(() => {})
    else await writeFile(lockfile, backup.lockfile, 'utf8')
    await this.runPnpm(['install'], this.options.profileDirectory)
  }
  /** Downloads and installs one release; repeated concurrent requests are rejected. */
  async apply(input: unknown) {
    const { tag: requested } = TagInput.parse(input)
    const tag = requested.startsWith('v') ? requested : `v${requested}`
    const version = tag.slice(1)
    if (this.applying) throw new UpdateError(409, 'apply-in-progress')
    this.applying = true
    let windowsBackup: { manifest: string; lockfile: string | null } | undefined
    try {
      const settings = await this.readSettings()
      const release = await this.release(settings, tag)
      const asset = assetFor(release, version)
      if (!asset) throw new UpdateError(404, 'asset-missing', `Release ${tag} has no ${PACKAGE_NAME} tgz asset`)
      const file = join(this.options.directory, 'update-cache', `${PACKAGE_NAME}-${version}.tgz`)
      if (!await this.validPackage(file, asset)) await this.download(settings, release, asset, file)
      const install = this.installer()
      if (!install) throw new UpdateError(501, 'install-unavailable', 'The host has no pluginManager; install the downloaded package manually', file)
      windowsBackup = await this.prepareWindowsLink()
      const result = await install(file)
      const application = result.application ?? 'unknown'
      if (application !== 'applied' && application !== 'restart-required') {
        const diagnostic = result.error?.diagnostic ?? result.packageResult?.output
        throw new UpdateError(500, 'install-failed', `Host installation failed (${application})${diagnostic ? `: ${diagnostic}` : ''}`, file, diagnostic)
      }
      if (windowsBackup) {
        const installed = record(JSON.parse(await readFile(join(this.options.profileDirectory, 'node_modules', PACKAGE_NAME, 'package.json'), 'utf8')))
        if (installed.version !== version && installed.version !== versionCore(version)) {
          throw new UpdateError(500, 'install-failed', `Installed version ${String(installed.version)} does not match ${version}`)
        }
      }
      const finalApplication = windowsBackup ? 'restart-required' : application
      windowsBackup = undefined
      return { ok: true as const, application: finalApplication, tag, version, tgzPath: file }
    } catch (error) {
      if (windowsBackup) await this.restoreWindowsLink(windowsBackup)
      throw error
    } finally { this.applying = false }
  }
}

/** Default on-disk locations for the updater owned by a Runtime. */
export function updateLocations(stateDir: string): { directory: string; profileDirectory: string } {
  const home = process.env.DSH_HOME ?? resolve(stateDir, '../..')
  return { directory: stateDir, profileDirectory: join(home, 'profiles', 'web') }
}
