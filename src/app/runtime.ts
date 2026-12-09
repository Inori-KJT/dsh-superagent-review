/** Application composition root and lifecycle manager for dsh-superagent. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-subprocess'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { lockSync } from 'proper-lockfile'
import { Engine, key, reasonText, type EngineForSettings, type ReceiveResult, type Ticket, type Trigger } from '../core/index.ts'
import { allowedSender, settingsPolicy } from '../policy.ts'
import { SourceRegistry } from '../sources/registry.ts'
import { Commands } from '../infra/commands.ts'
import type { Deployment, Machine } from '../deployment.ts'
import { environmentOf, ticketEnvironment, type Variable } from './execution-environment.ts'
import type { SetupProblem } from '../setup.ts'
import { DshExecutor, sourceTrigger, triggerMessage, workerSessionId, WorkerSlots } from '../executor/dsh.ts'
import { CliExecutor } from '../executor/cli.ts'
import { ManagedExecutor } from '../executor/managed.ts'
import { ticketCard } from './cards.ts'
import { MasterAssessor } from './assessment.ts'
import { KV } from '../kv.ts'
import { Store } from './store.ts'
import { evalsHealth } from './views/overview.ts'
import { TextCache } from './cache.ts'
import { Effects } from './effects.ts'
import { Prompts } from './prompts.ts'
import { registerHttp, type HttpHost } from './http.ts'
import type { LinkTarget } from './views/records.ts'
import { candidateCard, repliedTo, sourceLink, type LinkHost } from './links.ts'
import { eventNotice, followupNotice } from './notices.ts'
import { pullEndNotices } from '../sources/github-pull.ts'
import { HealthBoard } from '../infra/health.ts'
import { Outbox } from './outbox.ts'
import { Passes } from './passes.ts'
import { Setup } from './setup.ts'
import { feishuSettings } from '../sources/feishu.ts'
import { health, type Health, type SourceContext, type SourceHost } from '../sources/host.ts'
import { Sessions } from './sessions.ts'
import { Settings } from './settings.ts'
import { sourceContextOf, type SourceContextDeps } from './source-context.ts'
import type { ResourceHost } from './resources.ts'
import { mainTools, type MainToolsHost } from './tools/main.ts'
import { executorTools, type ExecutorToolsHost } from './tools/executor.ts'
import { PrWorkflow } from './pr-workflow.ts'
import { reviewCandidate, modelCall } from './pr-reviewer.ts'
import { pullOf } from '../sources/github-pull.ts'
import { githubAddress, githubRepository } from '../sources/github-trigger.ts'
import { canonicalBlock } from '../review/findings.ts'
import { anchorComment, findingComment } from '../review/posting.ts'
import { listPosted, postAnchor, postInline, type PostedComments } from './review-posting.ts'
import { syncAll } from './reactions-sync.ts'
import { parseReviewPayload, readReviewFindings, saveReviewComments, saveReviewFindings } from './views/review-findings.ts'
import { reviewUsageOf } from './review-usage.ts'
import { PipelineClient } from './tools/pipeline.ts'
import { ImagesClient } from './tools/images.ts'
import { PluginUpdater, updateLocations } from './updates.ts'

/** Dedicated workspace used by the main Session, kept below Superagent's state directory. */
export const mainSessionDirectory = (stateDir: string): string => join(stateDir, 'superagent')

// Source plugins interact with dsh-superagent exclusively through the `SourceHost` service interface.
declare module '@deepseek-ai/cordis' { interface Context { orchestrator: SourceHost } }
const now = (): string => new Date().toISOString()

/**
 * Reads the comment list until the anchor and every finding marker appear, or the retries run out.
 * The platform may not list a comment it just accepted, and may drop one later, so a single read is not enough.
 */
async function confirmPosted(source: SourceContext, pr: number, head: string,
  fingerprints: readonly string[], wantAnchor: boolean): Promise<PostedComments> {
  let last = await listPosted(source, pr, head)
  for (let attempt = 0; attempt < 4; attempt++) {
    const ready = fingerprints.every(fingerprint => last.findings.has(fingerprint)) && (!wantAnchor || last.anchor !== undefined)
    if (ready) return last
    await new Promise(resolve => setTimeout(resolve, 2000))
    last = await listPosted(source, pr, head)
  }
  return last
}

/**
 * Composition root of dsh-superagent that connects `Store`, `Setup`, `Engine`, `SourceRegistry`, `Effects`, `Outbox`, `Passes`, `Sessions`, `Settings`, `Prompts`, `DshExecutor`, and `MasterAssessor`.
 * Exposes the `SourceHost` service on the Cordis context for source plugins and coordinates startup, setup checks, HTTP route registration, and graceful shutdown.
 * Locks the state directory before opening SQLite so concurrent processes cannot corrupt or double-migrate state.
 */
export class Runtime extends Service implements SourceHost {
  readonly store: Store
  readonly setup: Setup
  readonly prompts: Prompts
  readonly effects: Effects
  readonly sources: SourceRegistry
  readonly commands: Commands
  readonly sessions: Sessions
  readonly settings: Settings
  readonly executor: ManagedExecutor
  readonly assessor: MasterAssessor
  readonly outbox: Outbox
  readonly engine: Engine
  readonly passes: Passes
  readonly reviews: PrWorkflow
  readonly updates: PluginUpdater
  readonly ready: Promise<void>
  private readonly board = new HealthBoard()
  private readonly runtimeHealth = this.board.claim('runtime', { state: 'starting', detail: '' })
  readonly masterId: string
  private readonly sourceLinks = new TextCache(200_000)
  private readonly stopped = new AbortController()
  private readonly disposers: (() => void)[] = []
  private releaseLock?: () => Promise<void>
  private closingFlag = false
  private stopping?: Promise<void>
  private readonly sourceDeps: SourceContextDeps
  private readonly toolHost: MainToolsHost & ExecutorToolsHost
  /** Non-zero while a main-Session tool is executing an Engine command, suppressing self-triggered domain event notices. */
  private quiet = 0
  /** 表态同步的定时器：评论区是唯一反馈入口，所以采集不能依赖面板被打开。 */
  private reactionTimer?: ReturnType<typeof setInterval>
  constructor(ctx: Context, readonly machine: Machine, restart: () => void) {
    super(ctx, 'orchestrator')
    const runtime = this
    // Lock the state directory before opening the database so another process cannot migrate or write concurrently.
    mkdirSync(machine.stateDir, { recursive: true, mode: 0o700 })
    const compromised = (error: Error) => { this.runtimeHealth.set({ state: 'error', detail: error.message }); this.stopped.abort() }
    const release = lockSync(machine.stateDir, { stale: 30_000, onCompromised: compromised })
    this.releaseLock = async () => { release() }
    let opened: Store | undefined
    try {
      const report = (error: unknown) => { ctx.logger.warn('dsh-superagent: %s', String(error)) }
      const store = opened = this.store = new Store(join(machine.stateDir, 'orchestrator.sqlite'), report)
      const setup = this.setup = new Setup({ context: ctx, machine, lifetime: this.lifetime, restart })
      const deployed = () => setup.configured()
        ? environmentOf({ deployment: setup.deployment, sources: this.sources, settings: store.settings() }) : undefined
      const feishu = () => setup.configured() && !!setup.deployment.feishu
      const prompts = this.prompts = new Prompts(store, () => machine.promptMaxChars.get(), deployed, feishu)
      const masterId = this.masterId = store.get(KV.runtime.masterId) ?? `orchestrator-${key(machine.stateDir)}`
      store.set(KV.runtime.masterId, masterId)
      this.updates = new PluginUpdater({ ...updateLocations(machine.stateDir), pluginManager: () => {
        try { return ctx.get('pluginManager') } catch { return undefined }
      } })
      const commands = this.commands = new Commands(() => setup.deployment, setup.commandEnvironment, this.lifetime)
      const board = this.board
      const effects = this.effects = new Effects(store, board)
      const sources = this.sources = new SourceRegistry(() => store.settings(), board, kind => {
        // Sync source member lists once startup completes when a source plugin loads dynamically.
        if (kind.policy?.sync) void this.ready?.then(() => this.settings.syncable().includes(kind.kind) ? this.settings.sync(kind.kind) : undefined)
          .catch(() => { /* sync() records its failure in health. */ })
        return () => {}
      })
      const links: LinkHost = { store, links: this.sourceLinks, commands, sources, lifetime: this.lifetime }
      const link = (trigger: Trigger, signal?: AbortSignal) => sourceLink(links, trigger, signal)
      const environment = (ticket: Ticket) => this.ticketEnvironment(ticket)
      const resources: ResourceHost = { store, pages: new TextCache(4_000_000), prompts, commands, masterId, context: ctx,
        promptVersion: id => id.startsWith('external:') ? prompts.current() : this.sessions.promptVersion(id),
        mayRead: (id, revision) => id.startsWith('external:') ? revision === prompts.current().revision : this.sessions.mayRead(id, revision),
        feishuPageSize: () => feishuSettings(sources).readPageSize, sourceLink: link }
      const sessions = this.sessions = new Sessions({ context: ctx, store, prompts, effects, health: board.claim('models'), masterId,
        lifetime: this.lifetime,
        closing: () => this.closing(), environment,
        tools: (agent, ticket) => ticket ? executorTools(this.toolHost, ticket) : mainTools(this.toolHost, agent) })
      const policyChanged: EngineForSettings['policyChanged'] = (from, to, effects) => { this.engine.policyChanged(from, to, effects) }
      this.settings = new Settings({ store, sources, engine: { policyChanged }, health: board, context: ctx, lifetime: this.lifetime, sessions,
        sourceHost: this, setup, requestPass: () => { this.passes.request() } })
      const slots = new WorkerSlots(() => store.tickets.open().filter(ticket => this.executor.running(ticket)).map(ticket => ticket.id),
        () => store.settings().executor.maxWorkers)
      const dsh = new DshExecutor({ context: ctx, get engine() { return runtime.engine }, store, effects, health: board.claim('worker'), machine,
        lifetime: this.lifetime, sessions, closing: () => this.closing(), paused: () => this.paused(), environment, sourceLink: link,
        repliedTo: trigger => repliedTo({ store, sources }, trigger), slots })
      const cli = new CliExecutor({ context: ctx, get engine() { return runtime.engine }, store, effects, machine,
        lifetime: this.lifetime, sessions, closing: () => this.closing(), paused: () => this.paused(), environment, sourceLink: link,
        repliedTo: trigger => repliedTo({ store, sources }, trigger), slots, prompts,
        tools: ticket => executorTools(this.toolHost, ticket) })
      this.executor = new ManagedExecutor(dsh, cli)
      this.assessor = new MasterAssessor({ get engine() { return runtime.engine }, commands, get deployment() { return setup.deployment }, effects,
        settings: () => store.settings(), paused: () => this.paused(), threadContext: trigger => sources.threadContext(trigger),
        deliver: (id, text) => sessions.prompt(masterId, id, text, 'steer'), candidateCard: candidate => candidateCard(links, candidate) })
      const outbox = this.outbox = new Outbox({ store, effects, sources, commands, canSendReview:(id,stamp)=>this.reviews.canSend(id,stamp), paused: () => this.paused() })
      const { assessor, executor } = this
      const policy = () => settingsPolicy(store.settings(), sources)
      const engine = this.engine = new Engine({ repo: store, scope: sources, policy, assessor, executor,
        outbox, prepareTicket: (ticket, outcome) => executor.prepare(ticket, outcome), emit: event => {
          // Notify the main Session only about domain events it did not initiate itself.
          const notice = this.quiet ? undefined : eventNotice(event, id => store.tickets.get(id))
          if (notice) sessions.notify(...notice)
          // A person's message that reached an open ticket is the ticket's; the main Session hears of it in the same transaction,
          // and of one for an ended ticket once it resumes, unless it routed the message there itself.
          const followed = !this.quiet && (event.type === 'trigger.received' || event.type === 'ticket.resumed' || event.type === 'trigger.followup')
          const followup = followed ? followupNotice(store, sources, event.data.triggerId) : undefined
          if (followup) sessions.relay(followup.id, followup.text)
          // Notify the ticket's conversations whenever it ends via a pull request.
          const ended = event.type === 'ticket.ended' ? store.tickets.get(event.data.ticketId) : undefined
          if (ended && setup.configured()) {
            const request = store.triggers.get(ended.origin.triggerId)?.text ?? ''
            for (const message of pullEndNotices(ended, request, setup.deployment.repository, setup.deployment.github.platform)) outbox.send(message)
          }
        } })
      // Update the `evals` health entry on every pass if an evaluation failed as unavailable within the last hour.
      const evals = board.claim('evals', { state: 'ready', detail: 'No unavailable Eval in the last hour' })
      const evaluateDue = () => { engine.evaluateDue(); this.reviews.kick(); evals.set(evalsHealth(store)) }
      const passes = this.passes = new Passes({ engine: { receive: trigger => engine.receive(trigger), evaluateDue }, effects,
        health: this.runtimeHealth, lifetime: this.lifetime, configured: () => setup.configured(), closing: () => this.closing() })
      const pipeline = new PipelineClient(ctx, () => store.settings())
      this.sourceDeps = { store, engine, outbox, commands, sources, get ready() { return runtime.ready },
        get deployment() { return setup.deployment }, configured: () => setup.configured(),
        get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem }, receive: trigger => passes.receive(trigger),
        // One pipeline client serves worker tools, management routes, and the Source's automatic PR verification alike.
        pipeline: { config: () => store.settings().pipeline, run: (id, body) => pipeline.run(id, body), status: id => pipeline.status(id), share: id => pipeline.share(id) } }
      this.reviews = new PrWorkflow({store,engine,signal:this.lifetime,paused:()=>this.paused(), source:()=>runtime.context({kind:'github',health:['github']}),
        warn:error=>ctx.logger.warn('PR review queue: %s',error),relay:(id,text)=>sessions.relay(id,text),
        authorModel:ticket=>ticket.execution?.agent && ticket.execution.agent!=='dsh' ? store.get(KV.workerModel(ticket.id))
          : ctx.agents.get(workerSessionId(ticket.id) as SessionId)?.session.requestHeader()?.config.model,
        review:(job,ticket,source,signal)=>{
          if (!ticket.execution?.directory) throw new Error('Review requires the ticket checkout.')
          const intent=JSON.stringify({ticket:ticket.title,request:store.triggers.get(ticket.origin.triggerId)?.text?.slice(0,16000),assignment:ticket.execution.assignment,verification:job.summary})
          return reviewCandidate(source.commands.withSignal(signal),ticket.execution.directory,job.base,job.head,intent,
            job.rounds.at(-1)?.checks.length ? job.rounds.at(-1) : undefined,modelCall(ctx,job.model,signal))
        }})
      this.toolHost = { review:this.reviews, context: ctx, engine, store, prompts, sessions, settings: this.settings, assessor, resources,
        reviewFindings: { save: async (ticket, payload) => {
          const source = runtime.context({ kind: 'github', health: ['github'] })
          const trigger = source.triggers.get(ticket.origin.triggerId)
          const url = this.reviews.get(ticket.id)?.url ?? trigger?.channel?.address.url ?? trigger?.url ?? ''
          const repository = githubRepository(url)
          const pr = pullOf(ticket) ?? (repository ? githubAddress(url, repository)?.number : undefined)
          if (!repository || !pr) throw new Error('这次评审找不到对应的仓库与合并请求；先把工单绑定到一个 PR，再提交评审结果。')
          const usage = reviewUsageOf(ticket)
          const saved = saveReviewFindings(store, { repo: repository, pr, ticketId: ticket.id, payload,
            ...(url ? { url } : {}), ...(usage ? { usage } : {}) })
          // 评论由工具发布：先发锚点，再逐条发到具体代码行，最后把编号记回记录。
          try {
            const value = parseReviewPayload(payload)
            const [record] = readReviewFindings(store, repository, pr, saved.head)
            const entries = (record?.findings ?? []).map(finding => ({ finding, fingerprint: finding.fingerprint }))
            const summary = (payload as { summary?: string }).summary
            // 先认领已经发过的评论，缺哪条才发哪条，避免同一提交重复发评论。
            const existing = await listPosted(source, pr, saved.head)
            const anchorId = existing.anchor ?? (await postAnchor(source, pr, anchorComment(value, entries, {
              ...(summary ? { summary } : {}), block: canonicalBlock(value) }))).commentId
            const posted: Array<{ fingerprint: string; commentId: string }> = []
            for (const [index, entry] of entries.entries()) {
              const known = existing.findings.get(entry.fingerprint)
              if (known) { posted.push({ fingerprint: entry.fingerprint, commentId: known }); continue }
              const body = findingComment(entry.finding, index + 1, entry.fingerprint, value.review.head).body
              // 行内定位可能被平台拒绝（新增文件或行号不在补丁里），退回会话评论，
              // 保证每条发现都有一个可被点赞点踩的评论，而不是悄悄消失。
              let commentId: string
              try {
                commentId = (await postInline(source, pr, value.review.head, entry.finding.file, entry.finding.line, body)).commentId
              } catch {
                commentId = (await postAnchor(source, pr,
                  `${body}\n<!-- superagent-review-fallback:inline-unavailable -->`)).commentId
              }
              posted.push({ fingerprint: entry.fingerprint, commentId })
            }
            // 创建接口返回的编号不一定是真实评论编号：行内评论被平台异步丢弃时尤其如此。
            // 所以反复读列表确认，确认不到就重发一次，绝不绑定看不见的编号。
            const fingerprints = entries.map(entry => entry.fingerprint)
            let verified = await confirmPosted(source, pr, saved.head, fingerprints, true)
            const missing = entries.filter(entry => !verified.findings.has(entry.fingerprint))
            for (const entry of missing) {
              const body = findingComment(entry.finding, entries.indexOf(entry) + 1, entry.fingerprint, value.review.head).body
              try { await postInline(source, pr, value.review.head, entry.finding.file, entry.finding.line, body) }
              catch { await postAnchor(source, pr, body) }
            }
            if (missing.length > 0) verified = await confirmPosted(source, pr, saved.head, fingerprints, true)
            const bound = entries
              .map(entry => ({ fingerprint: entry.fingerprint, commentId: verified.findings.get(entry.fingerprint) }))
              .filter((entry): entry is { fingerprint: string; commentId: string } => entry.commentId !== undefined)
            saveReviewComments(store, { repo: repository, pr, head: saved.head,
              anchor: verified.anchor ?? anchorId, findings: bound })
            return { ...saved, posted: { anchor: verified.anchor ?? anchorId, findings: bound.length,
              ...(bound.length < entries.length ? { missingComments: entries.length - bound.length } : {}) } }
          } catch (failure) {
            // 记录已经入库，发布失败只回报，不让整次评审作废。
            return { ...saved, postError: failure instanceof Error ? failure.message : String(failure) }
          }
        } },
        get github() { return runtime.context({ kind: 'github', health: ['github'] }) },
        pipeline, images: new ImagesClient(() => store.settings()),
        pipelineDefaults: () => store.settings().pipeline,
        requestPass: () => { passes.request() }, sendReplies: () => outbox.sent(),
        quietly: run => { this.quiet++; try { return run() } finally { this.quiet-- } } }
      this.ready = this.initialize()
      this.startReactionSync()
    } catch (error) {
      // Release the database and state lock if initialization fails so an in-process restart can reacquire them.
      try { opened?.close() } finally { release() }
      throw error
    }
  }
  get health(): Readonly<Record<string, Health>> { return this.board.all }
  /** Aborted when dsh-superagent stops or loses its state directory lock, cancelling running reads and subprocesses. */
  get lifetime(): AbortSignal { return this.stopped.signal }
  /**
   * 每六十秒读一次平台表态。
   * 评论区是唯一的反馈入口，所以采集不能依赖是否有人打开面板。
   */
  private startReactionSync(): void {
    this.reactionTimer = setInterval(() => {
      if (this.closingFlag || !this.configured()) return
      const source = this.context({ kind: 'github', health: ['github'] })
      void syncAll(this.store, source, 20).catch(() => { /* 下一分钟再试 */ })
    }, 60_000)
    const timer = this.reactionTimer as unknown as { unref?: () => void }
    timer.unref?.()
  }
  context(kind: { kind: string; health: readonly string[] }): SourceContext { return sourceContextOf(this.sourceDeps, kind) }
  /** Resolved deployment; throws while waiting for setup (`!configured()`). */
  get deployment(): Deployment { return this.setup.deployment }
  configured(): boolean { return this.setup.configured() }
  get setupProblem(): SetupProblem | undefined { return this.setup.problem }
  /** Why the Feishu bot is unavailable even though the Feishu Source configures a CLI. */
  get feishuProblem(): SetupProblem | undefined { return this.setup.feishuProblem }
  links(): LinkTarget {
    const resolved = this.setup.configured() ? this.setup.deployment : undefined
    const links = resolved ? { repository: resolved.repository, github: resolved.github, ...(resolved.feishu ? { feishu: resolved.feishu } : {}) } : {}
    return channel => this.sources.link(channel, links)
  }
  ticketEnvironment(ticket: Ticket): Variable[] {
    const trigger = sourceTrigger(this, ticket)
    const { setup: { deployment }, sources } = this
    return ticketEnvironment({ deployment, sources, settings: this.store.settings(), ticket, ...trigger ? { trigger } : {} })
  }
  checkSetup(): void { this.setup.check() }
  receive(trigger: Trigger): ReceiveResult { return this.passes.receive(trigger) }
  idle(): Promise<void> { return this.passes.idle() }
  pump(): Promise<void> { return this.passes.pump() }
  sendReplies(): Promise<void> { return this.outbox.sent() }
  private closing(): boolean { return this.closingFlag }
  /** Hold evaluation, dispatch, and outbound delivery while paused or awaiting setup; sources still record incoming triggers. */
  private paused(): boolean { return !this.setup.configured() || this.store.settings().paused }
  private async initialize(): Promise<void> {
    // Register management HTTP routes before setup completes so operators can fix setup problems in the UI.
    this.disposers.push(registerHttp(this.ctx, this.httpHost(), this.machine.allowNonLoopbackManagement))
    if (!await this.setup.run(this.store.settings())) {
      this.runtimeHealth.set({ ...health('paused', 'setupPending'), at: now() })
      return
    }
    this.sessions.install()
    await this.executor.install()
    // Keep the main Session's shell in a Superagent-owned workspace instead of the state root.
    const workspace = mainSessionDirectory(this.machine.stateDir)
    mkdirSync(workspace, { recursive: true, mode: 0o700 })
    await this.sessions.ensure(this.masterId, workspace, 'dsh-superagent orchestrator', 'orchestrator')
    for (const id of this.settings.syncable()) await this.settings.sync(id).catch(() => { /* sync() records its failure in health. */ })
    // If stop() was called while awaiting setup, session creation, or policy sync, do not start background loops.
    if (this.closing()) return
    this.passes.start()
    this.effects.start()
    // Start the durable effect dispatcher before re-queuing persisted pending
    // assignments. This makes startup recovery visible to the queue and lets
    // external CLI assignments enter cli-launch immediately.
    this.executor.resume()
    this.runtimeHealth.set({ state: 'ready', detail: 'Orchestrator is ready', at: now() })
  }
  private httpHost(): HttpHost {
    const runtime = this
    const { store, sources, prompts, sessions, settings, engine, executor, health, machine, masterId, ready, sourceLinks, setup, passes, updates } = this
    return { store, sources, prompts, sessions, settings, engine, executor, health, machine, masterId, ready, sourceLinks, updates, reviews:this.reviews,
      get deployment() { return setup.deployment },
      get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem },
      configured: () => setup.configured(), links: () => runtime.links(), ticketEnvironment: ticket => runtime.ticketEnvironment(ticket),
      loginGitCode: (cli, token) => setup.loginGitCode(cli, token),
      checkSetup: () => { setup.check() }, requestPass: () => { passes.request() }, models: () => this.ctx.sessionController.modelCatalog(),
      // 追问采集要读平台评论，因此面板这条只读路径也需要来源上下文。
      context: kind => runtime.context(kind),
      pipeline: this.toolHost.pipeline }
  }
  /** Idempotent stop; concurrent or repeated calls share the same shutdown promise. */
  stop(): Promise<void> { return this.stopping ??= this.shutdown() }
  private async shutdown(): Promise<void> {
    this.closingFlag = true; const passes = this.passes.stop(); this.stopped.abort()
    if (this.reactionTimer) { clearInterval(this.reactionTimer); this.reactionTimer = undefined }
    try {
      this.assessor.stop()
      const ids = [this.masterId, ...this.store.tickets.list().filter(ticket => !ticket.execution?.agent || ticket.execution.agent === 'dsh')
        .map(ticket => workerSessionId(ticket.id))]
      const agents = ids.map(id => this.ctx.agents.get(id as SessionId)).filter((agent): agent is Agent => agent !== undefined)
      for (const agent of agents) agent.cancel({ kind: 'user' }, { keepInbox: true })
      await Promise.allSettled([passes, this.reviews.idle(), this.effects.drain(), ...agents.map(agent => agent.whenIdle())])
      // The workers' jobs and subagents stop too: their ends would start worker turns without the tool limits released below.
      await this.executor.shutdown()
      this.executor.dispose()
      this.sessions.dispose()
      for (const dispose of this.disposers.reverse()) dispose()
      await this.ctx.sessionPersistence.flush()
    } finally {
      // Close the database before releasing the directory lock so another process cannot open the database mid-write; a compromised lock may already be released.
      this.setup.restore()
      try { this.store.close() } finally {
        const unreleased = (error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release its state directory lock: %s',
          String(error)) }
        await this.releaseLock?.().catch(unreleased)
      }
    }
  }
}
