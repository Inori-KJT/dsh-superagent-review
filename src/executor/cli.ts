import { KV } from '../kv.ts'
/** Claude Code and Codex ticket execution with native conversation resume, worker tools, shared slots, and durable delivery. */
import { randomUUID } from 'node:crypto'
import { mkdir, rmdir, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { latestAssignment, latestReport, liveTicket, runningAssignment, waitsForPerson } from '../core/index.ts'
import type { Assignment, EngineForExecutor, Executor, Ticket, Trigger } from '../core/index.ts'
import { Later } from '../app/effects.ts'
import type { Sessions } from '../app/sessions.ts'
import type { Prompts } from '../app/prompts.ts'
import type { Tool } from '../app/tools/tool.ts'
import { runAsWorker, verifyDirectory } from '../infra/environment.ts'
import { resultRelay } from '../app/notices.ts'
import { ExternalToolBridge, type ExternalTurn } from './bridge.ts'
import { CliProcessError, runCli, type CliRunResult, type CliRunner, type ExternalReport } from './cli-process.ts'
import { batchLine, batchOf, inputMessage, inputResource, mandateInstructions, sourceTrigger, transient, triggerMessage, WorkerSlots,
  type ExecutorHost } from './dsh.ts'

const PREPARE_TIMEOUT_MS = 10 * 60_000
const PAUSE_POLL_MS = 1000
const TRANSIENT_TRIES = 3, TRANSIENT_BACKOFF_MS = 15_000
const RETRIED = 'A person retried this ticket. Continue the assignment from the current worktree, git history and PR state.'
const EXTERNAL_TOOLS = 'You are running in Claude Code or Codex, not in a DSH Session. Use your native file and shell tools in place of DSH file, shell, job and subagent tools. Every orchestrator_* tool described above is available from the dsh_superagent MCP server; call its MCP variant with the same arguments. Always finish substantial work with orchestrator_report. If no tool report is appropriate, make your final response the requested JSON report. Do not claim a PR, reply, question or pipeline result without the corresponding tool or verified evidence.'
/** A workspace preparation failure, reported on the ticket rather than retried as a model failure. */
class PrepareFailed extends Error {}
interface Turn extends ExternalTurn { started: boolean; promise?: Promise<void> }

/** Host dependencies for external CLI ticket workers. The main orchestrator remains a DSH Session. */
export interface CliExecutorHost extends Omit<ExecutorHost, 'sessions' | 'health' | 'engine'> {
  readonly engine: ExecutorHost['engine'] & Pick<EngineForExecutor, 'externalSession'>
  readonly sessions: Pick<Sessions, 'relay' | 'externalEcho'>
  readonly prompts: Pick<Prompts, 'current' | 'compose'>
  readonly slots: WorkerSlots
  tools(ticket: Ticket): Tool[]
  /** Injectable process boundary; production uses runCli. */
  runner?: CliRunner
}

/** Execute tickets whose Execution selected Claude Code or Codex. */
export class CliExecutor implements Executor {
  private readonly bridge: ExternalToolBridge
  private readonly runner: CliRunner
  private readonly active = new Map<string, Turn>()
  private readonly tails = new Map<string, Turn>()
  constructor(private readonly host: CliExecutorHost) {
    this.runner = host.runner ?? runCli
    this.bridge = new ExternalToolBridge({ lifetime: host.lifetime,
      tools: ticketId => {
        const ticket = host.store.tickets.get(ticketId)
        return ticket && liveTicket(ticket) && ticket.execution?.agent !== 'dsh' ? host.tools(ticket) : undefined
      },
      turn: ticketId => this.active.get(ticketId) })
    host.lifetime.addEventListener('abort', () => { for (const turn of this.tails.values()) turn.controller.abort() }, { once: true })
    host.effects.handle('cli-launch', payload => this.launchQueued(payload), { limit: () => host.paused() ? 0 : this.host.slots.launches(), retry: [5000, 300_000] })
    host.effects.handle('cli-delivery', payload => this.deliverQueued(payload.ticketId), { limit: () => host.paused() ? 0 : 4, quiet: true })
  }

  /** Start the authenticated tool bridge before queued external effects can run. */
  async install(): Promise<void> { await this.bridge.start() }
  dispose(): void { this.bridge.close() }
  activeCount(): number { return this.host.store.tickets.open().filter(ticket => this.running(ticket)).length }
  /** Whether this ticket currently runs or waits for a serialized external turn. */
  running(ticket: Ticket): boolean {
    return !!ticket.execution?.agent && ticket.execution.agent !== 'dsh' && !!runningAssignment(ticket) && this.tails.has(ticket.id)
  }
  start(ticket: Ticket, assignment: Assignment): void {
    this.host.effects.enqueue('cli-launch', assignment.id, { ticketId: ticket.id, assignmentId: assignment.id })
  }
  deliver(ticket: Ticket, _assignment: Assignment): void { this.host.effects.enqueue('cli-delivery', ticket.id, { ticketId: ticket.id }) }

  /** Cancel obsolete work only after its domain end has committed; a final ready/dropped turn may finish normally. */
  stop(ticket: Ticket, assignment: Assignment, _reason: string): void {
    const report = assignment.report
    const busy = !!assignment.deliveredAt && !!report && assignment.deliveredAt >= report.at
    const ownTurn = (report?.state === 'ready' || report?.state === 'dropped') && !busy
    this.host.store.afterCommit(() => {
      if (ownTurn) return
      this.active.get(ticket.id)?.controller.abort()
      this.tails.get(ticket.id)?.controller.abort()
    })
  }

  /** Abort in-process turns, then let the core recovery state machine resume native conversations as appropriate. */
  resume(): void {
    for (const ticket of this.host.store.tickets.open().filter(item => item.execution?.agent && item.execution.agent !== 'dsh')
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      const running = runningAssignment(ticket), latest = latestAssignment(ticket)
      if (running) {
        this.active.get(ticket.id)?.controller.abort()
        this.tails.get(ticket.id)?.controller.abort()
        this.host.engine.assignmentInterrupted(ticket.id, running.id)
      } else if (latest?.state === 'pending' && !waitsForPerson(ticket)) this.start(ticket, latest)
    }
  }

  /** Stop process groups and wait briefly for their serialized turns before closing the tool bridge. */
  async shutdown(): Promise<void> {
    for (const ticket of this.host.store.tickets.open()) {
      const assignment = latestAssignment(ticket)
      if (assignment?.runtime?.activeSince) this.host.engine.workerActivity(ticket.id, assignment.id, false)
    }
    for (const turn of this.tails.values()) turn.controller.abort()
    const turns = [...this.tails.values()].flatMap(turn => turn.promise ? [turn.promise] : [])
    await Promise.race([Promise.allSettled(turns), new Promise<void>(resolve => { const timer = setTimeout(resolve, 10_000); timer.unref() })])
    this.bridge.close()
  }

  private current(ticketId: string, assignmentId: string): Ticket | undefined {
    const ticket = this.host.store.tickets.get(ticketId)
    return ticket && liveTicket(ticket) && runningAssignment(ticket)?.id === assignmentId ? ticket : undefined
  }
  private async prepareDirectory(ticket: Ticket): Promise<void> {
    const directory = ticket.execution?.directory ?? ''
    await mkdir(dirname(directory), { recursive: true })
    const command = this.host.store.settings().executor.prepare.trim()
    const env = Object.fromEntries(this.host.environment(ticket).map(variable => [variable.key, variable.value]))
    const signal = AbortSignal.any([this.host.lifetime, AbortSignal.timeout(PREPARE_TIMEOUT_MS)])
    if (command) await runAsWorker(this.host.context.subprocess, ['sh', '-c', command], dirname(directory), signal, env)
      .catch(async (error: unknown) => {
        await rmdir(directory).catch(() => {})
        throw new PrepareFailed(`The prepare command failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    await mkdir(directory, { recursive: true })
    await verifyDirectory(directory, this.host.context.subprocess, this.host.lifetime)
  }

  private async launchQueued({ ticketId, assignmentId }: { ticketId: string; assignmentId: string }): Promise<void> {
    const ticket = this.host.store.tickets.get(ticketId)
    const assignment = ticket && latestAssignment(ticket)
    if (!ticket || !liveTicket(ticket) || assignment?.id !== assignmentId
      || (assignment.state !== 'pending' && assignment.state !== 'running')
      || (assignment.state === 'running' && !!assignment.idleAt)) return
    this.host.slots.reserve(ticketId, 'launch')
    try {
      if (this.host.paused()) throw new Later('Processing is paused')
      const workspace = ticket.execution?.directory ?? ''
      if (!await stat(workspace).then(() => true, () => false)) await this.prepareDirectory(ticket)
      if (!liveTicket(ticket) || latestAssignment(ticket)?.id !== assignmentId) return
      this.host.engine.assignmentStarted(ticket.id, assignment.id)
      const message = assignment.state === 'running' && assignment.startedAt && ticket.execution?.externalSession
        ? 'Your previous external-agent turn failed for a transient reason. Inspect the current state and continue without repeating completed operations.'
        : await this.launchMessage(ticket, assignment)
      await this.enqueue(ticket, assignment, message).promise
    } catch (error) {
      if (this.host.closing() || error instanceof Later) throw error
      this.launchFailed(ticketId, assignmentId, String(error))
    } finally { this.host.slots.free(ticketId) }
  }

  private async launchMessage(ticket: Ticket, assignment: Assignment): Promise<string> {
    const source = sourceTrigger(this.host, ticket)
    const later = ticket.assignments.length > 1
    const told = later && !!ticket.execution?.externalSession
    const retried = ticket.assignments.at(-2)?.endedReason === 'retried' ? { note: RETRIED } : {}
    const assignmentText = ticket.execution?.assignment ?? ''
    const brief = assignmentText.length <= 1500 ? assignmentText : `${assignmentText.slice(0, 1500)}…`
    const card = told || !source ? undefined : await this.triggerCard(ticket, source.id)
    const batch = told ? [] : batchOf(this.host, ticket).map(batchLine)
    const text = told ? JSON.stringify({ ticket_id: ticket.id, assignment: ticket.assignments.length, ...retried })
      : JSON.stringify({ ticket_id: ticket.id, title: ticket.title, ...brief ? { assignment: brief } : {},
        ...assignmentText.length > 1500 ? { assignment_chars: assignmentText.length, assignment_read: `ticket/${ticket.id}/assignment` } : {},
        ...card ? { trigger: card } : {}, ...batch.length ? { batch } : {}, ...retried })
    if (told) return text
    const version = this.host.prompts.current()
    const system = this.host.prompts.compose(version.config, 'worker', this.host.environment(ticket))
    return `[dsh-superagent prompt revision ${version.revision}]\n${system}\n${mandateInstructions(ticket.mandate)}\n${EXTERNAL_TOOLS}\n\nTicket input:\n${text}`
  }

  private async triggerCard(ticket: Ticket, triggerId: string, note?: string): Promise<object | undefined> {
    const trigger = this.host.store.triggers.get(triggerId)
    if (!trigger) return undefined
    const parent = this.host.repliedTo(trigger)
    const seen = parent && (parent.id === ticket.origin.triggerId || ticket.inputs.some(item => item.kind === 'trigger' && item.triggerId === parent.id))
    return triggerMessage(trigger, await this.host.sourceLink(trigger), note, seen ? undefined : parent)
  }

  private async deliverQueued(ticketId: string): Promise<void> {
    let woken = false
    try {
      for (;;) {
        const ticket = this.host.store.tickets.get(ticketId)
        const assignment = ticket && liveTicket(ticket) ? runningAssignment(ticket) : undefined
        const inputId = ticket?.undelivered[0]
        if (!ticket || !assignment || inputId === undefined) return
        if (!woken && !this.running(ticket)) {
          const person = ticket.undelivered.some(id => {
            const input = ticket.inputs.find(item => item.id === id)
            return input?.kind === 'trigger' ? !!input.human && !input.context : input?.kind === 'text'
          })
          this.host.slots.reserve(ticketId, person ? 'person' : 'wake')
          woken = true
        }
        const input = ticket.inputs.find(item => item.id === inputId)
        if (!input) { this.host.engine.inputsDelivered(ticketId, assignment.id, [inputId]); continue }
        const trigger = input.kind === 'trigger' ? await this.triggerCard(ticket, input.triggerId, input.note) : undefined
        const raw = inputMessage(input, trigger)
        if (raw === undefined) { this.host.engine.inputsDelivered(ticketId, assignment.id, [inputId]); continue }
        const text = raw.length > 1500 ? JSON.stringify({ text: `${raw.slice(0, 1500)}…`, chars: raw.length, read: inputResource(ticket.id, input.id) }) : raw
        const turn = this.enqueue(ticket, assignment, text, [input.id])
        try { await turn.promise } catch (error) {
          if (this.host.closing() || error instanceof Later) throw error
          if (!this.current(ticketId, assignment.id)) return
          if (turn.started) this.failed(ticketId, assignment.id, String(error))
          else { this.host.engine.deliveryFailed(ticketId, assignment.id, String(error)); throw error }
          return
        }
      }
    } finally { if (woken) this.host.slots.free(ticketId) }
  }

  /** Serialize new and resumed turns per ticket so two CLI processes never edit one native conversation concurrently. */
  private enqueue(ticket: Ticket, assignment: Assignment, message: string, inputs: string[] = []): Turn {
    const previous = this.tails.get(ticket.id)
    const turn: Turn = { id: randomUUID(), controller: new AbortController(), started: false }
    const promise = (previous?.promise ?? Promise.resolve()).catch(() => {}).then(() => this.execute(turn, ticket.id, assignment.id, message, inputs))
    turn.promise = promise
    this.tails.set(ticket.id, turn)
    void promise.finally(() => { if (this.tails.get(ticket.id) === turn) this.tails.delete(ticket.id) }).catch(() => {})
    return turn
  }

  private async execute(turn: Turn, ticketId: string, assignmentId: string, message: string, inputs: string[]): Promise<void> {
    const initial = this.current(ticketId, assignmentId)
    if (!initial || turn.controller.signal.aborted) { if (this.host.closing()) throw new Later('dsh-superagent is stopping'); return }
    const agent = initial.execution?.agent
    if (agent !== 'claude-code' && agent !== 'codex') return
    this.active.set(ticketId, turn)
    this.host.engine.workerActivity(ticketId, assignmentId, true)
    const backend = agent === 'codex' ? 'Codex' : 'Claude Code'
    let echoTail = Promise.resolve()
    let sequence = 0
    const echo = (text: string) => {
      const requestId = `${turn.id}:${sequence++}`
      echoTail = echoTail.then(() => this.host.sessions.externalEcho(initial, requestId, text)).catch(error => {
        this.host.context.logger.warn('Could not persist external executor output: %s', String(error))
      })
    }
    let prompt = message
    let sessionId = initial.execution?.externalSession
    try {
      await this.host.sessions.externalEcho(initial, `${turn.id}:input`, `[${backend}] 输入\n\n${message}`)
      for (let attempt = 0; ; attempt++) {
        if (!this.current(ticketId, assignmentId)) return
        // Keep the turn (and its original input) queued in-process while paused; acknowledged delivery must not be requeued empty.
        while (this.host.paused()) await delay(PAUSE_POLL_MS, turn.controller.signal)
        try {
          const workerModel = this.host.store.settings().executor.agentModel
          this.host.store.set(KV.workerModel(ticketId), workerModel)
          const result = await this.runner({ proxy: this.host.store.settings().executor.proxy, agent, model: workerModel, ticketId,
            directory: initial.execution?.directory ?? '', temporaryDirectory: join(this.host.machine.stateDir, 'agent-runs', `${ticketId}-${turn.id}`),
            prompt, ...sessionId ? { sessionId } : {},
            bridgeEnvironment: this.bridge.environment(ticketId, turn.id),
            signal: AbortSignal.any([turn.controller.signal, this.host.lifetime]),
            output: text => echo(`[${backend}] ${text}`),
            started: () => {
              turn.started = true
              if (inputs.length) this.host.engine.inputsDelivered(ticketId, assignmentId, inputs)
            },
            session: id => { sessionId = id; this.saveSession(ticketId, id) } })
          echo(`[${backend}] 回合结束\n\n${JSON.stringify(result.report ?? { state: 'waiting' })}`)
          await echoTail
          sessionId = result.sessionId
          if (result.sessionId) this.saveSession(ticketId, result.sessionId)
          if (inputs.length) this.host.engine.inputsRead(ticketId, inputs)
          await this.finish(turn, ticketId, assignmentId, result)
          return
        } catch (error) {
          echo(`[${backend}] 执行异常\n\n${String(error)}`)
          await echoTail
          if (error instanceof CliProcessError && error.sessionId) {
            sessionId = error.sessionId
            this.saveSession(ticketId, error.sessionId)
          }
          if (turn.controller.signal.aborted || this.host.closing()) {
            if (this.host.closing()) throw new Later('dsh-superagent is stopping')
            return
          }
          // A tool report is already committed; a later process error must not rerun work or replace that report with failed.
          if (turn.report && turn.report.state !== 'progress') {
            if (this.current(ticketId, assignmentId)) this.host.engine.turnEnded(ticketId, assignmentId)
            return
          }
          if (attempt < TRANSIENT_TRIES && transient(error)) {
            await delay(TRANSIENT_BACKOFF_MS * 2 ** attempt, turn.controller.signal)
            // A failed process may not have accepted its prompt. Keep the original input even when native resume is available.
            prompt = sessionId
              ? `${message}\n\nYour previous external-agent turn failed for a transient reason (${String(error).slice(0, 200)}). Continue without repeating completed operations; if the input above did not reach the previous conversation, act on it now.`
              : message
            continue
          }
          throw error
        }
      }
    } finally {
      if (this.active.get(ticketId) === turn) this.active.delete(ticketId)
      this.host.engine.workerActivity(ticketId, assignmentId, false)
    }
  }

  private saveSession(ticketId: string, sessionId: string): void {
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket?.execution || ticket.execution.externalSession === sessionId) return
    this.host.engine.externalSession(ticketId, sessionId)
  }

  private async finish(turn: Turn, ticketId: string, assignmentId: string, result: CliRunResult): Promise<void> {
    const ticket = this.current(ticketId, assignmentId)
    if (!ticket) return
    const previous = turn.report
    if (result.report && JSON.stringify(result.report) !== JSON.stringify(previous)) await this.applyReport(ticket, result.report, turn.controller.signal)
    else if (!previous || previous.state === 'progress' || previous.state === 'waiting') {
      const summary = result.report?.summary ?? previous?.summary ?? latestReport(ticket)?.summary
        ?? 'The external agent ended its turn without a status report. Ask it for status before assuming completion.'
      this.host.store.atomic(() => {
        const ticketWithReport = this.host.engine.report(ticketId, { state: 'waiting', summary })
        const relay = resultRelay(ticketWithReport, 'waiting', summary)
        this.host.sessions.relay(relay.id, relay.text)
      })
    }
    this.host.engine.turnEnded(ticketId, assignmentId)
  }

  private async applyReport(ticket: Ticket, report: ExternalReport, signal: AbortSignal): Promise<void> {
    if (report.state === 'waiting') {
      this.host.store.atomic(() => {
        const value = this.host.engine.report(ticket.id, { state: 'waiting', summary: report.summary,
          ...report.human_action !== undefined ? { question: report.human_action } : {},
          ...report.question_for_trigger_id ? { askedBy: report.question_for_trigger_id } : {},
          ...report.reply_to_trigger_id ? { answers: report.reply_to_trigger_id } : {} })
        const relay = resultRelay(value, 'waiting', report.summary)
        this.host.sessions.relay(relay.id, relay.text)
      })
      return
    }
    const tool = this.host.tools(ticket).find(item => item.name === 'orchestrator_report')
    if (!tool) throw new Error('orchestrator_report is unavailable')
    await tool.execute(report, signal)
  }

  private failed(ticketId: string, assignmentId: string, summary: string): void {
    if (!this.current(ticketId, assignmentId)) return
    this.host.store.atomic(() => {
      const updated = this.host.engine.report(ticketId, { state: 'failed', summary })
      const relay = resultRelay(updated, 'failed', summary)
      this.host.sessions.relay(relay.id, relay.text)
    })
  }

  /** Record a failed launch even though the assignment has not reached `running` yet. */
  private launchFailed(ticketId: string, assignmentId: string, summary: string): void {
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket || !liveTicket(ticket) || latestAssignment(ticket)?.id !== assignmentId) return
    this.host.store.atomic(() => {
      const updated = this.host.engine.report(ticketId, { state: 'failed', summary })
      const relay = resultRelay(updated, 'failed', summary)
      this.host.sessions.relay(relay.id, relay.text)
    })
  }
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve() }, ms)
    timer.unref()
    const abort = () => { clearTimeout(timer); reject(new Later('External-agent retry was cancelled')) }
    signal.addEventListener('abort', abort, { once: true })
  })
}
