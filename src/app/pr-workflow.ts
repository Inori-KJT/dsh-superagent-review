import { verificationAllowed } from '../verification-repositories.ts'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { Engine, Ticket } from '../core/index.ts'
import { KV } from '../kv.ts'
import type { ReviewWorkflow } from '../review-workflow.ts'
import { listedBot, type RoleModel } from '../policy.ts'
import { githubChannel, githubRepository, isHumanLogin } from '../sources/github-trigger.ts'
import { agentPull, pullContext, readPull, recordObservedPull, ticketBranch, type Pull } from '../sources/github-pull.ts'
import { pullChecks } from '../sources/github-read.ts'
import type { SourceContext } from '../sources/host.ts'
import { recordVerification, pullUrl } from '../sources/review-evidence.ts'
import { ManualReviewRequired, objectId, type ReviewDecision } from './pr-reviewer.ts'
import { reportRelay } from './notices.ts'
import type { Store } from './store.ts'

type Host = {
  store: Store
  source(): SourceContext
  engine: Pick<Engine, 'report' | 'note'>
  signal: AbortSignal
  authorModel?(ticket: Ticket): string | undefined
  review(
    job: Pick<ReviewWorkflow, 'base' | 'head' | 'summary' | 'rounds' | 'model'>,
    ticket: Ticket,
    source: SourceContext,
    signal: AbortSignal
  ): Promise<ReviewDecision>
  relay(id: string, text: string): void
  paused(): boolean
  warn(error: unknown): void
}
const interval = 60_000
const Comment = z.looseObject({
  body: z.string().nullish(),
  user: z.looseObject({ login: z.string(), type: z.string().optional() }).nullable(),
  path: z.string().nullish(),
  in_reply_to_id: z.number().nullish(),
})
const version = (pull: Pull) => ({ head: pull.head.sha, base: pull.base?.sha ?? '' })
const sameVersion = (job: ReviewWorkflow, pull: Pull) => job.head === pull.head.sha && job.base === (pull.base?.sha ?? '')
const open = (pull: Pull) => pull.state === 'open' && !pull.merged && !pull.merged_at
export const signoff = (job: ReviewWorkflow) => `/review-approve ${job.head} ${job.challenge}`

function selectReviewer(author: string | undefined, primary?: RoleModel, alternate?: RoleModel): RoleModel {
  if (!primary) throw new Error('Select a reviewer model in execution settings.')
  if (!author || author !== primary.model) return primary
  if (!alternate || alternate.model === author)
    throw new Error(
      'The author uses the primary reviewer model. Configure a different alternate reviewer in execution settings.'
    )
  return alternate
}

/** Durable PR queue. One pass handles one ticket, and commits its findings, worker input and PR notice together. */
export class PrWorkflow {
  private active?: Promise<void>
  private scanAfter = 0
  constructor(private host: Host) {}
  get(id: string) {
    return this.host.store.get(KV.workflow(id))
  }
  enabled(ticket: Ticket) {
    return !!this.get(ticket.id) || !!this.host.store.settings().executor.reviewer
  }
  async preflight(ticket: Ticket, base: string, evidence: string, signal: AbortSignal) {
    const source = this.host.source(),
      config = this.host.store.settings().executor
    const author = this.host.authorModel?.(ticket)
    const model = selectReviewer(author, config.reviewer, config.alternateReviewer)
    if (!ticket.execution || !objectId.test(base)) throw new Error('Select a reviewer and provide the base commit SHA.')
    const limited = AbortSignal.any([signal, this.host.signal, AbortSignal.timeout(180000)])
    const head = (
      await source.commands
        .withSignal(limited)
        .run('git', ['rev-parse', '--verify', 'HEAD^{commit}'], ticket.execution.directory)
    ).trim()
    const result = await this.host.review({ base, head, model, summary: evidence, rounds: [] }, ticket, source, limited)
    return { base, head, model, ...result }
  }
  /** Called in the same transaction as the worker's waiting report and PR binding. */
  submit(ticket: Ticket, pull: Pull, summary: string) {
    const url = pullUrl(pull.html_url),
      prior = this.get(ticket.id)
    if (!open(pull) || !url) throw new Error('Review requires an open PR in the configured repository')
    if (prior && prior.url !== url && prior.phase !== 'closed')
      throw new Error('This ticket already has a review in progress for another PR')
    const config = this.host.store.settings().executor
    const authorModel = this.host.authorModel?.(ticket) || prior?.authorModel
    const model = selectReviewer(authorModel, config.reviewer ?? prior?.model, config.alternateReviewer)
    if (
      prior?.url === url &&
      sameVersion(prior, pull) &&
      JSON.stringify(prior.model) === JSON.stringify(model) &&
      prior.phase !== 'closed'
    )
      return prior
    const pipeline = this.host.store.settings().pipeline
    const job: ReviewWorkflow = {
      ticketId: ticket.id,
      pr: pull.number,
      url,
      ...version(pull),
      summary,
      model,
      phase: 'queued',
      rounds: prior?.url === url ? prior.rounds : [],
      repairs: prior?.url === url ? prior.repairs : 0,
      challenge: randomUUID(),
      ...(pipeline.verification && pipeline.defaultPipeline && verificationAllowed(pipeline.verificationRepositories, githubRepository(url))
        ? {
            pipeline: {
              id: pipeline.defaultPipeline,
              environments: [],
              strategy: pipeline.defaultStrategy,
              state: 'new',
            },
          }
        : {}),
      authorModel,
      required: 1,
      approvals: [],
      reason: 'Waiting for an independent PR review.',
      nextAt: 0,
      failures: 0,
    }
    this.host.store.set(KV.workflow(ticket.id), job)
    this.scanAfter = 0
    return job
  }
  kick() {
    if (this.active || this.host.paused() || this.host.signal.aborted || Date.now() < this.scanAfter) return
    this.scanAfter = Date.now() + 2000
    this.active = this.runOne()
      .catch((error) => this.host.warn(error))
      .finally(() => {
        this.active = undefined
      })
  }
  async idle() {
    await this.active
  }
  private current(job: ReviewWorkflow) {
    const ticket = this.host.store.tickets.get(job.ticketId)
    return (
      !!ticket &&
      !ticket.ended &&
      !this.host.signal.aborted &&
      !this.host.paused() &&
      this.get(job.ticketId)?.challenge === job.challenge
    )
  }
  private save(job: ReviewWorkflow) {
    this.host.store.set(KV.workflow(job.ticketId), job)
  }
  private notify(job: ReviewWorkflow, stage: string, content: string) {
    this.host.source().notify({
      id: `review:${job.ticketId}:${job.challenge}:${stage}`,
      channel: githubChannel(job.pr, job.url),
      kind: 'notice',
      text: content,
    })
  }
  private waiting(job: ReviewWorkflow, text: string) {
    this.host.engine.report(job.ticketId, { state: 'waiting', summary: text })
  }
  private async runOne() {
    const store = this.host.store
    const entry = store.db
      .prepare(
        "SELECT value FROM kv WHERE key GLOB ? AND value ->> '$.phase' != 'closed' AND (value ->> '$.nextAt') <= ? ORDER BY value ->> '$.nextAt', key LIMIT 1"
      )
      .get(KV.workflow.prefix + '*', Date.now())
    if (!entry) return
    const job: ReviewWorkflow = JSON.parse(String(entry.value))
    const ticket = store.tickets.get(job.ticketId)
    if (!ticket || ticket.ended) {
      this.save({ ...job, phase: 'closed' })
      return
    }
    const timeout = AbortSignal.any([this.host.signal, AbortSignal.timeout(180000)])
    try {
      await this.step(job, ticket, timeout)
    } catch (error) {
      if (!this.current(job)) return
      const failures = job.failures + 1
      const reason = error instanceof Error ? error.message.slice(0, 1000) : 'Review failed'
      // Recoverable provider, git object, and platform failures retry without recording a passing review.
      const current = this.get(job.ticketId)!
      if (current.phase === 'ready') this.waiting(job, 'Current delivery checks could not be confirmed.')
      this.save({
        ...current,
        phase: current.phase === 'ready' ? 'approval' : current.phase,
        failures,
        lastError: reason,
        nextAt: Date.now() + Math.min(300000, 5000 * 2 ** Math.min(failures, 6)),
      })
    }
  }
  private async read(job: ReviewWorkflow, signal: AbortSignal) {
    const source = pullContext(this.host.source(), job.url)
    if (!source.config('github')) throw new Error('The repository source is disabled.')
    const pull = await readPull(source, job.pr, signal)
    if (pullUrl(pull.html_url) !== job.url) throw new Error('PR repository changed. Check the configured source.')
    if (!signal.aborted) recordObservedPull(source, pull)
    return pull
  }
  private renew(job: ReviewWorkflow, pull: Pull, ticket: Ticket) {
    this.host.store.atomic(() => {
      if (!open(pull)) {
        this.save({ ...job, phase: 'closed', reason: 'PR closed.' })
        return
      }
      this.submit(ticket, pull, job.summary)
      this.waiting(job, 'PR changed. Reviewing the new base and head.')
    })
  }
  private async approvals(job: ReviewWorkflow, source: SourceContext, signal: AbortSignal) {
    const settings = this.host.store.settings()
    const allowed = new Set((settings.executor.reviewApprovers ?? []).map((v) => v.toLowerCase()))
    const path = source.deployment.github.platform === 'gitcode' ? 'pulls' : 'issues'
    const comments = await source.commands.withSignal(signal).pages(Comment, `${path}/${job.pr}/comments?per_page=100`)
    const attestations = new Map<string, string>()
    const prefix = signoff(job) + ' '
    for (const comment of comments) {
      if (comment.path || comment.in_reply_to_id) continue
      const user = comment.user,
        login = user?.login.toLowerCase()
      if (
        !user ||
        !login ||
        !isHumanLogin(user) ||
        !allowed.has(login) ||
        login === source.deployment.github.login.toLowerCase() ||
        listedBot(settings, { source: 'github', id: login })
      )
        continue
      const text = comment.body?.trim()
      if (text?.startsWith(prefix) && text.slice(prefix.length).trim())
        attestations.set(login, text.slice(prefix.length).trim().slice(0, 1600))
    }
    return [...attestations].map(([login, evidence]) => ({ login, evidence }))
  }
  /** Record submission intent before the external call. An ambiguous submission needs explicit operator reconciliation. */
  private async pipeline(
    job: ReviewWorkflow,
    source: SourceContext,
    pull: Pull,
    ticket: Ticket,
    signal: AbortSignal
  ): Promise<boolean> {
    const check = job.pipeline
    if (!check || check.state === 'passed') return true
    if (check.state === 'new' && !verificationAllowed(this.host.store.settings().pipeline.verificationRepositories, githubRepository(job.url))) {
      this.save({ ...job, pipeline: undefined })
      return false
    }
    const port = source.pipeline
    if (!port) throw new Error('The configured worktable pipeline is unavailable.')
    if (check.state === 'new') {
      const intent = { ...check, state: 'submitting' as const }
      this.save({ ...job, pipeline: intent })
      const run = await port.run(check.id, {
        branch: job.head,
        ...(check.strategy ? { strategy: check.strategy } : {}),
      })
      if (!this.current(job)) return false
      const at = new Date().toISOString()
      recordVerification(source, { url: job.url, sha: job.head, at, runId: run.runId, state: 'submitted' })
      this.save({
        ...job,
        pipeline: { ...check, state: 'running', runId: run.runId },
        lastError: undefined,
        nextAt: Date.now() + 2000,
      })
      return false
    }
    if (check.state === 'submitting')
      throw new Error('Pipeline submission outcome unknown. Reconcile the worktable run in the panel before retrying.')
    if (!check.runId) throw new Error('Missing worktable run ID.')
    const status = await port.status(check.runId)
    signal.throwIfAborted()
    if (!this.current(job)) return false
    if (status.state === 'queued' || status.state === 'running') {
      this.save({ ...job, lastError: undefined, nextAt: Date.now() + 10000 })
      return false
    }
    const passed = status.state === 'finished' && status.status === 'success'
    recordVerification(source, {
      url: job.url,
      sha: job.head,
      at: new Date().toISOString(),
      runId: check.runId,
      state: passed ? 'success' : status.state === 'missing' ? 'missing' : 'failed',
    })
    const canRepair =
      !passed &&
      job.phase === 'approval' &&
      job.repairs < 3 &&
      agentPull(pull, source.deployment) &&
      ticketBranch(ticket, pull.head.ref)
    const next: ReviewWorkflow = {
      ...job,
      pipeline: { ...check, state: passed ? 'passed' : 'failed' },
      challenge: randomUUID(),
      approvals: [],
      repairs: job.repairs + Number(canRepair),
      phase: canRepair ? 'fix' : job.phase,
      lastError: passed ? undefined : 'Pipeline did not pass.',
      approvalAt: passed ? new Date().toISOString() : undefined,
      nextAt: Date.now() + interval,
    }
    const failedStages = (status.stages ?? [])
      .filter((s) => s.status === 'failed' || s.status === 'aborted')
      .map((s) => s.stage)
    next.reason = passed
      ? `Pipeline ${check.runId} passed for requested head ${job.head}. Verify the tested checkout and provide evidence. ${next.required} sign-off(s): ${signoff(next)} <test evidence and rationale>`
      : `Pipeline ${check.runId} did not pass (${status.status ?? status.state}). ${failedStages.join(', ')}. Inspect the run, fix the failure and submit a new candidate, or have a maintainer retry a transient failure.`
    this.host.store.atomic(() => {
      this.save(next)
      this.notify(next, passed ? 'passed' : 'failed', next.reason)
      if (canRepair) this.host.engine.note(ticket.id, next.reason)
    })
    return false
  }
  retryPipeline(ticketId: string, challenge: string) {
    const job = this.get(ticketId)
    if (
      !job ||
      job.challenge !== challenge ||
      !job.pipeline ||
      !['failed', 'submitting'].includes(job.pipeline.state) ||
      this.active
    )
      throw new Error('Refresh review state before retrying this pipeline.')
    this.save({
      ...job,
      phase: job.phase === 'fix' ? 'approval' : job.phase,
      pipeline: { ...job.pipeline, state: 'new', runId: undefined },
      lastError: undefined,
      nextAt: 0,
    })
    this.scanAfter = 0
  }
  private async ci(job: ReviewWorkflow, source: SourceContext, signal: AbortSignal) {
    if (source.deployment.github.platform === 'gitcode') return false
    const tally = { skipped: 0 },
      checks = await pullChecks(source.commands.withSignal(signal), job.head, tally)
    if (
      tally.skipped ||
      checks.checks.some(
        (c) => c.status !== 'completed' || !['success', 'neutral', 'skipped'].includes(c.conclusion ?? '')
      ) ||
      checks.statuses.some((c) => c.state !== 'success')
    )
      throw new Error('GitHub CI has pending, unreadable or unsuccessful checks.')
    const verified =
      checks.checks.some((c) => c.conclusion === 'success') || checks.statuses.some((c) => c.state === 'success')
    if (job.required === 0 && !verified)
      throw new Error('The automated documentation gate requires successful CI for this exact head.')
    return verified
  }
  private async step(job: ReviewWorkflow, ticket: Ticket, signal: AbortSignal) {
    const pull = await this.read(job, signal)
    if (!this.current(job)) return
    if (!open(pull) || !sameVersion(job, pull)) {
      this.renew(job, pull, ticket)
      return
    }
    if (pull.draft) {
      if (job.phase === 'ready') this.waiting(job, 'PR returned to draft.')
      this.save({
        ...job,
        phase: job.phase === 'ready' ? 'approval' : job.phase,
        lastError: 'Waiting for the draft PR to be marked ready.',
        nextAt: Date.now() + interval,
      })
      return
    }
    const source = pullContext(this.host.source(), job.url)
    if (job.phase === 'queued') {
      if (!objectId.test(job.head) || !objectId.test(job.base))
        throw new Error('Waiting for immutable base and head SHAs from the platform.')
      let decision: ReviewDecision
      let manual = ''
      try {
        decision = await this.host.review(job, ticket, source, signal)
      } catch (error) {
        if (!(error instanceof ManualReviewRequired)) throw error
        manual = error.message
        decision = { risk: 'high', findings: [], checks: [] }
      }
      const latest = await this.read(job, signal)
      if (!this.current(job)) return
      if (!open(latest) || !sameVersion(job, latest)) {
        this.renew(job, latest, ticket)
        return
      }
      const round = { head: job.head, base: job.base, model: job.model, at: new Date().toISOString(), ...decision }
      const findings = decision.findings.map((f) => `${f.file}:${f.line} — ${f.problem} (${f.consequence})`).join('\n')
      const canRepair =
        !manual && !!findings && job.repairs < 3 && agentPull(pull, source.deployment) && ticketBranch(ticket, pull.head.ref)
      const phase = canRepair ? 'fix' : findings || manual ? 'manual' : 'approval'
      const ownBranch = agentPull(pull, source.deployment) && ticketBranch(ticket, pull.head.ref)
      let required = phase === 'manual' || decision.risk === 'high' || !ownBranch ? 2 : 1
      if (
        phase === 'approval' &&
        decision.risk === 'low' &&
        ownBranch &&
        !job.pipeline &&
        source.deployment.github.platform !== 'gitcode'
      ) {
        // Without positive native CI evidence this lane keeps the regular human evidence requirement.
        try {
          if (await this.ci(job, source, signal)) required = 0
        } catch {
          signal.throwIfAborted()
        }
        if (!this.current(job)) return
      }
      const reason = [
        `Independent PR review · ${job.model.provider}/${job.model.model} · base ${job.base} · head ${job.head}`,
        ...decision.checks,
        manual,
        findings,
        canRepair
          ? 'Worker: fix the confirmed findings in this PR, run the relevant tests and report the new PR head.'
          : job.pipeline
            ? 'Waiting for the configured worktable pipeline before requesting signed test evidence.'
            : required === 0
              ? 'Documentation-only change. Successful GitHub CI on this commit is required at delivery.'
              : `Requires ${required} trusted human sign-off(s). Inspect this commit and tests${phase === 'manual' ? ', and explain the disposition of every open issue' : ''}. Comment: ${signoff(job)} <test evidence and rationale>`,
      ]
        .filter(Boolean)
        .join('\n')
      this.host.store.atomic(() => {
        this.save({
          ...job,
          phase,
          required,
          reason,
          repairs: job.repairs + Number(canRepair),
          rounds: [...job.rounds, round],
          approvalAt: canRepair || required === 0 || job.pipeline ? undefined : round.at,
          lastError: undefined,
          failures: 0,
          nextAt: Date.now() + interval,
        })
        this.notify(job, phase, reason)
        if (canRepair) this.host.engine.note(ticket.id, reason)
      })
      return
    }
    if (job.phase === 'fix') {
      this.save({ ...job, nextAt: Date.now() + interval })
      return
    }
    if (job.pipeline?.state === 'failed') {
      this.save({ ...job, nextAt: Date.now() + interval })
      return
    }
    if (!(await this.pipeline(job, source, pull, ticket, signal))) return
    const approvals = job.required ? await this.approvals(job, source, signal) : []
    if (approvals.length >= job.required) await this.ci(job, source, signal)
    const latest = await this.read(job, signal)
    if (!this.current(job)) return
    if (!sameVersion(job, latest) || !open(latest)) {
      this.renew(job, latest, ticket)
      return
    }
    const passed = approvals.length >= job.required
    this.host.store.atomic(() => {
      if (passed && job.phase !== 'ready') {
        const ticketNow = this.host.store.tickets.get(ticket.id)
        if (ticketNow?.attention || ['failed', 'blocked'].includes(ticketNow?.assignments.at(-1)?.report?.state ?? '')) {
          this.save({ ...job, approvals, nextAt: Date.now() + interval, lastError: 'Worker has an unresolved blocker.' })
          return
        }
        const summary = [
          job.summary,
          `Independent review complete at ${job.head} (base ${job.base}).`,
          ...approvals.map((a) => `${a.login}: ${a.evidence}`),
        ].join('\n')
        const report = { state: 'ready' as const, summary }
        const updated = this.host.engine.report(ticket.id, report)
        const relay = reportRelay(updated, report)
        if (relay) this.host.relay(relay.id, relay.text)
      } else if (!passed && job.phase === 'ready') this.waiting(job, 'Approval no longer covers this PR.')
      this.save({
        ...job,
        phase: passed ? 'ready' : job.phase === 'ready' ? 'approval' : job.phase,
        approvals,
        lastError: undefined,
        readyAt: passed ? (job.readyAt ?? new Date().toISOString()) : undefined,
        failures: 0,
        nextAt: Date.now() + interval,
      })
    })
  }
  async canSend(ticketId: string, stamp: string) {
    const matches = () => {
      const job = this.get(ticketId)
      return job?.challenge === stamp && job.phase !== 'closed'
    }
    if (!matches()) return false
    return (await this.assertDelivery(ticketId, this.host.signal)) === stamp && matches()
  }
  /** Re-read commit identity, CI and human evidence at the actual result delivery boundary. */
  async assertDelivery(ticketId: string | undefined, signal: AbortSignal) {
    if (!ticketId) {
      if (
        this.host.store.settings().executor.reviewer ||
        this.host.store.db.prepare('SELECT 1 FROM kv WHERE key GLOB ? LIMIT 1').get(KV.workflow.prefix + '*')
      )
        throw new Error('A reviewed result must name its ticket_id.')
      return
    }
    const job = this.get(ticketId)
    if (!job) {
      const ticket = this.host.store.tickets.get(ticketId)
      if (
        ticket &&
        !ticket.ended &&
        this.enabled(ticket) &&
        ticket.follows?.some(
          (f) => f.thread.startsWith('github:') && !f.closed && this.host.source().threads.get(f.thread)?.meta.isPr
        )
      )
        throw new Error('Independent review for the bound PR has not started.')
      return
    }
    if (job.phase !== 'ready') throw new Error('Independent review and human sign-off are incomplete.')
    const source = pullContext(this.host.source(), job.url),
      approvals = job.required ? await this.approvals(job, source, signal) : []
    if (job.pipeline && job.pipeline.state !== 'passed') throw new Error('Required worktable verification is incomplete.')
    await this.ci(job, source, signal)
    const pull = await this.read(job, signal)
    if (
      !open(pull) ||
      pull.draft ||
      !sameVersion(job, pull) ||
      approvals.length < job.required ||
      this.get(ticketId)?.challenge !== job.challenge
    )
      throw new Error('PR or sign-off changed. Wait for a current review.')
    return job.challenge
  }
}
