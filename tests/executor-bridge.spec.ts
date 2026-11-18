import { afterEach, expect, it, vi } from 'vitest'
import { createConnection } from 'node:net'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { ExternalToolBridge, type ExternalTurn } from '../src/executor/bridge.ts'
import type { Tool } from '../src/app/tools/tool.ts'

const bridges: ExternalToolBridge[] = []
afterEach(() => { for (const bridge of bridges.splice(0)) bridge.close() })
async function call(bridge: ExternalToolBridge, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const endpoint = bridge.environment('ticket-1', 'turn-1').DSH_SUPERAGENT_BRIDGE!.split(':')
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: endpoint[0], port: Number(endpoint[1]) }, () => socket.end(`${JSON.stringify(body)}\n`))
    let input = ''
    socket.on('data', chunk => { input += chunk.toString('utf8') })
    socket.on('error', reject)
    socket.on('end', () => { try { resolve(JSON.parse(input) as Record<string, unknown>) } catch (error) { reject(error) } })
  })
}

it('lists and calls the real ticket tools only for the authenticated active turn', async () => {
  const lifetime = new AbortController(), turn: ExternalTurn = { id: 'turn-1', controller: new AbortController() }
  const execute = vi.fn(async ({ left, right }: { left: number; right: number }) => ({ total: left + right }))
  const tools = [{ name: 'add', description: 'Add two numbers', schema: z.object({ left: z.number(), right: z.number() }), execute }] as unknown as Tool[]
  const bridge = new ExternalToolBridge({ lifetime: lifetime.signal, tools: () => tools, turn: () => turn }); bridges.push(bridge)
  await bridge.start()
  const auth = { key: bridge.key, ticketId: 'ticket-1', turnId: 'turn-1' }
  const listed = await call(bridge, { ...auth, method: 'tools/list' }) as { tools: { name: string; inputSchema: { type: string } }[] }
  expect(listed.tools).toHaveLength(1); expect(listed.tools[0]).toMatchObject({ name: 'add', inputSchema: { type: 'object' } })
  expect(await call(bridge, { ...auth, method: 'tools/call', params: { name: 'add', arguments: { left: 2, right: 5 } } }))
    .toEqual({ content: [{ type: 'text', text: '{"total":7}' }] })
  expect(execute).toHaveBeenCalledOnce()
  expect(await call(bridge, { ...auth, turnId: 'obsolete', method: 'tools/list' })).toMatchObject({ error: expect.stringContaining('no longer active') })
  expect(await call(bridge, { ...auth, key: 'wrong', method: 'tools/list' })).toMatchObject({ error: expect.stringContaining('authentication failed') })
  expect(execute).toHaveBeenCalledOnce()
  lifetime.abort()
})

it('serves MCP initialize, discovery and tool calls through the real stdio agent bridge', async () => {
  const turn: ExternalTurn = { id: 'turn-1', controller: new AbortController() }
  const execute = vi.fn(async ({ value }: { value: string }) => ({ echoed: value }))
  const tools = [{ name: 'echo', description: 'Echo', schema: z.object({ value: z.string() }), execute }] as unknown as Tool[]
  const bridge = new ExternalToolBridge({ lifetime: new AbortController().signal, tools: () => tools, turn: () => turn }); bridges.push(bridge)
  await bridge.start()
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/agent-bridge.ts', import.meta.url))], {
    env: { ...process.env, ...bridge.environment('ticket-1', 'turn-1') }, stdio: ['pipe', 'pipe', 'pipe'] })
  const pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>()
  let input = '', nextId = 0
  child.stdout.on('data', (chunk: Buffer) => {
    input += chunk.toString('utf8')
    const lines = input.split('\n'); input = lines.pop() ?? ''
    for (const line of lines) {
      const response = JSON.parse(line) as { id: number } & Record<string, unknown>
      pending.get(response.id)?.resolve(response); pending.delete(response.id)
    }
  })
  child.on('error', error => { for (const item of pending.values()) item.reject(error); pending.clear() })
  const request = (method: string, params?: unknown): Promise<Record<string, unknown>> => {
    const id = ++nextId
    const result = new Promise<Record<string, unknown>>((resolve, reject) => {
      pending.set(id, { resolve, reject })
      setTimeout(() => { if (pending.delete(id)) reject(new Error(`MCP ${method} timed out`)) }, 5000).unref()
    })
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...params === undefined ? {} : { params } })}\n`)
    return result
  }
  try {
    expect(await request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } }))
      .toMatchObject({ result: { capabilities: { tools: {} }, serverInfo: { name: 'dsh-superagent' } } })
    expect(await request('tools/list')).toMatchObject({ result: { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] } })
    expect(await request('tools/call', { name: 'echo', arguments: { value: 'through-stdio' } }))
      .toMatchObject({ result: { content: [{ type: 'text', text: '{"echoed":"through-stdio"}' }] } })
    expect(execute).toHaveBeenCalledOnce()
  } finally { child.kill('SIGTERM') }
})

it('captures a validated orchestrator report and returns tool failures as MCP errors', async () => {
  const turn: ExternalTurn = { id: 'turn-1', controller: new AbortController() }
  const report = { state: 'ready', summary: 'Implemented and verified', pr_number: 42 }
  const tools = [{ name: 'orchestrator_report', description: 'Report', schema: z.object({ state: z.enum(['ready', 'failed']),
    summary: z.string(), pr_number: z.number().optional() }).passthrough(), execute: vi.fn(async () => ({ reported: true })) },
    { name: 'broken', description: 'Fail', schema: z.object({}), execute: vi.fn(async () => { throw new Error('tool failed') }) }] as unknown as Tool[]
  const bridge = new ExternalToolBridge({ lifetime: new AbortController().signal, tools: () => tools, turn: () => turn }); bridges.push(bridge)
  await bridge.start()
  const auth = { key: bridge.key, ticketId: 'ticket-1', turnId: 'turn-1' }
  expect(await call(bridge, { ...auth, method: 'tools/call', params: { name: 'orchestrator_report', arguments: report } }))
    .toEqual({ content: [{ type: 'text', text: '{"reported":true}' }] })
  expect(turn.report).toEqual(report)
  expect(await call(bridge, { ...auth, method: 'tools/call', params: { name: 'broken', arguments: {} } }))
    .toMatchObject({ isError: true, content: [{ text: 'tool failed' }] })
})
