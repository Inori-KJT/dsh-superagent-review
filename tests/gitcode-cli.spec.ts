import { execFile } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const exec = promisify(execFile)
const cli = resolve('scripts/gitcode-gh')
let directory: string
let server: Server
let base: string
let posted: string

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'gitcode-cli-'))
  const credentials = join(directory, 'credentials.json')
  writeFileSync(credentials, JSON.stringify({ token: 'test-token', login: 'agent-bot' }), { mode: 0o600 })
  posted = ''
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname.replace(/^\/api\/v5\//, '')
    const send = (value: unknown) => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(value))
    }
    if (url.searchParams.get('access_token') !== 'test-token') {
      res.statusCode = 401
      send({ error_message: 'bad token' })
      return
    }
    if (path === 'user') return send({ login: 'agent-bot', id: '696f2dc1a99181589b82dc97', email: 'agent@noreply.gitcode.com' })
    if (path === 'repos/acme/widgets') return send({ full_name: 'acme/widgets', default_branch: 'main' })
    if (path === 'repos/acme/widgets/collaborators/agent-bot/permission') return send({ access_level: 50, permission: 'admin' })
    if (path === 'repos/acme/widgets/issues/1') return send({ number: '1', title: 'Issue', user: { login: 'alice' } })
    if (path === 'repos/acme/widgets/issues') return send([{ number: '1', updated_at: '2026-11-01T00:00:00Z', user: { login: 'alice' } }])
    if (path === 'repos/acme/widgets/pulls') {
      if (req.method === 'POST') {
        let body = ''
        req.on('data', chunk => { body += chunk })
        req.on('end', () => {
          posted = body
          send({ number: 65, html_url: 'https://gitcode.com/acme/widgets/merge_requests/65' })
        })
        return
      }
      return send([{ number: 64, iid: 64, state: 'merged', merged_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-02T00:00:00Z',
        html_url: 'https://gitcode.com/acme/widgets/merge_requests/64', head: { ref: 'agent/fix', sha: 'abc' }, base: { ref: 'main' }, user: { login: 'agent-bot' } },
      { number: 65, iid: 65, state: 'closed', updated_at: '2026-11-03T00:00:00Z',
        html_url: 'https://gitcode.com/acme/widgets/merge_requests/65', head: { ref: 'agent/removed', sha: 'def' }, base: { ref: 'main' }, user: { login: 'agent-bot' } }])
    }
    if (path === 'repos/acme/widgets/pulls/64') return send({ number: 64, state: 'open', html_url: 'https://gitcode.com/acme/widgets/merge_requests/64',
      head: { ref: 'agent/fix', sha: 'abc' }, base: { ref: 'main' }, user: { login: 'agent-bot' } })
    if (path === 'repos/acme/widgets/pulls/64/comments') return send([{ id: '9', body: '@agent-bot fix', user: { login: 'alice' }, updated_at: '2026-11-02T00:00:00Z' }])
    if (path === 'repos/acme/widgets/pulls/65/comments') {
      res.statusCode = 404
      return send({ error_message: 'merge request not found' })
    }
    if (path === 'repos/acme/widgets/issues/comments') return send([])
    if (path === 'repos/acme/widgets/contents/README.md') return send({ encoding: 'base64', content: Buffer.from('# Widgets\n').toString('base64') })
    res.statusCode = 404
    send({ error_message: `unexpected ${path}` })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing test server address')
  base = `http://127.0.0.1:${address.port}/api/v5`
})

afterEach(async () => {
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  rmSync(directory, { recursive: true, force: true })
})

async function run(args: string[]): Promise<string> {
  const { stdout } = await exec(cli, args, { env: { ...process.env, GITCODE_API_BASE: base, GITCODE_CONFIG: join(directory, 'credentials.json') } })
  return stdout.trim()
}

async function runWithInput(args: string[], input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(cli, args, { env: { ...process.env, GITCODE_API_BASE: base, GITCODE_CONFIG: join(directory, 'credentials.json') } },
      (error, stdout) => { if (error) reject(error); else resolve(stdout.trim()) })
    child.stdin!.end(input)
  })
}

describe('GitCode gh compatibility', () => {
  it('verifies a token through /user, saves its API-reported login, and preserves old credentials on failure', async () => {
    const credentials = join(directory, 'credentials.json')
    writeFileSync(credentials, JSON.stringify({ token: 'old-token', login: 'old-account' }), { mode: 0o600 })
    expect(JSON.parse(await runWithInput(['auth', 'login', '--token-stdin', '--format', 'json'], 'test-token'))).toEqual({ login: 'agent-bot' })
    expect(JSON.parse(readFileSync(credentials, 'utf8'))).toEqual({ token: 'test-token', login: 'agent-bot' })
    expect(statSync(credentials).mode & 0o077).toBe(0)
    await expect(runWithInput(['auth', 'login', '--token-stdin'], 'bad-token')).rejects.toThrow('bad token')
    expect(JSON.parse(readFileSync(credentials, 'utf8'))).toEqual({ token: 'test-token', login: 'agent-bot' })
  })

  it('normalizes string identifiers and reads raw repository files through JSON responses', async () => {
    expect(await run(['api', 'user', '--jq', '.login'])).toBe('agent-bot')
    expect(await run(['api', 'repos/acme/widgets/issues/1', '--jq', '.number'])).toBe('1')
    expect(await run(['api', 'repos/acme/widgets/contents/README.md', '-H', 'Accept: application/vnd.github.raw'])).toBe('# Widgets')
  })

  it('combines Issues and PRs for notification-free polling and adds PR comment addresses', async () => {
    const issues = JSON.parse(await run(['api', 'repos/acme/widgets/issues?state=all&sort=updated&direction=asc&per_page=100'])) as Record<string, unknown>[]
    expect(issues).toHaveLength(3)
    expect(issues[1]).toMatchObject({ number: 64, merged: true, pull_request: {} })
    const comments = JSON.parse(await run(['api', 'repos/acme/widgets/issues/comments?sort=updated&direction=asc&per_page=100'])) as Record<string, unknown>[]
    expect(comments).toHaveLength(1)
    expect(comments[0]).toMatchObject({ id: 9, issue_url: `${base}/repos/acme/widgets/pulls/64`,
      html_url: 'https://gitcode.com/acme/widgets/merge_requests/64#note_9' })
  })

  it('creates and views PRs with GitCode fields', async () => {
    expect(await run(['pr', 'create', '--repo', 'acme/widgets', '--title', 'Fix', '--body', 'Details', '--head', 'agent/fix', '--base', 'main']))
      .toBe('https://gitcode.com/acme/widgets/merge_requests/65')
    expect(posted).toContain('title=Fix')
    expect(posted).toContain('head=agent%2Ffix')
    expect(JSON.parse(await run(['pr', 'view', '64', '--repo', 'acme/widgets', '--json', 'number,baseRefName,headRefName,url'])))
      .toEqual({ number: 64, baseRefName: 'main', headRefName: 'agent/fix', url: 'https://gitcode.com/acme/widgets/merge_requests/64' })
    expect(JSON.parse(await run(['pr', 'list', '--repo', 'acme/widgets']))).toEqual(expect.arrayContaining([
      expect.objectContaining({ number: 64, state: 'merged' }),
      expect.objectContaining({ number: 65, state: 'closed' }),
    ]))
  })

  it('provides the configured account to git without making the credential file broadly readable', async () => {
    expect(statSync(join(directory, 'credentials.json')).mode & 0o077).toBe(0)
    expect(await run(['auth', 'git-credential'])).toBe('username=agent-bot\npassword=test-token')
    chmodSync(join(directory, 'credentials.json'), 0o644)
    await expect(run(['api', 'user'])).rejects.toThrow('chmod 600')
  })
})
