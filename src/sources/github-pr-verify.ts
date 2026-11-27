/** Automatic default-pipeline verification of repository pull requests (GitCode; a non-model Source path).
 *  Each polling round lists the repository's open PRs, compares their head SHAs against a stored baseline, and
 *  submits the configured default pipeline for a new PR or a new push to one. PRs authored by the agent account
 *  are excluded: the worker Session already verifies those before delivery. Result comments go back on the PR. */
import { sourceRepositories, verificationAllowed } from '../verification-repositories.ts'
import { recordPull, recordVerification } from './review-evidence.ts'
import { z } from 'zod'
import { key, type OutboundMessage } from '../core/index.ts'
import { sameName } from '../infra/text.ts'
import type { Tally } from '../infra/commands.ts'
import { KV } from '../kv.ts'
import { githubChannel, githubRepository, SOURCE } from './github-trigger.ts'
import { pause } from './poll.ts'
import type { PipelineRunStatus, SourceContext } from './host.ts'

/** An open PR as `pulls?state=open` lists it; `head` (hence the SHA a push changes) may be absent on some platforms. */
const PrSummarySchema = z.looseObject({
  created_at: z.string().optional(), title: z.string().optional(),
  number: z.number().int().positive(),
  html_url: z.string(),
  user: z.looseObject({ login: z.string() }).nullish(),
  head: z.looseObject({ sha: z.string().nullish(), ref: z.string().nullish() }).nullish(),
})
type PrSummary = z.infer<typeof PrSummarySchema>

/** A submitted pipeline run still awaiting its result comment on the PR. */
export interface PrVerifyRun { runId: string; pipelineName: string; pr: number; url: string; sha: string; at: string }
/** PR verification state: the open-PR head SHA baseline, and runs awaiting their result comment. */
export interface PrVerifyState { paused?: boolean; prs: Record<string, string>; runs: Record<string, PrVerifyRun> }
/** The slice of a polling round this path needs; structurally compatible with the github Source's `Round`. */
export interface PrVerifyRound { started: string; signal?: AbortSignal | undefined; failures: string[]; tally: Tally }

const emptyState = (): PrVerifyState => ({ prs: {}, runs: {} })
/** Waiters already attached in this process, so a restarted run is re-attached exactly once per restart. */
const watching = new WeakMap<SourceContext, Set<string>>()
/** Warns that PR verification is on without a default pipeline at most once per context. */
const warnedNoPipeline = new WeakSet<SourceContext>()
/** A signal that never aborts, so the waiter's `pause` tolerates a missing round signal (direct test calls). */
const neverAborted = new AbortController()

const statusOf = (error: unknown): number | undefined =>
  error && typeof error === 'object' && typeof (error as { status?: unknown }).status === 'number'
    ? (error as { status: number }).status : undefined
const codeOf = (error: unknown): string | undefined =>
  error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code : undefined
/** The worktable refuses a run whose target nodes are reserved by other users (HTTP 403 with code `reserved`). */
const reserved = (error: unknown): boolean => statusOf(error) === 403 && codeOf(error) === 'reserved'
/** The worktable pipeline is reachable neither in-process nor over HTTP. */
const unavailable = (error: unknown): boolean => codeOf(error) === 'pipelineUnavailable'

/** Reports one PR verification outcome as a PR conversation comment (GitCode: `pulls/<n>/comments`). */
function comment(ctx: SourceContext, id: string, pr: number, url: string, text: string): void {
  const message: OutboundMessage = { id, channel: githubChannel(pr, url), text, kind: 'notice' }
  ctx.notify(message)
}

/**
 * One polling step of PR verification. Reads the open-PR list once, baselines it on the first round, and submits
 * the default pipeline for each new PR (by number) or new push (by changed head SHA) — except PRs authored by the
 * agent account, whose worker Session verifies delivery itself. Then re-attaches waiters for runs persisted by an
 * earlier process. While disabled (setting off, platform not GitCode, no default pipeline) the stored state is
 * cleared so re-enabling baselines afresh, mirroring the repository observation switches.
 */
export async function pollPrVerification(ctx: SourceContext, round: PrVerifyRound, log: (text: string) => void = () => {}): Promise<void> {
  const pipeline = ctx.pipeline
  if (!pipeline) return
  const platform = ctx.deployment.github.platform ?? 'github'
  const config = pipeline.config()
  const off = platform !== 'gitcode' || !config.prVerification || !config.defaultPipeline
  const source = ctx.config(SOURCE)
  const repositories = sourceRepositories(source)
  if (!repositories.length && source) repositories.push(ctx.deployment.repository)
  const selected = off ? [] : repositories.filter(repository => verificationAllowed(config.verificationRepositories, repository))
  const legacy = ctx.state.get(KV.github.prVerify)
  if (legacy) ctx.atomic(() => {
    const primary = KV.github.repositoryVerification(ctx.deployment.repository.toLowerCase())
    if (!ctx.state.get(primary)) ctx.state.set(primary, legacy)
    ctx.state.set(KV.github.prVerify, undefined)
  })
  if (source && platform === 'gitcode' && config.prVerification && !config.defaultPipeline && !warnedNoPipeline.has(ctx)) {
    warnedNoPipeline.add(ctx)
    log('PR verification is on but no default pipeline is configured; no runs are submitted')
  }
  for (const stateKey of ctx.state.keys(KV.github.repositoryVerification)) {
    const repository = stateKey.slice(KV.github.repositoryVerification.prefix.length)
    if (verificationAllowed(selected, repository)) continue
    const runs = ctx.state.get(stateKey)?.runs ?? {}
    if (!off && verificationAllowed(repositories, repository) && Object.keys(runs).length) {
      ctx.state.set(stateKey, { paused: true, prs: {}, runs })
      attach(ctx, Object.values(runs), round.signal, log)
    } else ctx.state.set(stateKey, undefined)
  }
  for (const repository of selected) {
    if (round.signal?.aborted) return
    try { await pollRepositoryVerification(ctx, repository, pipeline, config, round, log) }
    catch (error) { round.failures.push(`pr verification ${repository}: ${String(error)}`) }
  }
}

async function pollRepositoryVerification(ctx: SourceContext, repository: string, pipeline: NonNullable<SourceContext['pipeline']>,
  config: ReturnType<typeof pipeline.config>, round: PrVerifyRound, log: (text: string) => void) {
  const stateKey = KV.github.repositoryVerification(repository.toLowerCase())
  const commands = sameName(repository, ctx.commands.repository) ? ctx.commands
    : ctx.commandsFor?.(repository) ?? ctx.commands.forRepository(repository)
  const prs = await commands.withSignal(round.signal).pages(PrSummarySchema, 'pulls?state=open&per_page=100', round.tally)
  const { login } = commands.deployment.github
  const storedValue = ctx.state.get(stateKey)
  // The first round after enabling baselines the open PRs without submitting runs, mirroring the no-backfill streams.
  const first = storedValue === undefined || storedValue.paused
  const stored = storedValue ?? emptyState()
  // The new SHA baseline covers exactly the open, non-agent PRs; closed PRs drop out and a reopened PR triggers again.
  const listed: Record<string, string> = {}
  const fresh: Array<{ pr: PrSummary; sha: string }> = []
  for (const pr of prs) {
    recordPull(ctx, pr.html_url, { head: pr.head?.sha ?? '', state: 'open', ...(pr.title && { title: pr.title }),
      ...(pr.created_at && { openedAt: pr.created_at }) }, round.started)
    // The worker Session verifies the agent's own delivery PRs before reporting; PR verification does not redo them.
    if (pr.user?.login && sameName(pr.user.login, login)) continue
    const sha = pr.head?.sha ?? ''
    listed[String(pr.number)] = sha
    // Stopping mid-list aborts before the baseline advances so unread changes are retried.
    if (round.signal?.aborted) throw new Error('The GitHub Source stopped during PR verification')
    if (stored.prs[String(pr.number)] === undefined || stored.prs[String(pr.number)] !== sha) fresh.push({ pr, sha })
  }
  if (first) {
    ctx.atomic(() => ctx.state.set(stateKey, { prs: listed, runs: stored.runs }))
    attach(ctx, Object.values(stored.runs), round.signal, log)
    return
  }
  const submitted: Record<string, PrVerifyRun> = {}
  for (const { pr, sha } of fresh) {
    const latest = pipeline.config()
    if (!latest.prVerification || !verificationAllowed(latest.verificationRepositories, repository)) return
    const branch = pr.head?.ref
    if (!branch) { log(`PR #${pr.number} lists no head ref; pipeline verification skipped`); continue }
    const body: Record<string, unknown> = { branch }
    if (config.defaultStrategy) body.strategy = config.defaultStrategy
    try {
      const run = await pipeline.run(config.defaultPipeline, body)
      const pending: PrVerifyRun = { runId: run.runId, pipelineName: run.pipelineName, pr: pr.number, url: pr.html_url, sha, at: round.started }
      submitted[pending.runId] = pending
      recordVerification(ctx, { ...pending, state: 'submitted' })
    } catch (error) {
      if (reserved(error) || unavailable(error)) recordVerification(ctx, { url: pr.html_url, sha, at: round.started,
        state: reserved(error) ? 'reserved' : 'unavailable' })
      if (unavailable(error)) {
        log(`pipeline verification of PR #${pr.number} could not run: ${String(error instanceof Error ? error.message : error)}`)
        continue // The SHA advances; the worker-facing prompt section documents the same degraded behavior.
      }
      if (reserved(error)) {
        const text = `流水线验证未能启动：目标节点已被其他用户预留（${String(error instanceof Error ? error.message : error)}）。`
        comment(ctx, key('pr-verify-reserved', repository.toLowerCase(), String(pr.number), sha), pr.number, pr.html_url, text)
        continue // The SHA advances so a held reservation does not retry forever.
      }
      // Other failures fail the round and leave the PR's stored SHA unchanged, so the next round retries it.
      round.failures.push(`pr verification #${pr.number}: ${String(error)}`)
      if (stored.prs[String(pr.number)] !== undefined) listed[String(pr.number)] = stored.prs[String(pr.number)]!
      else delete listed[String(pr.number)]
    }
  }
  const pending = ctx.atomic(() => {
    const runs = { ...ctx.state.get(stateKey)?.runs, ...submitted }
    ctx.state.set(stateKey, { prs: listed, runs })
    return Object.values(runs)
  })
  attach(ctx, pending, round.signal, log)
}

/** Re-attaches (and registers) a waiter for each pending run exactly once per process. */
function attach(ctx: SourceContext, runs: PrVerifyRun[], signal: AbortSignal | undefined, log: (text: string) => void): void {
  const live = watching.get(ctx) ?? new Set<string>()
  watching.set(ctx, live)
  for (const run of runs) {
    if (live.has(run.runId)) continue
    live.add(run.runId)
    // Unhandled rejections terminate the DSH process, so every fire-and-forget waiter reports its own failures.
    void waitForPrRun(ctx, run, signal, log).catch(error => { log(`PR verification of run ${run.runId} failed: ${String(error)}`) })
  }
}

/**
 * Waits for one submitted run and posts its result comment on the PR. Never blocks a polling round. A timeout
 * posts a deterministic still-running comment and leaves the run persisted, so a later round re-attaches and the
 * final result arrives as its own comment. Status read errors are retried within the deadline and, if none ever
 * succeeds, the run stays persisted without a comment for a later round to retry.
 */
export async function waitForPrRun(ctx: SourceContext, run: PrVerifyRun, signal?: AbortSignal, log: (text: string) => void = () => {}): Promise<void> {
  const pipeline = ctx.pipeline
  try {
    if (!pipeline) return
    const cap = Math.min(pipeline.config().waitTimeoutSeconds, 1800) * 1000
    const started = Date.now()
    let wait = 2000
    let seen = false
    while (!signal?.aborted) {
      let status: PipelineRunStatus | undefined
      try { status = await pipeline.status(run.runId); seen = true }
      catch (error) { log(`pipeline status of run ${run.runId} failed: ${String(error)}`) }
      if (status && (status.state === 'finished' || status.state === 'missing')) {
        if (status.state === 'missing') {
          recordVerification(ctx, { ...run, state: 'missing' })
          comment(ctx, key('pr-verify-missing', run.runId), run.pr, run.url, prVerifyMissingText(run))
        } else {
          // The execution record's share content (run link) is an optional enhancement: a missing or failed
          // lookup degrades to the plain result comment rather than failing the comment itself.
          let share: { id: string; url: string } | null = null
          try { share = pipeline.share ? await pipeline.share(run.runId) : null }
          catch (error) { log(`pipeline share of run ${run.runId} failed: ${String(error)}`) }
          recordVerification(ctx, { ...run, state: status.status === 'success' ? 'success' : 'failed', ...(share && { link: share.url }) })
          comment(ctx, key('pr-verify', run.runId), run.pr, run.url, prVerifyCommentText(run, status, share ?? undefined))
        }
        forget(ctx, run)
        return
      }
      if (Date.now() - started >= cap) {
        recordVerification(ctx, { ...run, state: 'timeout' })
        if (seen) comment(ctx, key('pr-verify-wait', run.runId), run.pr, run.url, prVerifyWaitText(run, Math.round(cap / 1000)))
        return
      }
      await pause(wait, signal ?? neverAborted.signal)
      wait = Math.min(wait + 3000, 15000)
    }
  } finally {
    watching.get(ctx)?.delete(run.runId)
  }
}

/** Removes one settled run from the persisted state; the SHA baseline is unaffected. */
function forget(ctx: SourceContext, run: PrVerifyRun): void {
  const runId = run.runId
  const repository = githubRepository(run.url) ?? ctx.deployment.repository
  const stateKey = KV.github.repositoryVerification(repository.toLowerCase())
  ctx.atomic(() => {
    const state = ctx.state.get(stateKey)
    if (!state || !(runId in state.runs)) return
    const runs = { ...state.runs }
    delete runs[runId]
    ctx.state.set(stateKey, { ...state, runs })
  })
}

const short = (sha: string): string => sha.slice(0, 7)
/** Builds the terminal result comment; a finished run without `status: 'success'` counts as failed.
 *  With share content available, the worktable execution record's share text (pipeline name, record id, run
 *  link — the 执行记录 → 分享 lines) is appended verbatim so the PR comment carries the same clickable link. */
export function prVerifyCommentText(run: PrVerifyRun, status: PipelineRunStatus, share?: { id: string; url: string }): string {
  const head = `流水线验证${status.status === 'success' ? '通过' : '失败'}：「${run.pipelineName}」（运行 ${run.runId}，head ${short(run.sha)}）`
  const body = (() => {
    if (status.status !== 'success') {
      const failed = (status.stages ?? []).filter(stage => stage.status === 'failed' || stage.status === 'aborted').map(stage => stage.stage)
      return failed.length ? `${head}。失败阶段：${failed.slice(0, 10).join('、')}。` : `${head}。`
    }
    return `${head}。`
  })()
  if (!share) return body
  return `${body}\n流水线名称：${run.pipelineName}\n流水线运行ID：${share.id}\n运行链接：${share.url}`
}
export function prVerifyWaitText(run: PrVerifyRun, seconds: number): string {
  return `流水线验证仍在运行：「${run.pipelineName}」（运行 ${run.runId}）已等待 ${seconds} 秒；结束后会补充结果。`
}
export function prVerifyMissingText(run: PrVerifyRun): string {
  return `流水线验证结果不可用：运行 ${run.runId} 已不在工作台的执行记录中。`
}
