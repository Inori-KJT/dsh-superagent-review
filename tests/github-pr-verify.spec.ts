/** Automatic PR verification: baseline polling, run submission, waiters, result comments, and restart re-attach. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { key, type OutboundMessage } from '../src/core/index.ts'
import { reviewRows } from '../src/app/views/review.ts'
import { KV } from '../src/kv.ts'
import { githubChannel } from '../src/sources/github-trigger.ts'
import { githubKind, pollRound } from '../src/sources/github.ts'
import { pollPrVerification, waitForPrRun, type PrVerifyRound, type PrVerifyRun } from '../src/sources/github-pr-verify.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { Store } from '../src/app/store.ts'
import { commandError, Commands } from '../src/infra/commands.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { testDeployment } from './fixtures/deployment.ts'
import { SettingsSchema } from '../src/policy.ts'
import { sourceContextOf, type SourceContextDeps } from '../src/app/source-context.ts'
import type { PipelinePort, PipelineRunStatus } from '../src/sources/host.ts'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** An open PR as `pulls?state=open` lists it (head optional: some platforms omit it). */
const pr = (number: number, sha = `abc${number}000000`, login = 'carol') => ({
  number, html_url: `https://gitcode.com/acme/widgets/pull/${number}`, user: { login },
  head: { sha, ref: `fix-${number}`, repo: { full_name: 'acme/widgets' } },
})
const headlessPr = (number: number) => ({ number, html_url: `https://gitcode.com/acme/widgets/pull/${number}`, user: { login: 'carol' } })

/** Builds a fake pipeline port whose config can be patched live and whose run/status/share calls are recorded.
 *  The share mock resolves null by default (no share content), matching a worktable without the share API. */
function fakePort(configOverrides: Partial<ReturnType<PipelinePort['config']>> = {}) {
  const config = { prVerification: true, defaultPipeline: 'pl-1', defaultEnvironments: [] as string[], defaultStrategy: '',
    waitTimeoutSeconds: 600, ...configOverrides }
  const run = vi.fn(async (_pipelineId: string, _body?: Record<string, unknown>) =>
    ({ ok: true as const, accepted: true as const, runId: 'r1', pipelineId: 'pl-1', pipelineName: '部署验证' }))
  const status = vi.fn(async (_runId: string) => ({ state: 'finished', status: 'success' } as PipelineRunStatus))
  const share = vi.fn(async (_runId: string): Promise<{ id: string; url: string } | null> => null)
  const pipeline: PipelinePort = { config: () => ({ ...config }), run: (id, body) => run(id, body), status: id => status(id), share: id => share(id) }
  return { pipeline, run, status, share, set: (patch: Partial<typeof config>) => Object.assign(config, patch) }
}

function host(options: { store?: Store; pipeline?: PipelinePort; platform?: 'github' | 'gitcode'; source?: boolean } = {}) {
  const store = options.store ?? new Store(join(mkdtempSync(join(tmpdir(), 'pr-verify-')), 'db.sqlite'))
  store.saveSettings(SettingsSchema.parse({ sources: { github: { enabled: options.source ?? true, config: {} } } }))
  const board = new HealthBoard()
  const sources = new SourceRegistry(() => store.settings(), board)
  sources.register(githubKind)
  const deployment = testDeployment({ github: { ...testDeployment().github, platform: options.platform ?? 'gitcode' } })
  const sent: OutboundMessage[] = []
  const commands = new Commands(() => deployment, {}, new AbortController().signal)
  const deps: SourceContextDeps = {
    store, outbox: { send: message => { sent.push(message) } },
    engine: { bindThread: vi.fn(), threadClosed: vi.fn() }, commands, sources, deployment,
    ready: Promise.resolve(), configured: () => true, receive: vi.fn(), pipeline: options.pipeline,
  }
  return { ...sourceContextOf(deps, { kind: 'github', health: ['github'] }), store, commands, sent }
}

const refused = (status: number, text: string) => commandError({ stderr: `gh: ${text} (HTTP ${status})`, code: 1 })
/** Stubs `gh api` on the Commands prototype (so `withSignal` clones are covered too) against mutable routes. */
function stubGithub(routes: Record<string, unknown>): string[] {
  const reads: string[] = []
  vi.spyOn(Commands.prototype, 'run').mockImplementation(async (_program: string, args: string[]) => {
    reads.push(args[1]!.replace(/^repos\/acme\/widgets\//, ''))
    const path = reads.at(-1)!.split('?')[0]!
    const list = /\/(comments|reviews|statuses)$/.test(path) ? [] : refused(404, 'Not Found')
    const value: unknown = typeof routes[path] === 'function' ? (routes[path] as () => unknown)() : (routes[path] ?? list)
    if (value instanceof Error) throw value
    if (args.includes('--include')) return `HTTP/2.0 200 OK\r\nX-Poll-Interval: 60\r\n\r\n${JSON.stringify(value)}`
    return JSON.stringify(args.includes('--slurp') ? [value] : value)
  })
  return reads
}

const round = (signal?: AbortSignal): PrVerifyRound => ({ started: '2026-11-12T00:00:00Z', failures: [], tally: { skipped: 0 }, signal })
const stateOf = (h: ReturnType<typeof host>) => h.store.get(KV.github.repositoryVerification('acme/widgets'))
const runOf = (number: number, sha: string): PrVerifyRun =>
  ({ runId: 'r1', pipelineName: '部署验证', pr: number, url: pr(number).html_url, sha, at: '2026-11-12T00:00:00Z' })

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

describe('github PR verification', () => {
  it('baselines the open PRs on the first round without submitting runs', async () => {
    const p = fakePort()
    const h = host({ pipeline: p.pipeline })
    const reads = stubGithub({ pulls: [pr(7), pr(9)] })
    await pollPrVerification(h, round())
    expect(reads).toEqual(['pulls?state=open&per_page=100'])
    expect(p.run).not.toHaveBeenCalled()
    expect(h.sent).toEqual([])
    expect(stateOf(h)).toEqual({ prs: { 7: 'abc7000000', 9: 'abc9000000' }, runs: {} })
  })

  it('isolates matching PR numbers across sources and baselines again after deselection', async () => {
    const p = fakePort({ verificationRepositories: ['acme/second'] })
    const h = host({ pipeline: p.pipeline })
    const settings = h.store.settings()
    h.store.saveSettings({ ...settings, sources: { github: { enabled: true, config: { repositories: ['acme/widgets', 'Acme/Second'] } } } })
    const revisions = new Map([['Acme/Second', 'one'], ['acme/widgets', 'one']])
    const reads: string[] = []
    vi.spyOn(Commands.prototype, 'run').mockImplementation(async function(this: Commands) {
      reads.push(this.repository)
      return JSON.stringify([[{ ...pr(7, revisions.get(this.repository)), html_url: `https://gitcode.com/${this.repository}/merge_requests/7` }]])
    })
    await pollPrVerification(h, round())
    expect(reads).toEqual(['Acme/Second'])
    p.set({ verificationRepositories: ['acme/widgets', 'acme/second'] })
    revisions.set('Acme/Second', 'two')
    await pollPrVerification(h, round())
    await vi.waitFor(() => expect(h.sent).toHaveLength(1))
    expect(h.sent[0]?.channel.address.url).toContain('Acme/Second/')
    p.set({ verificationRepositories: [] })
    await pollPrVerification(h, round())
    expect(h.store.get(KV.github.repositoryVerification('acme/second'))).toBeUndefined()
    p.set({ verificationRepositories: ['acme/second'] })
    revisions.set('Acme/Second', 'three')
    await pollPrVerification(h, round())
    expect(p.run).toHaveBeenCalledTimes(1)
  })

  it('submits the default pipeline for a new PR, waits, and comments the success result on the PR conversation', async () => {
    const p = fakePort()
    const h = host({ pipeline: p.pipeline })
    stubGithub({ pulls: [] })
    await pollPrVerification(h, round()) // baseline
    stubGithub({ pulls: [pr(7)] })
    await pollPrVerification(h, round())
    expect(p.run).toHaveBeenCalledTimes(1)
    expect(p.run).toHaveBeenCalledWith('pl-1', { branch: 'fix-7' })
    await vi.waitFor(() => expect(h.sent).toHaveLength(1))
    expect(h.sent[0]).toEqual({
      id: key('pr-verify', 'r1'), channel: githubChannel(7, pr(7).html_url),
      text: '流水线验证通过：「部署验证」（运行 r1，head abc7000）。', kind: 'notice',
    })
    expect(reviewRows(h.store)).toContainEqual(expect.objectContaining({ head: 'abc7000000',
      runs: [expect.objectContaining({ runId: 'r1', sha: 'abc7000000', state: 'success' })] }))
    // A settled run leaves the SHA baseline but no pending entry.
    expect(stateOf(h)).toEqual({ prs: { 7: 'abc7000000' }, runs: {} })
  })

  it('appends the execution record share content (name, record id, run link) to the result comment when available', async () => {
    const p = fakePort()
    p.share.mockResolvedValue({ id: '123', url: 'http://1.95.87.43:30101/api/worktable/site/%2Fsrv%2Fworktable%2Fprojects%2Fpipeline/pipeline.html?run=123' })
    const h = host({ pipeline: p.pipeline })
    stubGithub({ pulls: [] })
    await pollPrVerification(h, round())
    stubGithub({ pulls: [pr(7)] })
    await pollPrVerification(h, round())
    await vi.waitFor(() => expect(h.sent).toHaveLength(1))
    expect(p.share).toHaveBeenCalledWith('r1')
    expect(h.sent[0]).toEqual({
      id: key('pr-verify', 'r1'), channel: githubChannel(7, pr(7).html_url), kind: 'notice',
      text: '流水线验证通过：「部署验证」（运行 r1，head abc7000）。\n流水线名称：部署验证\n流水线运行ID：123\n运行链接：http://1.95.87.43:30101/api/worktable/site/%2Fsrv%2Fworktable%2Fprojects%2Fpipeline/pipeline.html?run=123',
    })
  })

  it('posts the plain result comment when the share lookup fails, logging the failure', async () => {
    const p = fakePort()
    p.share.mockRejectedValue(new Error('share endpoint 500'))
    const h = host({ pipeline: p.pipeline })
    const logs: string[] = []
    stubGithub({ pulls: [] })
    await pollPrVerification(h, round())
    stubGithub({ pulls: [pr(7)] })
    await pollPrVerification(h, round(), text => logs.push(text))
    await vi.waitFor(() => expect(h.sent).toHaveLength(1))
    expect(h.sent[0]).toMatchObject({ text: '流水线验证通过：「部署验证」（运行 r1，head abc7000）。' })
    expect(logs).toEqual([expect.stringContaining('pipeline share of run r1 failed')])
  })

  it('appends the share content to failure comments too, and never looks it up for missing runs', async () => {
    const p = fakePort()
    p.share.mockResolvedValue({ id: '45', url: 'http://dsh.local:3051/api/worktable/site/x/pipeline.html?run=45' })
    p.status.mockResolvedValue({ state: 'finished', status: 'failed', stages: [{ stage: '构建', status: 'failed' }] } as PipelineRunStatus)
    const h = host({ pipeline: p.pipeline })
    stubGithub({ pulls: [] })
    await pollPrVerification(h, round())
    stubGithub({ pulls: [pr(7)] })
    await pollPrVerification(h, round())
    await vi.waitFor(() => expect(h.sent).toHaveLength(1))
    expect(h.sent[0]!.text).toBe('流水线验证失败：「部署验证」（运行 r1，head abc7000）。失败阶段：构建。\n流水线名称：部署验证\n流水线运行ID：45\n运行链接：http://dsh.local:3051/api/worktable/site/x/pipeline.html?run=45')
    // A missing run posts its comment without any share lookup.
    p.status.mockResolvedValue({ state: 'missing' } as PipelineRunStatus)
    p.share.mockClear()
    await waitForPrRun(h, runOf(8, 'sha-8'))
    await vi.waitFor(() => expect(h.sent).toHaveLength(2))
    expect(p.share).not.toHaveBeenCalled()
    expect(h.sent[1]).toMatchObject({ id: key('pr-verify-missing', 'r1') })
  })

  it('carries the default nodes and strategy in the run body when configured', async () => {
    const p = fakePort({ defaultEnvironments: ['node-a', 'node-b'], defaultStrategy: 'xds-1' })
    const h = host({ pipeline: p.pipeline })
    stubGithub({ pulls: [] })
    await pollPrVerification(h, round())
    stubGithub({ pulls: [pr(7)] })
    await pollPrVerification(h, round())
    expect(p.run).toHaveBeenCalledWith('pl-1', { branch: 'fix-7', strategy: 'xds-1' })
    await vi.waitFor(() => expect(h.sent).toHaveLength(1))
  })

  it('re-runs on a new push to the head branch but not when the SHA is unchanged', async () => {
    const p = fakePort()
    const h = host({ pipeline: p.pipeline })
    stubGithub({ pulls: [pr(7, 'sha-1')] })
    await pollPrVerification(h, round()) // baseline
    stubGithub({ pulls: [pr(7, 'sha-1')] })
    await pollPrVerification(h, round())
    expect(p.run).not.toHaveBeenCalled()
    stubGithub({ pulls: [pr(7, 'sha-2')] })
    await pollPrVerification(h, round())
    expect(p.run).toHaveBeenCalledTimes(1)
    expect(stateOf(h)).toEqual({ prs: { 7: 'sha-2' }, runs: expect.anything() })
  })

  it('excludes PRs authored by the agent account, and skips a PR that lists no head ref', async () => {
    const p = fakePort()
    const h = host({ pipeline: p.pipeline })
    const logs: string[] = []
    stubGithub({ pulls: [] })
    await pollPrVerification(h, round())
    stubGithub({ pulls: [pr(9, 'sha-9', 'Agent-Bot'), headlessPr(11)] })
    await pollPrVerification(h, round(), text => logs.push(text))
    expect(p.run).not.toHaveBeenCalled()
    expect(logs).toEqual(['PR #11 lists no head ref; pipeline verification skipped'])
    // The agent's PR never enters the baseline; the headless PR does, so it is not retried.
    expect(stateOf(h)).toEqual({ prs: { 11: '' }, runs: {} })
    await pollPrVerification(h, round(), text => logs.push(text))
    expect(logs).toHaveLength(1)
  })

  it('drops closed PRs from the baseline and triggers again when one reopens', async () => {
    const p = fakePort()
    const h = host({ pipeline: p.pipeline })
    stubGithub({ pulls: [pr(7), pr(8)] })
    await pollPrVerification(h, round()) // baseline
    stubGithub({ pulls: [pr(7)] })
    await pollPrVerification(h, round()) // #8 closed
    expect(stateOf(h)).toEqual({ prs: { 7: 'abc7000000' }, runs: {} })
    stubGithub({ pulls: [pr(7), pr(8)] })
    await pollPrVerification(h, round()) // #8 reopened
    expect(p.run).toHaveBeenCalledTimes(1)
    expect(p.run).toHaveBeenCalledWith('pl-1', { branch: 'fix-8' })
    await vi.waitFor(() => expect(h.sent).toHaveLength(1))
    expect(h.sent[0]).toMatchObject({ channel: githubChannel(8, pr(8).html_url) })
  })

  it('reads nothing and clears the stored state while the feature is off, on GitHub, or without a default pipeline', async () => {
    const seeded = { prs: { 7: 'sha-1' }, runs: { r1: runOf(7, 'sha-1') } }
    const off = fakePort({ prVerification: false })
    const h1 = host({ pipeline: off.pipeline })
    h1.store.set(KV.github.prVerify, seeded)
    const reads1 = stubGithub({ pulls: [pr(7)] })
    await pollPrVerification(h1, round())
    expect(reads1).toEqual([])
    expect(stateOf(h1)).toBeUndefined()

    const githubPlatform = fakePort()
    const h2 = host({ pipeline: githubPlatform.pipeline, platform: 'github' })
    h2.store.set(KV.github.prVerify, seeded)
    const reads2 = stubGithub({ pulls: [pr(7)] })
    await pollPrVerification(h2, round())
    expect(reads2).toEqual([])
    expect(stateOf(h2)).toBeUndefined()

    const noDefault = fakePort({ defaultPipeline: '' })
    const h3 = host({ pipeline: noDefault.pipeline })
    const logs: string[] = []
    h3.store.set(KV.github.prVerify, seeded)
    const reads3 = stubGithub({ pulls: [pr(7)] })
    await pollPrVerification(h3, round(), text => logs.push(text))
    await pollPrVerification(h3, round(), text => logs.push(text))
    expect(reads3).toEqual([])
    expect(stateOf(h3)).toBeUndefined()
    expect(logs).toEqual(['PR verification is on but no default pipeline is configured; no runs are submitted'])
  })

  it('does nothing at all when the host provides no pipeline port, or when the source is disabled', async () => {
    const h1 = host() // no pipeline port
    const reads = stubGithub({ pulls: [pr(7)] })
    await pollPrVerification(h1, round())
    expect(reads).toEqual([])
    expect(stateOf(h1)).toBeUndefined()

    const p = fakePort()
    const h2 = host({ pipeline: p.pipeline, source: false })
    await pollPrVerification(h2, round())
    expect(reads).toEqual([]) // a disabled source never reaches the PR list either
    expect(p.run).not.toHaveBeenCalled()
    expect(stateOf(h2)).toBeUndefined()
  })

  it('reports a node reservation as a PR comment and advances the SHA instead of retrying', async () => {
    const reserved = Object.assign(new Error('node-a reserved by bob'), { status: 403, code: 'reserved' })
    const p = fakePort()
    p.run.mockRejectedValue(reserved)
    const h = host({ pipeline: p.pipeline })
    stubGithub({ pulls: [] })
    await pollPrVerification(h, round())
    stubGithub({ pulls: [pr(7, 'sha-2')] })
    await pollPrVerification(h, round())
    expect(p.run).toHaveBeenCalledTimes(1)
    expect(h.sent).toEqual([{
      id: key('pr-verify-reserved', 'acme/widgets', '7', 'sha-2'), channel: githubChannel(7, pr(7).html_url),
      text: '流水线验证未能启动：目标节点已被其他用户预留（node-a reserved by bob）。', kind: 'notice',
    }])
    // The SHA advanced, so the held reservation is not retried on later rounds.
    expect(stateOf(h)).toEqual({ prs: { 7: 'sha-2' }, runs: {} })
    await pollPrVerification(h, round())
    expect(p.run).toHaveBeenCalledTimes(1)
    expect(h.sent).toHaveLength(1)
  })

  it('advances the SHA without commenting when the pipeline is unavailable', async () => {
    const unavailable = Object.assign(new Error('worktable pipeline unreachable'), { code: 'pipelineUnavailable' })
    const p = fakePort()
    p.run.mockRejectedValue(unavailable)
    const h = host({ pipeline: p.pipeline })
    const logs: string[] = []
    stubGithub({ pulls: [] })
    await pollPrVerification(h, round())
    stubGithub({ pulls: [pr(7, 'sha-2')] })
    await pollPrVerification(h, round(), text => logs.push(text))
    expect(p.run).toHaveBeenCalledTimes(1)
    expect(h.sent).toEqual([])
    expect(logs).toEqual(['pipeline verification of PR #7 could not run: worktable pipeline unreachable'])
    expect(stateOf(h)).toEqual({ prs: { 7: 'sha-2' }, runs: {} })
  })

  it('fails the round and retries a PR whose submission failed generically, keeping its old SHA', async () => {
    const p = fakePort()
    p.run.mockRejectedValue(new Error('boom'))
    const h = host({ pipeline: p.pipeline })
    stubGithub({ pulls: [pr(7, 'sha-1')] })
    await pollPrVerification(h, round()) // baseline
    stubGithub({ pulls: [pr(7, 'sha-2')] })
    const failing = round()
    await pollPrVerification(h, failing)
    expect(failing.failures).toEqual(['pr verification #7: Error: boom'])
    expect(h.sent).toEqual([])
    // The stored SHA is restored, so the next round retries the push.
    expect(stateOf(h)).toEqual({ prs: { 7: 'sha-1' }, runs: {} })
    stubGithub({ pulls: [pr(7, 'sha-2')] })
    await pollPrVerification(h, round())
    expect(p.run).toHaveBeenCalledTimes(2)
  })

  it('comments the failed stages of a failed run, capped at ten', async () => {
    const p = fakePort()
    p.status.mockResolvedValue({ state: 'finished', status: 'failure', stages: [
      { stage: 'build', status: 'success' },
      ...Array.from({ length: 12 }, (_, index) => ({ stage: `f${index + 1}`, status: 'failed' })),
    ] })
    const h = host({ pipeline: p.pipeline })
    stubGithub({ pulls: [] })
    await pollPrVerification(h, round())
    stubGithub({ pulls: [pr(7)] })
    await pollPrVerification(h, round())
    await vi.waitFor(() => expect(h.sent).toHaveLength(1))
    expect(h.sent[0]).toMatchObject({ id: key('pr-verify', 'r1') })
    expect(h.sent[0]!.text).toContain('流水线验证失败：「部署验证」（运行 r1，head abc7000）')
    expect(h.sent[0]!.text).toContain(`失败阶段：${Array.from({ length: 10 }, (_, index) => `f${index + 1}`).join('、')}。`)
    expect(h.sent[0]!.text).not.toContain('f11')
    expect(stateOf(h)).toEqual({ prs: { 7: 'abc7000000' }, runs: {} })
  })

  it('comments and forgets a run that is no longer in the worktable records', async () => {
    const p = fakePort()
    p.status.mockResolvedValue({ state: 'missing' })
    const h = host({ pipeline: p.pipeline })
    stubGithub({ pulls: [] })
    await pollPrVerification(h, round())
    stubGithub({ pulls: [pr(7)] })
    await pollPrVerification(h, round())
    await vi.waitFor(() => expect(h.sent).toHaveLength(1))
    expect(h.sent[0]).toMatchObject({ id: key('pr-verify-missing', 'r1') })
    expect(h.sent[0]!.text).toContain('流水线验证结果不可用：运行 r1 已不在工作台的执行记录中')
    expect(stateOf(h)).toEqual({ prs: { 7: 'abc7000000' }, runs: {} })
  })

  it('posts a still-running comment on the wait timeout, keeps the run, and completes it on a later round', async () => {
    vi.useFakeTimers()
    const p = fakePort({ waitTimeoutSeconds: 1 })
    p.status.mockResolvedValue({ state: 'running' })
    const h = host({ pipeline: p.pipeline })
    stubGithub({ pulls: [] })
    await pollPrVerification(h, round())
    stubGithub({ pulls: [pr(7)] })
    await pollPrVerification(h, round())
    await vi.advanceTimersByTimeAsync(2000)
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0]).toMatchObject({ id: key('pr-verify-wait', 'r1') })
    expect(h.sent[0]!.text).toBe('流水线验证仍在运行：「部署验证」（运行 r1）已等待 1 秒；结束后会补充结果。')
    // The run stays persisted, so a later round re-attaches and the final result arrives as its own comment.
    expect(stateOf(h)?.runs).toEqual({ r1: expect.objectContaining({ runId: 'r1' }) })
    p.status.mockResolvedValue({ state: 'finished', status: 'success' })
    await pollPrVerification(h, round())
    await vi.advanceTimersByTimeAsync(1)
    expect(h.sent).toHaveLength(2)
    expect(h.sent[1]).toMatchObject({ id: key('pr-verify', 'r1') })
    expect(stateOf(h)?.runs).toEqual({})
  })

  it('keeps a run whose status reads always fail, without commenting, for a later round to retry', async () => {
    vi.useFakeTimers()
    const p = fakePort({ waitTimeoutSeconds: 1 })
    p.status.mockRejectedValue(new Error('status down'))
    const h = host({ pipeline: p.pipeline })
    const logs: string[] = []
    stubGithub({ pulls: [] })
    await pollPrVerification(h, round())
    stubGithub({ pulls: [pr(7)] })
    await pollPrVerification(h, round(), text => logs.push(text))
    await vi.advanceTimersByTimeAsync(3000)
    expect(h.sent).toEqual([])
    expect(logs.filter(text => text.includes('pipeline status of run r1 failed'))).toHaveLength(2)
    expect(stateOf(h)?.runs).toEqual({ r1: expect.objectContaining({ runId: 'r1' }) })
  })

  it('stops waiting without commenting when the round is aborted', async () => {
    const h = host({ pipeline: fakePort().pipeline })
    const run = runOf(7, 'sha-1')
    const already = new AbortController()
    already.abort()
    await waitForPrRun(h, run, already.signal)
    expect(h.sent).toEqual([])

    vi.useFakeTimers()
    const p = fakePort()
    p.status.mockResolvedValue({ state: 'running' })
    const h2 = host({ pipeline: p.pipeline })
    const controller = new AbortController()
    const pending = waitForPrRun(h2, run, controller.signal)
    await vi.advanceTimersByTimeAsync(1000)
    controller.abort()
    await vi.advanceTimersByTimeAsync(2000)
    await pending
    expect(h2.sent).toEqual([])
  })

  it('re-attaches a persisted run after a restart and posts the final result exactly once', async () => {
    // The first process submits the run but never sees it finish; its round signal aborts the waiter.
    const store = new Store(join(mkdtempSync(join(tmpdir(), 'pr-verify-')), 'db.sqlite'))
    const first = fakePort()
    first.status.mockResolvedValue({ state: 'running' })
    const h1 = host({ store, pipeline: first.pipeline })
    stubGithub({ pulls: [] })
    await pollPrVerification(h1, round())
    const controller = new AbortController()
    stubGithub({ pulls: [pr(7)] })
    await pollPrVerification(h1, round(controller.signal))
    expect(first.run).toHaveBeenCalledTimes(1)
    controller.abort()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(h1.sent).toEqual([])

    // A restarted process reads the same store and re-attaches the persisted run.
    const second = fakePort()
    const h2 = host({ store, pipeline: second.pipeline })
    stubGithub({ pulls: [pr(7)] })
    await pollPrVerification(h2, round())
    expect(second.run).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(h2.sent).toHaveLength(1))
    expect(h2.sent[0]).toMatchObject({ id: key('pr-verify', 'r1') })
    expect(h2.sent[0]!.text).toContain('流水线验证通过：「部署验证」（运行 r1，head abc7000）')
    expect(stateOf(h2)).toEqual({ prs: { 7: 'abc7000000' }, runs: {} })
  })

  it('runs inside the repository polling round, and only while enabled', async () => {
    const p = fakePort()
    const h = host({ pipeline: p.pipeline })
    const routes: Record<string, unknown> = { issues: [], 'issues/comments': [], pulls: [] }
    const reads = stubGithub(routes)
    await pollRound(h)
    routes.pulls = [pr(7)]
    await pollRound(h)
    expect(reads.filter(path => path.split('?')[0] === 'pulls')).toHaveLength(2)
    expect(p.run).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(h.sent).toHaveLength(1))

    const off = fakePort({ prVerification: false })
    const h2 = host({ pipeline: off.pipeline })
    await pollRound(h2)
    expect(reads.filter(path => path.split('?')[0] === 'pulls')).toHaveLength(2) // no additional pulls read

    const h3 = host() // no pipeline port at all
    await pollRound(h3)
    expect(reads.filter(path => path.split('?')[0] === 'pulls')).toHaveLength(2)
  })
})
