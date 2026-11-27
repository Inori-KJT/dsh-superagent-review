import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Commands } from '../src/infra/commands.ts'
import { signoff } from '../src/app/pr-workflow.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'
import { PipelineClient } from '../src/app/tools/pipeline.ts'
import { KV } from '../src/kv.ts'

let h: Host
beforeEach(async () => {
  h = await startRuntime((store) => {
    const s = store.settings()
    store.saveSettings({
      ...s,
      executor: {
        ...s.executor,
        reviewer: { provider: 'fixture', model: 'reader' },
        reviewApprovers: ['alice', 'bob', 'agent-bot'],
      },
    })
  })
})
afterEach(async () => {
  await h.stop()
})
async function scenario(file = 'auth.ts') {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('pr-review', '@bot fix the settings refresh'))
  const dir = ticket.execution!.directory
  mkdirSync(dir, { recursive: true })
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=Author', '-c', 'user.email=writer@example.test', ...args], {
      cwd: dir,
      encoding: 'utf8',
    }).trim()
  git('init', '-q')
  function commit(body: string) {
    writeFileSync(join(dir, file), body)
    git('add', file)
    git('commit', '-qm', 'revision')
    return git('rev-parse', 'HEAD')
  }
  const base = commit('export const accept = false\n')
  const pr = {
    number: 7,
    title: 'Fix login',
    state: 'open',
    html_url: 'https://github.com/acme/widgets/pull/7',
    user: { login: 'agent-bot' },
    base: { sha: base },
    head: {
      sha: commit('export const accept = true\n'),
      ref: 'agent/' + ticket.execution!.name,
      repo: { full_name: 'acme/widgets' },
    },
  }
  const comments: Array<{ body: string; user: { login: string; type?: string } }> = []
  const ci: Array<{ name: string; status: string; conclusion: string }> = []
  let defect = true
  const calls: string[] = []
  Object.assign(h.ctx.llm, {
    stream: async function* (req: { system: string; tools: unknown[]; model: string }) {
      expect(req.tools).toEqual([])
      expect(req.model).toBe('reader')
      calls.push(req.system)
      const finding = { file, line: 1, problem: 'Unconditional acceptance', consequence: 'Access check lost' }
      const json = req.system.startsWith('Verify')
        ? { confirmed: defect ? [0] : [] }
        : { risk: 'ordinary', findings: defect ? [finding] : [] }
      yield { type: 'text-delta', text: JSON.stringify(json) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })
  vi.mocked(Commands.prototype.run).mockImplementation(async (program, args, cwd) => {
    if (program === 'git') return execFileSync('git', args, { cwd: cwd ?? dir, encoding: 'utf8' })
    return '{}'
  })
  vi.mocked(Commands.prototype.gh).mockImplementation(async (args) => {
    const path = args[1]!
    if (path.endsWith('pulls/7')) return structuredClone(pr)
    if (path.includes('comments?')) return [comments]
    if (path.includes('check-runs')) return [{ check_runs: ci }]
    if (path.includes('statuses?')) return [[]]
    throw new Error('Unexpected platform request ' + path)
  })
  let clock = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(() => clock)
  const workflow = () => h.runtime.reviews.get(ticket.id)!
  async function step() {
    clock += 600000
    h.runtime.reviews.kick()
    await h.runtime.reviews.idle()
    return workflow()
  }
  const submit = () =>
    h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Unit tests passed', pr_number: 7 })
  const deliver = () =>
    h.runTool(h.runtime.masterId, 'orchestrator_reply', { purpose: 'result', ticket_id: ticket.id, text: 'Verified.' })
  const approve = (login: string) =>
    comments.push({ user: { login }, body: signoff(workflow()) + ' tests/refresh passed for this commit' })
  return {
    ticket,
    sessionId,
    ci,
    workflow,
    submit,
    deliver,
    step,
    approve,
    pr,
    base,
    calls,
    comments,
    fix: (body: string, broken = false) => {
      defect = broken
      pr.head.sha = commit(body)
    },
  }
}
it('previews a committed change and runs an independent review, fix, incremental re-review and two-person exact-head release', async () => {
  const s = await scenario()
  expect(
    await h.runTool(s.sessionId, 'orchestrator_pre_review', { base_sha: s.base, test_evidence: 'unit smoke' })
  ).toMatchObject({ head: s.pr.head.sha, risk: 'high' })
  expect(await s.submit()).toMatchObject({ phase: 'queued' })
  await expect(s.deliver()).rejects.toThrow(/incomplete/)
  expect(await s.step()).toMatchObject({ phase: 'fix', repairs: 1 })
  const notes = () => h.runtime.store.tickets.get(s.ticket.id)!.inputs.filter((i) => i.kind === 'note')
  expect(notes().some((n) => n.text.includes('Unconditional acceptance'))).toBe(true)
  await s.submit()
  await s.step()
  expect(notes().filter((n) => n.text.includes('Unconditional acceptance'))).toHaveLength(1)
  s.fix('export const accept = (checked: boolean) => checked\n')
  await s.submit()
  expect(await s.step()).toMatchObject({ phase: 'approval', required: 2, repairs: 1 })
  expect(s.workflow().rounds.at(-1)?.checks).toContain('Incremental diff reviewed')
  s.approve('agent-bot')
  s.approve('outsider')
  s.approve('alice')
  s.approve('alice')
  expect((await s.step()).approvals).toHaveLength(1)
  await expect(s.deliver()).rejects.toThrow(/incomplete/)
  s.approve('bob')
  expect(await s.step()).toMatchObject({ phase: 'ready' })
  expect((await h.api('GET', 'review-operations')).body).toEqual(
    expect.arrayContaining([expect.objectContaining({ workflow: expect.objectContaining({ phase: 'ready' }) })])
  )
  await s.deliver()
  s.fix('export const accept = (ok: boolean) => ok\n')
  await expect(s.deliver()).rejects.toThrow(/changed/)
  expect(await s.step()).toMatchObject({ phase: 'queued', approvals: [] })
})
it('caps automated fixes at three and asks two people to resolve remaining findings', async () => {
  const s = await scenario()
  for (let i = 0; i < 3; i++) {
    await s.submit()
    expect(await s.step()).toMatchObject({ phase: 'fix', repairs: i + 1 })
    s.fix('export const accept = true // ' + i + '\n', true)
  }
  await s.submit()
  expect(await s.step()).toMatchObject({ phase: 'manual', required: 2, repairs: 3 })
})
it('never publishes an old verdict after a push during inference', async () => {
  const s = await scenario()
  await s.submit()
  const gate = Promise.withResolvers<void>(),
    entered = Promise.withResolvers<void>()
  Object.assign(h.ctx.llm, {
    stream: async function* () {
      entered.resolve()
      await gate.promise
      yield { type: 'text-delta', text: '{"risk":"ordinary","findings":[]}' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })
  const pending = s.step()
  await entered.promise
  s.fix('export const accept = false // fixed\n')
  gate.resolve()
  await pending
  expect(s.workflow()).toMatchObject({ phase: 'queued', head: s.pr.head.sha, rounds: [] })
  expect(h.runtime.store.get(KV.workflow(s.ticket.id))?.repairs).toBe(0)
})
it('skips pipeline verification for a reviewed PR outside the selected repositories', async () => {
  const s = await scenario()
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, pipeline: { ...settings.pipeline, verification: true,
    defaultPipeline: 'smoke', verificationRepositories: ['acme/another'] } })
  await s.submit()
  expect(s.workflow().pipeline).toBeUndefined()
})

it('keeps a worktable submission durable, reconciles ambiguous submissions explicitly and invalidates pre-pipeline sign-off', async () => {
  const s = await scenario()
  s.fix('export const accept = (ok: boolean) => ok\n')
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({
    ...settings,
    pipeline: { ...settings.pipeline, verification: true, defaultPipeline: 'smoke', defaultEnvironments: ['A', 'B'] },
  })
  const run = vi.spyOn(PipelineClient.prototype, 'run').mockRejectedValueOnce(new Error('Lost response')).mockResolvedValue({
    ok: true,
    accepted: true,
    runId: 'run-1',
    pipelineId: 'smoke',
    pipelineName: 'Smoke',
  })
  const status = vi
    .spyOn(PipelineClient.prototype, 'status')
    .mockResolvedValueOnce({ state: 'running', source: 'live' })
    .mockResolvedValue({ state: 'finished', status: 'success', source: 'history' })
  await s.submit()
  await s.step()
  s.approve('alice')
  s.approve('bob')
  expect(await s.step()).toMatchObject({ pipeline: { state: 'submitting' }, lastError: 'Lost response' })
  expect(await s.step()).toMatchObject({ pipeline: { state: 'submitting' } })
  expect(run).toHaveBeenCalledTimes(1)
  const retry = 'review-operations/' + s.ticket.id + '/retry-pipeline'
  expect((await h.api('POST', retry, { challenge: s.workflow().challenge })).status).toBe(200)
  expect(await s.step()).toMatchObject({ pipeline: { runId: 'run-1', state: 'running' } })
  expect(run).toHaveBeenLastCalledWith('smoke', { branch: s.pr.head.sha })
  expect(await s.step()).toMatchObject({ pipeline: { state: 'running' } })
  expect(await s.step()).toMatchObject({ phase: 'approval', pipeline: { state: 'passed' }, approvals: [] })
  expect(status).toHaveBeenCalledWith('run-1')
  expect((await s.step()).approvals).toHaveLength(0)
  await expect(s.deliver()).rejects.toThrow(/incomplete/)
  s.approve('alice')
  s.approve('bob')
  expect(await s.step()).toMatchObject({ phase: 'ready' })
  expect(run).toHaveBeenCalledTimes(2)
})
it('requires a distinct alternate when the known writer model matches the reviewer', async () => {
  const s = await scenario()
  Object.assign(h.agents.get(s.sessionId)!.session, { requestHeader: () => ({ config: { model: 'reader' } }) })
  await expect(s.submit()).rejects.toThrow(/different alternate/)
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({
    ...settings,
    executor: { ...settings.executor, alternateReviewer: { provider: 'fixture', model: 'reader-2' } },
  })
  expect(await s.submit()).toMatchObject({ phase: 'queued' })
  expect(s.workflow().model.model).toBe('reader-2')
})

it('releases low-risk documentation only with successful native CI on its current commit', async () => {
  const s = await scenario('README.md')
  s.fix('Document the verified behavior.\n')
  s.ci.push({ name: 'docs', status: 'completed', conclusion: 'success' })
  await s.submit()
  expect(await s.step()).toMatchObject({ required: 0 })
  expect(await s.step()).toMatchObject({ phase: 'ready', approvals: [] })
  s.ci.length = 0
  await expect(s.deliver()).rejects.toThrow(/requires successful CI/)
})
it('checks GitCode PR conversation evidence and requires a fresh sign-off after the target base moves', async () => {
  const s = await scenario('README.md')
  const source = h.runtime.context({ kind: 'github', health: ['github'] })
  source.deployment.github.platform = 'gitcode'
  s.pr.html_url = 'https://gitcode.com/acme/widgets/merge_requests/7'
  s.fix('Document tested behavior.\n')
  await s.submit()
  expect(await s.step()).toMatchObject({ phase: 'approval', required: 1 })
  s.approve('alice')
  expect(await s.step()).toMatchObject({ phase: 'ready' })
  const paths = vi.mocked(Commands.prototype.gh).mock.calls.map(([args]) => args[1])
  expect(paths).toContain('repos/acme/widgets/pulls/7/comments?per_page=100')
  expect(paths.some((p) => p?.includes('check-runs'))).toBe(false)
  s.pr.base.sha = s.pr.head.sha
  await expect(s.deliver()).rejects.toThrow(/changed/)
  expect(await s.step()).toMatchObject({ phase: 'queued', approvals: [], base: s.pr.base.sha })
})
