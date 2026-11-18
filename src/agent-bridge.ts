/** Minimal stdio MCP server that forwards worker tool discovery and calls to dsh-superagent's authenticated loopback bridge. */
import { createConnection } from 'node:net'
import { createInterface } from 'node:readline'

interface Request { id?: string | number; method?: string; params?: unknown }

const endpoint = process.env.DSH_SUPERAGENT_BRIDGE ?? ''
const separator = endpoint.lastIndexOf(':')
const host = endpoint.slice(0, separator), port = Number(endpoint.slice(separator + 1))
const key = process.env.DSH_SUPERAGENT_BRIDGE_KEY, ticketId = process.env.DSH_SUPERAGENT_TICKET, turnId = process.env.DSH_SUPERAGENT_TURN

function respond(id: string | number | undefined, result: unknown): void {
  if (id !== undefined) process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`)
}
function failure(id: string | number | undefined, code: number, message: string): void {
  if (id !== undefined) process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`)
}
async function forward(method: string, params?: unknown): Promise<unknown> {
  if (!host || !Number.isInteger(port) || !key || !ticketId || !turnId) throw new Error('The dsh-superagent bridge environment is incomplete')
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host, port }, () => socket.write(`${JSON.stringify({ key, ticketId, turnId, method, params })}\n`))
    let input = ''
    socket.on('data', chunk => { input += chunk.toString('utf8') })
    socket.on('error', reject)
    socket.on('end', () => {
      try {
        const result = JSON.parse(input) as { error?: unknown }
        if (result.error) reject(new Error(String(result.error)))
        else resolve(result)
      } catch { reject(new Error('The dsh-superagent bridge returned an invalid response')) }
    })
  })
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
lines.on('line', line => {
  void (async () => {
    let request: Request
    try { request = JSON.parse(line) as Request } catch { failure(undefined, -32700, 'Invalid JSON'); return }
    try {
      if (request.method === 'initialize') respond(request.id, { protocolVersion: '2025-03-26', capabilities: { tools: {} },
        serverInfo: { name: 'dsh-superagent', version: '1' } })
      else if (request.method === 'ping') respond(request.id, {})
      else if (request.method === 'tools/list' || request.method === 'tools/call') respond(request.id, await forward(request.method, request.params))
      else if (request.method?.startsWith('notifications/')) return
      else failure(request.id, -32601, `Method not found: ${String(request.method)}`)
    } catch (error) { failure(request.id, -32603, error instanceof Error ? error.message : String(error)) }
  })()
})
