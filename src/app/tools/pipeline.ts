/** Worker Session pipeline verification tools.
 * Run and observe tokens-worktable pipelines as pre-delivery verification: prefer the in-process
 * `worktable-pipeline` cordis service (no HTTP, no authentication), and fall back to the worktable
 * web API over HTTP with the dedicated `pipeline.auth` account when the service is unavailable.
 */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import type { Settings } from '../../policy.ts'
import type { PipelineNodeOption } from '../api.ts'
import { tool, type Tool } from './tool.ts'
import { WorktableWebApi } from './worktable-http.ts'

/** Structural copy of tokens-worktable's `WorktablePipelineService` (duck-typed; the two repositories
 *  do not depend on each other). The worktable repo is the source of truth for this contract. */
export interface PipelineStatus {
  state: 'queued' | 'running' | 'finished' | 'missing'
  status?: string
  pipelineId?: string
  pipelineName?: string
  by?: string
  stages?: Array<{ id?: string; stage: string; status: string; dur?: unknown; logFile?: string }>
  startedAt?: number
  endedAt?: number
  queuedAt?: number
  source: 'live' | 'history'
  /** The run's archive directory (per-stage `run-<tag>-NN-<stage>.log` task logs, the `run-<tag>.log`
   *  summary and `run-<tag>.profile.json`); absent when the run has no archive directory. Stage rows of
   *  a finished run read from history also carry `logFile`, the absolute path of their archived log. */
  archive?: string
}
/** A run the worktable accepted into its execution queue. */
export interface PipelineRun { ok: true; accepted: true; runId: string; pipelineId: string; pipelineName: string }
/** Execution-record share content: the record id the worktable page shows and an absolute run-link URL. */
export interface PipelineShare { id: string; url: string }
/** Observes each accepted run together with its share content (null when the worktable has no share API). */
export type PipelineRunObserver = (run: PipelineRun, share: PipelineShare | null) => void
export interface WorktablePipelineService {
  list(): Promise<Array<{ id: string; name: string; stageCount: number; defaults: Record<string, unknown> }>>
  /** Full definition of one pipeline, or null once it no longer exists. Optional: older worktable versions
   *  only list pipelines, and the tools say so instead of guessing at stage shapes. */
  get?(pipelineId: string): Promise<Record<string, unknown> | null>
  /** Create or replace one pipeline definition; `by` is the run-attribution account written as updatedBy. */
  save?(pipeline: Record<string, unknown>, options?: { by?: string }): Promise<{ ok: true; created: boolean; pipeline: Record<string, unknown> }>
  runVerification?(pipelineId: string, body?: Record<string, unknown>, options?: { by?: string }): Promise<PipelineRun>
  status(runId: string): Promise<PipelineStatus>
  log(runId: string, stageId: string, opts?: { revision?: number; sinceEnd?: number; tailLines?: number }): Promise<{ text?: string; append?: string; baseLen: number; endLen: number; truncated: boolean; revision: number } | null>
  cancel(runId: string): Promise<{ ok: boolean; state: 'queued' | 'running' | 'missing' | 'forbidden' }>
  /** Selectable nodes and the run holding each lease. Older services may omit this method. */
  assignedVerificationNodes?(): Promise<PipelineNodeOption[]>
  /** Execution-record share info, mirroring the worktable page's 执行记录 → 分享: `id` prefers the record's
   *  global sequence number (`no`), `url` is absolute when the worktable's externalAccess is configured and a
   *  site-relative path otherwise (resolved against `pipeline.baseUrl` by the caller). Optional: worktable
   *  versions without this method simply yield no share content. */
  share?(runId: string): Promise<{ ok: boolean; id?: string; path?: string; url?: string }>
}

/** Thrown by every pipeline tool when neither the in-process service nor the HTTP fallback is usable. */
export class PipelineUnavailableError extends Error {
  readonly code = 'pipelineUnavailable'
  constructor() {
    super('Pipeline verification is unavailable: the worktable-pipeline service is not registered and no pipeline.auth web API account is configured (set it in the management panel). This does not block reporting; state in the report summary that pipeline verification did not run.')
  }
}

/** One service error shape shared by both backends: HTTP statuses carried into thrown Errors. */
interface StatusError extends Error { status?: number; code?: string; conflicts?: unknown }

function statusOf(error: unknown): number | undefined {
  return error && typeof error === 'object' ? Number((error as StatusError).status) || undefined : undefined
}
function codeOf(error: unknown): string | undefined {
  return error && typeof error === 'object' && typeof (error as StatusError).code === 'string' ? (error as StatusError).code : undefined
}

/** The run archive directory a queue-snapshot or history entry carries (`archive`), absent when the run has none.
 *  Both backends expose the same non-sensitive metadata, so live (including the finished ring) and history rows
 *  all let the model locate the archived stage logs after the live log window is gone. */
function archiveOf(entry: any): { archive?: string } {
  return entry && typeof entry.archive === 'string' && entry.archive ? { archive: entry.archive } : {}
}

/** Public tool responses name the directory logs_archive; keep the worktable wire contract intact. */
function toolStatus(status: PipelineStatus) {
  const { archive, ...rest } = status
  return { ...rest, ...(archive ? { logs_archive: archive } : {}) }
}

/** HTTP fallback backend for the worktable web API (dsh-auth-gate password mode).
 *  Logs in through the form login once, caches the session bearer token, and re-logins once on a 401.
 *  The password is read at login time and never appears in return values, logs or error messages. */
class HttpPipelineBackend extends WorktableWebApi implements WorktablePipelineService {
  async list(): Promise<Array<{ id: string; name: string; stageCount: number; defaults: Record<string, unknown> }>> {
    const data = await this.json(await this.request('/api/worktable/pipeline', { method: 'GET' }), 'Pipeline list')
    const pipelines = data && data.config && Array.isArray(data.config.pipelines) ? data.config.pipelines : []
    return pipelines
      .filter((p: any) => p && typeof p.id === 'string' && p.id)
      .map((p: any) => ({
        id: p.id,
        name: typeof p.name === 'string' && p.name ? p.name : p.id,
        stageCount: Array.isArray(p.stages) ? p.stages.length : 0,
        defaults: p.defaults && typeof p.defaults === 'object' && !Array.isArray(p.defaults) ? p.defaults : {},
      }))
  }

  async get(pipelineId: string): Promise<Record<string, unknown> | null> {
    const id = String(pipelineId || '').trim()
    if (!id) return null
    const data = await this.json(await this.request('/api/worktable/pipeline', { method: 'GET' }), 'Pipeline definition')
    const pipelines = data && data.config && Array.isArray(data.config.pipelines) ? data.config.pipelines : []
    const found = pipelines.find((p: any) => p && typeof p === 'object' && !Array.isArray(p) && p.id === id)
    return found ? JSON.parse(JSON.stringify(found)) : null
  }

  /** Upsert through the editor's single-pipeline route. It applies the web session's trusted/owner guards,
   *  so the HTTP fallback's `pipeline.auth` account must be admin to replace a pipeline owned by someone
   *  else; the in-process service is the normal path. The route takes the definition it replaces as its
   *  base, so the current one is read first. */
  async save(pipeline: Record<string, unknown>, options?: { by?: string }): Promise<{ ok: true; created: boolean; pipeline: Record<string, unknown> }> {
    const id = typeof pipeline.id === 'string' ? pipeline.id.trim() : ''
    if (!id) throw new Error('A pipeline definition needs an id')
    /* 内置/可信标志只能由 admin 在页面上写入；同进程服务端也会拒绝，这里先挡，
       免得 HTTP 回退把带标志的新条目建成普通定义后又无法通过页面修改。 */
    if (pipeline.builtIn === true || pipeline.trusted === true) {
      throw new Error('Built-in and trusted pipelines can only be maintained by an admin in the worktable page; save a copy under a new id without those flags.')
    }
    const current = await this.get(id)
    /* 页面路由不写署名：与同进程 Service 同口径，createdBy 首次写入后保留、updatedBy 记为本次
       调用账号（settings.pipeline.by），让「谁建的/谁改的」在两种后端下一致。 */
    const by = (options?.by ?? '').trim() || 'superagent'
    const createdBy = (current && typeof current.createdBy === 'string' && current.createdBy.trim())
      || (typeof pipeline.createdBy === 'string' && pipeline.createdBy.trim()) || by
    const stamped = { ...pipeline, createdBy, updatedBy: by }
    const body = { pipeline: stamped, ...(current ? { basePipeline: current } : {}) }
    await this.json(await this.request('/api/worktable/pipeline/save-one', {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }), 'Pipeline save')
    return { ok: true, created: !current, pipeline: stamped }
  }

  async assignedVerificationNodes(): Promise<PipelineNodeOption[]> {
    const response = await this.request('/api/worktable/pipeline/assigned-verification-nodes')
    if (response.status === 404) return this.legacyAssignedNodes()
    return this.nodeOptions(await this.json(response, 'Assigned verification nodes'))
  }

  /** Older worktables expose assignment windows separately from node lease details. */
  private async legacyAssignedNodes(): Promise<PipelineNodeOption[]> {
    const response = await this.request('/api/worktable/pipeline/reservations')
    if (response.status === 404) throw new Error('Update tokens-worktable to list nodes assigned to superagent.')
    const data = await this.json(response, 'Node reservations')
    if (!Array.isArray(data?.reservations)) throw new Error('Invalid node reservations')
    const now = Date.now()
    const assigned = new Set<string>()
    for (const row of data.reservations) {
      if (typeof row?.nodeId === 'string' && row.nodeId && Array.isArray(row.users)
        && row.users.includes('superagent') && Date.parse(row.start) <= now && now < Date.parse(row.end)) {
        assigned.add(row.nodeId)
      }
    }
    if (!assigned.size) return []
    const leases = await this.request('/api/worktable/pipeline/verification-nodes')
    // The oldest reservation API only identifies the node. Leave occupancy unknown.
    if (leases.status === 404) return Array.from(assigned, id => ({ id, name: id }))
    return this.nodeOptions(await this.json(leases, 'Verification nodes')).filter(node => assigned.has(node.id))
  }

  private nodeOptions(environments: unknown): PipelineNodeOption[] {
    if (!Array.isArray(environments)) throw new Error('Invalid pipeline node list')
    return environments
      .filter((e: any) => e && typeof e.id === 'string' && e.id)
      .map((e: any) => ({
        id: e.id,
        name: typeof e.name === 'string' && e.name ? e.name : e.id,
        ...(typeof e.ip === 'string' && e.ip ? { ip: e.ip } : {}),
        ...((e.runId === null || typeof e.runId === 'string') ? { runId: e.runId } : {}),
      }))
  }

  async runVerification(pipelineId: string, body?: Record<string, unknown>, options?: { by?: string }): Promise<PipelineRun> {
    const input = { ...(body ?? {}), by: options?.by ?? 'superagent', source: 'api' }
    const data = await this.json(await this.request(`/api/worktable/pipeline/verification-run/${encodeURIComponent(pipelineId)}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
    }), 'Pipeline run')
    return { ok: true, accepted: true, runId: String(data.runId), pipelineId: String(data.pipelineId), pipelineName: String(data.pipelineName) }
  }

  async status(runId: string): Promise<PipelineStatus> {
    const id = String(runId || '')
    const snap = await this.json(await this.request('/api/worktable/pipeline/queue', { method: 'GET' }), 'Pipeline status')
    const server = snap && snap.server && typeof snap.server === 'object' ? snap.server : {}
    const runEntry = (Array.isArray(server.runs) ? server.runs : []).find((e: any) => e && String(e.id) === id)
    if (runEntry) return { state: 'running', source: 'live', pipelineId: runEntry.pipelineId, pipelineName: runEntry.pipelineName, by: runEntry.by, startedAt: Number(runEntry.startedAt) || undefined, stages: stageRows(runEntry), ...archiveOf(runEntry) }
    const queuedEntry = (Array.isArray(server.queue) ? server.queue : []).find((e: any) => e && String(e.id) === id)
    if (queuedEntry) return { state: 'queued', source: 'live', pipelineId: queuedEntry.pipelineId, pipelineName: queuedEntry.pipelineName, by: queuedEntry.by, queuedAt: Number(queuedEntry.queuedAt) || undefined, stages: stageRows(queuedEntry), ...archiveOf(queuedEntry) }
    const finEntry = (Array.isArray(server.finished) ? server.finished : []).find((e: any) => e && String(e.id) === id)
    if (finEntry) return { state: 'finished', source: 'live', status: finEntry.status, pipelineId: finEntry.pipelineId, pipelineName: finEntry.pipelineName, by: finEntry.by, startedAt: Number(finEntry.startedAt) || undefined, endedAt: Number(finEntry.endedAt) || undefined, stages: Array.isArray(finEntry.stages) ? finEntry.stages : [], ...archiveOf(finEntry) }
    /* finished 环形缓冲只保留 120s：回退全量配置的 history（响应体大，只扫最近 100 条）。 */
    const store = await this.json(await this.request('/api/worktable/pipeline', { method: 'GET' }), 'Pipeline status')
    const history = store && Array.isArray(store.history) ? store.history : []
    const rec = history.slice(0, 100).find((r: any) => r && String(r.runId) === id)
    if (rec) {
      return {
        state: 'finished', source: 'history', status: normalizeStatus(rec.status),
        pipelineId: String(rec.pipelineId || ''), pipelineName: String(rec.pipeline || ''), by: String(rec.by || ''),
        endedAt: Number(rec.ts) || undefined,
        stages: Array.isArray(rec.logs) ? rec.logs.map((l: any) => ({
          stage: String(l && l.stage || ''), status: normalizeStatus(l && l.status), dur: l && l.dur,
          ...(l && typeof l.logFile === 'string' && l.logFile ? { logFile: l.logFile } : {}),
        })) : undefined,
        ...archiveOf(rec),
      }
    }
    return { state: 'missing', source: 'live' }
  }

  async log(runId: string, stageId: string, opts?: { revision?: number; sinceEnd?: number; tailLines?: number }): Promise<{ text?: string; append?: string; baseLen: number; endLen: number; truncated: boolean; revision: number } | null> {
    const query = new URLSearchParams({ runId: String(runId || ''), stageId: String(stageId || '') })
    if (opts?.tailLines) query.set('tailLines', String(opts.tailLines))
    const response = await this.request(`/api/worktable/pipeline/queue?${query}`, { method: 'GET' })
    if (response.status === 304 || response.status === 404) return null
    return this.json(response, 'Pipeline log')
  }

  async cancel(runId: string): Promise<{ ok: boolean; state: 'queued' | 'running' | 'missing' | 'forbidden' }> {
    const data = await this.json(await this.request('/api/worktable/pipeline/queue', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'cancel', runId: String(runId || '') }),
    }), 'Pipeline cancel')
    return { ok: !!data.ok, state: data.state }
  }

  async share(runId: string): Promise<{ ok: boolean; id?: string; path?: string; url?: string }> {
    const query = new URLSearchParams({ runId: String(runId || '') })
    return this.json(await this.request(`/api/worktable/pipeline/share?${query}`, { method: 'GET' }), 'Pipeline share')
  }
}

function stageRows(entry: any): Array<{ id?: string; stage: string; status: string; dur?: unknown }> {
  const stages = Array.isArray(entry && entry.stages) ? entry.stages : []
  const nodes = entry && entry.nodes && typeof entry.nodes === 'object' ? entry.nodes : {}
  return stages.map((st: any) => {
    const sid = String(st && st.id != null ? st.id : '')
    const node = sid && nodes[sid] ? nodes[sid] : {}
    return { ...(sid ? { id: sid } : {}), stage: String(st && (st.name ?? st.stage) != null ? (st.name ?? st.stage) : sid), status: String(node.status || st?.status || 'pending'), dur: node.dur ?? st?.dur }
  })
}
function normalizeStatus(status: unknown): string {
  const text = String(status || '').trim().toLowerCase()
  if (text === 'success') return 'success'
  if (text === 'cancelled') return 'cancelled'
  return 'failure'
}

/** Resolves each call to the in-process service when registered, else to the HTTP fallback when
 *  `pipeline.auth` is configured, else throws {@link PipelineUnavailableError}. The service is looked
 *  up on every call (never cached) so worktable reloads and parallel plugin mounting order stay safe. */
export class PipelineClient {
  private httpBackend: HttpPipelineBackend | undefined
  constructor(private readonly ctx: Context, private readonly settings: () => Settings) {}
  private service(): WorktablePipelineService | undefined {
    try {
      const anyCtx = this.ctx as any
      const svc = typeof anyCtx.get === 'function' ? anyCtx.get('worktable-pipeline') : anyCtx['worktable-pipeline']
      return svc && typeof svc.list === 'function' ? svc as WorktablePipelineService : undefined
    } catch { return undefined }
  }
  private http(): HttpPipelineBackend | undefined {
    const cfg = this.settings().pipeline
    if (!cfg.auth.username) return undefined
    if (!this.httpBackend || this.httpBackend.baseUrl !== cfg.baseUrl || this.httpBackend.username !== cfg.auth.username) {
      this.httpBackend = new HttpPipelineBackend(cfg.baseUrl, cfg.auth.username, () => this.settings().pipeline.auth.password)
    }
    return this.httpBackend
  }
  private via<T>(apply: (backend: WorktablePipelineService) => Promise<T>): Promise<T> {
    const svc = this.service()
    if (svc) return apply(svc)
    const http = this.http()
    if (http) return apply(http)
    return Promise.reject(new PipelineUnavailableError())
  }
  list(): Promise<Array<{ id: string; name: string; stageCount: number; defaults: Record<string, unknown> }>> { return this.via(backend => backend.list()) }
  /** Full definition of one pipeline; a worktable too old to read one is reported as such rather than
   *  mistaken for a missing pipeline. */
  get(pipelineId: string): Promise<Record<string, unknown> | null> {
    return this.via(backend => typeof backend.get === 'function' ? backend.get(pipelineId)
      : Promise.reject(new Error('This tokens-worktable version cannot read pipeline definitions (update the tokens-worktable plugin).')))
  }
  /** Create or replace one pipeline definition, attributed to the configured run account. */
  save(pipeline: Record<string, unknown>): Promise<{ ok: true; created: boolean; pipeline: Record<string, unknown> }> {
    const by = this.settings().pipeline.by
    return this.via(backend => typeof backend.save === 'function' ? backend.save(pipeline, { by })
      : Promise.reject(new Error('This tokens-worktable version cannot save pipeline definitions (update the tokens-worktable plugin).')))
  }
  /** Read node occupancy directly from the worktable managing the leases, including after a panel reload. */
  environments(): Promise<PipelineNodeOption[]> {
    const svc = this.service()
    if (svc && typeof svc.assignedVerificationNodes === 'function') return svc.assignedVerificationNodes()
    const http = this.http()
    if (http) return http.assignedVerificationNodes()
    return Promise.reject(new PipelineUnavailableError())
  }
  async run(pipelineId: string, body?: Record<string, unknown>): Promise<PipelineRun> {
    return this.via(backend => {
      if (!backend.runVerification) throw new Error('Update tokens-worktable to run verification on assigned nodes.')
      return backend.runVerification(pipelineId, body, { by: this.settings().pipeline.by })
    })
  }
  status(runId: string): Promise<PipelineStatus> { return this.via(backend => backend.status(runId)) }
  log(runId: string, stageId: string, opts?: { revision?: number; sinceEnd?: number; tailLines?: number }) { return this.via(backend => backend.log(runId, stageId, opts)) }
  cancel(runId: string) { return this.via(backend => backend.cancel(runId)) }
  /** Execution-record share content (`{id, url}`), or null when the backend does not provide it (older worktable)
   *  or the lookup fails — share content is an optional enhancement, never a failure of the surrounding path.
   *  A site-relative url (worktable externalAccess unset) is resolved against `pipeline.baseUrl`, the origin
   *  of the same dsh web this client already authenticates against. */
  async share(runId: string): Promise<PipelineShare | null> {
    const svc = this.service()
    const backend = typeof svc?.share === 'function' ? svc : this.http()
    if (!backend || typeof backend.share !== 'function') return null
    try {
      const info = await backend.share(runId)
      if (!info || info.ok !== true || typeof info.url !== 'string' || !info.url) return null
      return { id: String(info.id ?? runId), url: new URL(info.url, this.settings().pipeline.baseUrl).toString() }
    } catch { return null }
  }
}

const RESERVED_HINT = 'The target nodes are reserved by other users; retry in 10-15 minutes after the reservation window ends, or report blocked if the run cannot wait.'
function rethrowReserved(error: unknown): never {
  if (statusOf(error) === 403 && codeOf(error) === 'reserved') {
    throw new Error(`${error instanceof Error ? error.message : String(error)}\n${RESERVED_HINT}`)
  }
  throw error
}

const interruptible = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((resolve) => {
  if (!signal) { setTimeout(resolve, ms); return }
  if (signal.aborted) { resolve(); return }
  const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, ms)
  const onAbort = () => { clearTimeout(timer); resolve() }
  signal.addEventListener('abort', onAbort, { once: true })
})

/** The worktable page's 执行记录 → 分享 text: 流水线名称 / 流水线运行ID / 运行链接. `pipeline_run` posts it on the
 *  ticket's source conversation, so the person who asked can open the run. The id prefers the record's sequence
 *  number and falls back to the run id; a worktable without share content yields the two lines it can fill. */
export function pipelineRunShareText(pipelineName: string, runId: string, share: PipelineShare | null): string {
  return [
    `流水线名称：${pipelineName}`,
    `流水线运行ID：${share?.id ?? runId}`,
    ...share ? [`运行链接：${share.url}`] : [],
  ].join('\n')
}

/** A pipeline named by the model: its id as given, or the id of the one pipeline with that exact name. */
async function resolvePipelineId(pipeline: PipelineClient, requested: string): Promise<string> {
  const list = await pipeline.list()
  if (list.some(p => p.id === requested)) return requested
  const byName = list.filter(p => p.name === requested)
  if (byName.length === 1) return byName[0]!.id
  if (byName.length > 1) throw new Error(`Pipeline name "${requested}" is ambiguous; use the id from pipeline_list.`)
  throw new Error(`Unknown pipeline "${requested}"; call pipeline_list first.`)
}

/** Pipeline verification tools registered on worker Sessions (see prompts/work.md). When the settings disable
 *  pipeline verification, no tools are registered at all: a worker cannot call what does not exist. `onRun`
 *  observes each accepted run (and its optional share content) after `pipeline_run` submits it. */
export function pipelineTools(pipeline: PipelineClient, defaults: () => Settings['pipeline'], onRun?: PipelineRunObserver): Tool[] {
  if (!defaults().verification) return []
  return [
    tool({
      name: 'pipeline_list',
      description: 'List the available worktable pipelines (id, name, stage count, run defaults); call before pipeline_run to resolve a name to an id.',
      schema: z.object({}).strict(),
      execute: async () => ({ pipelines: await pipeline.list() }),
    }),
    tool({
      name: 'pipeline_get',
      description: 'Read a worktable pipeline definition in full: stages in order with each kind and bound script or HTTP target, plus run defaults. Read it before pipeline_save when reusing one.',
      schema: z.object({
        pipeline: z.string().min(1).describe('Pipeline id, or its exact name as shown by pipeline_list.'),
      }).strict(),
      execute: async args => {
        const id = await resolvePipelineId(pipeline, args.pipeline)
        const found = await pipeline.get(id)
        if (!found) throw new Error(`Pipeline "${args.pipeline}" no longer exists; call pipeline_list again.`)
        return { pipeline: found }
      },
    }),
    tool({
      name: 'pipeline_save',
      description: 'Create a worktable pipeline, or replace the one with the same id, from one complete definition (id, name, stages in order, defaults). The dsh-superagent-pipeline skill documents each stage kind; run it with pipeline_run afterwards to prove it.',
      schema: z.object({
        pipeline: z.record(z.string(), z.unknown()).describe('Complete definition. Required: id (a stable lowercase slug) and stages (in execution order). Optional: name, defaults {environmentIds, repositoryId, branch, strategy, weightsPath, presets}, owner (superagent).'),
      }).strict(),
      execute: async args => {
        const saved = await pipeline.save(args.pipeline as Record<string, unknown>)
        const definition = saved.pipeline
        return {
          ok: true, created: saved.created,
          id: typeof definition.id === 'string' ? definition.id : '',
          name: typeof definition.name === 'string' ? definition.name : '',
          stages: Array.isArray(definition.stages) ? definition.stages.length : 0,
        }
      },
    }),
    tool({
      name: 'pipeline_run',
      description: 'Submit a worktable pipeline run for pre-delivery verification (accepted into the execution queue, runs asynchronously; its share content is also posted on the ticket\'s source conversation); observe it with pipeline_wait, never by polling pipeline_status. Omit the pipeline argument to run the configured default pipeline; omit environments to use one node currently assigned to superagent.',
      schema: z.object({
        pipeline: z.string().min(1).optional().describe('Pipeline id, or its exact name as shown by pipeline_list; omit to use the default pipeline configured in the management panel.'),
        branch: z.string().trim().min(1).max(300).optional().describe('Branch to run with; omit to use the pipeline default.'),
        presets: z.array(z.string().min(1)).optional().describe('Preset task keys to include; omit to use the pipeline default.'),
        environments: z.array(z.string().min(1)).min(1).optional().describe('Assigned superagent node IDs. Omit to use one currently assigned node.'),
        strategy: z.string().trim().min(1).max(200).optional().describe('Deploy strategy name (DEPLOY_STRATEGY); omit to use the default configured in the management panel.'),
      }).strict(),
      execute: async args => {
        const config = defaults()
        if (!config.verification) throw new Error('Pipeline verification is disabled for this repository.')
        const requested = args.pipeline ?? config.defaultPipeline
        if (!requested) throw new Error('No pipeline specified and no default pipeline configured: name one in the source message (such as 流水线 <name>) or set the default pipeline in the management panel.')
        const pipelineId = await resolvePipelineId(pipeline, requested)
        const body: Record<string, unknown> = {}
        if (args.branch) body.branch = args.branch
        if (args.presets) body.presets = args.presets
        if (args.environments) body.environmentIds = args.environments
        const strategy = args.strategy ?? config.defaultStrategy
        if (strategy) body.strategy = strategy
        let run: PipelineRun
        try { run = await pipeline.run(pipelineId, body) } catch (error) { rethrowReserved(error) }
        // Share content and its observer are enhancements: neither may turn an accepted run into a tool error.
        if (onRun) {
          const share = await pipeline.share(run.runId).catch(() => null)
          try { onRun(run, share) } catch { /* posting the share comment is best-effort */ }
        }
        return run
      },
    }),
    tool({
      name: 'pipeline_status',
      description: 'One-shot status of a pipeline run: queued/running/finished/missing with per-stage rows (live or from stored history). Includes `logs_archive` (whole run directory); history stages carry `logFile`. Never poll it in a loop—use pipeline_wait.',
      schema: z.object({ run_id: z.string().min(1) }).strict(),
      execute: async args => toolStatus(await pipeline.status(args.run_id)),
    }),
    tool({
      name: 'pipeline_log',
      description: 'Return the whole run archive, running or finished (null if unrecorded). Without stage: {logs_archive,state}; with stage: also live logs or archived logFile.',
      schema: z.object({
        run_id: z.string().min(1),
        stage: z.string().min(1).optional().describe('Stage id/name; omit for run archive.'),
        tail_lines: z.number().int().min(1).max(2000).default(200),
      }).strict(),
      execute: async args => {
        const status = await pipeline.status(args.run_id)
        if (!args.stage) return { logs_archive: status.archive || null, state: status.state }
        const rows = Array.isArray(status.stages) ? status.stages : []
        const row = rows.find(r => r.id === args.stage || r.stage === args.stage)
        const stageId = row && row.id ? row.id : args.stage
        const log = await pipeline.log(args.run_id, stageId, { tailLines: args.tail_lines })
        // The run can exit between status() and log(): refresh once after losing the live log.
        // Keep the earlier metadata if the run has meanwhile disappeared from retained history.
        const latest = !log && (status.state === 'running' || status.state === 'queued')
          ? await pipeline.status(args.run_id) : status
        const latestRow = latest.stages?.find(r => r.id === stageId || r.stage === args.stage || r.stage === row?.stage)
        const archive = { logs_archive: latest.archive || status.archive || null }
        const logFile = latestRow?.logFile || row?.logFile
        const archived = logFile ? { logFile } : {}
        if (!log) return { available: false, ...archive, ...archived, hint: 'No live log for this stage: the run may have finished or the stage is unknown. When logs_archive is set, read the full stage logs there (run-<tag>-NN-<stage>.log per stage and the run-<tag>.log summary); a finished run\'s stage rows also name their logFile.' }
        return { available: true, ...archive, ...archived, ...(log.text !== undefined ? { text: log.text } : { append: log.append }), truncated: log.truncated, revision: log.revision }
      },
    }),
    tool({
      name: 'pipeline_wait',
      description: 'Wait for a pipeline run to reach a terminal state, polling with growing intervals; may run for several minutes, so pass a timeout and keep it the last verification step. Returns the terminal status and stages, or {timeout:true,state} / {aborted:true,state}.',
      schema: z.object({
        run_id: z.string().min(1),
        timeout_seconds: z.number().int().min(1).max(1800).optional().describe('Cap for this wait in seconds; defaults to the pipeline.waitTimeoutSeconds setting and never exceeds 1800.'),
      }).strict(),
      execute: async (args, signal) => {
        const cap = Math.min(args.timeout_seconds ?? defaults().waitTimeoutSeconds, 1800)
        const deadline = Date.now() + cap * 1000
        const started = Date.now()
        let wait = 2000
        for (;;) {
          const st = await pipeline.status(args.run_id)
          if (st.state === 'finished' || st.state === 'missing') return { ...toolStatus(st), waited_seconds: Math.round((Date.now() - started) / 1000) }
          const archive = st.archive ? { logs_archive: st.archive } : {}
          if (signal?.aborted) return { aborted: true, state: st.state, ...archive }
          if (Date.now() + wait > deadline) return { timeout: true, state: st.state, waited_seconds: Math.round((Date.now() - started) / 1000), ...archive }
          await interruptible(wait, signal)
          wait = Math.min(wait + 3000, 15000)
        }
      },
    }),
  ]
}
