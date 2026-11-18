import { afterEach, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm, writeFile, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cliArguments, cliEnvironment, runCli, type CliRunRequest } from '../src/executor/cli-process.ts'

const directories: string[] = []
const path = process.env.PATH
afterEach(async () => {
  process.env.PATH = path
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})
async function fixture(agent: 'claude-code' | 'codex'): Promise<CliRunRequest> {
  const directory = await mkdtemp(join(tmpdir(), 'external-cli-test-')); directories.push(directory)
  return { agent, model: '', ticketId: 'ticket-1', directory, temporaryDirectory: join(directory, 'turn'), prompt: 'Fix the bug',
    bridgeEnvironment: { DSH_SUPERAGENT_BRIDGE: '127.0.0.1:1234', DSH_SUPERAGENT_BRIDGE_KEY: 'test-key', DSH_SUPERAGENT_TICKET: 'ticket-1', DSH_SUPERAGENT_TURN: 'turn-1' },
    signal: new AbortController().signal }
}
const script = (body: string) => `#!/usr/bin/env node\n${body}\n`
async function executable(directory: string, name: string, body: string): Promise<void> {
  const file = join(directory, name)
  await writeFile(file, script(body)); await chmod(file, 0o755)
}

it('builds exact new and resumed Claude Code invocations with an authenticated MCP server', async () => {
  const request = await fixture('claude-code'); request.model = 'claude-opus-5-5'
  const argv = cliArguments(request, '/pkg/agent-bridge.js', '/tmp/schema.json', '/tmp/output.json', 'native-new')
  expect(argv.slice(0, 4)).toEqual(['claude', '--print', 'Fix the bug', '--output-format'])
  expect(argv).toContain('--dangerously-skip-permissions'); expect(argv).toContain('--strict-mcp-config')
  expect(argv.slice(-4)).toEqual(['--model', 'claude-opus-5-5', '--session-id', 'native-new'])
  const mcp = JSON.parse(argv[argv.indexOf('--mcp-config') + 1]!) as { mcpServers: { dsh_superagent: { command: string; args: string[]; env: Record<string, string> } } }
  expect(mcp.mcpServers.dsh_superagent.args).toEqual(['/pkg/agent-bridge.js'])
  expect(mcp.mcpServers.dsh_superagent.env).toMatchObject({ DSH_SUPERAGENT_TICKET: 'ticket-1', DSH_SUPERAGENT_TURN: 'turn-1' })
  request.sessionId = 'native-existing'
  const resumed = cliArguments(request, '/pkg/agent-bridge.js', '/tmp/schema.json', '/tmp/output.json', 'native-existing')
  expect(resumed.slice(-4)).toEqual(['--model', 'claude-opus-5-5', '--resume', 'native-existing'])
})

it('builds exact new and resumed Codex invocations with native output schema and MCP configuration', async () => {
  const request = await fixture('codex'); request.model = 'codex-test-model'
  const argv = cliArguments(request, '/pkg/agent-bridge.js', '/tmp/schema.json', '/tmp/output.json', 'unused-local-id')
  expect(argv.slice(0, 2)).toEqual(['codex', 'exec']); expect(argv.at(-1)).toBe('Fix the bug')
  expect(argv).toContain('--dangerously-bypass-approvals-and-sandbox'); expect(argv).toContain('--skip-git-repo-check')
  expect(argv).not.toContain('unused-local-id')
  expect(argv[argv.indexOf('--output-last-message') + 1]).toBe('/tmp/output.json')
  expect(argv[argv.indexOf('--output-schema') + 1]).toBe('/tmp/schema.json')
  expect(argv.some(value => value === 'mcp_servers.dsh_superagent.args=["/pkg/agent-bridge.js"]')).toBe(true)
  request.sessionId = 'codex-native-id'
  const resumed = cliArguments(request, '/pkg/agent-bridge.js', '/tmp/schema.json', '/tmp/output.json', 'codex-native-id')
  expect(resumed.slice(0, 3)).toEqual(['codex', 'exec', 'resume'])
  expect(resumed.at(-2)).toBe('codex-native-id'); expect(resumed.at(-1)).toBe('Fix the bug')
})

it('runs Claude Code in the ticket directory, acknowledges a real spawn, and parses its native session and structured report', async () => {
  const request = await fixture('claude-code'), capture = join(request.directory, 'capture.json')
  process.env.CAPTURE = capture
  await executable(request.directory, 'claude', `
    const fs = require('node:fs')
    fs.writeFileSync(process.env.CAPTURE, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), ticket: process.env.DSH_SUPERAGENT_TICKET }))
    const session = process.argv.includes('--resume') ? process.argv[process.argv.indexOf('--resume') + 1] : 'claude-session-1'
    process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Inspecting regression' }] } }) + '\\n')
    process.stdout.write(JSON.stringify({ type: 'result', session_id: session, is_error: false, structured_output: { state: 'waiting', summary: 'Implemented and tested' } }) + '\\n')
  `)
  process.env.PATH = `${request.directory}:${path}`
  const started = vi.fn(), session = vi.fn(), output = vi.fn()
  const result = await runCli({ ...request, started, session, output })
  expect(output).toHaveBeenCalledWith(expect.stringContaining('Inspecting regression'))
  expect(started).toHaveBeenCalledOnce(); expect(session).toHaveBeenCalledWith('claude-session-1')
  expect(result).toEqual({ sessionId: 'claude-session-1', report: { state: 'waiting', summary: 'Implemented and tested' } })
  const recorded = JSON.parse(await readFile(capture, 'utf8')) as { argv: string[]; cwd: string; ticket: string }
  expect(recorded.cwd).toBe(request.directory); expect(recorded.ticket).toBe('ticket-1')
  expect(recorded.argv.at(-2)).toBe('--session-id'); expect(recorded.argv.at(-1)).toEqual(expect.any(String))
})

it('buffers fragmented Codex JSONL, captures thread.started, and reads the final structured message', async () => {
  const request = await fixture('codex'), output = join(request.temporaryDirectory, 'last-message.json')
  await executable(request.directory, 'codex', `
    const fs = require('node:fs')
    const file = process.argv[process.argv.indexOf('--output-last-message') + 1]
    process.stdout.write('{"type":"thread.star')
    setTimeout(() => {
      process.stdout.write('ted","thread_id":"codex-thread-9"}\\n{"type":"item.completed","item":{"type":"agent_message","text":"ignored fallback"}}\\n', () => {
        fs.writeFileSync(file, JSON.stringify({ state: 'ready', summary: 'PR is ready' }))
        process.exit(0)
      })
    }, 10)
  `)
  process.env.PATH = `${request.directory}:${path}`
  const session = vi.fn()
  const result = await runCli({ ...request, session })
  expect(session).toHaveBeenCalledWith('codex-thread-9')
  expect(result).toEqual({ sessionId: 'codex-thread-9', report: { state: 'ready', summary: 'PR is ready' } })
  expect(output).toContain(request.temporaryDirectory)
})

it.each(['claude-code', 'codex'] as const)('does not acknowledge delivery or invent a native session when %s cannot spawn', async agent => {
  const request = await fixture(agent); process.env.PATH = join(request.directory, 'missing')
  const started = vi.fn(), session = vi.fn()
  const error = await runCli({ ...request, started, session }).catch((error: unknown) => error)
  expect(error).toBeInstanceOf(Error)
  expect((error as Error).message).toMatch(new RegExp(`ENOENT|spawn ${agent === 'codex' ? 'codex' : 'claude'}`))
  expect(error).toMatchObject({ sessionId: undefined })
  expect(started).not.toHaveBeenCalled(); expect(session).not.toHaveBeenCalled()
})

it('surfaces nonzero exits and malformed structured output instead of treating them as success', async () => {
  const request = await fixture('claude-code')
  await executable(request.directory, 'claude', `process.stderr.write('provider failed'); process.exit(7)`)
  process.env.PATH = `${request.directory}:${path}`
  await expect(runCli(request)).rejects.toThrow('provider failed')
  await executable(request.directory, 'claude', `process.stdout.write(JSON.stringify({ session_id: 's1', structured_output: { state: 'ready' } }))`)
  await expect(runCli(request)).rejects.toThrow()
})

it('cancels the child process group and reports an aborted turn', async () => {
  const request = await fixture('codex'), controller = new AbortController()
  await executable(request.directory, 'codex', `setInterval(() => {}, 1000)`)
  process.env.PATH = `${request.directory}:${path}`
  await expect(runCli({ ...request, signal: controller.signal, started: () => controller.abort() })).rejects.toMatchObject({ aborted: true })
})

it.each(['claude-code', 'codex'] as const)('runs %s from an explicit executable path outside PATH', async agent => {
  const request = await fixture(agent)
  const name = agent === 'codex' ? 'codex custom' : 'claude custom'
  await executable(request.directory, name, agent === 'codex'
    ? `require('node:fs').writeFileSync(process.argv[process.argv.indexOf('--output-last-message') + 1], JSON.stringify({state:'ready', summary:'Explicit CLI ran'}))`
    : `process.stdout.write(JSON.stringify({structured_output:{state:'ready', summary:'Explicit CLI ran'}}))`)
  vi.stubEnv(agent === 'codex' ? 'DSH_CODEX_BIN' : 'DSH_CLAUDE_BIN', join(request.directory, name))
  const started = vi.fn()
  expect((await runCli({ ...request, started })).report?.summary).toBe('Explicit CLI ran')
  expect(started).toHaveBeenCalledOnce()
})

it('explains service PATH and override when the configured executable is missing', async () => {
  const request = await fixture('codex'), started = vi.fn()
  vi.stubEnv('DSH_CODEX_BIN', join(request.directory, 'missing-codex'))
  await expect(runCli({ ...request, started })).rejects.toThrow('set DSH_CODEX_BIN to an absolute CLI path')
  expect(started).not.toHaveBeenCalled()
})

it('also diagnoses a missing working directory without acknowledging delivery', async () => {
  const request = await fixture('codex'), started = vi.fn()
  vi.stubEnv('DSH_CODEX_BIN', process.execPath)
  request.directory = join(request.directory, 'missing-directory')
  await expect(runCli({ ...request, started })).rejects.toThrow('Check that the ticket directory exists')
  expect(started).not.toHaveBeenCalled()
})

it.each(['claude-code', 'codex'] as const)('passes a custom proxy to the %s child without mutating the service environment', async agent => {
  const request = await fixture(agent)
  const capture = join(request.directory, 'environment.json')
  vi.stubEnv('HTTPS_PROXY', 'http://inherited.invalid:80')
  vi.stubEnv('https_proxy', 'http://lowercase.invalid:80')
  await executable(request.directory, agent === 'codex' ? 'codex' : 'claude', `
    const fs = require('node:fs')
    fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify(process.env))
    const report = {state:'ready',summary:'Proxy environment captured'}
    if (process.argv.includes('--output-last-message')) fs.writeFileSync(process.argv[process.argv.indexOf('--output-last-message')+1], JSON.stringify(report))
    else process.stdout.write(JSON.stringify({structured_output:report}))
  `)
  process.env.PATH = `${request.directory}:${path}`
  await runCli({ ...request, proxy: { mode: 'custom', url: 'http://127.0.0.1:8118', noProxy: '.internal' } })
  const captured = JSON.parse(await readFile(capture, 'utf8')) as Record<string, string>
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) expect(captured[key]).toBe('http://127.0.0.1:8118')
  expect(captured.NO_PROXY).toBe('localhost,127.0.0.1,::1,.internal')
  expect(captured.no_proxy).toBe(captured.NO_PROXY)
  expect(captured.DSH_SUPERAGENT_TICKET).toBe('ticket-1')
  expect(process.env.HTTPS_PROXY).toBe('http://inherited.invalid:80')
})

it('clears both proxy casings in direct mode and preserves service values only in inherit mode', () => {
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) vi.stubEnv(key, 'http://old-proxy:80')
  vi.stubEnv('NO_PROXY', '.original')
  expect(cliEnvironment({mode:'inherit',url:'',noProxy:''})).toMatchObject({HTTP_PROXY:'http://old-proxy:80', NO_PROXY:'.original'})
  const direct = cliEnvironment({mode:'direct',url:'',noProxy:''})
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) expect(direct[key]).toBeUndefined()
  expect(direct.NO_PROXY).toBe('*'); expect(direct.no_proxy).toBe('*')
  expect(process.env.HTTP_PROXY).toBe('http://old-proxy:80')
})

it('writes a Codex strict schema and accepts null optional metadata', async () => {
  const request = await fixture('codex')
  await executable(request.directory, 'codex', `
    const fs = require('node:fs'), assert = require('node:assert/strict')
    const schema = JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf('--output-schema') + 1], 'utf8'))
    assert.deepEqual([...schema.required].sort(), Object.keys(schema.properties).sort())
    assert.equal(schema.additionalProperties, false)
    for (const key of ['human_action','question_for_trigger_id','pr_number','reply_to_trigger_id']) {
      assert.ok(JSON.stringify(schema.properties[key]).includes('null'))
    }
    fs.writeFileSync(process.argv[process.argv.indexOf('--output-last-message') + 1], JSON.stringify({state:'ready',summary:'Strict schema accepted',human_action:null,question_for_trigger_id:null,pr_number:null,reply_to_trigger_id:null}))
  `)
  vi.stubEnv('DSH_CODEX_BIN', join(request.directory, 'codex'))
  expect((await runCli(request)).report).toEqual({state:'ready',summary:'Strict schema accepted',human_action:null})
})

it('shows the Codex provider error instead of an unrelated stdin notice', async () => {
  const request = await fixture('codex')
  await executable(request.directory, 'codex', `
    process.stderr.write('Reading additional input from stdin...')
    process.stdout.write(JSON.stringify({type:'turn.failed',error:{message:'Invalid schema for response_format: missing human_action'}})+'\\n')
    process.exitCode = 1
  `)
  vi.stubEnv('DSH_CODEX_BIN', join(request.directory, 'codex'))
  await expect(runCli(request)).rejects.toThrow('Invalid schema for response_format: missing human_action')
})

it('keeps the Claude result after a transcript exceeds the bounded diagnostic buffer', async () => {
  const request = await fixture('claude-code')
  await executable(request.directory, 'claude', `
    process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'x'.repeat(5 << 20) }] } }) + '\\n')
    process.stdout.write(JSON.stringify({ type: 'result', session_id: 'long-conversation', structured_output: { state: 'waiting', summary: 'Long turn completed' } }) + '\\n')
  `)
  process.env.PATH = `${request.directory}:${path}`
  expect(await runCli(request)).toMatchObject({ sessionId: 'long-conversation', report: { summary: 'Long turn completed' } })
})
