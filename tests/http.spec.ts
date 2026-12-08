import { expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/app/store.ts'
import { KV } from '../src/kv.ts'
import { z } from 'zod'
import { registerHttp } from '../src/app/http.ts'
import { PromptConflict } from '../src/app/prompts.ts'
import { SettingsConflict } from '../src/app/settings.ts'
import type { HttpHost } from '../src/app/http.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SetupError } from '../src/setup.ts'

type Handler = (req: unknown, res: unknown) => Promise<void>
type Headers = Record<string, string | undefined>
/** Mount management HTTP routes on a fake web server and return a request helper that includes default panel headers. */
function serve(runtime: Partial<Record<keyof HttpHost, unknown>>, host = '127.0.0.1',
  options: { allowNonLoopbackManagement?: boolean; auth?: boolean } = {}) {
  let handler: Handler = async () => {}
  const ctx = {
    get: (name: string) => name === 'auth' && options.auth ? {} : undefined,
    webServer: { host, port: 3082, register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } },
  }
  registerHttp(ctx as never, { ready: Promise.resolve(), ...runtime } as unknown as HttpHost, options.allowNonLoopbackManagement ?? false)
  return async (method: string, path: string, body?: unknown, headers: Headers = {}) => {
    let status = 0, text = ''
    const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
    const sent = Object.fromEntries(Object.entries({ host: '127.0.0.1:3082', 'x-orchestrator-request': '1', ...headers }).filter(([,
      value]) => value !== undefined))
    const req = { method, url: `/orchestrator/api/${path}`, headers: sent, async *[Symbol.asyncIterator]() { yield* chunks } }
    await handler(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
    return { status, body: JSON.parse(text) as Record<string, unknown> }
  }
}

it('answers each kind of failure with its own status', async () => {
  const saves: unknown[] = []
  const call = serve({
    store: { tickets: { get: () => undefined }, blockRevision: () => 0 },
    sources: { instances: () => [{ id: 'github' }] },
    settings: { save: async (...args: unknown[]) => {
      saves.push(args)
      if (args[1] === 'stale') throw new SettingsConflict('Settings changed. Reload before saving.')
      if (args[1] === 'invalid') z.object({ maxWorkers: z.number() }).parse({})
      if (args[1] === 'refused') throw new SetupError('agentCliUnset')
      if (args[1] === 'broken') throw new Error('disk full')
      return { saved: true, revision: 1, restarting: false }
    } },
  })
  expect(await call('PUT', 'settings/executor', { value: 'stale', revision: 0 })).toMatchObject({ status: 409 })
  expect(await call('PUT', 'settings/executor', { value: 'invalid', revision: 0 })).toMatchObject({ status: 400, body: { issues: [{ path: 'maxWorkers' }] } })
  expect(await call('PUT', 'settings/source:github', { value: 'refused', revision: 0 })).toMatchObject({ status: 400, body: { setup: { code: 'agentCliUnset', place: 'github' } } })
  expect(await call('PUT', 'settings/executor', { value: 'broken', revision: 0 })).toEqual({ status: 500, body: { error: 'disk full' } })
  // Block names are validated before calling settings.save: reject unknown blocks or non-existent Sources.
  expect(await call('PUT', 'settings/pause', { value: {}, revision: 0 })).toMatchObject({ status: 400 })
  expect(await call('PUT', 'settings/source:feishu', { value: {}, revision: 0 })).toEqual({ status: 404, body: { error: 'Source not found' } })
  expect(saves).toHaveLength(4)
  expect(await call('POST', 'tickets/t9/retry')).toEqual({ status: 404, body: { error: 'Ticket not found' } })
  expect(await call('GET', 'nothing/here')).toEqual({ status: 404, body: { error: 'Unknown operation' } })
  expect(await call('POST', 'executor/pause', 'not json')).toEqual({ status: 400, body: { error: 'The request body is not JSON' } })
})

it('decodes path parameters and parses each route\'s query', async () => {
  const seen: unknown[] = []
  const call = serve({
    store: { settings: () => SettingsSchema.parse({}),
      read: { decisions: (filter: unknown, offset: number, limit: number) => { seen.push({ filter, offset, limit }); return { items: [], more: false } } } },
    links: () => () => ({ url: '', label: { zh: '', en: '' } }),
    engine: { unsubscribe: (key: string) => { seen.push(key); return true } },
    sessions: { delivery: async () => 'injected' },
  })
  expect(await call('POST', `threads/${encodeURIComponent('feishu:oc_1:om/root')}/unsubscribe`)).toMatchObject({ status: 200, body: { context_delivery: 'injected' } })
  // Invalid offsets default to 0, and limits above the route maximum are clamped.
  expect(await call('GET', 'decisions?kind=accept%2Creopen&limit=500&offset=x&window=24h')).toEqual({ status: 200, body: { items: [], next_offset: null } })
  expect(seen).toEqual(['feishu:oc_1:om/root', { filter: { kinds: ['accept', 'reopen'], since: expect.any(String) }, offset: 0, limit: 200 }])
})

it('answers marked requests whose Origin matches the Host, including mapped and TLS origins', async () => {
  const call = serve({ sessions: { delivery: async () => 'injected' }, engine: { unsubscribe: () => true } })
  const post = (headers: Headers) => call('POST', 'threads/github%3A1/unsubscribe', undefined, headers)
  for (const headers of [{ 'x-orchestrator-request': undefined }, { origin: 'http://evil.example' },
    { host: 'localhost:3082', origin: 'http://127.0.0.1:3082' },
    { host: '1.95.87.43:30101', origin: 'http://evil.example' },
    { host: 'tt.nfvschool.cn', origin: 'null' }, { host: 'tt.nfvschool.cn', origin: 'https://tt.nfvschool.cn/path' }]) {
    expect(await post(headers), JSON.stringify(headers)).toEqual({ status: 403,
      body: { error: 'Same-origin management request required' } })
  }
  for (const headers of [{ host: 'localhost:3082', origin: 'http://localhost:3082' },
    { host: '192.168.1.101:3051', origin: 'http://192.168.1.101:3051' },
    { host: '1.95.87.43:30101', origin: 'http://1.95.87.43:30101' },
    { host: 'tt.nfvschool.cn', origin: 'https://tt.nfvschool.cn' }]) {
    expect(await post(headers), JSON.stringify(headers)).toMatchObject({ status: 200 })
  }
  // Non-loopback management is an explicit opt-in and fails closed without an authentication service.
  expect(() => serve({}, '0.0.0.0')).toThrow('Orchestrator management requires a loopback Web server')
  expect(() => serve({}, '192.168.1.46', { allowNonLoopbackManagement: true }))
    .toThrow('Non-loopback orchestrator management requires an authentication service')
  const external = serve({}, '192.168.1.46', { allowNonLoopbackManagement: true, auth: true })
  expect(await external('GET', 'nothing/here')).toEqual({ status: 404, body: { error: 'Unknown operation' } })
})

it('answers a prompt save that lost a race with 409, and a settings body over 128 KiB with 400', async () => {
  const saves: unknown[] = []
  const call = serve({
    machine: { promptMaxChars: { get: () => 100_000 } },
    store: { atomic: (work: () => unknown) => work(), blockRevision: () => 0 },
    prompts: { save: () => { throw new PromptConflict('Prompt version changed to 3; compare the latest version before saving') } },
    sessions: { notify: () => {}, delivery: async () => 'injected' },
    settings: { save: async (...args: unknown[]) => { saves.push(args); return { saved: true, revision: 1, restarting: false } } },
  })
  expect(await call('PUT', 'prompts', { config: {}, baseRevision: 2 }))
    .toEqual({ status: 409, body: { error: 'Prompt version changed to 3; compare the latest version before saving' } })
  const value = { prepare: 'x'.repeat(128 * 1024) }
  expect(await call('PUT', 'settings/executor', { value, revision: 0 })).toEqual({ status: 400,
    body: { error: `Request exceeds ${128 * 1024} bytes` } })
  expect(saves).toEqual([])
})

it('passes a GitCode token only to the repository Source login and validates the request', async () => {
  const logins: unknown[] = []
  const call = serve({
    loginGitCode: async (...args: unknown[]) => {
      logins.push(args)
      return { login: 'agent-bot', restarting: true }
    },
  })
  expect(await call('POST', 'sources/github/gitcode-login', { cli: '/opt/gitcode-gh', token: 'secret-token' }))
    .toEqual({ status: 200, body: { login: 'agent-bot', restarting: true } })
  expect(logins).toEqual([['/opt/gitcode-gh', 'secret-token']])
  expect(await call('POST', 'sources/feishu/gitcode-login', { cli: '/opt/gitcode-gh', token: 'secret-token' }))
    .toEqual({ status: 404, body: { error: 'Source not found' } })
  expect((await call('POST', 'sources/github/gitcode-login', { cli: '/opt/gitcode-gh', token: '' })).status).toBe(400)
  expect((await call('POST', 'sources/github/gitcode-login', { cli: '/opt/gitcode-gh', token: 'x', extra: true })).status).toBe(400)
  expect(logins).toHaveLength(1)
})

it('lists every worktable pipeline and node through the pipeline client', async () => {
  const pipelines = [
    { id: 'pl-deploy', name: '部署验证', stageCount: 3 },
    { id: 'pl-regression', name: '回归验证', stageCount: 2 },
  ]
  const nodes = [{ id: 'node-a', name: '节点A', ip: '10.0.0.1' }]
  const call = serve({ pipeline: { list: async () => pipelines, environments: async () => nodes } })
  const listed = await call('GET', 'pipelines')
  expect(listed.status).toBe(200)
  expect(listed.body).toEqual(pipelines)
  const nodeListed = await call('GET', 'pipeline-nodes')
  expect(nodeListed.status).toBe(200)
  expect(nodeListed.body).toEqual(nodes)
  expect(await call('GET', 'pipelines', undefined, { 'x-orchestrator-request': undefined })).toEqual({ status: 403,
    body: { error: 'Same-origin management request required' } })
})

it('routes update operations and preserves structured release failures for the panel', async () => {
  const { UpdateError } = await import('../src/app/updates.ts')
  const view = { currentVersion: '0.1.0', applying: false, settings: { tokenSet: false, tokenMasked: '',
    repo: 'TokensService/dsh-superagent-prototype', checkIntervalHours: 24, includePrerelease: false } }
  const call = serve({ updates: {
    view: () => view,
    save: (body: unknown) => ({ ...view, settings: { ...view.settings, ...(body as object) } }),
    clearToken: () => view,
    test: () => ({ ok: true, repo: view.settings.repo, fullName: view.settings.repo }),
    check: () => { throw new UpdateError(403, 'bad-token') },
    apply: () => { throw new UpdateError(500, 'install-failed', 'Host installation failed (failed): pnpm rejected it',
      '/tmp/dsh-superagent.tgz', 'pnpm rejected it') },
  } })
  expect(await call('GET', 'update')).toMatchObject({ status: 200, body: view })
  expect((await call('PUT', 'update/settings', { checkIntervalHours: 6 })).body).toMatchObject({ settings: { checkIntervalHours: 6 } })
  expect(await call('POST', 'update/test', {})).toMatchObject({ status: 200, body: { ok: true } })
  expect(await call('GET', 'update/check')).toEqual({ status: 403, body: { error: 'bad-token', update: { code: 'bad-token' } } })
  expect(await call('POST', 'update/apply', { tag: 'v0.2.0' })).toEqual({ status: 500,
    body: { error: 'Host installation failed (failed): pnpm rejected it',
      update: { code: 'install-failed', tgzPath: '/tmp/dsh-superagent.tgz', diagnostic: 'pnpm rejected it' } } })
})

it('serves current review evidence and rejects stale or cross-origin panel writes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'review-ops-http-'))
  const store = new Store(join(dir,'db.sqlite'))
  const url = 'https://gitcode.com/acme/widget/merge_requests/9'
  try {
    const call = serve({store})
    store.set(KV.review.pulls(url), {url, head:'c1', state:'open', openedAt:'2026-11-01'})
    const input = {url, head:'c1', revision:0, sample:{minutes:5,evidence:'PR discussion'}}
    expect((await call('PUT','review-operations/sample',input,{origin:'https://elsewhere.test'})).status).toBe(403)
    expect((await call('PUT','review-operations/sample',input)).body).toEqual({revision:1})
    expect((await call('PUT','review-operations/sample',input)).status).toBe(409)
    expect((await call('GET','review-operations')).body).toEqual([expect.objectContaining({url,assessment:{head:'c1',revision:1,sample:input.sample}})])
  } finally { store.close(); rmSync(dir,{recursive:true,force:true}) }
})

it('locks the panel write endpoints: verdict and outcome answer 409 and point at the comment area', async () => {
  const call = serve({ store: { tickets: { get: () => undefined }, blockRevision: () => 0 },
    sources: { instances: () => [] } })
  const verdict = await call('PUT', 'review-findings/verdict', {
    repo: 'tokensservice/agentic-xds', pr: 53, head: 'ba4ac0adb6', fingerprint: 'd80504cffbe93715', verdict: 'confirmed', revision: 1 })
  expect(verdict.status).toBe(409)
  expect(String(verdict.body.error)).toContain('评论上点赞')
  const outcome = await call('POST', 'review-findings/outcome', {
    repo: 'tokensservice/agentic-xds', pr: 53, head: 'ba4ac0adb6', metric: 'rollback', happened: false })
  expect(outcome.status).toBe(409)
  expect(String(outcome.body.error)).toContain('面板只展示证据')
})
