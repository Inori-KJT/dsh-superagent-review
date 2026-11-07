import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
// Plain Node tooling script (no type declarations shipped on purpose); typed
// via the local interface below.
import {
  authTokenFromEnv,
  classifyRegistryDocument,
  npmAuthConfig,
  parseArgs,
  stripPrivateField,
  UsageError,
  // @ts-expect-error -- resolved at runtime by Node, no declarations to find
} from '../scripts/publish-npmmirror.mjs'

const exec = promisify(execFile)
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

interface ParsedArgs {
  dryRun: boolean
  tag: string
  registry: string
  skipBuild: boolean
  allowDirty: boolean
}

describe('parseArgs', () => {
  it('defaults to a real-publish shape against npmmirror', () => {
    expect(parseArgs([])).toEqual({
      dryRun: false,
      tag: 'latest',
      registry: 'https://registry.npmmirror.com',
      skipBuild: false,
      allowDirty: false,
    } satisfies ParsedArgs)
  })

  it('parses every flag, both spaced and = forms', () => {
    const opts = parseArgs([
      '--dry-run',
      '--tag',
      'beta',
      '--registry=https://registry.example.com',
      '--skip-build',
      '--allow-dirty',
    ]) as ParsedArgs
    expect(opts).toEqual({
      dryRun: true,
      tag: 'beta',
      registry: 'https://registry.example.com',
      skipBuild: true,
      allowDirty: true,
    })
  })

  it('rejects unknown flags, missing values, and non-URL registries', () => {
    expect(() => parseArgs(['--nope'])).toThrow(UsageError)
    expect(() => parseArgs(['--tag'])).toThrow(UsageError)
    expect(() => parseArgs(['--tag', '--dry-run'])).toThrow(UsageError)
    expect(() => parseArgs(['--registry', 'not a url'])).toThrow(UsageError)
  })
})

describe('authTokenFromEnv', () => {
  it('prefers NPPMIRROR_TOKEN over NPM_TOKEN', () => {
    expect(authTokenFromEnv({ NPPMIRROR_TOKEN: 'mirror', NPM_TOKEN: 'npm' })).toBe('mirror')
  })
  it('falls back to NPM_TOKEN and defaults to empty', () => {
    expect(authTokenFromEnv({ NPM_TOKEN: 'npm' })).toBe('npm')
    expect(authTokenFromEnv({})).toBe('')
  })
})

describe('npmAuthConfig', () => {
  it('renders a host-scoped authToken line', () => {
    expect(npmAuthConfig('https://registry.npmmirror.com', 'tok')).toBe('//registry.npmmirror.com/:_authToken=tok\n')
    expect(npmAuthConfig('https://registry.npmmirror.com/', 'tok')).toBe('//registry.npmmirror.com/:_authToken=tok\n')
  })
})

describe('classifyRegistryDocument', () => {
  const doc = (versions: string[], latest: string) => ({ 'dist-tags': { latest }, versions: Object.fromEntries(versions.map((v) => [v, {}])) })

  it('reports a free name as not-found', () => {
    expect(classifyRegistryDocument(null, '0.1.0')).toEqual({ state: 'not-found' })
  })
  it('reports an existing version as already-published with the latest tag', () => {
    expect(classifyRegistryDocument(doc(['0.1.0', '0.2.0'], '0.2.0'), '0.1.0')).toEqual({
      state: 'already-published',
      latest: '0.2.0',
    })
  })
  it('reports a new version of an existing package as available', () => {
    expect(classifyRegistryDocument(doc(['0.1.0'], '0.1.0'), '0.2.0')).toEqual({
      state: 'available',
      latest: '0.1.0',
    })
  })
  it('tolerates the array-shaped versions list some registries return', () => {
    expect(classifyRegistryDocument({ 'dist-tags': { latest: '0.2.0' }, versions: ['0.1.0', '0.2.0'] }, '0.2.0')).toEqual({
      state: 'already-published',
      latest: '0.2.0',
    })
    expect(classifyRegistryDocument({ 'dist-tags': { latest: '0.2.0' }, versions: ['0.1.0', '0.2.0'] }, '0.3.0')).toEqual({
      state: 'available',
      latest: '0.2.0',
    })
  })
  it('falls back to the time map when versions is absent', () => {
    expect(classifyRegistryDocument({ time: { created: 'x', '0.1.0': 'y' } }, '0.1.0')).toEqual({
      state: 'already-published',
      latest: '',
    })
  })
  it('treats a document without dist-tags as available', () => {
    expect(classifyRegistryDocument({ versions: {} }, '0.1.0')).toEqual({ state: 'available', latest: '' })
  })
})

describe('stripPrivateField', () => {
  let dir = ''
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
    dir = ''
  })
  const fixture = (pkg: object): string => {
    dir = mkdtempSync(join(tmpdir(), 'publish-npmmirror-'))
    writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n')
    return dir
  }

  it('removes private:true and returns the original text for restoration', () => {
    const pkgDir = fixture({ name: 'demo', version: '1.0.0', private: true })
    const original = readFileSync(join(pkgDir, 'package.json'), 'utf8')
    const restored = stripPrivateField(pkgDir)
    expect(restored).toBe(original)
    expect(JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'))).toEqual({ name: 'demo', version: '1.0.0' })
    // Second call: nothing left to strip.
    expect(stripPrivateField(pkgDir)).toBeNull()
  })

  it('leaves publishable packages untouched', () => {
    const pkgDir = fixture({ name: 'demo', version: '1.0.0' })
    const before = readFileSync(join(pkgDir, 'package.json'), 'utf8')
    expect(stripPrivateField(pkgDir)).toBeNull()
    expect(readFileSync(join(pkgDir, 'package.json'), 'utf8')).toBe(before)
  })
})

const e2e = process.env.PUBLISH_SCRIPT_E2E ? describe : describe.skip
e2e('publish-npmmirror.mjs --dry-run end to end (network)', () => {
  it('rehearses a full publish against registry.npmmirror.com without uploading', async () => {
    // --allow-dirty: a development worktree is dirty while the feature itself
    // is uncommitted; checked-out CI trees are clean and do not need the flag.
    const { stdout, stderr } = await exec('node', ['scripts/publish-npmmirror.mjs', '--dry-run', '--skip-build', '--allow-dirty'], {
      cwd: repoRoot,
      env: { ...process.env, NPPMIRROR_TOKEN: '', NPM_TOKEN: '' },
      timeout: 120_000,
    })
    const output = `${stdout}\n${stderr}`
    expect(output).toContain('dsh-superagent@0.1.0')
    expect(output).toContain('dry-run complete')
    // The manifest must keep its private:true after the run.
    expect(JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).private).toBe(true)
  }, 120_000)
})
