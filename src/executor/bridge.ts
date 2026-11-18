/** Authenticated loopback JSON-lines transport that exposes a ticket's worker tools to an external CLI's MCP bridge. */
import { createServer, type Server, type Socket } from 'node:net'
import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import type { Tool } from '../app/tools/tool.ts'
import { ExternalReportSchema, type ExternalReport } from './cli-process.ts'

interface BridgeRequest {
  key?: unknown
  ticketId?: unknown
  turnId?: unknown
  method?: unknown
  params?: { name?: unknown; arguments?: unknown }
}
interface JsonRpcResult { [key: string]: unknown }

/** One running external turn, including its cancellation and whether its worker reported through orchestrator_report. */
export interface ExternalTurn {
  readonly id: string
  readonly controller: AbortController
  report?: ExternalReport
}

/** Host-side endpoint for the small stdio MCP server launched by Claude Code or Codex. */
export class ExternalToolBridge {
  readonly key = randomBytes(32).toString('hex')
  private server?: Server
  private port?: number
  private readonly sockets = new Set<Socket>()
  constructor(private readonly host: {
    lifetime: AbortSignal
    tools(ticketId: string): Tool[] | undefined
    turn(ticketId: string): ExternalTurn | undefined
  }) {}

  /** Start listening on an ephemeral loopback port. */
  async start(): Promise<void> {
    if (this.server) return
    const server = this.server = createServer(socket => this.accept(socket))
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() })
    })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('The external-agent tool bridge has no TCP port')
    this.port = address.port
    this.host.lifetime.addEventListener('abort', () => this.close(), { once: true })
  }

  /** Environment that connects this turn's stdio MCP bridge to its ticket and no other turn. */
  environment(ticketId: string, turnId: string): Record<string, string> {
    if (!this.port) throw new Error('The external-agent tool bridge has not started')
    return { DSH_SUPERAGENT_BRIDGE: `127.0.0.1:${this.port}`, DSH_SUPERAGENT_BRIDGE_KEY: this.key,
      DSH_SUPERAGENT_TICKET: ticketId, DSH_SUPERAGENT_TURN: turnId }
  }

  private accept(socket: Socket): void {
    this.sockets.add(socket)
    socket.on('close', () => this.sockets.delete(socket))
    socket.on('error', () => socket.destroy())
    let input = ''
    socket.on('data', chunk => {
      input += chunk.toString('utf8')
      if (input.length > 1 << 20) { socket.destroy(); return }
      const end = input.indexOf('\n')
      if (end < 0) return
      const line = input.slice(0, end)
      void this.answer(line).then(value => socket.end(`${JSON.stringify(value)}\n`),
        (error: unknown) => socket.end(`${JSON.stringify({ error: String(error) })}\n`))
    })
  }

  private async answer(line: string): Promise<JsonRpcResult> {
    const request = JSON.parse(line) as BridgeRequest
    if (request.key !== this.key || typeof request.ticketId !== 'string') throw new Error('External-agent bridge authentication failed')
    const tools = this.host.tools(request.ticketId)
    const turn = this.host.turn(request.ticketId)
    if (!tools || !turn || turn.id !== request.turnId) throw new Error('The ticket or external-agent turn is no longer active')
    if (request.method === 'tools/list') return { tools: tools.map(tool => ({ name: tool.name, description: tool.description,
      inputSchema: z.toJSONSchema(tool.schema) })) }
    if (request.method !== 'tools/call') throw new Error(`Unsupported bridge method: ${String(request.method)}`)
    const tool = tools.find(item => item.name === request.params?.name)
    if (!tool) throw new Error(`Unknown worker tool: ${String(request.params?.name)}`)
    const signal = turn.controller.signal
    try {
      const args = tool.schema.parse(request.params?.arguments ?? {})
      const result = await tool.execute(args, signal)
      if (tool.name === 'orchestrator_report') turn.report = ExternalReportSchema.parse(args)
      return { content: [{ type: 'text', text: JSON.stringify(result ?? null) }] }
    } catch (error) {
      return { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true }
    }
  }

  /** Stop accepting bridge connections; active worker turns are cancelled separately by the executor. */
  close(): void {
    for (const socket of this.sockets) socket.destroy()
    this.sockets.clear()
    this.server?.close()
    this.server = undefined
    this.port = undefined
  }
}
