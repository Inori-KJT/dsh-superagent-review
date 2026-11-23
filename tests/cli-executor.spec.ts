import { afterEach, expect, it, vi } from 'vitest'
import { createConnection } from 'node:net'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'
import type { CliRunRequest, CliRunner } from '../src/executor/cli-process.ts'
import { CliProcessError } from '../src/executor/cli-process.ts'
import { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import { latestReport } from '../src/core/index.ts'

const hosts: Host[] = []
afterEach(async () => { for (const host of hosts.splice(0)) await host.stop() })
async function externalHost(agent: 'claude-code' | 'codex', runner: CliRunner): Promise<Host> {
  const host = await startRuntime(store => {
    const settings = store.settings()
    store.saveSettings({ ...settings, executor: { ...settings.executor, agent, agentModel: 'external-test-model', proxy: { mode: 'custom', url: 'http://proxy.example.com:8080', noProxy: '.internal' } } })
  })
  Object.assign(host.runtime.executor.cli, { runner }); hosts.push(host)
  return host
}
async function bridgeCall(request: CliRunRequest, name: string, args: unknown): Promise<unknown> {
  const endpoint = request.bridgeEnvironment.DSH_SUPERAGENT_BRIDGE!.split(':')
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: endpoint[0], port: Number(endpoint[1]) }, () => socket.end(`${JSON.stringify({
      key: request.bridgeEnvironment.DSH_SUPERAGENT_BRIDGE_KEY, ticketId: request.bridgeEnvironment.DSH_SUPERAGENT_TICKET,
      turnId: request.bridgeEnvironment.DSH_SUPERAGENT_TURN, method: 'tools/call', params: { name, arguments: args } })}\n`))
    let input = ''
    socket.on('data', chunk => { input += chunk.toString('utf8') }); socket.on('error', reject)
    socket.on('end', () => { try { resolve(JSON.parse(input)) } catch (error) { reject(error) } })
  })
}

it('executes a new ticket in Claude Code and resumes its native conversation for a follow-up, with a backend-labelled echo Session', async () => {
  const requests: CliRunRequest[] = []
  const runner: CliRunner = async request => {
    requests.push(request); request.started?.(); request.session?.('claude-native-1'); request.output?.('Working on the regression')
    return { sessionId: 'claude-native-1', report: { state: 'waiting', summary: `Turn ${requests.length} complete` } }
  }
  const host = await externalHost('claude-code', runner)
  const { ticket } = await host.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const echo = host.agents.get(`worker-${ticket.id}`)!
  expect(echo.session.append.mock.calls.map(([, message]) => JSON.stringify(message))).toEqual(expect.arrayContaining([
    expect.stringContaining('Claude Code'), expect.stringContaining('Working on the regression'), expect.stringContaining('Turn 1 complete'),
  ]))
  expect(echo.inject).not.toHaveBeenCalled()
  expect(echo.followup).not.toHaveBeenCalled()
  expect(echo.steer).not.toHaveBeenCalled()
  const fallback = vi.fn(async () => ({ kind: 'enter' as const, messages: [] }))
  expect(await agentEvents(host.ctx, echo as unknown as Agent).waterfall('agent/pre-step', { turn: 1, step: 1, messages: [], signal: new AbortController().signal }, fallback)).toEqual({ kind: 'reject' })
  expect(fallback).not.toHaveBeenCalled()
  expect(host.ctx.sessionController.rename).toHaveBeenCalledWith({ sessionId: `worker-${ticket.id}`, title: `Claude Code · ${ticket.title}` })
  expect(requests).toHaveLength(1)
  expect(requests[0]).toMatchObject({ agent: 'claude-code', model: 'external-test-model', directory: ticket.execution!.directory, proxy: { mode: 'custom', url: 'http://proxy.example.com:8080', noProxy: '.internal' } })
  expect(requests[0]!.sessionId).toBeUndefined(); expect(requests[0]!.prompt).toContain('dsh_superagent MCP server')
  expect(host.agents.has(`worker-${ticket.id}`)).toBe(true)
  expect(host.runtime.store.tickets.get(ticket.id)).toMatchObject({ execution: { agent: 'claude-code', externalSession: 'claude-native-1' } })
  expect(latestReport(host.runtime.store.tickets.get(ticket.id)!)).toMatchObject({ state: 'waiting', summary: 'Turn 1 complete' })

  host.runtime.receive(feishu('2', '顺便看看日志', { mentions: [], root_id: 'om_1', sender_id: 'ou_guest' }))
  await host.runtime.idle()
  expect(requests).toHaveLength(2); expect(requests[1]!.sessionId).toBe('claude-native-1')
  expect(requests[1]!.prompt).toContain('顺便看看日志')
  expect(host.runtime.store.tickets.get(ticket.id)!.inputs.at(-1)).toMatchObject({ deliveredTo: ticket.assignments[0]!.id })
  expect(host.runtime.store.tickets.get(ticket.id)!.undelivered).toEqual([])
})

it('runs orchestrator_report through the authenticated MCP bridge and deduplicates the same structured final report', async () => {
  const report = { state: 'ready' as const, summary: 'Done locally and verified' }
  let bridgeResult: unknown
  const host = await externalHost('codex', async request => {
    request.started?.(); request.session?.('codex-native-1')
    bridgeResult = await bridgeCall(request, 'orchestrator_report', report)
    return { sessionId: 'codex-native-1', report }
  })
  const { ticket } = await host.acceptedTicket(feishu('1', '@bot 修一下回归'))
  expect(host.ctx.sessionController.rename).toHaveBeenCalledWith({ sessionId: `worker-${ticket.id}`, title: `Codex · ${ticket.title}` })
  expect(bridgeResult).toEqual({ content: [{ type: 'text', text: expect.any(String) }] })
  const stored = host.runtime.store.tickets.get(ticket.id)!
  expect(stored.ended).toMatchObject({ outcome: 'completed', by: 'executor' })
  expect(stored.assignments).toHaveLength(1); expect(latestReport(stored)).toMatchObject(report)
  expect(host.relays(host.runtime.masterId).filter(item => item.kind === 'worker_report')).toHaveLength(1)
  expect(host.agents.has(`worker-${ticket.id}`)).toBe(true)
})

it('does not retry or overwrite a committed terminal report when the CLI then fails transiently', async () => {
  const report = { state: 'ready' as const, summary: 'Committed before the process error' }
  const requests: CliRunRequest[] = []
  const host = await externalHost('claude-code', async request => {
    requests.push(request); request.started?.(); request.session?.('claude-native-terminal')
    await bridgeCall(request, 'orchestrator_report', report)
    throw new CliProcessError('HTTP 500 after the report', 'claude-native-terminal')
  })
  const { ticket } = await host.acceptedTicket(feishu('1', '@bot 修一下回归'))
  expect(requests).toHaveLength(1)
  const stored = host.runtime.store.tickets.get(ticket.id)!
  expect(stored.ended).toMatchObject({ outcome: 'completed', by: 'executor' })
  expect(latestReport(stored)).toMatchObject(report)
})

it('ignores a durable launch row for an assignment whose turn already ended', async () => {
  const requests: CliRunRequest[] = []
  const host = await externalHost('codex', async request => {
    requests.push(request); request.started?.(); request.session?.('codex-native-settled')
    return { sessionId: 'codex-native-settled', report: { state: 'waiting', summary: 'Settled' } }
  })
  const { ticket } = await host.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const assignment = host.runtime.store.tickets.get(ticket.id)!.assignments[0]!
  expect(assignment.idleAt).toEqual(expect.any(String))
  host.runtime.effects.enqueue('cli-launch', assignment.id, { ticketId: ticket.id, assignmentId: assignment.id })
  await host.runtime.idle()
  expect(requests).toHaveLength(1)
})

it('queues a pending external assignment after the effect dispatcher starts', async () => {
  const host = await externalHost('codex', async request => {
    request.started?.(); request.session?.('codex-pending-recovery')
    return { sessionId: 'codex-pending-recovery', report: { state: 'waiting', summary: 'Initial turn' } }
  })
  await host.runtime.settings.pause(true, 'panel')
  const { ticket } = await host.acceptedTicket(feishu('1', '@bot 修复回归'))
  const stored = host.runtime.store.tickets.get(ticket.id)!
  const assignment = stored.assignments.at(-1)!
  assignment.state = 'pending'
  delete assignment.report
  delete assignment.startedAt
  host.runtime.store.tickets.save(stored)
  host.runtime.executor.resume()
  expect(host.runtime.effects.pending('cli-launch', assignment.id)).toBe(true)
})

it('records a prepare failure for a pending external assignment', async () => {
  const host = await externalHost('codex', async request => {
    request.started?.(); request.session?.('codex-should-not-start')
    return { sessionId: 'codex-should-not-start', report: { state: 'waiting', summary: 'Unexpected launch' } }
  })
  await host.runtime.settings.pause(true, 'panel')
  const { ticket } = await host.acceptedTicket(feishu('1', '@bot 修复回归'))
  const assignment = host.runtime.store.tickets.get(ticket.id)!.assignments.at(-1)!
  ;(host.runtime.executor.cli as unknown as { launchFailed: (ticketId: string, assignmentId: string, summary: string) => void })
    .launchFailed(ticket.id, assignment.id, 'The prepare command failed: HTTP 418')
  expect(latestReport(host.runtime.store.tickets.get(ticket.id)!)).toMatchObject({ state: 'failed', summary: 'The prepare command failed: HTTP 418' })
})

it('resumes the same native conversation after a transient first-turn failure', { timeout: 30_000 }, async () => {
  const requests: CliRunRequest[] = []
  const host = await externalHost('claude-code', async request => {
    requests.push(request); request.started?.(); request.session?.('claude-native-retry')
    if (requests.length === 1) throw new CliProcessError('HTTP 429 rate limit', 'claude-native-retry')
    return { sessionId: 'claude-native-retry', report: { state: 'waiting', summary: 'Recovered after backoff' } }
  })
  const { ticket } = await host.acceptedTicket(feishu('1', '@bot 修一下回归'))
  expect(requests).toHaveLength(2)
  expect(requests[0]!.sessionId).toBeUndefined()
  expect(requests[1]!.sessionId).toBe('claude-native-retry')
  expect(requests[1]!.prompt).toContain('failed for a transient reason')
  expect(requests[1]!.prompt).toContain('修一下回归')
  expect(host.runtime.store.tickets.get(ticket.id)).toMatchObject({ execution: { externalSession: 'claude-native-retry' } })
  expect(latestReport(host.runtime.store.tickets.get(ticket.id)!)).toMatchObject({ state: 'waiting', summary: 'Recovered after backoff' })
})

it('defers transient retries while paused and preserves the original follow-up input', { timeout: 40_000 }, async () => {
  const requests: CliRunRequest[] = []
  let host: Host
  host = await externalHost('claude-code', async request => {
    requests.push(request); request.started?.(); request.session?.('claude-native-paused')
    if (requests.length === 2) {
      await host.runtime.settings.pause(true, 'panel')
      throw new CliProcessError('HTTP 429 before reading the input', 'claude-native-paused')
    }
    return { sessionId: 'claude-native-paused', report: { state: 'waiting', summary: `Turn ${requests.length} complete` } }
  })
  const { ticket } = await host.acceptedTicket(feishu('1', '@bot 修一下回归'))
  host.runtime.receive(feishu('2', '这条后续输入必须保留', { mentions: [], root_id: 'om_1', sender_id: 'ou_guest' }))
  await vi.waitFor(() => { expect(requests).toHaveLength(2) })
  await new Promise(resolve => setTimeout(resolve, 16_000))
  expect(requests).toHaveLength(2)
  expect(host.runtime.store.settings().paused).toBe(true)

  await host.runtime.settings.pause(false, 'panel')
  await vi.waitFor(() => { expect(requests).toHaveLength(3) }, { timeout: 5000 })
  await host.runtime.idle()
  expect(requests[2]!.prompt).toContain('这条后续输入必须保留')
  expect(requests[2]!.prompt).toContain('failed for a transient reason')
  expect(host.runtime.store.tickets.get(ticket.id)!.inputs.at(-1)).toMatchObject({ readAt: expect.any(String) })
})

it('cancels an in-process external turn on recovery and resumes the persisted native session', async () => {
  const requests: CliRunRequest[] = []
  const host = await externalHost('claude-code', request => {
    requests.push(request); request.started?.(); request.session?.('claude-native-resume')
    if (requests.length > 1) return Promise.resolve({ sessionId: 'claude-native-resume', report: { state: 'waiting', summary: 'Recovered' } })
    return new Promise((_resolve, reject) => {
      request.signal.addEventListener('abort', () => reject(new CliProcessError('cancelled', 'claude-native-resume', true)), { once: true })
    })
  })
  const trigger = feishu('1', '@bot 修一下回归')
  host.runtime.receive(trigger); await host.runtime.idle()
  const result = await host.route({ kind: 'accept', trigger_id: trigger.id, title: 'External recovery', worktree_name: 'external-recovery', acknowledgement: '收到' })
  const ticketId = (result.ticket as { ticket_id: string }).ticket_id
  await vi.waitFor(() => { expect(requests).toHaveLength(1) })
  host.runtime.executor.resume()
  await vi.waitFor(() => { expect(requests.length).toBeGreaterThanOrEqual(2) })
  await host.runtime.idle()
  expect(requests.slice(1).every(request => request.sessionId === 'claude-native-resume')).toBe(true)
  expect(latestReport(host.runtime.store.tickets.get(ticketId)!)).toMatchObject({ state: 'waiting', summary: 'Recovered' })
})
