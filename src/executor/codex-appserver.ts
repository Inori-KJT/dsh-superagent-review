/** Durable Codex ticket turns over the same app-server protocol as dsh-subagent-codex.
 * Unlike that one-shot provider, workers retain native threads across follow-ups and host restarts.
 */
import { spawn } from 'node:child_process'
import { mkdir, stat } from 'node:fs/promises'
import { accessSync, constants } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { cliEnvironment, CliProcessError, CodexReportSchema, ExternalReportSchema, type CliRunner } from './cli-process.ts'

interface Turn { id?: string; status?: string; error?: { message?: string } }
interface Json {
  [key: string]: unknown
  thread?: { id?: string; ephemeral?: boolean }
  threadId?: string
  turnId?: string
  turn?: Turn
  item?: { type?: string; text?: string; phase?: string | null }
}
interface Packet {
  id?: number | string
  method?: string
  params?: Json
  result?: Json
  error?: { message?: string }
}
const MAX_LINE = 8 << 20
const STARTUP_MS = 60_000

/** Build a shell-free invocation with a per-turn authenticated MCP bridge.
 * @param request - Turn-scoped bridge credentials.
 * @param bridge - Built stdio MCP server path.
 * @returns Codex app-server arguments, excluding the executable.
 */
export function codexAppServerArguments(request: Pick<Parameters<CliRunner>[0], 'bridgeEnvironment'>, bridge: string): string[] {
  const quote = JSON.stringify
  const env = `{ ${Object.entries(request.bridgeEnvironment).map(([key, value]) => `${key} = ${quote(value)}`).join(', ')} }`
  return ['app-server', '--stdio', '-c', `mcp_servers.dsh_superagent.command=${quote(process.execPath)}`,
    '-c', `mcp_servers.dsh_superagent.args=[${quote(bridge)}]`, '-c', `mcp_servers.dsh_superagent.env=${env}`]
}

/** Run a durable thread turn; terminal protocol status determines success.
 * @param request - Workspace, prompt, persisted thread ID, bridge and cancellation.
 * @returns Confirmed native thread ID and validated final report, if supplied.
 */
export const runCodexAppServer: CliRunner = async request => {
  let sessionId = request.sessionId
  if (request.signal.aborted) throw new CliProcessError('Codex was stopped before launch', sessionId, true)
  const bridge = fileURLToPath(new URL('./agent-bridge.js', import.meta.url))
  // The ticket can be cleaned between queue inspection and process launch; recreate it here.
  try {
    await mkdir(request.directory, { recursive: true })
    const directory = await stat(request.directory)
    if (!directory.isDirectory()) throw new Error('ticket path is not a directory')
  } catch (error) {
    throw new CliProcessError(`Codex ticket directory is unavailable: ${request.directory} (${error instanceof Error ? error.message : String(error)})`, sessionId)
  }
  const args = codexAppServerArguments(request, bridge)
  const binary = process.env.DSH_CODEX_BIN?.trim() || 'codex'
  const env = { ...cliEnvironment(request.proxy), ...request.bridgeEnvironment }
  const executable = binary.includes('/') ? binary : (env.PATH ?? '').split(':').map(entry => `${entry}/${binary}`).find(candidate => { try { accessSync(candidate, constants.X_OK); return true } catch { return false } }) ?? binary
  const child = spawn(executable, args, { cwd: request.directory, env,
    detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] })
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
  let nextId = 0, buffer = '', stderr = '', failure: Error | undefined, turnId: string | undefined
  let finalText = '', finalPhase = -1, terminal = false
  const pending = new Map<number, { resolve: (value: Json) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  const completion = Promise.withResolvers<Turn>()
  // Startup errors can arrive before the terminal promise is awaited.
  void completion.promise.catch(() => {})
  const early: Packet[] = []
  const fail = (error: Error) => {
    failure ??= error
    for (const waiter of pending.values()) { clearTimeout(waiter.timer); waiter.reject(failure) }
    pending.clear()
    completion.reject(failure)
  }
  const write = (message: Json) => {
    child.stdin.write(`${JSON.stringify(message)}\n`, error => { if (error) fail(error) })
  }
  const rpc = (method: string, params: Json): Promise<Json> => {
    if (failure) return Promise.reject(failure)
    const id = ++nextId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => fail(new Error(`Codex app-server ${method} timed out`)), STARTUP_MS)
      pending.set(id, { resolve, reject, timer })
      write({ id, method, params })
    })
  }
  const notify = (message: Packet) => {
    const params = message.params ?? {}
    if (params.threadId !== sessionId) return
    if (!turnId) { if (early.length >= 4096) throw new Error('Too many early Codex turn events'); early.push(message); return }
    const eventTurn = params.turnId ?? params.turn?.id
    if (eventTurn !== turnId || terminal) return
    if (message.method === 'item/completed') {
      const item = params.item
      if (!item || typeof item.type !== 'string') throw new Error('Invalid Codex completed item')
      if (item.type === 'agentMessage' && typeof item.text === 'string') {
        const rank = item.phase === 'final_answer' ? 3 : item.phase === 'partial_answer' ? 2 : item.phase == null ? 1 : 0
        if (rank >= finalPhase && rank > 0) { finalText = item.text; finalPhase = rank }
      }
      if (item.type === 'userMessage') return
      // Persist completed structured items exactly once; delta packets are intentionally not duplicated.
      request.output?.(JSON.stringify({ method: message.method, params }))
    } else if (message.method === 'turn/completed') {
      const turn = params.turn
      if (!turn) throw new Error('Invalid Codex terminal turn')
      terminal = true
      if (turn.status !== 'completed') fail(new Error(turn.error?.message ?? `Codex turn ${turn.status}`))
      else completion.resolve(turn)
    } else if (message.method === 'error') {
      request.output?.(JSON.stringify({ method: 'error', params }))
    }
  }
  const decoder = new StringDecoder('utf8')
  child.stdout.on('data', (chunk: Buffer) => {
    try {
      buffer += decoder.write(chunk)
      let end: number
      while ((end = buffer.indexOf('\n')) >= 0) {
        if (end > MAX_LINE) throw new Error('Codex app-server packet exceeds limit')
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1)
        if (!line.trim()) continue
        const message = JSON.parse(line) as Packet
        if (message.method && message.id !== undefined) {
          // Workers are noninteractive. Never leave an unexpected approval or user-input request hanging.
          write({ id: message.id, error: { code: -32601, message: `Unsupported noninteractive Codex request: ${message.method}` } })
          fail(new Error(`Codex requested interactive input: ${message.method}`))
        } else if (message.id !== undefined) {
          const waiter = typeof message.id === 'number' ? pending.get(message.id) : undefined
          if (!waiter) continue
          pending.delete(message.id as number); clearTimeout(waiter.timer)
          if (message.error) { const error = new Error(message.error.message ?? 'Codex RPC failed'); waiter.reject(error); fail(error) }
          else waiter.resolve(message.result ?? {})
        } else if (message.method) notify(message)
      }
      if (buffer.length > MAX_LINE) throw new Error('Codex app-server packet exceeds limit')
    } catch (error) { fail(error instanceof Error ? error : new Error(String(error))) }
  })
  child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-(64 << 10)) })
  child.stdin.on('error', fail)
  child.once('error', fail)
  child.once('close', code => { if (!terminal) fail(new Error(`Codex app-server exited before turn completion (${code}): ${stderr}`)) })
  const stop = () => fail(new Error('Codex was stopped before its turn finished'))
  request.signal.addEventListener('abort', stop, { once: true })
  if (request.signal.aborted) stop()
  try {
    await rpc('initialize', { clientInfo: { name: 'dsh-superagent', title: 'Superagent', version: '1' }, capabilities: { experimentalApi: false } })
    write({ method: 'initialized' })
    const overrides = { cwd: request.directory, approvalPolicy: 'never', sandbox: 'danger-full-access', ...request.model ? { model: request.model } : {} }
    const response = await rpc(sessionId ? 'thread/resume' : 'thread/start', { ...overrides,
      ...sessionId ? { threadId: sessionId } : { ephemeral: false } })
    if (typeof response.thread?.id !== 'string' || !response.thread.id || response.thread.ephemeral === true) throw new Error('Codex did not return a durable thread')
    if (sessionId && response.thread.id !== sessionId) throw new Error('Codex resumed a different thread')
    sessionId = response.thread.id
    request.session?.(sessionId!)
    const started = await rpc('turn/start', { threadId: sessionId, input: [{ type: 'text', text: request.prompt, text_elements: [] }],
      outputSchema: z.toJSONSchema(CodexReportSchema) })
    if (typeof started.turn?.id !== 'string' || !started.turn.id) throw new Error('Codex did not return a turn ID')
    turnId = started.turn.id
    request.started?.()
    for (const message of early.splice(0)) notify(message)
    await completion.promise
    if (failure) throw failure
    const candidate = finalText.trim() ? JSON.parse(finalText) as Record<string, unknown> : undefined
    const report = candidate === undefined ? undefined : ExternalReportSchema.parse(Object.fromEntries(
      Object.entries(candidate).filter(([key, value]) => value !== null || key === 'human_action')))
    return { sessionId, ...report ? { report } : {} }
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException)?.code === 'ENOENT'
    throw new CliProcessError(missing
      ? `Check that the ticket directory exists and ${binary} is executable in the Web service PATH; set DSH_CODEX_BIN to an absolute CLI path if needed.`
      : error instanceof Error ? error.message : String(error), sessionId, request.signal.aborted)
  } finally {
    request.signal.removeEventListener('abort', stop)
    for (const waiter of pending.values()) { clearTimeout(waiter.timer); waiter.reject(new Error('Codex app-server closed')) }
    pending.clear()
    const kill = (signal: NodeJS.Signals) => {
      if (child.pid && process.platform !== 'win32') { try { process.kill(-child.pid, signal) } catch { child.kill(signal) } }
      else child.kill(signal)
    }
    kill('SIGTERM')
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([closed, new Promise<void>(resolve => { timer = setTimeout(() => { kill('SIGKILL'); resolve() }, 2000) })])
    if (timer) clearTimeout(timer)
  }
}
