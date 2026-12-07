/** Type-only management API contract between the web panel and host routes, imported by the panel without bundling host code. */
import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller/types'
import type { PromptConfig, Prompts } from './prompts.ts'
import type { PromptsView, StateView, TicketPageView } from './http.ts'
import type { HistoryView } from './settings-history.ts'
import type { OverviewView } from './views/overview.ts'
import type { SettingsView } from './views/settings.ts'
import type { SourceStatusView } from './views/sources.ts'
import type { DecisionListView, SearchView, ThreadDetailView, ThreadListView } from './views/threads.ts'
import type { TicketListView } from './views/tickets.ts'
import type { PluginUpdater } from './updates.ts'

type UpdateView = Awaited<ReturnType<PluginUpdater['view']>>
type ReleaseCheck = Awaited<ReturnType<PluginUpdater['check']>>
type UpdateResult = Awaited<ReturnType<PluginUpdater['apply']>>
type UpdateSettingsInput = Parameters<PluginUpdater['save']>[0]
type UpdateTokenInput = Parameters<PluginUpdater['test']>[0]
type UpdateApplyInput = Parameters<PluginUpdater['apply']>[0]

export const TICKET_FILTERS = ['open', 'person', 'working', 'idle', 'ended'] as const
export const THREAD_FILTERS = ['subscribed', 'evaluating', 'recent', 'all'] as const
export type TicketFilter = typeof TICKET_FILTERS[number]
export type ThreadFilter = typeof THREAD_FILTERS[number]
interface Paged { offset?: number; limit?: number }
/** One selectable worktable pipeline in the Execution settings. */
export interface PipelineOption { id: string; name: string; stageCount: number }
/** One worktable node (environment) selectable as a default run target in the Execution settings. */
export interface PipelineNodeOption { id: string; name: string; ip?: string; runId?: string | null }
/** Whether a context update was already injected into the main Session or is still pending delivery. */
type Delivery = 'injected' | 'pending'

export interface Api {
  'GET state': { response: StateView }
  'POST review-operations/:id/retry-pipeline': {body:{challenge:string}; response:{ok:true}}
  'GET review-operations': { response: import('../review-operations.ts').ReviewRow[] }
  'GET review-findings': { query?: { repo?: string }; response: import('./views/review-findings.ts').ReviewFindingsRow[] }
  'POST review-findings/reactions': { body: { repo?: string; pr?: number; head?: string }
    response: import('./reactions-sync.ts').SyncOutcome | { results: import('./reactions-sync.ts').SyncOutcome[] } }
  'POST review-findings/followups': { body: { repo: string; pr: number; head: string }
    response: { revision: number; followups: import('../review/records.ts').ReviewFollowups } }
  'POST review-findings/outcome': { body: { repo: string; pr: number; head: string
    metric: import('../review/outcomes.ts').OutcomeMetric; happened: boolean; note?: string }
    response: { revision: number; observation: import('../review/outcomes.ts').OutcomeObservation } }
  'PUT review-findings/verdict': { body: { repo: string; pr: number; head: string; fingerprint: string
    verdict: import('../review/records.ts').FindingVerdict; note?: string; by?: string; revision: number }; response: { revision: number } }
  'PUT review-operations/replay': { body: import('../review-operations.ts').ReplayResult; response: { revision: number } }
  'PUT review-operations/sample': { body: { url: string; head: string; revision: number; sample: import('../review-operations.ts').ReviewSample }; response: { revision: number } }
  'GET overview': { response: OverviewView }
  'GET search': { query: { q: string }; response: SearchView }
  'GET sources': { response: SourceStatusView[] }
  'GET settings': { response: SettingsView }
  'GET update': { response: UpdateView }
  'PUT update/settings': { body: UpdateSettingsInput; response: UpdateView }
  'DELETE update/settings': { response: UpdateView }
  'POST update/test': { body: UpdateTokenInput; response: { ok: true; repo: string; fullName: string } }
  'GET update/check': { response: ReleaseCheck }
  'POST update/apply': { body: UpdateApplyInput; response: UpdateResult }
  'POST sources/:id/labels': { response: { added: string[] } }
  'POST sources/:id/gitcode-login': { body: { cli: string; token: string }; response: { login: string; restarting: true } }
  'GET threads': { query?: Paged & { filter?: ThreadFilter }; response: ThreadListView }
  'GET threads/:key': { query?: { limit?: number; before?: string; around?: string }; response: ThreadDetailView }
  'POST threads/:key/unsubscribe': { response: { removed: boolean; thread: string; context_delivery: Delivery } }
  'POST triggers/:id/requeue': { response: { queued: boolean } }
  'GET decisions': { query?: Paged & { kind?: string; window?: '24h' }; response: DecisionListView }
  'POST decisions/:id/dismiss': { response: { dismissed: true } }
  'GET tickets': { query?: Paged & { state?: TicketFilter }; response: TicketListView }
  'GET tickets/:id': { response: TicketPageView }
  'POST tickets/:id/retry': { response: { retried: true } }
  'POST tickets/:id/stop': { response: { stopped: true } }
  'POST executor/pause': { body: { paused: boolean }; response: { paused: boolean } }
  'GET pipelines': { response: PipelineOption[] }
  'GET pipeline-nodes': { response: PipelineNodeOption[] }
  'PUT settings/:block': { body: { value: unknown; revision: number }; response: { revision: number; restarting: boolean } }
  'GET policy/history': { response: HistoryView }
  'POST policy-sync/:id': { response: { policy: unknown } }
  'POST setup/check': { response: { restarting: true } }
  'GET models': { response: ModelCatalog }
  'GET prompts': { query?: { revision?: number; offset?: number }; response: PromptsView }
  'PUT prompts': { body: { config: PromptConfig; baseRevision: number }; response: { revision: number; context_delivery: Delivery } }
  'POST prompts/preview': { body: PromptConfig; response: ReturnType<Prompts['preview']> }
}
type Path<K> = K extends `${string} ${infer P}` ? P : never
type Params<P> = P extends `${string}:${infer Name}/${infer Rest}` ? Record<Name, string> & Params<Rest>
  : P extends `${string}:${infer Name}` ? Record<Name, string> : unknown
export type RouteParams<K extends keyof Api> = Params<Path<K>>
export type ApiRequest<K extends keyof Api> = RouteParams<K> & Omit<Api[K], 'response'>
export type ApiResponse<K extends keyof Api> = Api[K]['response']
