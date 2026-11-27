/** Pipeline verification tools: in-process service backend, HTTP fallback backend (login, token cache,
 *  401 re-login), unavailability, pipeline_wait terminal/timeout/abort paths, and the settings guard. */
// Import assessment first: the tool.ts ↔ resources/executor/assessment import cycle resolves safely
// only when assessment starts the graph (tool.ts is mid-initialization otherwise).
import '../src/app/assessment.ts'
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { SettingsSchema, type PipelineConfig } from '../src/policy.ts'
import { key, UserError, type ChannelRef, type Ticket, type Trigger } from '../src/core/index.ts'
import { PipelineClient, PipelineUnavailableError, pipelineRunShareText, pipelineTools, type PipelineRun, type WorktablePipelineService } from '../src/app/tools/pipeline.ts'
import { executorTools, pipelineShareNotice, type ExecutorToolsHost } from '../src/app/tools/executor.ts'
import { githubChannel } from '../src/sources/github-trigger.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

const settings = (pipeline?: Partial<PipelineConfig>) => SettingsSchema.parse(pipeline ? { pipeline } : {})
const defaults = () => SettingsSchema.parse({}).pipeline

/** A fake cordis context whose get() returns the given service (or undefined). */
const fakeCtx = (service?: WorktablePipelineService): Context =>
  ({ get: vi.fn((name: string) => name === 'worktable-pipeline' ? service : undefined) }) as unknown as Context

function fakeService(overrides: Partial<WorktablePipelineService> = {}): WorktablePipelineService & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    async list() { calls.push('list'); return [
      { id: 'pl-1', name: '部署验证', stageCount: 2, defaults: { branch: 'main' } },
      { id: 'pl-2', name: '回归', stageCount: 1, defaults: {} },
    ] },
    async get(pipelineId) { calls.push(`get:${pipelineId}`); return pipelineId === 'pl-1'
      ? { id: 'pl-1', name: '部署验证', stages: [{ id: 's1', name: '检查', kind: 'simulate' }, { id: 's2', name: '测试', kind: 'http' }], defaults: { branch: 'main' } }
      : null },
    async save(pipeline, options) { calls.push(`save:${JSON.stringify(pipeline)}:${options?.by}`); return { ok: true, created: true, pipeline } },
    async runVerification(pipelineId, body, options) { calls.push(`run:${pipelineId}:${JSON.stringify(body)}:${options?.by}`); return { ok: true, accepted: true, runId: 'svc-run-1', pipelineId, pipelineName: '部署验证' } },
    async status() { calls.push('status'); return { state: 'finished', status: 'success', source: 'live' } },
    async log() { calls.push('log'); return { text: 'tail', baseLen: 0, endLen: 4, truncated: false, revision: 1 } },
    async cancel() { calls.push('cancel'); return { ok: true, state: 'running' } },
    ...overrides,
  } as WorktablePipelineService & { calls: string[] }
}

const tool = (client: PipelineClient, name: string) => {
  const found = pipelineTools(client, defaults).find(t => t.name === name)
  if (!found) throw new Error(`tool ${name} missing`)
  return (args: unknown, signal?: AbortSignal) => found.execute(args, signal ?? new AbortController().signal)
}

describe('in-process service backend', () => {
  it('lists pipelines and reports the service lookup per call (never cached)', async () => {
    const service = fakeService()
    const ctx = fakeCtx(service)
    const client = new PipelineClient(ctx, () => settings())
    await tool(client, 'pipeline_list')({})
    await tool(client, 'pipeline_status')({ run_id: 'svc-run-1' })
    expect(service.calls).toEqual(['list', 'status'])
    expect((ctx.get as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('runs a pipeline by id and by unique name, attributing the run to settings.pipeline.by', async () => {
    const service = fakeService()
    const client = new PipelineClient(fakeCtx(service), () => settings({ by: 'superagent-bot' }))
    const byId = await tool(client, 'pipeline_run')({ pipeline: 'pl-1', branch: 'feat-x' })
    expect(byId).toMatchObject({ runId: 'svc-run-1', accepted: true })
    expect(service.calls.filter(call => call.startsWith('run:')))
      .toEqual(['run:pl-1:{"branch":"feat-x"}:superagent-bot'])
    const byName = await tool(client, 'pipeline_run')({ pipeline: '回归' })
    expect(service.calls.filter(call => call.startsWith('run:'))[1]).toBe('run:pl-2:{}:superagent-bot')
    expect(byName).toMatchObject({ runId: 'svc-run-1' })
  })

  it('refuses unknown or ambiguous pipeline names without running anything', async () => {
    const service = fakeService({ async list() { return [{ id: 'a', name: '同名', stageCount: 0, defaults: {} }, { id: 'b', name: '同名', stageCount: 0, defaults: {} }] } })
    const client = new PipelineClient(fakeCtx(service), () => settings())
    await expect(tool(client, 'pipeline_run')({ pipeline: '不存在' })).rejects.toThrow('Unknown pipeline')
    await expect(tool(client, 'pipeline_run')({ pipeline: '同名' })).rejects.toThrow('ambiguous')
    expect(service.calls.filter(call => call.startsWith('run:'))).toEqual([])
  })

  it('translates a 403 reserved rejection into a retry/blocked hint', async () => {
    const reserved = Object.assign(new Error('节点已被预留给其他用户：节点A(10.0.0.1) 预留给 u1，至 2026-11-06T10:00:00.000Z'), { status: 403, code: 'reserved' })
    const service = fakeService({ async runVerification() { throw reserved } })
    const client = new PipelineClient(fakeCtx(service), () => settings())
    await expect(tool(client, 'pipeline_run')({ pipeline: 'pl-1' })).rejects.toThrow(/retry in 10-15 minutes|预留给其他用户/)
  })

  it('tails a stage log by stage name through the status rows', async () => {
    const service = fakeService({
      async status() { return { state: 'running', source: 'live', stages: [{ id: 's2', stage: '测试', status: 'running' }] } },
    })
    const client = new PipelineClient(fakeCtx(service), () => settings())
    const result = await tool(client, 'pipeline_log')({ run_id: 'svc-run-1', stage: '测试' })
    expect(result).toMatchObject({ available: true, text: 'tail' })
    expect(service.calls).toContain('log')
  })

  it('resolves the share url against pipeline.baseUrl when the worktable returns a site-relative path', async () => {
    const service = fakeService({ async share() { return { ok: true, id: '123', path: '/api/worktable/site/x/pipeline.html?run=123', url: '/api/worktable/site/x/pipeline.html?run=123' } } })
    const client = new PipelineClient(fakeCtx(service), () => settings({ baseUrl: 'http://10.0.0.9:3051/' }))
    await expect(client.share('svc-run-1')).resolves.toEqual({ id: '123', url: 'http://10.0.0.9:3051/api/worktable/site/x/pipeline.html?run=123' })
  })

  it('passes an absolute external share url through unchanged, and degrades to null for old worktables or failed lookups', async () => {
    const absolute = fakeService({ async share() { return { ok: true, id: '7', path: '/x', url: 'http://1.95.87.43:30101/api/worktable/site/y/pipeline.html?run=7' } } })
    const client = new PipelineClient(fakeCtx(absolute), () => settings())
    await expect(client.share('r')).resolves.toEqual({ id: '7', url: 'http://1.95.87.43:30101/api/worktable/site/y/pipeline.html?run=7' })
    // The service without a share method (older worktable): null, never an error.
    const legacy = fakeService()
    await expect(new PipelineClient(fakeCtx(legacy), () => settings()).share('r')).resolves.toBeNull()
    // ok:false / a thrown error also degrade to null (share content is an optional enhancement).
    const missing = fakeService({ async share() { return { ok: false } } })
    await expect(new PipelineClient(fakeCtx(missing), () => settings()).share('r')).resolves.toBeNull()
    const failing = fakeService({ async share() { throw new Error('boom') } })
    await expect(new PipelineClient(fakeCtx(failing), () => settings()).share('r')).resolves.toBeNull()
  })

  it('returns the run archive directory in status and in the unavailable log result', async () => {
    const service = fakeService({
      async status() {
        return {
          state: 'finished', status: 'failure', source: 'history', archive: '/arc/run-1',
          stages: [{ stage: '测试', status: 'failed', logFile: '/arc/run-1/run-1-01-测试.log' }],
        }
      },
      async log() { return null },
    })
    const client = new PipelineClient(fakeCtx(service), () => settings())
    const status = await tool(client, 'pipeline_status')({ run_id: 'svc-run-1' }) as Record<string, unknown>
    expect(status).toMatchObject({ state: 'finished', logs_archive: '/arc/run-1' })
    const log = await tool(client, 'pipeline_log')({ run_id: 'svc-run-1', stage: '测试' }) as Record<string, unknown>
    expect(log).toMatchObject({ available: false, logs_archive: '/arc/run-1', logFile: '/arc/run-1/run-1-01-测试.log' })
    expect(String(log.hint)).toContain('logs_archive')
  })
  it.each(['running', 'finished'] as const)('renames archive in status and terminal wait responses for %s', async state => {
    const client = new PipelineClient(fakeCtx(fakeService({ async status() {
      return { state, source: 'live', archive: '/arc/run' }
    } })), () => settings())
    const status = await tool(client, 'pipeline_status')({ run_id: 'svc-run-1' })
    expect(status).toMatchObject({ state, logs_archive: '/arc/run' })
    expect(status).not.toHaveProperty('archive')
    const result = await tool(client, 'pipeline_wait')({ run_id: 'svc-run-1', timeout_seconds: 1 })
    expect(result).toMatchObject({ state, logs_archive: '/arc/run' })
    expect(result).not.toHaveProperty('archive')
  })

  it('renames archive on aborted waits', async () => {
    const client = new PipelineClient(fakeCtx(fakeService({ async status() {
      return { state: 'running', source: 'live', archive: '/arc/run' }
    } })), () => settings())
    const abort = new AbortController()
    abort.abort()
    const result = await tool(client, 'pipeline_wait')({ run_id: 'svc-run-1' }, abort.signal)
    expect(result).toEqual({ aborted: true, state: 'running', logs_archive: '/arc/run' })
  })

  it.each(['queued', 'running', 'finished'] as const)('queries the whole run directory without a stage while %s', async state => {
    const status = vi.fn().mockResolvedValue({ state, source: 'live', archive: '/arc/whole-run' })
    const log = vi.fn()
    const client = new PipelineClient(fakeCtx(fakeService({ status, log })), () => settings())
    const definition = pipelineTools(client, defaults).find(t => t.name === 'pipeline_log')!
    const args = definition.schema.parse({ run_id: 'svc-run-1' })
    await expect(definition.execute(args, new AbortController().signal))
      .resolves.toEqual({ logs_archive: '/arc/whole-run', state })
    expect(log).not.toHaveBeenCalled()
    expect(status).toHaveBeenCalledExactlyOnceWith('svc-run-1')
  })

  it('returns an explicit null directory if no archive was recorded', async () => {
    const client = new PipelineClient(fakeCtx(fakeService({ async status() { return { state: 'missing', source: 'live' } } })), () => settings())
    await expect(tool(client, 'pipeline_log')({ run_id: 'gone' }))
      .resolves.toEqual({ logs_archive: null, state: 'missing' })
  })

  it.each(['running', 'queued'] as const)('recovers archive when a %s run exits during log lookup', async state => {
    const status = vi.fn()
      .mockResolvedValueOnce({ state, source: 'live', stages: [{ id: 's1', stage: '测试', status: state }] })
      .mockResolvedValueOnce({ state: 'finished', source: 'history', archive: '/arc/exited',
        stages: [{ stage: '测试', status: 'failure', logFile: '/arc/exited/test.log' }] })
    const log = vi.fn().mockResolvedValue(null)
    const client = new PipelineClient(fakeCtx(fakeService({ status, log })), () => settings())
    await expect(tool(client, 'pipeline_log')({ run_id: 'svc-run-1', stage: 's1', tail_lines: 50 }))
      .resolves.toMatchObject({ available: false, logs_archive: '/arc/exited', logFile: '/arc/exited/test.log' })
    expect(status).toHaveBeenCalledTimes(2)
    expect(log).toHaveBeenCalledWith('svc-run-1', 's1', { tailLines: 50 })
  })

  it('returns archive with live logs without an extra status read', async () => {
    const status = vi.fn().mockResolvedValue({ state: 'running', source: 'live', archive: '/arc/live' })
    const client = new PipelineClient(fakeCtx(fakeService({ status })), () => settings())
    await expect(tool(client, 'pipeline_log')({ run_id: 'svc-run-1', stage: 's1' }))
      .resolves.toMatchObject({ available: true, logs_archive: '/arc/live', text: 'tail' })
    expect(status).toHaveBeenCalledTimes(1)
  })

  it('preserves known archive if the refresh no longer finds the run', async () => {
    const status = vi.fn()
      .mockResolvedValueOnce({ state: 'running', source: 'live', archive: '/arc/known' })
      .mockResolvedValueOnce({ state: 'missing', source: 'live' })
    const client = new PipelineClient(fakeCtx(fakeService({ status, async log() { return null } })), () => settings())
    await expect(tool(client, 'pipeline_log')({ run_id: 'svc-run-1', stage: 's1' }))
      .resolves.toMatchObject({ available: false, logs_archive: '/arc/known' })
  })

  it('does not invent archive paths for missing runs', async () => {
    const status = vi.fn().mockResolvedValue({ state: 'missing', source: 'live' })
    const client = new PipelineClient(fakeCtx(fakeService({ status, async log() { return null } })), () => settings())
    const result = await tool(client, 'pipeline_log')({ run_id: 'gone', stage: 's1' })
    expect(result).toMatchObject({ available: false })
    expect(result).toHaveProperty('logs_archive', null)
    expect(status).toHaveBeenCalledTimes(1)
  })
})

describe('HTTP fallback backend', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  const jsonResponse = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

  it.each(['finished', 'history', 'exit-during-read'])('returns archive over HTTP for %s', async mode => {
    let snapshots = 0
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/auth/login')) return new Response(null, { status: 302,
        headers: { 'set-cookie': 'dsh_auth=session; Path=/; HttpOnly' } })
      if (url.includes('/pipeline/queue?')) return jsonResponse(404, {})
      if (url.endsWith('/pipeline/queue')) {
        snapshots++
        if (mode === 'exit-during-read' && snapshots === 1) return jsonResponse(200, { server: {
          runs: [{ id: 'api-1', stages: [{ id: 's1', name: '测试' }] }],
        } })
        return jsonResponse(200, { server: { finished: mode === 'finished'
          ? [{ id: 'api-1', archive: '/arc/http', status: 'success' }] : [] } })
      }
      if (url.endsWith('/pipeline')) return jsonResponse(200, { history: [{ runId: 'api-1',
        archive: '/arc/http', status: 'success', logs: [{ stage: '测试', logFile: '/arc/http/test.log' }] }] })
      throw new Error(`Unexpected request: ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    const client = new PipelineClient(fakeCtx(), () => settings({ auth: { username: 'bot', password: 'secret' } }))
    const result = await tool(client, 'pipeline_log')({ run_id: 'api-1', stage: '测试' })
    expect(result).toMatchObject({ available: false, logs_archive: '/arc/http' })
    if (mode !== 'finished') expect(result).toHaveProperty('logFile', '/arc/http/test.log')
    expect(snapshots).toBe(mode === 'exit-during-read' ? 2 : 1)
  })

  it.each(['running', 'finished', 'history'])('queries the whole archive directory over HTTP for %s', async mode => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/auth/login')) return new Response(null, { status: 302,
        headers: { 'set-cookie': 'dsh_auth=session; Path=/; HttpOnly' } })
      if (url.endsWith('/pipeline/queue')) return jsonResponse(200, { server: {
        runs: mode === 'running' ? [{ id: 'api-1', archive: '/arc/whole-run' }] : [],
        finished: mode === 'finished' ? [{ id: 'api-1', archive: '/arc/whole-run', status: 'success' }] : [],
      } })
      if (url.endsWith('/pipeline')) return jsonResponse(200, { history: [
        { runId: 'api-1', archive: '/arc/whole-run', status: 'success' },
      ] })
      throw new Error(`Unexpected request: ${url}`)
    }))
    const client = new PipelineClient(fakeCtx(), () => settings({ auth: { username: 'bot', password: 'secret' } }))
    await expect(tool(client, 'pipeline_log')({ run_id: 'api-1' }))
      .resolves.toEqual({ logs_archive: '/arc/whole-run', state: mode === 'running' ? 'running' : 'finished' })
  })

  it('logs in with a form post, caches the bearer token, and re-logins once on a 401', async () => {
    const calls: Array<{ url: string; auth?: string | null }> = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/auth/login')) {
        expect(init?.headers).toMatchObject({ 'content-type': 'application/x-www-form-urlencoded' })
        expect(String(init?.body)).toContain('username=bot')
        return new Response(null, { status: 302, headers: { 'set-cookie': 'dsh_auth_x=session-token-1; Max-Age=99; Path=/; HttpOnly' } })
      }
      calls.push({ url, auth: (init?.headers as Record<string, string>)?.authorization })
      if (calls.length === 1 && !calls[0]!.auth?.includes('session-token-1')) return jsonResponse(401, { error: 'unauthorized' })
      if (url.includes('/api/worktable/pipeline/queue?')) return jsonResponse(200, { text: 'tail', baseLen: 0, endLen: 4, truncated: false, revision: 1 })
      return jsonResponse(200, {})
    })
    vi.stubGlobal('fetch', fetchMock)
    const client = new PipelineClient(fakeCtx(undefined), () => settings({ auth: { username: 'bot', password: 'secret' } }))
    const first = await tool(client, 'pipeline_log')({ run_id: 'api-1', stage: 's1' }) as Record<string, unknown>
    expect(first).toMatchObject({ available: true, text: 'tail' })
    expect(calls[0]!.auth).toBe('Bearer session-token-1')
    // 第二次调用带缓存 token，不再登录
    const second = await tool(client, 'pipeline_log')({ run_id: 'api-1', stage: 's1' })
    expect(second).toMatchObject({ available: true })
    const logins = fetchMock.mock.calls.filter(call => String(call[0]).endsWith('/auth/login'))
    expect(logins.length).toBe(1)
  })

  it('re-logins once when a call returns 401, then fails clearly on a second 401', async () => {
    let tokenSeq = 0
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/auth/login')) {
        tokenSeq += 1
        return new Response(null, { status: 302, headers: { 'set-cookie': `dsh_auth_x=token-${tokenSeq}; Path=/` } })
      }
      if (url.includes('/api/worktable/pipeline/queue')) return jsonResponse(401, { error: 'unauthorized' })
      return jsonResponse(200, {})
    })
    vi.stubGlobal('fetch', fetchMock)
    const client = new PipelineClient(fakeCtx(undefined), () => settings({ auth: { username: 'bot', password: 'secret' } }))
    // 第一次 pipeline_log：登录 → 401 → 重登一次 → 仍 401 → 抛出错误（不第三次登录）
    await expect(tool(client, 'pipeline_log')({ run_id: 'api-1', stage: 's1' })).rejects.toThrow(/HTTP 401/)
    const logins = fetchMock.mock.calls.filter(call => String(call[0]).endsWith('/auth/login'))
    expect(logins.length).toBe(2)
  })

  it('maps queue snapshot entries and history into the status contract', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/auth/login')) return new Response(null, { status: 302, headers: { 'set-cookie': 'dsh_auth_x=tok; Path=/' } })
      if (url.includes('/api/worktable/pipeline/queue')) {
        return jsonResponse(200, { server: { runs: [], queue: [], finished: [{ id: 'api-9', pipelineId: 'pl-1', pipelineName: '部署验证', by: 'bot', source: 'api', status: 'failure', dur: 3, startedAt: 1, endedAt: 4, archive: '/arc/api-9', stages: [{ stage: '检查', status: 'success', dur: 1 }] }] } })
      }
      if (url.endsWith('/api/worktable/pipeline')) {
        return jsonResponse(200, { config: { pipelines: [{ id: 'pl-1', name: '部署验证', stages: [{}], defaults: {} }] }, history: [{ runId: 'api-old', pipeline: '部署验证', status: 'success', ts: 9, archive: '/arc/api-old', logs: [{ stage: '检查', status: 'success', dur: 1, logFile: '/arc/api-old/run-1-01-检查.log' }] }] })
      }
      return jsonResponse(200, {})
    })
    vi.stubGlobal('fetch', fetchMock)
    const client = new PipelineClient(fakeCtx(undefined), () => settings({ auth: { username: 'bot', password: 'secret' } }))
    const finished = await tool(client, 'pipeline_status')({ run_id: 'api-9' }) as Record<string, unknown>
    expect(finished).toMatchObject({ state: 'finished', status: 'failure', source: 'live', logs_archive: '/arc/api-9' })
    const fromHistory = await tool(client, 'pipeline_status')({ run_id: 'api-old' }) as Record<string, unknown>
    expect(fromHistory).toMatchObject({ state: 'finished', status: 'success', source: 'history', endedAt: 9, logs_archive: '/arc/api-old' })
    expect((fromHistory.stages as Array<Record<string, unknown>>)[0]).toMatchObject({ logFile: '/arc/api-old/run-1-01-检查.log' })
    const missing = await tool(client, 'pipeline_status')({ run_id: 'api-nope' }) as Record<string, unknown>
    expect(missing).toMatchObject({ state: 'missing' })
  })

  it('fetches share info over the HTTP fallback and resolves it against baseUrl', async () => {
    const urls: string[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/auth/login')) return new Response(null, { status: 302, headers: { 'set-cookie': 'dsh_auth_x=tok; Path=/' } })
      urls.push(url)
      if (url.includes('/api/worktable/pipeline/share')) {
        return jsonResponse(200, { ok: true, id: '42', path: '/api/worktable/site/z/pipeline.html?run=42', url: '/api/worktable/site/z/pipeline.html?run=42' })
      }
      return jsonResponse(200, {})
    })
    vi.stubGlobal('fetch', fetchMock)
    const client = new PipelineClient(fakeCtx(undefined), () => settings({ auth: { username: 'bot', password: 'secret' } }))
    await expect(client.share('api-42')).resolves.toEqual({ id: '42', url: 'http://127.0.0.1:3051/api/worktable/site/z/pipeline.html?run=42' })
    expect(urls).toEqual(['http://127.0.0.1:3051/api/worktable/pipeline/share?runId=api-42'])
  })

  it('refuses to create built-in or trusted pipelines before touching the backend', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const client = new PipelineClient(fakeCtx(undefined), () => settings({ auth: { username: 'bot', password: 'secret' } }))
    await expect(client.save({ id: 'x', stages: [], trusted: true })).rejects.toThrow(/admin in the worktable page/)
    await expect(client.save({ id: 'y', stages: [], builtIn: true })).rejects.toThrow(/admin in the worktable page/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('never surfaces the password in errors', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/auth/login')) return jsonResponse(200, '<html>login</html>', { 'content-type': 'text/html' })
      throw new Error('unreachable')
    })
    vi.stubGlobal('fetch', fetchMock)
    const client = new PipelineClient(fakeCtx(undefined), () => settings({ auth: { username: 'bot', password: 'top-secret' } }))
    let message = ''
    await tool(client, 'pipeline_list')({}).catch(error => { message = String(error && error.message ? error.message : error) })
    expect(message).not.toContain('top-secret')
    expect(message).toMatch(/login|TOTP/i)
  })
})

describe('unavailability and pipeline_wait', () => {
  it('throws a structured pipelineUnavailable error when neither backend exists', async () => {
    const client = new PipelineClient(fakeCtx(undefined), () => settings())
    await expect(tool(client, 'pipeline_list')({})).rejects.toThrow(PipelineUnavailableError)
    await expect(tool(client, 'pipeline_list')({})).rejects.toMatchObject({ code: 'pipelineUnavailable' })
  })

  it('pipeline_wait returns the terminal status immediately when already finished', async () => {
    const client = new PipelineClient(fakeCtx(fakeService()), () => settings())
    const result = await tool(client, 'pipeline_wait')({ run_id: 'svc-run-1' }) as Record<string, unknown>
    expect(result).toMatchObject({ state: 'finished', status: 'success' })
    expect(result.waited_seconds).toBe(0)
  })

  it('pipeline_wait returns timeout:true without sleeping past a short cap', async () => {
    const service = fakeService({ async status() { return { state: 'queued', source: 'live', archive: '/arc/queued' } } })
    const client = new PipelineClient(fakeCtx(service), () => settings())
    const started = Date.now()
    const result = await tool(client, 'pipeline_wait')({ run_id: 'svc-run-1', timeout_seconds: 1 }) as Record<string, unknown>
    expect(result).toMatchObject({ timeout: true, state: 'queued', logs_archive: '/arc/queued' })
    expect(Date.now() - started).toBeLessThan(1_500)
  })

  it('pipeline_wait returns aborted:true when the tool signal fires', async () => {
    const service = fakeService({ async status() { return { state: 'running', source: 'live' } } })
    const client = new PipelineClient(fakeCtx(service), () => settings({ waitTimeoutSeconds: 30 }))
    const controller = new AbortController()
    const pending = tool(client, 'pipeline_wait')({ run_id: 'svc-run-1' }, controller.signal)
    setTimeout(() => controller.abort(), 50)
    const result = await pending as Record<string, unknown>
    expect(result).toMatchObject({ aborted: true, state: 'running' })
  })
})

describe('settings integration', () => {
  let h: Host
  beforeEach(async () => { h = await startRuntime() })
  afterEach(async () => { await h.stop() })

  it('parses legacy settings without a pipeline block by filling defaults', () => {
    const parsed = SettingsSchema.parse({ paused: true })
    expect(parsed.pipeline).toEqual({ verification: true, prVerification: false, defaultPipeline: '', defaultEnvironments: [], defaultStrategy: '',
      auth: { username: '', password: '' }, baseUrl: 'http://127.0.0.1:3051', by: 'superagent', waitTimeoutSeconds: 600 })
  })

  it('exposes the pipeline block in the settings view and block read', () => {
    const view = h.runtime.settings.view() as Record<string, unknown>
    expect(view.pipeline).toMatchObject({ revision: expect.any(Number), value: { by: 'superagent', waitTimeoutSeconds: 600 } })
    const block = h.runtime.settings.block('pipeline')
    expect(block.value).toMatchObject({ by: 'superagent' })
  })

  it('lets only the panel change the web API credentials, and accepts tool saves of other pipeline fields', async () => {
    const revision = h.runtime.store.blockRevision('pipeline')
    const current = h.runtime.settings.block('pipeline').value as PipelineConfig
    await expect(h.runtime.settings.save('pipeline', { ...current, auth: { username: 'bot', password: 'secret' } }, revision, 'tool'))
      .rejects.toMatchObject({ code: 'panelOnlyPipelineAuth' })
    await expect(h.runtime.settings.save('pipeline', { ...current, waitTimeoutSeconds: 300 }, revision, 'tool'))
      .resolves.toMatchObject({ saved: true })
    expect((h.runtime.settings.block('pipeline').value as PipelineConfig).waitTimeoutSeconds).toBe(300)
    await expect(h.runtime.settings.save('pipeline', { ...current, auth: { username: 'bot', password: 'secret' } }, h.runtime.store.blockRevision('pipeline'), 'panel'))
      .resolves.toMatchObject({ saved: true })
  })

  it('accepts the pipeline block over the management HTTP route', async () => {
    const revision = h.runtime.store.blockRevision('pipeline')
    const current = h.runtime.settings.block('pipeline').value as PipelineConfig
    const response = await h.api('PUT', 'settings/pipeline', { value: { ...current, by: 'svc-bot', prVerification: true }, revision })
    expect(response.status).toBe(200)
    expect((h.runtime.settings.block('pipeline').value as PipelineConfig).by).toBe('svc-bot')
    expect((h.runtime.settings.block('pipeline').value as PipelineConfig).prVerification).toBe(true)
  })

  it('registers the pipeline tools on a worker Session and keeps them off the main Session', async () => {
    const { sessionId } = await h.acceptedTicket((await import('./fixtures/host.ts')).feishu('1', '@bot 修复回归'))
    for (const name of ['pipeline_list', 'pipeline_get', 'pipeline_save', 'pipeline_run', 'pipeline_status', 'pipeline_log', 'pipeline_wait']) {
      expect(h.tools.get(sessionId)?.has(name), name).toBe(true)
      expect(h.tools.get(h.runtime.masterId)?.has(name), name).toBe(false)
    }
    const unavailable = await h.runTool(sessionId, 'pipeline_list', {}).catch(error => error as PipelineUnavailableError)
    expect(unavailable).toMatchObject({ code: 'pipelineUnavailable' })
  })

  it('serves an in-process fake service to a worker Session tool call', async () => {
    const service = fakeService()
    h.ctx.reflect.provide('worktable-pipeline', service)
    try {
      const { sessionId } = await h.acceptedTicket((await import('./fixtures/host.ts')).feishu('2', '@bot 修复回归'))
      const result = await h.runTool(sessionId, 'pipeline_run', { pipeline: '回归' }) as Record<string, unknown>
      expect(result).toMatchObject({ runId: 'svc-run-1' })
    } finally {
      // cordis provide 的 disposer：移除 fake 服务，避免泄漏到其他用例
      ;(h.ctx as any).reflect?.dispose?.('worktable-pipeline')
    }
  })

  it('registers no pipeline tools on a worker Session while verification is disabled', async () => {
    const revision = h.runtime.store.blockRevision('pipeline')
    const current = h.runtime.settings.block('pipeline').value as PipelineConfig
    await h.runtime.settings.save('pipeline', { ...current, verification: false }, revision, 'tool')
    const { sessionId } = await h.acceptedTicket((await import('./fixtures/host.ts')).feishu('3', '@bot 修复回归'))
    expect(h.tools.get(sessionId)?.has('images_list')).toBe(true)
    expect(h.tools.get(h.runtime.masterId)?.has('images_list')).toBe(false)
    for (const name of ['pipeline_list', 'pipeline_get', 'pipeline_save', 'pipeline_run', 'pipeline_status', 'pipeline_log', 'pipeline_wait']) {
      expect(h.tools.get(sessionId)?.has(name), name).toBe(false)
    }
  })
})

describe('pipeline selection', () => {
  /** A pipeline_run caller bound to the given settings, unlike the file-level `tool` helper's fixed defaults. */
  const runTool = (client: PipelineClient, pipeline?: Partial<PipelineConfig>) => {
    const found = pipelineTools(client, () => settings(pipeline).pipeline).find(t => t.name === 'pipeline_run')
    if (!found) throw new Error('tool pipeline_run missing')
    return async (args: unknown) => found.execute(found.schema.parse(args), new AbortController().signal)
  }

  it('runs the configured default pipeline when the call names none', async () => {
    const service = fakeService()
    const client = new PipelineClient(fakeCtx(service), () => settings({ defaultPipeline: 'pl-1' }))
    const result = await runTool(client, { defaultPipeline: 'pl-1' })({ branch: 'feat-x' }) as Record<string, unknown>
    expect(result).toMatchObject({ runId: 'svc-run-1' })
    expect(service.calls.filter(call => call.startsWith('run:')))
      .toEqual(['run:pl-1:{"branch":"feat-x"}:superagent'])
  })

  it('resolves a default pipeline given by exact name', async () => {
    const service = fakeService()
    const client = new PipelineClient(fakeCtx(service), () => settings({ defaultPipeline: '回归' }))
    await runTool(client, { defaultPipeline: '回归' })({})
    expect(service.calls.filter(call => call.startsWith('run:'))).toEqual(['run:pl-2:{}:superagent'])
  })

  it('prefers an explicitly named pipeline over the configured default', async () => {
    const service = fakeService()
    const client = new PipelineClient(fakeCtx(service), () => settings({ defaultPipeline: 'pl-1' }))
    await runTool(client, { defaultPipeline: 'pl-1' })({ pipeline: '回归' })
    expect(service.calls.filter(call => call.startsWith('run:'))).toEqual(['run:pl-2:{}:superagent'])
  })

  it('ignores legacy default nodes and keeps the configured strategy', async () => {
    const service = fakeService()
    const client = new PipelineClient(fakeCtx(service), () => settings())
    const run = runTool(client, { defaultEnvironments: ['node-a', 'node-b'], defaultStrategy: 'xds-1.2' })
    await run({ pipeline: 'pl-1' })
    expect(service.calls.filter(call => call.startsWith('run:')))
      .toEqual(['run:pl-1:{"strategy":"xds-1.2"}:superagent'])
  })

  it('prefers the call\'s environments and strategy over the configured defaults, and rejects an explicit empty environment list', async () => {
    const service = fakeService()
    const client = new PipelineClient(fakeCtx(service), () => settings())
    const run = runTool(client, { defaultEnvironments: ['node-a'], defaultStrategy: 'xds-1.2' })
    await run({ pipeline: 'pl-1', environments: ['node-b'], strategy: 'xds-2.0' })
    // environments:[] 逐项覆盖（显式无节点运行），strategy 未指定仍落到配置默认
    await expect(run({ pipeline: 'pl-1', environments: [] })).rejects.toThrow()
    expect(service.calls.filter(call => call.startsWith('run:')))
      .toEqual(['run:pl-1:{"environmentIds":["node-b"],"strategy":"xds-2.0"}:superagent'])
  })

  it('refuses a run that names no pipeline and has no default, without listing or running', async () => {
    const service = fakeService()
    const client = new PipelineClient(fakeCtx(service), () => settings())
    await expect(runTool(client)({})).rejects.toThrow('No pipeline specified')
    expect(service.calls).toEqual([])
  })

  it('registers no tools while verification is disabled', () => {
    const client = new PipelineClient(fakeCtx(fakeService()), () => settings())
    expect(pipelineTools(client, () => settings({ verification: false }).pipeline)).toEqual([])
  })
})

describe('run share comment', () => {
  const accepted: PipelineRun = { ok: true, accepted: true, runId: 'svc-run-1', pipelineId: 'pl-1', pipelineName: '部署验证' }
  const share = { id: '42', url: 'http://1.95.87.43:30101/api/worktable/site/z/pipeline.html?run=42' }
  const issueTrigger = (): Trigger => ({
    id: 'tr-1', source: 'github', threads: [{ source: 'github', id: '12' }], actor: { source: 'github', id: 'alice' },
    human: true, at: '2026-11-12T00:00:00.000Z', text: '跑一下流水线',
    channel: githubChannel(12, 'https://gitcode.com/acme/widgets/issues/12'),
    url: 'https://gitcode.com/acme/widgets/issues/12', meta: { number: 12, isPr: false, kind: 'issue' },
  })
  const ticket = { id: 't-1', origin: { triggerId: 'tr-1' } } as Ticket

  it('renders the worktable share format, omitting the link line without share content', () => {
    expect(pipelineRunShareText('部署验证', 'svc-run-1', share))
      .toBe(`流水线名称：部署验证\n流水线运行ID：42\n运行链接：${share.url}`)
    expect(pipelineRunShareText('部署验证', 'svc-run-1', null)).toBe('流水线名称：部署验证\n流水线运行ID：svc-run-1')
  })

  it('hands pipeline_run the accepted run and its resolved share content', async () => {
    const service = fakeService({ async share() { return { ok: true, id: '42', url: '/api/worktable/site/z/pipeline.html?run=42' } } })
    const client = new PipelineClient(fakeCtx(service), () => settings())
    const seen: Array<[PipelineRun, { id: string; url: string } | null]> = []
    const run = pipelineTools(client, defaults, (result, info) => { seen.push([result, info]) }).find(t => t.name === 'pipeline_run')!
    await run.execute({ pipeline: 'pl-1' }, new AbortController().signal)
    expect(seen).toEqual([[accepted, { id: '42', url: 'http://127.0.0.1:3051/api/worktable/site/z/pipeline.html?run=42' }]])
  })

  it('returns the accepted run when share content is absent or its lookup fails, and never fails on the observer', async () => {
    const seen: Array<[PipelineRun, { id: string; url: string } | null]> = []
    const noShare = pipelineTools(new PipelineClient(fakeCtx(fakeService()), () => settings()), defaults,
      (result, info) => { seen.push([result, info]); throw new Error('comment backend down') }).find(t => t.name === 'pipeline_run')!
    await expect(noShare.execute({ pipeline: 'pl-1' }, new AbortController().signal)).resolves.toMatchObject({ runId: 'svc-run-1' })
    expect(seen).toEqual([[accepted, null]])
    const failing = fakeService({ async share() { throw new Error('boom') } })
    const seen2: Array<[PipelineRun, { id: string; url: string } | null]> = []
    const lookup = pipelineTools(new PipelineClient(fakeCtx(failing), () => settings()), defaults,
      (result, info) => { seen2.push([result, info]) }).find(t => t.name === 'pipeline_run')!
    await expect(lookup.execute({ pipeline: 'pl-2' }, new AbortController().signal)).resolves.toMatchObject({ runId: 'svc-run-1' })
    expect(seen2).toEqual([[{ ...accepted, pipelineId: 'pl-2' }, null]])
  })

  it('builds the share comment only for GitHub/GitCode issue conversations', () => {
    expect(pipelineShareNotice(ticket, issueTrigger(), accepted, share)).toEqual({
      id: key('pipeline-share', 't-1', 'svc-run-1'),
      channel: githubChannel(12, 'https://gitcode.com/acme/widgets/issues/12'),
      text: `流水线名称：部署验证\n流水线运行ID：42\n运行链接：${share.url}`,
      kind: 'notice', ticketId: 't-1',
    })
    const pull = { ...issueTrigger(), meta: { number: 12, isPr: true, kind: 'pull' } }
    expect(pipelineShareNotice(ticket, pull, accepted, share)).toBeUndefined()
    const feishu = { ...issueTrigger(), channel: { source: 'feishu', thread: 'feishu:oc_team:om_1', address: {} } as ChannelRef }
    expect(pipelineShareNotice(ticket, feishu, accepted, share)).toBeUndefined()
    expect(pipelineShareNotice(ticket, undefined, accepted, share)).toBeUndefined()
  })

  it('enforces source selection for newly registered tools and for an already-open worker', async () => {
    const service = fakeService()
    let selected: string[] = ['acme/widgets']
    const host = {
      pipelineDefaults: () => settings({ verificationRepositories: selected }).pipeline,
      pipeline: new PipelineClient(fakeCtx(service), () => settings()),
      github: { deployment: { github: { login: 'agent' } }, config: () => ({ repositories: ['acme/widgets'] }), triggers: { get: issueTrigger } },
    } as unknown as ExecutorToolsHost
    const run = executorTools(host, ticket).find(tool => tool.name === 'pipeline_run')!
    selected = ['acme/other']
    await expect(run.execute({ pipeline: 'pl-1' }, new AbortController().signal)).rejects.toThrow('disabled for this repository')
    expect(executorTools(host, ticket).some(tool => tool.name === 'pipeline_run')).toBe(false)
    expect(service.calls).toEqual([])
  })

  it('posts the share comment from a worker Session pipeline_run, but not for a PR-origin ticket', async () => {
    const service = fakeService({ async share() { return { ok: true, id: '42', url: share.url } } })
    const stub = (trigger: Trigger) => {
      const notify = vi.fn()
      const host = {
        engine: {}, store: {}, sessions: {}, resources: {},
        github: { deployment: { github: { login: 'agent' } }, triggers: { get: (id: string) => id === trigger.id ? trigger : undefined }, notify },
        pipeline: new PipelineClient(fakeCtx(service), () => settings()),
        pipelineDefaults: () => settings().pipeline,
        sendReplies: async () => {},
      } as unknown as ExecutorToolsHost
      const run = executorTools(host, ticket).find(item => item.name === 'pipeline_run')!
      return { notify, run }
    }
    const issue = stub(issueTrigger())
    await issue.run.execute({ pipeline: 'pl-1' }, new AbortController().signal)
    expect(issue.notify).toHaveBeenCalledWith({
      id: key('pipeline-share', 't-1', 'svc-run-1'),
      channel: githubChannel(12, 'https://gitcode.com/acme/widgets/issues/12'),
      text: `流水线名称：部署验证\n流水线运行ID：42\n运行链接：${share.url}`,
      kind: 'notice', ticketId: 't-1',
    })
    const pull = stub({ ...issueTrigger(), meta: { number: 12, isPr: true, kind: 'pull' } })
    await pull.run.execute({ pipeline: 'pl-1' }, new AbortController().signal)
    expect(pull.notify).not.toHaveBeenCalled()
  })
})

describe('node list', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  const jsonResponse = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

  it('serves the in-process service environments when the service provides them', async () => {
    const service = fakeService({ assignedVerificationNodes: async () => [{ id: 'node-a', name: '节点A', ip: '10.0.0.1' }] })
    const client = new PipelineClient(fakeCtx(service), () => settings())
    expect(await client.environments()).toEqual([{ id: 'node-a', name: '节点A', ip: '10.0.0.1' }])
  })

  it('fails closed on a legacy worktable without assignment support', async () => {
    const legacy = fakeService({ runVerification: undefined })
    const client = new PipelineClient(fakeCtx(legacy), () => settings())
    await expect(client.run('pl-1')).rejects.toThrow('assigned nodes')
    expect(legacy.calls).toEqual([])
  })

  it('never retries an unsupported HTTP verification route through unrestricted endpoints', async () => {
    const paths: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname
      paths.push(path)
      if (path === '/auth/login') return new Response(null, { status: 302, headers: { 'set-cookie': 'sid=tok' } })
      return jsonResponse(404, {})
    }))
    const client = new PipelineClient(fakeCtx(), () => settings({ auth: { username: 'bot', password: 'secret' } }))
    await expect(client.environments()).rejects.toThrow('Update tokens-worktable')
    await expect(client.run('pl-1')).rejects.toThrow('404')
    expect(paths).toEqual(['/auth/login', '/api/worktable/pipeline/assigned-verification-nodes', '/api/worktable/pipeline/reservations', '/api/worktable/pipeline/verification-run/pl-1'])
  })

  it.each([200, 404])('uses current superagent reservations when the legacy lease endpoint returns %i', async status => {
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now)
    const reservation = { nodeId: 'A', users: ['superagent'], start: new Date(now).toISOString(), end: new Date(now + 1000).toISOString() }
    try {
      vi.stubGlobal('fetch', vi.fn(async input => {
        const path = new URL(String(input)).pathname
        if (path === '/auth/login') return new Response(null, { status: 302, headers: { 'set-cookie': 'sid=tok' } })
        if (path.endsWith('/assigned-verification-nodes')) return jsonResponse(404, {})
        if (path.endsWith('/reservations')) return jsonResponse(200, { reservations: [
          reservation, reservation, null, { ...reservation, nodeId: 'B', users: ['other'] },
          { ...reservation, nodeId: 'C', end: reservation.start }, { ...reservation, nodeId: 'D', start: reservation.end },
        ] })
        expect(path).toBe('/api/worktable/pipeline/verification-nodes')
        return jsonResponse(status, ['A', 'B', 'C', 'D'].map(id => ({ id, name: 'Node ' + id, runId: 'r1', pass: 'private' })))
      }))
      const client = new PipelineClient(fakeCtx(), () => settings({ auth: { username: 'bot', password: 'secret' } }))
      expect(await client.environments()).toEqual(status === 404 ? [{ id: 'A', name: 'A' }] : [{ id: 'A', name: 'Node A', runId: 'r1' }])
    } finally { vi.restoreAllMocks() }
  })

  it.each([403, 500])('propagates HTTP %i without a compatibility retry', async status => {
    const fetch = vi.fn(async (input: RequestInfo | URL) => String(input).endsWith('/auth/login')
      ? new Response(null, { status: 302, headers: { 'set-cookie': 'sid=tok' } }) : jsonResponse(status, {}))
    vi.stubGlobal('fetch', fetch)
    const client = new PipelineClient(fakeCtx(), () => settings({ auth: { username: 'bot', password: 'secret' } }))
    await expect(client.environments()).rejects.toMatchObject({ status })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('reads active and idle leases from the verification endpoint and strips unrelated fields', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/auth/login')) return new Response(null, { status: 302, headers: { 'set-cookie': 'sid=tok' } })
      expect(String(input)).toMatch(/verification-nodes$/)
      return jsonResponse(200, [{ id: 'A', runId: 'r1', pass: 'unused' }, { id: 'B', runId: null }])
    }))
    const client = new PipelineClient(fakeCtx(), () => settings({ auth: { username: 'bot', password: 'secret' } }))
    expect(await client.environments()).toEqual([{ id: 'A', name: 'A', runId: 'r1' }, { id: 'B', name: 'B', runId: null }])
  })

  it('sanitizes the HTTP node list: no credentials surface, blank names fall back to the id', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/auth/login')) return new Response(null, { status: 302, headers: { 'set-cookie': 'dsh_auth_x=tok; Path=/' } })
      expect(url).toMatch(/assigned-verification-nodes$/)
      return jsonResponse(200, [
        { id: 'node-a', name: '节点A', ip: '10.0.0.1', user: 'root', pass: 'node-secret' },
        { id: 'node-b', name: '', user: 'root', pass: 'node-secret' },
        'junk',
      ])
    })
    vi.stubGlobal('fetch', fetchMock)
    const client = new PipelineClient(fakeCtx(undefined), () => settings({ auth: { username: 'bot', password: 'secret' } }))
    const nodes = await client.environments()
    expect(nodes).toEqual([{ id: 'node-a', name: '节点A', ip: '10.0.0.1' }, { id: 'node-b', name: 'node-b' }])
    expect(JSON.stringify(nodes)).not.toContain('node-secret')
    expect(JSON.stringify(nodes)).not.toContain('root')
  })

  it('throws the unavailability error when the service provides no environments and no HTTP account exists', async () => {
    const client = new PipelineClient(fakeCtx(fakeService()), () => settings())
    await expect(client.environments()).rejects.toThrow(PipelineUnavailableError)
  })
})

describe('UserError code', () => {
  it('renders the panel-only pipeline auth message', () => {
    expect(new UserError('panelOnlyPipelineAuth').message).toContain('management panel')
  })
})

describe('pipeline_get and pipeline_save', () => {
  it('reads a definition by id or unique name through the in-process service', async () => {
    const service = fakeService()
    const client = new PipelineClient(fakeCtx(service), () => settings())
    const byName = await tool(client, 'pipeline_get')({ pipeline: '部署验证' }) as { pipeline: Record<string, unknown> }
    expect(byName.pipeline).toMatchObject({ id: 'pl-1', name: '部署验证' })
    expect((byName.pipeline.stages as unknown[]).length).toBe(2)
    const byId = await tool(client, 'pipeline_get')({ pipeline: 'pl-1' }) as { pipeline: Record<string, unknown> }
    expect(byId.pipeline).toMatchObject({ id: 'pl-1' })
    expect(service.calls.filter(call => call.startsWith('get:'))).toEqual(['get:pl-1', 'get:pl-1'])
  })

  it('refuses an unknown name and a definition that vanished after the list read', async () => {
    const service = fakeService()
    const client = new PipelineClient(fakeCtx(service), () => settings())
    await expect(tool(client, 'pipeline_get')({ pipeline: '不存在' })).rejects.toThrow('Unknown pipeline')
    // pl-2 exists in the list but has no definition behind the fake service.
    await expect(tool(client, 'pipeline_get')({ pipeline: 'pl-2' })).rejects.toThrow('no longer exists')
  })

  it('saves a whole definition, attributed to the configured run account, and reports what it saved', async () => {
    const service = fakeService()
    const client = new PipelineClient(fakeCtx(service), () => settings({ by: 'superagent-bot' }))
    const definition = { id: 'lmcache-ut', name: 'LMCache UT', stages: [{ id: 'st1', name: '跑用例', kind: 'shell' }], defaults: { branch: 'main' } }
    const result = await tool(client, 'pipeline_save')({ pipeline: definition })
    expect(result).toEqual({ ok: true, created: true, id: 'lmcache-ut', name: 'LMCache UT', stages: 1 })
    expect(service.calls).toEqual([`save:${JSON.stringify(definition)}:superagent-bot`])
  })

  it('reports a worktable too old to read or save definitions instead of guessing', async () => {
    const legacy = fakeService({ get: undefined, save: undefined })
    const client = new PipelineClient(fakeCtx(legacy), () => settings())
    await expect(tool(client, 'pipeline_get')({ pipeline: 'pl-1' })).rejects.toThrow(/cannot read pipeline definitions/i)
    await expect(tool(client, 'pipeline_save')({ pipeline: { id: 'x' } })).rejects.toThrow(/cannot save pipeline definitions/i)
  })

  it('describes pipeline_save\'s owner as superagent, matching the skill text', () => {
    const save = pipelineTools(new PipelineClient(fakeCtx(undefined), () => settings()), defaults).find(item => item.name === 'pipeline_save')!
    expect(String((save.schema as unknown as { shape: { pipeline: { description?: unknown } } }).shape.pipeline.description))
      .toContain('owner (superagent)')
  })

  it('reads and upserts through the HTTP fallback with the editor route and its base definition', async () => {
    const calls: Array<{ method: string; url: string; body?: string }> = []
    const existing = { id: 'pl-1', name: '部署验证', stages: [{ id: 's1', name: '检查', kind: 'simulate' }], defaults: {} }
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input), method = init?.method ?? 'GET'
      if (url.endsWith('/auth/login')) return new Response(null, { status: 302, headers: { 'set-cookie': 'dsh_auth_x=tok; Path=/' } })
      calls.push({ method, url, body: typeof init?.body === 'string' ? init.body : undefined })
      if (url.endsWith('/api/worktable/pipeline')) return new Response(JSON.stringify({ config: { pipelines: [existing] }, history: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
      if (url.endsWith('/api/worktable/pipeline/save-one')) return new Response(JSON.stringify({ ok: true, config: { pipelines: [existing] } }), { status: 200, headers: { 'content-type': 'application/json' } })
      return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } })
    })
    vi.stubGlobal('fetch', fetchMock)
    try {
      const client = new PipelineClient(fakeCtx(undefined), () => settings({ auth: { username: 'bot', password: 'secret' } }))
      const got = await tool(client, 'pipeline_get')({ pipeline: 'pl-1' }) as { pipeline: Record<string, unknown> }
      expect(got.pipeline).toMatchObject({ id: 'pl-1', name: '部署验证' })
      expect(await client.get('nope')).toBeNull()
      const updated = { ...existing, name: '部署验证（改）' }
      await expect(tool(client, 'pipeline_save')({ pipeline: updated })).resolves.toMatchObject({ ok: true, created: false, id: 'pl-1' })
      const put = calls.find(call => call.method === 'PUT')!
      expect(put.url).toBe('http://127.0.0.1:3051/api/worktable/pipeline/save-one')
      expect(JSON.parse(put.body!)).toEqual({ pipeline: { ...updated, createdBy: 'superagent', updatedBy: 'superagent' }, basePipeline: existing })
    } finally { vi.unstubAllGlobals() }
  })

  it('saves a new definition over HTTP without a base definition', async () => {
    const bodies: string[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/auth/login')) return new Response(null, { status: 302, headers: { 'set-cookie': 'dsh_auth_x=tok; Path=/' } })
      if (url.endsWith('/api/worktable/pipeline')) return new Response(JSON.stringify({ config: { pipelines: [] } }), { status: 200, headers: { 'content-type': 'application/json' } })
      if (url.endsWith('/api/worktable/pipeline/save-one')) { bodies.push(String(init?.body)); return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } }) }
      return new Response('{}', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)
    try {
      const client = new PipelineClient(fakeCtx(undefined), () => settings({ auth: { username: 'bot', password: 'secret' } }))
      const fresh = { id: 'new-pl', name: '新流水线', stages: [] }
      await expect(tool(client, 'pipeline_save')({ pipeline: fresh })).resolves.toMatchObject({ created: true, id: 'new-pl' })
      expect(JSON.parse(bodies[0]!)).toEqual({ pipeline: { ...fresh, createdBy: 'superagent', updatedBy: 'superagent' } })
    } finally { vi.unstubAllGlobals() }
  })
})


it('executes the skill examples through the real tool schemas and a stateful pipeline service', async () => {
  const document = readFileSync(new URL('../skills/dsh-superagent-pipeline/SKILL.md', import.meta.url), 'utf8')
  const examples = [...document.matchAll(/^(pipeline_[a-z]+)\((\{.*\})\)$/gm)].map(([, name, json]) => ({ name: name!,
    json: json! }))
  let saved: Record<string, unknown> | undefined
  let runId = ''
  let statusReads = 0
  const submitted: string[] = []
  const archive = '/archive/run-1'
  const logFile = `${archive}/smoke.log`
  const service = fakeService({
    async list() { return saved ? [{ id: String(saved.id), name: String(saved.name), stageCount: 1, defaults: {} }] : [] },
    async get(id) { return id === saved?.id ? saved! : null },
    async save(definition) { saved = structuredClone(definition); return { ok: true, created: true, pipeline: saved } },
    async runVerification(id, body) {
      expect(id).toBe(saved?.id)
      expect(body).toEqual({ presets: [] })
      submitted.push(id)
      return { ok: true, accepted: true, runId: 'returned-run-id', pipelineId: id, pipelineName: String(saved?.name) }
    },
    async status(id) {
      expect(id).toBe(runId)
      statusReads++
      if (statusReads === 1) return { state: 'queued', source: 'live' }
      if (statusReads === 2) return { state: 'running', source: 'live', stages: [{ id: 'smoke', stage: '编排冒烟', status: 'running' }] }
      return { state: 'finished', status: 'success', source: 'history', archive,
        stages: [{ stage: '编排冒烟', status: 'success', logFile }] }
    },
    async log(id, stage, opts) {
      expect(id).toBe(runId)
      expect(stage).toBe(statusReads === 2 ? 'smoke' : '编排冒烟')
      expect(opts?.tailLines).toBe(200)
      return statusReads === 2 ? { text: 'running log', baseLen: 0, endLen: 11, truncated: false, revision: 1 } : null
    },
  })
  const client = new PipelineClient(fakeCtx(service), () => settings())
  const tools = pipelineTools(client, defaults)
  const results = new Map<string, unknown[]>()
  for (const example of examples) {
    const definition = tools.find(item => item.name === example.name)!
    expect(definition).toBeDefined()
    const args = JSON.parse(example.json.replaceAll('<runId>', runId))
    const result = await definition.execute(definition.schema.parse(args), new AbortController().signal)
    if (example.name === 'pipeline_run') runId = (result as PipelineRun).runId
    results.set(example.name, [...results.get(example.name) ?? [], result])
  }
  expect([...results.keys()].sort()).toEqual(tools.map(item => item.name).sort())
  expect(results.get('pipeline_wait')).toMatchObject([{ state: 'finished', status: 'success' }])
  expect(results.get('pipeline_get')).toMatchObject([{ pipeline: saved }])
  expect(results.get('pipeline_status')).toMatchObject([{ state: 'queued' }, { state: 'finished', status: 'success' }])
  expect(results.get('pipeline_log')).toMatchObject([{ available: true, text: 'running log' }, { available: false, logs_archive: archive, logFile }])
  expect(saved?.stages).toEqual([expect.objectContaining({ id: 'smoke', kind: 'simulate' })])
  expect(saved).toMatchObject({ id: 'agent-smoke-demo', owner: 'superagent' })
  expect(submitted).toEqual([saved?.id])
})
