/** Management HTTP routes with same-origin enforcement and authenticated non-loopback opt-in for the web panel. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { THREAD_FILTERS, TICKET_FILTERS, type Api, type ApiResponse, type PipelineNodeOption, type PipelineOption, type RouteParams } from './api.ts'
import { sourceSkills } from './context.ts'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller/types'
import { PromptConflict, SKILL_NAME, SKILL_PREFIX, TEAM_SECTIONS, builtInBase, builtInParts, defaultPrompts, savePrompts, type Prompts }
  from './prompts.ts'
import { policyVersion } from '../policy.ts'
import { SettingsConflict, type Settings } from './settings.ts'
import { SetupError, type SetupProblem } from '../setup.ts'
import { UserError, type EngineForPeople, type Ticket } from '../core/index.ts'
import type { Deployment, Machine } from '../deployment.ts'
import type { ManagedExecutor } from '../executor/managed.ts'
import type { Health } from '../sources/host.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import type { Sessions } from './sessions.ts'
import type { Store } from './store.ts'
import type { TextCache } from './cache.ts'
import type { LinkTarget, ViewHost } from './views/records.ts'
import type { Variable } from './execution-environment.ts'
import { policyHistory } from './settings-history.ts'
import { reviewRows, saveReviewReplay, saveReviewSample } from './views/review.ts'
import { closedAtOf, listReviewFindings, readReviewFindings, reviewPendingSummary, saveReviewFollowups, saveReviewOutcome, saveReviewVerdict } from './views/review-findings.ts'
import { readReviewFollowups } from './review-followups.ts'
import { syncAll, syncOne } from './reactions-sync.ts'
import { overview } from './views/overview.ts'
import { settingsView } from './views/settings.ts'
import { sourcesStatus, type SetupState } from './views/sources.ts'
import { decisionList, search, threadDetail, threadList } from './views/threads.ts'
import { executorLoad, ticketDetail, ticketList } from './views/tickets.ts'
import { UpdateError, type PluginUpdater } from './updates.ts'

export interface HttpHost {
  readonly reviews: Pick<import('./pr-workflow.ts').PrWorkflow,'retryPipeline'>
  readonly store: Store
  /** Feishu message links resolved since startup, used by search to match AppLink URLs. */
  readonly sourceLinks: Pick<TextCache, 'entries'>
  readonly sources: SourceRegistry
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'history' | 'preview' | 'save' | 'defaultChanged'>
  readonly sessions: Pick<Sessions, 'status' | 'notify' | 'delivery'>
  readonly settings: Pick<Settings, 'view' | 'save' | 'pause' | 'sync' | 'refreshLabels'>
  readonly engine: EngineForPeople
  readonly executor: Pick<ManagedExecutor, 'activeCount'>
  readonly health: Record<string, Health>
  readonly machine: Machine
  readonly masterId: string
  /** Resolves once startup finishes or setup determines what is still missing. */
  readonly ready: Promise<void>
  /** Resolved deployment; throws if read while waiting for setup (`!configured()`). */
  readonly deployment: Deployment
  readonly setupProblem?: SetupProblem | undefined
  readonly feishuProblem?: SetupProblem | undefined
  configured(): boolean
  links(): LinkTarget
  ticketEnvironment(ticket: Ticket): Variable[]
  loginGitCode(cli: string, token: string): Promise<{ login: string; restarting: true }>
  checkSetup(): void
  requestPass(): void
  models(): Promise<ModelCatalog>
  /** Lists every worktable pipeline selectable as the default verification pipeline, and every node (environment)
   *  selectable as a default run target. */
  pipeline: { list(): Promise<PipelineOption[]>; environments(): Promise<PipelineNodeOption[]> }
  readonly updates: PluginUpdater
  /** 取一个已解析部署的来源上下文，只读；追问采集用它读平台评论。 */
  readonly context?: (kind: { kind: string; health: readonly string[] }) => import('../sources/host.ts').SourceContext
}
/**
 * Represents a client-facing 400 or 404 error raised during management route parsing or lookup.
 * Route handlers throw it when request bodies are malformed or target records are missing, and registerHttp serializes its status and message in the HTTP response.
 */
class RouteError extends Error { constructor(readonly status: 400 | 404, message: string) { super(message) } }
async function readBody(req: IncomingMessage, maxBytes = 128 * 1024): Promise<unknown> {
  let size = 0; const chunks: Buffer[] = []
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk); size += bytes.length
    if (size > maxBytes) throw new RouteError(400, `Request exceeds ${maxBytes} bytes`)
    chunks.push(bytes)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown }
  catch { throw new RouteError(400, 'The request body is not JSON') }
}
function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify(value))
}
/** DSH's Connection validates trusted Hosts before these routes; this check rejects cross-origin browser calls. */
export function sameOrigin(req: Pick<IncomingMessage, 'headers'>, _port: number): boolean {
  const host = req.headers.host
  const origin = req.headers.origin
  if (!host || req.headers['x-orchestrator-request'] !== '1') return false
  if (origin === undefined) return true
  try {
    const parsed = new URL(origin)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.host.toLowerCase() === host.toLowerCase()
      && !parsed.username && !parsed.password && parsed.pathname === '/' && !parsed.search && !parsed.hash
  } catch { return false }
}
/** Maps errors to HTTP status codes and structured payloads that the panel localizes in the interface language. */
function failure(error: unknown): [number, Record<string, unknown>] {
  if (error instanceof z.ZodError) {
    const issues = error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message }))
    return [400, { error: `Invalid settings: ${issues.map(issue => issue.path).join(', ')}`, issues }]
  }
  if (error instanceof UpdateError) return [error.status, { error: error.message, update: { code: error.code,
    ...error.tgzPath ? { tgzPath: error.tgzPath } : {},
    ...error.diagnostic ? { diagnostic: error.diagnostic } : {} } }]
  if (error instanceof SetupError) return [400, { error: error.message, setup: error.problem }]
  if (error instanceof RouteError) return [error.status, { error: error.message }]
  if (error instanceof UserError) return [error.missing ? 404 : 400, { error: error.message, code: error.code, values: error.values }]
  if (error instanceof SettingsConflict || error instanceof PromptConflict) return [409, { error: error.message }]
  return [500, { error: error instanceof Error ? error.message : String(error) }]
}

function machineView({ stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs }: Machine) {
  return { stateDir, promptMaxChars: promptMaxChars.get(), admissionContextMaxPages: admissionContextMaxPages.get(),
    admissionContextTimeoutMs: admissionContextTimeoutMs.get() }
}
function setupView(runtime: HttpHost) {
  const resolved = runtime.configured() ? runtime.deployment : undefined
  return {
    machine: machineView(runtime.machine), problem: runtime.setupProblem ?? null, feishuProblem: runtime.feishuProblem ?? null,
    accounts: resolved ? { repository: resolved.repository, agent: resolved.github.login, feishu: resolved.feishu ? { appId: resolved.feishu.appId, brand: resolved.feishu.brand, botId: resolved.feishu.botId, name: resolved.feishu.name } : null } : null,
  }
}
/** Build the `/orchestrator/api/state` response consumed by the management panel and `scripts/dsh-superagent status` (`docs/006-deployment.md`). */
export function stateView(runtime: HttpHost) {
  const settings = runtime.store.settings()
  return { setup: setupView(runtime), load: { ...executorLoad(runtime.store, runtime.executor.activeCount()),
    maxWorkers: settings.executor.maxWorkers },
    masterId: runtime.masterId, paused: settings.paused, health: runtime.health,
    /** 等判决的评审发现：首页与评审运营页共用这一份口径。 */
    reviewPending: reviewPendingSummary(runtime.store) }
}
const views = (runtime: HttpHost): ViewHost => ({ store: runtime.store, sources: runtime.sources, links: runtime.links() })
const setupState = (runtime: HttpHost): SetupState => ({ deployment: runtime.configured() ? runtime.deployment : undefined,
  problem: runtime.setupProblem, feishuProblem: runtime.feishuProblem })
export type StateView = ReturnType<typeof stateView>
/** Builds a ticket's detail view; `environment` is empty while waiting for setup because it requires the resolved deployment. */
function ticketPage(runtime: HttpHost, id: string) {
  const detail = ticketDetail(views(runtime), id), ticket = runtime.store.tickets.get(id)
  if (!detail || !ticket) throw new RouteError(404, 'Ticket not found')
  return { ...detail, environment: runtime.configured() ? runtime.ticketEnvironment(ticket) : [] }
}
export type TicketPageView = ReturnType<typeof ticketPage>
function promptsView(runtime: HttpHost, revision: number | undefined, offset: number) {
  const current = runtime.prompts.current()
  const shown = revision === undefined || revision === current.revision ? current : runtime.prompts.version(revision)
  // Each built-in part with the key of its text, which an override records as its base, and for the overrides shown whose
  // built-in text changed since, the text they were edited from when known.
  const parts = Object.entries(builtInParts()).map(([key, part]) => ({ key, ...part, base: builtInBase(part.text) }))
  return { masterId: runtime.masterId, current: shown, defaults: defaultPrompts(), sections: TEAM_SECTIONS, skillName: SKILL_NAME.source,
    builtin: Object.keys(sourceSkills), skillPrefix: SKILL_PREFIX, parts, defaultChanged: runtime.prompts.defaultChanged(shown.config),
    ...runtime.sessions.status(), ...runtime.prompts.history(offset) }
}
export type PromptsView = ReturnType<typeof promptsView>

interface Input<K extends keyof Api> {
  params: RouteParams<K>; query: Record<string, string>; body: (maxBytes?: number) => Promise<unknown>
}
type Routes = { [K in keyof Api]: (input: Input<K>) => ApiResponse<K> | Promise<ApiResponse<K>> }
const offset = z.coerce.number().int().nonnegative().catch(0)
const limit = (fallback: number, max: number) => z.coerce.number().int().positive().catch(fallback).transform(value => Math.min(max, value))
const TicketsQuery = z.object({ state: z.enum(TICKET_FILTERS).catch('open'), offset, limit: limit(20, 1000) })
const ThreadsQuery = z.object({ filter: z.enum(THREAD_FILTERS).catch('subscribed'), offset, limit: limit(20, 1000) })
const ThreadQuery = z.object({ limit: limit(50, 100), before: z.string().optional(), around: z.string().optional() })
const DecisionsQuery = z.object({ kind: z.string().default(''), window: z.literal('24h').optional().catch(undefined), offset,
  limit: limit(30, 200) })
const count = z.coerce.number().int().nonnegative()
const PromptsQuery = z.object({ revision: count.optional(), offset: count.default(0) })
const SourceBlock = z.templateLiteral(['source:', z.string().regex(/^[a-z][a-z0-9-]*$/)])
const SettingsBlockSchema = z.union([z.enum(['policy', 'eval', 'executor', 'pipeline']), SourceBlock])
const SaveRequest = z.object({ value: z.unknown(), revision: z.number().int().nonnegative() })
/** 面板要求刷新某次评审的追问时提交的形状。 */
const ReviewFollowupsRequest = z.object({
  repo: z.string().trim().min(1).max(200),
  pr: z.number().int().positive(),
  head: z.string().trim().min(7).max(64),
}).strict()
/** 面板要求同步表态时提交的形状；三项都缺省表示同步最近若干条。 */
const ReviewSyncRequest = z.object({
  repo: z.string().trim().min(1).max(200).optional(),
  pr: z.number().int().positive().optional(),
  head: z.string().trim().min(7).max(64).optional(),
}).strict()
/** 面板补录一条结果回看时提交的形状。 */
const ReviewOutcomeRequest = z.object({
  repo: z.string().trim().min(1).max(200),
  pr: z.number().int().positive(),
  head: z.string().trim().min(7).max(64),
  metric: z.enum(['recurrence', 'regression', 'rollback', 'incident']),
  happened: z.boolean(),
  note: z.string().trim().max(1000).optional(),
}).strict()
/** 面板给一条发现下判决时提交的形状；revision 用来拒绝过期的写入。 */
const ReviewVerdictRequest = z.object({
  repo: z.string().trim().min(1).max(200),
  pr: z.number().int().positive(),
  head: z.string().trim().min(7).max(64),
  fingerprint: z.string().trim().min(1).max(64),
  verdict: z.enum(['pending', 'confirmed', 'incorrect', 'intentional', 'preexisting', 'deferred']),
  note: z.string().trim().max(1000).optional(),
  /** 判定人；面板默认写 panel，将来宿主有登录身份时传入。 */
  by: z.string().trim().min(1).max(200).optional(),
  revision: z.number().int().positive(),
}).strict()

function routes(runtime: HttpHost): Routes {
  const { store } = runtime
  const ticket = (id: string) => { if (!store.tickets.get(id)) throw new RouteError(404, 'Ticket not found'); return id }
  const promptBody = (input: { body: (maxBytes?: number) => Promise<unknown> }) => input.body(4 * runtime.machine.promptMaxChars.get() + 4096)
  return {
    'GET state': () => stateView(runtime),
    'POST review-operations/:id/retry-pipeline': async ({params,body}) => {
      const {challenge}=z.object({challenge:z.string().uuid()}).parse(await body())
      try { runtime.reviews.retryPipeline(params.id,challenge) } catch(error) {throw new SettingsConflict(String(error))}
      return {ok:true}
    },
    'GET review-operations': () => reviewRows(store),
    'GET review-findings': ({ query }) => listReviewFindings(store, typeof query.repo === 'string' && query.repo ? query.repo : undefined),
    'POST review-findings/reactions': async ({ body }) => {
      const request = ReviewSyncRequest.parse(await body())
      const source = runtime.context?.({ kind: 'github', health: ['github'] })
      if (!source) throw new RouteError(400, '表态同步需要已配置的仓库来源')
      if (request.repo && request.pr !== undefined && request.head) {
        const [record] = readReviewFindings(store, request.repo, request.pr, request.head)
        if (!record) throw new RouteError(404, '没有这次评审的记录，请刷新页面')
        return syncOne(store, source, record)
      }
      return { results: await syncAll(store, source) }
    },    'POST review-findings/outcome': async ({ body }) => {
      const request = ReviewOutcomeRequest.parse(await body())
      const closedAt = closedAtOf(store, request.repo, request.pr)
      if (!closedAt) throw new RouteError(400, '这个请求还没有合并或关闭，结果指标要等合并后回看')
      return saveReviewOutcome(store, { ...request, closedAt, by: 'panel' })
    },    'POST review-findings/followups': async ({ body }) => {
      const request = ReviewFollowupsRequest.parse(await body())
      const source = runtime.context?.({ kind: 'github', health: ['github'] })
      if (!source) throw new RouteError(400, '追问采集需要已配置的仓库来源')
      const [record] = readReviewFindings(store, request.repo, request.pr, request.head)
      if (!record) throw new RouteError(404, '没有这次评审的记录，请刷新页面')
      let agent = ''
      try { agent = runtime.deployment.github.login } catch { agent = '' }
      const followups = await readReviewFollowups(source, request.pr, record.storedAt, agent)
      return saveReviewFollowups(store, { repo: request.repo, pr: request.pr, head: request.head, followups })
    },
    'PUT review-findings/verdict': async ({ body }) => {
      const request = ReviewVerdictRequest.parse(await body())
      // 判定人缺省记为 panel；宿主将来接入登录身份时由面板传入。
      return saveReviewVerdict(store, { ...request, by: request.by ?? 'panel' })
    },
    'PUT review-operations/replay': async ({ body }) => saveReviewReplay(store, await body()),
    'PUT review-operations/sample': async ({ body }) => saveReviewSample(store, await body()),
    'GET overview': () => overview(views(runtime), runtime.health, policyVersion(store.settings()),
      executorLoad(store, runtime.executor.activeCount()), runtime.setupProblem ?? runtime.feishuProblem),
    'GET search': ({ query }) => search(views(runtime), query.q ?? '', runtime.sourceLinks),
    'GET sources': () => sourcesStatus(views(runtime), runtime.health, setupState(runtime)),
    'GET settings': () => settingsView(store, runtime.sources, runtime.health, setupState(runtime), runtime.machine.stateDir),
    'GET update': () => runtime.updates.view(),
    'PUT update/settings': async ({ body }) => runtime.updates.save(await body()),
    'DELETE update/settings': () => runtime.updates.clearToken(),
    'POST update/test': async ({ body }) => runtime.updates.test(await body()),
    'GET update/check': () => runtime.updates.check(),
    'POST update/apply': async ({ body }) => runtime.updates.apply(await body()),
    'POST sources/:id/labels': ({ params }) => runtime.settings.refreshLabels(params.id),
    'POST sources/:id/gitcode-login': async ({ params, body }) => {
      if (params.id !== 'github') throw new RouteError(404, 'Source not found')
      const request = z.object({ cli: z.string().trim().min(1).max(4096), token: z.string().trim().min(1).max(8192) }).strict().parse(await body())
      return runtime.loginGitCode(request.cli, request.token)
    },
    'GET threads': ({ query }) => {
      const { filter, offset, limit } = ThreadsQuery.parse(query)
      return threadList(views(runtime), filter, offset, limit)
    },
    'GET threads/:key': ({ params, query }) => {
      const { limit, before, around } = ThreadQuery.parse(query)
      const detail = threadDetail(views(runtime), params.key, before, limit, around)
      if (!detail) throw new RouteError(404, 'Thread not found')
      return detail
    },
    'POST threads/:key/unsubscribe': async ({ params }) => {
      const removed = runtime.engine.unsubscribe(params.key)
      return { removed, thread: params.key, context_delivery: await runtime.sessions.delivery(`subscription:${params.key}`) }
    },
    'POST triggers/:id/requeue': ({ params }) => {
      const queued = runtime.engine.reevaluate(params.id)
      runtime.requestPass()
      return { queued }
    },
    'GET decisions': ({ query }) => {
      const { kind, window, offset, limit } = DecisionsQuery.parse(query)
      const since = window ? new Date(Date.now() - 86_400_000).toISOString() : ''
      return decisionList(views(runtime), kind.split(',').filter(Boolean), offset, limit, since)
    },
    'POST decisions/:id/dismiss': ({ params }) => { runtime.engine.dismiss(params.id); return { dismissed: true } },
    'GET tickets': ({ query }) => {
      const { state, offset, limit } = TicketsQuery.parse(query)
      return ticketList(views(runtime), state, offset, limit)
    },
    'GET tickets/:id': ({ params }) => ticketPage(runtime, params.id),
    'POST tickets/:id/retry': ({ params }) => { const id = ticket(params.id); runtime.engine.retryTicket(id); return { retried: true } },
    'POST tickets/:id/stop': ({ params }) => { const id = ticket(params.id); runtime.engine.stopTicket(id); return { stopped: true } },
    'POST executor/pause': async ({ body }) => runtime.settings.pause(z.object({ paused: z.boolean() }).parse(await body()).paused, 'panel'),
    'PUT settings/:block': async ({ params, body }) => {
      const block = SettingsBlockSchema.parse(params.block)
      const known = !block.startsWith('source:') || runtime.sources.instances().some(instance => `source:${instance.id}` === block)
      if (!known) throw new RouteError(404, 'Source not found')
      const request = SaveRequest.parse(await body())
      return runtime.settings.save(block, request.value, request.revision, 'panel')
    },
    'GET policy/history': () => policyHistory(store, runtime.sources, policyVersion(store.settings())),
    'POST policy-sync/:id': async ({ params }) => ({ policy: await runtime.settings.sync(params.id) }),
    'POST setup/check': () => { runtime.checkSetup(); return { restarting: true } },
    'GET models': () => runtime.models(),
    'GET pipelines': () => runtime.pipeline.list(),
    'GET pipeline-nodes': () => runtime.pipeline.environments(),
    'GET prompts': ({ query }) => { const { revision, offset } = PromptsQuery.parse(query); return promptsView(runtime, revision, offset) },
    'PUT prompts': async input => {
      const request = z.object({ config: z.unknown(), baseRevision: z.number().int().nonnegative() }).parse(await promptBody(input))
      return savePrompts(runtime, request.config, request.baseRevision, 'panel')
    },
    'POST prompts/preview': async input => runtime.prompts.preview(await promptBody(input)),
  }
}
function decoded(segment: string): string {
  try { return decodeURIComponent(segment) } catch { throw new RouteError(400, 'A path segment has a malformed escape') }
}
function match(table: Routes, method: string, segments: string[]) {
  for (const [route, run] of Object.entries(table)) {
    const [verb, path] = route.split(' ') as [string, string]
    const pattern = path.split('/')
    const fits = pattern.length === segments.length && pattern.every((part, index) => part.startsWith(':') || part === segments[index])
    if (verb !== method || !fits) continue
    const params: Record<string, string> = {}
    pattern.forEach((part, index) => { if (part.startsWith(':')) params[part.slice(1)] = decoded(segments[index]!) })
    return { run: run as (input: Input<keyof Api>) => unknown, params }
  }
  return undefined
}
export function registerHttp(ctx: Context, runtime: HttpHost, allowNonLoopbackManagement = false): () => void {
  if (ctx.webServer.host !== '127.0.0.1') {
    if (!allowNonLoopbackManagement) throw new Error('Orchestrator management requires a loopback Web server')
    if (!ctx.get('auth')) throw new Error('Non-loopback orchestrator management requires an authentication service')
  }
  const table = routes(runtime)
  const disposers = [
    ctx.webServer.register({ kind: 'prefix', path: '/orchestrator', handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (!url.pathname.startsWith('/orchestrator/api/')) { res.writeHead(404); res.end(); return }
      if (!sameOrigin(req, ctx.webServer.port)) { json(res, 403, { error: 'Same-origin management request required' }); return }
      try {
        await runtime.ready
        const route = match(table, req.method ?? 'GET', url.pathname.slice('/orchestrator/api/'.length).split('/'))
        if (!route) throw new RouteError(404, 'Unknown operation')
        const query = Object.fromEntries(url.searchParams)
        json(res, 200, await route.run({ params: route.params as never, query, body: maxBytes => readBody(req, maxBytes) }))
      } catch (error) { json(res, ...failure(error)) }
    } })]
  return () => { for (const dispose of disposers) dispose() }
}
