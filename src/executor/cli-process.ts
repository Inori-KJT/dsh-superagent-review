/** Noninteractive Claude Code and Codex process invocation, native session capture, and structured final-report parsing. */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { StringDecoder } from 'node:string_decoder'
import { z } from 'zod'
import type { ExecutorAgent, ExecutorProxy } from '../policy.ts'

/** Final response requested from an external worker when it did not already call orchestrator_report. */
export const ExternalReportSchema = z.object({
  state: z.enum(['progress', 'waiting', 'ready', 'blocked', 'failed', 'dropped']),
  summary: z.string().min(1),
  human_action: z.string().trim().min(1).max(1000).nullish(),
  question_for_trigger_id: z.string().optional(),
  pr_number: z.number().int().positive().nullish(),
  reply_to_trigger_id: z.string().optional(),
}).strict()
/** Codex strict output schemas require every property, with null representing absent metadata. */
const CodexReportSchema = ExternalReportSchema.extend({
  human_action: z.string().trim().min(1).max(1000).nullable(),
  question_for_trigger_id: z.string().nullable(),
  pr_number: z.number().int().positive().nullable(),
  reply_to_trigger_id: z.string().nullable(),
})
export type ExternalReport = z.infer<typeof ExternalReportSchema>

export interface CliRunRequest {
  agent: Exclude<ExecutorAgent, 'dsh'>
  model: string
  ticketId: string
  directory: string
  temporaryDirectory: string
  prompt: string
  sessionId?: string
  proxy?: ExecutorProxy
  bridgeEnvironment: Record<string, string>
  signal: AbortSignal
  /** Called after the OS accepted the child process, before any model result is assumed. */
  started?: () => void
  /** Called whenever the CLI reveals its durable native conversation ID. */
  session?: (sessionId: string) => void
  /** Structured CLI events for the host Session transcript. */
  output?: (text: string) => void
}
export interface CliRunResult { sessionId?: string; report?: ExternalReport }
export type CliRunner = (request: CliRunRequest) => Promise<CliRunResult>

/** Process failure that may still carry the native conversation ID needed by a retry. */
export class CliProcessError extends Error {
  constructor(message: string, readonly sessionId?: string, readonly aborted = false) { super(message); this.name = 'CliProcessError' }
}

const quote = (value: string): string => JSON.stringify(value)
/** Build the exact noninteractive argv for one new or resumed CLI turn. Exported for compatibility tests. */
export function cliArguments(request: CliRunRequest, bridgeScript: string, schemaPath: string, outputPath: string, sessionId: string): string[] {
  const model = request.model ? ['--model', request.model] : []
  if (request.agent === 'claude-code') {
    const mcp = JSON.stringify({ mcpServers: { dsh_superagent: { command: process.execPath,
      args: [bridgeScript], env: request.bridgeEnvironment } } })
    return ['claude', '--print', request.prompt, '--output-format', 'stream-json', '--verbose', '--json-schema', JSON.stringify(z.toJSONSchema(ExternalReportSchema)),
      '--mcp-config', mcp, '--strict-mcp-config', '--dangerously-skip-permissions', ...model,
      ...request.sessionId ? ['--resume', sessionId] : ['--session-id', sessionId]]
  }
  const environment = `{ ${Object.entries(request.bridgeEnvironment).map(([key, value]) => `${key} = ${quote(value)}`).join(', ')} }`
  const mcp = ['-c', `mcp_servers.dsh_superagent.command=${quote(process.execPath)}`,
    '-c', `mcp_servers.dsh_superagent.args=[${quote(bridgeScript)}]`,
    '-c', `mcp_servers.dsh_superagent.env=${environment}`]
  return ['codex', 'exec', ...request.sessionId ? ['resume'] : [], '--json', '--output-last-message', outputPath,
    '--output-schema', schemaPath, '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', ...mcp, ...model,
    ...request.sessionId ? [sessionId] : [], request.prompt]
}

function object(line: string): { type?: unknown; thread_id?: unknown; item?: { type?: unknown; text?: unknown } } | undefined {
  try { return JSON.parse(line) as { type?: unknown; thread_id?: unknown; item?: { type?: unknown; text?: unknown } } } catch { return undefined }
}

/** Build a child-only environment, overriding both proxy casings and keeping local tools reachable. */
export function cliEnvironment(proxy?: ExecutorProxy): NodeJS.ProcessEnv {
  const env = { ...process.env }
  if (!proxy || proxy.mode === 'inherit') return env
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) delete env[key]
  if (proxy.mode === 'custom') {
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) env[key] = proxy.url
  }
  env.NO_PROXY = env.no_proxy = proxy.mode === 'direct' ? '*' : ['localhost', '127.0.0.1', '::1', proxy.noProxy].filter(Boolean).join(',')
  return env
}

/** Run one CLI turn with process-group cancellation and bounded diagnostic output. */
export const runCli: CliRunner = async request => {
  await mkdir(request.temporaryDirectory, { recursive: true, mode: 0o700 })
  const schemaPath = join(request.temporaryDirectory, 'report-schema.json')
  const outputPath = join(request.temporaryDirectory, 'last-message.json')
  await writeFile(schemaPath, JSON.stringify(z.toJSONSchema(request.agent === 'codex' ? CodexReportSchema : ExternalReportSchema)), { mode: 0o600 })
  const bridgeScript = fileURLToPath(new URL('./agent-bridge.js', import.meta.url))
  let sessionId = request.sessionId ?? randomUUID()
  // A locally generated Claude session ID is only an argv candidate until the CLI confirms it; Codex confirms thread.started.
  let durableSessionId = request.sessionId
  const argv = cliArguments(request, bridgeScript, schemaPath, outputPath, sessionId)
  const binaryVariable = request.agent === 'codex' ? 'DSH_CODEX_BIN' : 'DSH_CLAUDE_BIN'
  argv[0] = process.env[binaryVariable]?.trim() || argv[0]!
  let claudeResult: { session_id?: unknown; is_error?: unknown; result?: unknown; structured_output?: unknown } | undefined
  const decoder = new StringDecoder('utf8')
  let stdout = '', stderr = '', codexMessage = '', codexLines = '', codexError = ''
  try {
    if (request.signal.aborted) throw new CliProcessError(`${request.agent} was stopped before launch`, durableSessionId, true)
    const child = spawn(argv[0]!, argv.slice(1), { cwd: request.directory, env: { ...cliEnvironment(request.proxy), ...request.bridgeEnvironment },
      detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] })
    child.once('spawn', () => { request.started?.() })
    const append = (current: string, chunk: unknown, limit: number): string => (current + String(chunk)).slice(-limit)
    child.stdout.on('data', (chunk: Buffer) => {
      const text = decoder.write(chunk)
      stdout = append(stdout, text, 4 << 20)
      codexLines += text
      const lines = codexLines.split('\n')
      codexLines = (lines.pop() ?? '').slice(-(4 << 20))
      for (const line of lines) {
        const event = object(line)
        if (request.agent === 'claude-code' && event?.type === 'result') claudeResult = event as NonNullable<typeof claudeResult>
        if (request.agent === 'claude-code' && event && 'session_id' in event && typeof event.session_id === 'string') {
          sessionId = event.session_id; durableSessionId = sessionId; request.session?.(sessionId)
        }
        if (event && ['assistant', 'user', 'result', 'item.started', 'item.completed', 'error', 'turn.failed'].includes(String(event.type))) request.output?.(line.slice(0, 64 << 10))
        if (event?.type === 'error' || event?.type === 'turn.failed') {
          try {
            const failure = JSON.parse(line) as { message?: string; error?: { message?: string } }
            codexError = (failure.error?.message ?? failure.message ?? line).slice(-(64 << 10))
          } catch { /* JSON parsing was already checked above. */ }
        }
        if (event?.type === 'thread.started' && typeof event.thread_id === 'string') {
          sessionId = event.thread_id
          durableSessionId = sessionId
          request.session?.(sessionId)
        }
        if (event?.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string') codexMessage = event.item.text
      }
    })
    child.stderr.on('data', (chunk: Buffer) => { stderr = append(stderr, chunk, 64 << 10) })
    const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      let force: ReturnType<typeof setTimeout> | undefined
      const stop = () => {
        if (child.pid && process.platform !== 'win32') { try { process.kill(-child.pid, 'SIGTERM') } catch { child.kill('SIGTERM') } }
        else child.kill('SIGTERM')
        force = setTimeout(() => { if (child.pid && process.platform !== 'win32') { try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') } }
          else child.kill('SIGKILL') }, 2000)
        force.unref()
      }
      request.signal.addEventListener('abort', stop, { once: true })
      child.once('error', reject)
      child.once('close', (code, signal) => resolve({ code, signal }))
      child.once('close', () => { request.signal.removeEventListener('abort', stop); if (force) clearTimeout(force) })
    })
    if (request.agent === 'claude-code' && stdout.trim()) {
      try { claudeResult ??= JSON.parse(stdout.trim().split('\n').at(-1)!) as NonNullable<typeof claudeResult> } catch { /* A successful turn still requires valid JSON below. */ }
      if (typeof claudeResult?.session_id === 'string') {
        sessionId = claudeResult.session_id
        durableSessionId = sessionId
        request.session?.(sessionId)
      }
    }
    if (request.signal.aborted) throw new CliProcessError(`${request.agent} was stopped before its turn finished`, durableSessionId, true)
    if (outcome.code !== 0) throw new CliProcessError(codexError || stderr.trim() || `${argv[0]} exited with ${outcome.code ?? outcome.signal ?? 'unknown'}`, durableSessionId)
    if (request.agent === 'claude-code') {
      const result = claudeResult ?? JSON.parse(stdout) as NonNullable<typeof claudeResult>
      if (result.is_error === true) throw new CliProcessError(typeof result.result === 'string' ? result.result : 'Claude Code reported an error', durableSessionId)
      const candidate = result.structured_output ?? (typeof result.result === 'string' ? JSON.parse(result.result) : undefined)
      return { ...durableSessionId ? { sessionId: durableSessionId } : {}, ...candidate !== undefined ? { report: ExternalReportSchema.parse(candidate) } : {} }
    }
    const saved = await readFile(outputPath, 'utf8').catch(() => codexMessage)
    return { ...durableSessionId ? { sessionId: durableSessionId } : {}, ...saved.trim() ? { report: ExternalReportSchema.parse(Object.fromEntries(Object.entries(JSON.parse(saved) as Record<string, unknown>).filter(([key, value]) => value !== null || key === 'human_action'))) } : {} }
  } catch (error) {
    if (error instanceof CliProcessError) throw error
    const message = error instanceof Error ? error.message : String(error)
    const missing = (error as NodeJS.ErrnoException)?.code === 'ENOENT'
    throw new CliProcessError(missing
      ? `${message}. Check that the ticket directory exists and ${argv[0]} is executable in the Web service PATH; set ${binaryVariable} to an absolute CLI path if needed. CLI authentication must be configured for the Web service OS user.`
      : message, durableSessionId, request.signal.aborted)
  } finally { await rm(request.temporaryDirectory, { recursive: true, force: true }).catch(() => {}) }
}
