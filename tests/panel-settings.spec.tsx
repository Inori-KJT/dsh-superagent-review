// @vitest-environment jsdom
// The Settings groups, drafts, save bars and history.
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { Fields } from '../src/client/settings-kit.tsx'
import { expect, it, onTestFinished } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { usePanel, mount, remount, settle, all, find, tab, click, type, text, field } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()
it('keeps a person\'s own value where another save changed the same setting, and says so', async () => {
  await mount()
  await click(zh['tab.execution'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  await type(field<HTMLInputElement>(zh.maxWorkers), '6')
  server.settings = { ...server.settings, executor: { ...server.settings.executor, maxWorkers: 4 } }
  server.revisions.executor = 1
  await click(zh.save)
  expect(document.querySelector('.dt-savebar [role="alert"]')?.textContent).toBe(zh.saveConflict)
  expect(field<HTMLInputElement>(zh.maxWorkers).value).toBe('6')
  await click(zh.save)
  expect(server.settings.executor.maxWorkers).toBe(6)
})

it('saves the Eval block on the Policy settings and the Executor with its execution environment on the Execution settings, each against its own revision', async () => {
  await mount()
  await click(zh['tab.eval'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  await click(zh['mode.auto'])
  await type(field<HTMLInputElement>(zh.evalTimeout), '180')
  const [provider, model] = all('.dt-model input')
  await type(provider as HTMLInputElement, 'worker-provider'); await type(model as HTMLInputElement, 'worker-model')
  await click(zh.save)
  expect(server.settings.eval).toEqual({ mode: 'auto', timeoutSeconds: 180, model: { provider: 'worker-provider', model: 'worker-model' } })
  await click(find(zh['promptPart.runtime/work'], '.dt-settings-link'))
  await type(field<HTMLInputElement>(zh.maxWorkers), '5')
  // An empty root uses the default directory, which the field names instead of looking set.
  expect(field<HTMLInputElement>(zh.executionDirectory).closest('.dt-field')!.querySelector('small')?.textContent).toBe('留空时用 /srv/dsh-superagent/work')
  await type(field<HTMLInputElement>(zh.executionDirectory), '/srv/work')
  // A variable picked from the list goes where the caret is in the prepare command.
  const prepare = field<HTMLTextAreaElement>(zh.prepareCommand)
  await type(prepare, 'git worktree add ')
  prepare.setSelectionRange(17, 17)
  await click('可用的环境变量 3')
  expect(all('.dt-table tbody tr').map(row => row.textContent)).toEqual(['DSH_SUPERAGENT_DIR工单的执行目录执行器', 'DSH_SUPERAGENT_NAME工单短名执行器',
    'DSH_SUPERAGENT_GITHUB_REPOSITORY仓库GitHub · 已关闭'])
  await click('DSH_SUPERAGENT_DIR')
  expect(field<HTMLTextAreaElement>(zh.prepareCommand).value).toBe('git worktree add "$DSH_SUPERAGENT_DIR"')
  await type(field<HTMLInputElement>(zh.blockedCommands), 'gh-personal  gh.other')
  const [workerProvider, workerModel, effort] = all('.dt-model input')
  await type(workerProvider as HTMLInputElement, 'worker-provider'); await type(workerModel as HTMLInputElement,
    'worker-model'); await type(effort as HTMLInputElement, 'high')
  expect([...document.querySelectorAll('#dt-worker-model-efforts option')].map(option => option.getAttribute('value'))).toEqual(['high'])
  await click(zh.save)
  expect(server.settings.executor).toEqual({ agent: 'dsh', agentModel: '', proxy: { mode: 'inherit', url: '', noProxy: '' }, maxWorkers: 5, directory: '/srv/work',
    prepare: 'git worktree add "$DSH_SUPERAGENT_DIR"', blockedCommands: ['gh-personal', 'gh.other'], model: { provider: 'worker-provider',
      model: 'worker-model', reasoningEffort: 'high' } })
  expect(server.requests.filter(request => request.method === 'PUT').map(request => request.path)).toEqual(['settings/eval',
    'settings/executor'])
})

it('loads configuration history on demand with localized changes, Source field labels and notified Tickets', async () => {
  server.history = { current: 3, policyVersion: 'abcdef1234567890', items: [{ revision: 3, savedAt: '2026-09-22T00:00:00Z',
    source: 'sync', policyVersion: 'abcdef1234567890', policyChanged: true, notified: [{ id: 't1', title: '修复回归' }], block: 'policy',
    changes: [{ code: 'mode', from: 'off', to: 'observe' }, { code: 'sourceRowsAdded', source: 'feishu', field: 'allowed', items: ['Bob'],
      part: true }, { code: 'sourceField', source: 'feishu', field: 'syncChat', from: '', to: 'oc_team', part: true }] }] }
  await mount()
  await click(zh['tab.eval'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  expect(server.requests.some(request => request.path === 'policy/history')).toBe(false)
  await click(zh.configHistory)
  for (const expected of ['第 3 次保存 · 从群同步', '生成策略版本 abcdef12', '接单模式：关闭 → 仅观察', '飞书 · 能发起工作的飞书用户 新增：Bob', '飞书 · 同步来源群：未设置 → oc_team',
    '因策略变更通知了 1 个进行中的工单：修复回归']) expect(text()).toContain(expected)
})

it('loads all pipelines into one input, filters them by the typed text, and saves the chosen pipeline id', async () => {
  await mount()
  await click(zh['tab.execution'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  expect(server.requests.filter(request => request.path === 'pipelines')).toHaveLength(1)
  const combo = field<HTMLInputElement>(zh.pipelineDefault)
  const options = () => all('.dt-pipeline-option').map(option => option.textContent)
  expect(combo.value).toBe('')
  expect(options()).toEqual([])
  await act(async () => { combo.focus() })
  await settle()
  expect(options()).toEqual(['未配置默认', '部署验证（pl-deploy）· 3 个阶段', '回归验证（pl-regression）· 2 个阶段',
    'Smoke Pipeline（pl-smoke）· 1 个阶段'])
  await type(combo, 'REGRESSION')
  expect(options()).toEqual(['未配置默认', '回归验证（pl-regression）· 2 个阶段'])
  await click('回归验证（pl-regression）· 2 个阶段')
  expect(options()).toEqual([])
  expect(combo.value).toBe('回归验证（pl-regression）· 2 个阶段')
  await click(zh.save)
  expect(server.settings.pipeline.defaultPipeline).toBe('pl-regression')
  const saved = server.requests.find(request => request.method === 'PUT' && request.path === 'settings/pipeline')
  expect(saved?.body).toMatchObject({ value: { defaultPipeline: 'pl-regression' } })
})

it('moves through the pipeline list with the arrow keys, chooses with Enter and reverts with Escape', async () => {
  await mount()
  await click(zh['tab.execution'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  const combo = field<HTMLInputElement>(zh.pipelineDefault)
  const key = async (name: string) => {
    await act(async () => { combo.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })) })
    await settle()
  }
  // Closed: the arrows open the list without changing the text; Enter picks the highlighted row.
  await key('ArrowDown')
  expect(all('.dt-pipeline-option').map(option => option.textContent)).toEqual(['未配置默认', '部署验证（pl-deploy）· 3 个阶段',
    '回归验证（pl-regression）· 2 个阶段', 'Smoke Pipeline（pl-smoke）· 1 个阶段'])
  expect(combo.value).toBe('')
  await key('ArrowDown')
  await key('Enter')
  expect(all('.dt-pipeline-option')).toEqual([])
  expect(combo.value).toBe('部署验证（pl-deploy）· 3 个阶段')
  // Escape closes the list and drops the typed filter without touching the chosen value.
  await act(async () => { combo.focus() })
  await settle()
  await type(combo, 'xyz')
  expect(all('.dt-pipeline-option').map(option => option.textContent)).toEqual(['未配置默认'])
  await key('Escape')
  expect(all('.dt-pipeline-option')).toEqual([])
  expect(combo.value).toBe('部署验证（pl-deploy）· 3 个阶段')
  // Clicking the already-focused input opens the list again.
  await click(combo)
  expect(all('.dt-pipeline-option')).not.toEqual([])
  await key('Escape')
  await click(zh.discard)
  expect(combo.value).toBe('')
})

it('keeps a legacy exact-name or removed default shown without rewriting it until a person chooses another value', async () => {
  server.settings = { ...server.settings, pipeline: { ...server.settings.pipeline, defaultPipeline: '回归验证' } }
  await mount()
  await click(zh['tab.execution'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  const combo = field<HTMLInputElement>(zh.pipelineDefault)
  expect(combo.value).toBe('回归验证（pl-regression）· 2 个阶段')
  expect(all('.dt-savebar')).toHaveLength(0)
  await act(async () => { combo.focus() })
  await settle()
  await click('未配置默认')
  expect(combo.value).toBe('')
  await click(zh.save)
  expect(server.settings.pipeline.defaultPipeline).toBe('')
  server.settings = { ...server.settings, pipeline: { ...server.settings.pipeline, defaultPipeline: 'removed-pipeline' } }
  server.revisions.pipeline = (server.revisions.pipeline ?? 0) + 1
  await remount()
  await click(zh['tab.execution'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  const removed = field<HTMLInputElement>(zh.pipelineDefault)
  expect(removed.value).toBe('removed-pipeline（当前配置；不在流水线列表中）')
  await act(async () => { removed.focus() })
  await settle()
  await type(removed, 'smoke')
  expect(all('.dt-pipeline-option').map(option => option.textContent))
    .toEqual(['未配置默认', 'removed-pipeline（当前配置；不在流水线列表中）', 'Smoke Pipeline（pl-smoke）· 1 个阶段'])
})

it('reports a pipeline catalog failure and reloads it without losing the current setting', async () => {
  server.settings = { ...server.settings, pipeline: { ...server.settings.pipeline, defaultPipeline: 'pl-deploy' } }
  server.pipelineError = 'worktable stopped'
  await mount()
  await click(zh['tab.execution'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  expect(text()).toContain('无法加载流水线列表，仍保留当前配置：worktable stopped')
  const combo = field<HTMLInputElement>(zh.pipelineDefault)
  expect(combo.disabled).toBe(true)
  expect(combo.value).toBe('pl-deploy')
  server.pipelineError = undefined
  await click(zh.pipelineReload)
  expect(combo.disabled).toBe(false)
  expect(combo.value).toBe('部署验证（pl-deploy）· 3 个阶段')
  expect(server.settings.pipeline.defaultPipeline).toBe('pl-deploy')
})

it('toggles several default nodes in the nodes picker, keeps the list open, and saves the ids', async () => {
  await mount()
  await click(zh['tab.execution'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  expect(server.requests.filter(request => request.path === 'pipeline-nodes')).toHaveLength(1)
  const combo = field<HTMLInputElement>(zh.pipelineNodes)
  const options = () => all('.dt-pipeline-option').map(option => option.textContent)
  expect(combo.value).toBe('')
  await act(async () => { combo.focus() })
  await settle()
  expect(options()).toEqual(['节点A（node-a）· 10.0.0.1', '节点B（node-b）· 10.0.0.2', 'GPU 节点C（node-c）· 10.0.0.3'])
  await click('节点A（node-a）· 10.0.0.1')
  // 多选：点选后列表保持打开，已选项带对勾，可继续筛选再选
  expect(options()).toEqual(['✓节点A（node-a）· 10.0.0.1', '节点B（node-b）· 10.0.0.2', 'GPU 节点C（node-c）· 10.0.0.3'])
  await type(combo, 'gpu')
  expect(options()).toEqual(['GPU 节点C（node-c）· 10.0.0.3'])
  await click('GPU 节点C（node-c）· 10.0.0.3')
  expect(options()).toEqual(['✓GPU 节点C（node-c）· 10.0.0.3'])
  expect(combo.value).toBe('gpu')
  await act(async () => { combo.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
  expect(options()).toEqual([])
  expect(combo.value).toBe('节点A（node-a）· 10.0.0.1、GPU 节点C（node-c）· 10.0.0.3')
  expect(all('.dt-node-chip').map(chip => chip.textContent))
    .toEqual(['节点A（node-a）· 10.0.0.1✕', 'GPU 节点C（node-c）· 10.0.0.3✕'])
  await click(zh.save)
  expect(server.settings.pipeline.defaultEnvironments).toEqual(['node-a', 'node-c'])
  const saved = server.requests.find(request => request.method === 'PUT' && request.path === 'settings/pipeline')
  expect(saved?.body).toMatchObject({ value: { defaultEnvironments: ['node-a', 'node-c'] } })
})

it('shows the current run and refreshes released verification nodes without discarding the selection', async () => {
  server.settings.pipeline.defaultEnvironments = ['node-a', 'node-b']
  server.nodes = server.nodes.map(node => ({ ...node, runId: node.id === 'node-a' ? 'run-42' : null }))
  await mount()
  await click(zh['tab.execution'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  const chips = () => all('.dt-node-chip').map(chip => chip.textContent)
  expect(chips()[0]).toContain('占用中 · run-42')
  expect(chips()[1]).toContain('空闲')
  server.nodes[0]!.runId = null
  await click(zh.pipelineNodesReload)
  expect(chips()[0]).toContain('空闲')
  expect(chips()).toHaveLength(2)
})

it('removes a default node with its chip, including one the node list no longer knows', async () => {
  server.settings = { ...server.settings, pipeline: { ...server.settings.pipeline, defaultEnvironments: ['node-b', 'gone-node'] } }
  await mount()
  await click(zh['tab.execution'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  const combo = field<HTMLInputElement>(zh.pipelineNodes)
  expect(combo.value).toBe('节点B（node-b）· 10.0.0.2、gone-node（当前配置；不在节点列表中）')
  // 点一次 gone-node 的移除钮即可清掉；列表外 id 同样以胶囊展示与移除
  await click(zh.pipelineNodeRemove.replace('{node}', 'gone-node'))
  expect(combo.value).toBe('节点B（node-b）· 10.0.0.2')
  await act(async () => { combo.focus() })
  await settle()
  const options = () => all('.dt-pipeline-option').map(option => option.textContent)
  // 列表外 id 从配置移除后不再出现在下拉中；已选节点带对勾，再点一次即取消
  expect(options()).toEqual(['节点A（node-a）· 10.0.0.1', '✓节点B（node-b）· 10.0.0.2', 'GPU 节点C（node-c）· 10.0.0.3'])
  await click('✓节点B（node-b）· 10.0.0.2')
  expect(options()).toEqual(['节点A（node-a）· 10.0.0.1', '节点B（node-b）· 10.0.0.2', 'GPU 节点C（node-c）· 10.0.0.3'])
  expect(combo.value).toBe('')
  await click(zh.save)
  expect(server.settings.pipeline.defaultEnvironments).toEqual([])
})

it('saves the default deploy strategy typed into its field', async () => {
  await mount()
  await click(zh['tab.execution'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  const strategy = field<HTMLInputElement>(zh.pipelineDefaultStrategy)
  expect(strategy.value).toBe('')
  await type(strategy, 'xds-1.2')
  await click(zh.save)
  expect(server.settings.pipeline.defaultStrategy).toBe('xds-1.2')
  const saved = server.requests.find(request => request.method === 'PUT' && request.path === 'settings/pipeline')
  expect(saved?.body).toMatchObject({ value: { defaultStrategy: 'xds-1.2' } })
})

it('toggles automatic PR verification on the Execution settings and saves it into the pipeline block', async () => {
  await mount()
  await click(zh['tab.execution'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  expect(text()).toContain(zh.pipelinePrVerification)
  const prSwitch = () => document.querySelector(`button[role="switch"][aria-label="${zh.pipelinePrVerification}"]`)!
  // The hint rides on the field's info button as its label.
  expect(prSwitch().closest('.dt-field')!.querySelector('.dt-info')?.getAttribute('aria-label')).toBe(zh.pipelinePrVerificationHint)
  expect(prSwitch().getAttribute('aria-checked')).toBe('false')
  await click(prSwitch() as HTMLElement)
  expect(prSwitch().getAttribute('aria-checked')).toBe('true')
  await click(zh.save)
  expect(server.settings.pipeline.prVerification).toBe(true)
  const saved = server.requests.find(request => request.method === 'PUT' && request.path === 'settings/pipeline')
  expect(saved?.body).toMatchObject({ value: { prVerification: true } })
})

it('reports a node list failure and reloads it without losing the current nodes', async () => {
  server.settings = { ...server.settings, pipeline: { ...server.settings.pipeline, defaultEnvironments: ['node-a'] } }
  server.nodeError = 'worktable stopped'
  await mount()
  await click(zh['tab.execution'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  expect(text()).toContain('无法加载节点列表，仍保留当前配置：worktable stopped')
  const combo = field<HTMLInputElement>(zh.pipelineNodes)
  expect(combo.disabled).toBe(true)
  expect(combo.value).toBe('node-a')
  server.nodeError = undefined
  await click(zh.pipelineNodesReload)
  expect(combo.disabled).toBe(false)
  expect(combo.value).toBe('节点A（node-a）· 10.0.0.1')
  expect(server.settings.pipeline.defaultEnvironments).toEqual(['node-a'])
})

it('shows save and discard only while a settings block has edits, at the end of that block', async () => {
  await mount()
  await click(zh['tab.execution'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  expect(all('.dt-savebar')).toHaveLength(0)
  await type(field<HTMLInputElement>(zh.maxWorkers), '6')
  expect(all('.dt-savebar')).toHaveLength(1)
  await type(field<HTMLInputElement>(zh.maxWorkers), '3')
  expect(all('.dt-savebar')).toHaveLength(0)
  await type(field<HTMLInputElement>(zh.maxWorkers), '6')
  await click(zh.discard)
  expect(all('.dt-savebar')).toHaveLength(0)
  // A save submitted from a field keeps the focus there; one from the bar hands it to the block when the bar closes.
  const workers = field<HTMLInputElement>(zh.maxWorkers)
  await type(workers, '5')
  workers.focus()
  await act(async () => { workers.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }); await settle()
  expect(server.settings.executor.maxWorkers).toBe(5)
  expect(document.activeElement).toBe(workers)
  await type(workers, '4')
  const save = find(zh.save)
  save.focus()
  await click(save)
  expect(all('.dt-savebar')).toHaveLength(0)
  expect(document.activeElement).toBe(workers.form)
  await click(find(zh['term.source'], '.dt-settings-link'))
  expect(all('.dt-savebar')).toHaveLength(0)
  const github = all('.dt-card').find(card => card.querySelector('.dt-card-title')?.textContent === 'GitHub')!
  await type(field<HTMLInputElement>('智能体的平台 CLI'), 'gh-other')
  expect(github.lastElementChild!.classList.contains('dt-savebar')).toBe(true)
  // The agent CLI is read by setup, so the bar warns that saving restarts dsh-superagent and interrupts running work.
  expect(github.lastElementChild!.textContent).toContain('2 个进行中的派工会中断')
})

it('gives the focus back to the field that had it once a block\'s save ends', async () => {
  const container = document.createElement('div'); document.body.append(container)
  const root = createRoot(container)
  onTestFinished(() => { act(() => { root.unmount() }); container.remove() })
  const render = (disabled: boolean) => act(async () => { root.render(<Fields disabled={disabled}><input aria-label="value" /></Fields>) })
  await render(false)
  const input = container.querySelector('input')!
  input.focus()
  await render(true)
  // jsdom does not blur a control when it becomes disabled; move focus away manually.
  const elsewhere = document.createElement('button'); document.body.append(elsewhere); elsewhere.focus(); elsewhere.remove()
  expect(document.activeElement).toBe(document.body)
  await render(false)
  expect(document.activeElement).toBe(input)
})

it('lists the settings groups stages first, opens each stage\'s group from its status, and returns to the last group opened',
  async () => {
  await mount()
  await click(tab(zh['tab.settings']))
  expect(all('.dt-settings-link').map(link => link.textContent)).toEqual(['来源', '评估', '执行', '提示词', '部署'])
  expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(zh['term.source'])
  for (const [tab, group] of [['来源', '来源'], ['评估', '评估'], ['执行', '执行']] as const) {
    await click(find(tab, '[role="tab"]'))
    await click(find(zh['tab.settings'], '.dt-status-head button'))
    expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(group)
  }
  // The Trigger stage has no settings, so its status offers none.
  await click(tab(zh['tab.trigger']))
  expect(all('.dt-status-head button').map(button => button.textContent)).not.toContain(zh['tab.settings'])
  await click(tab(zh['tab.settings']))
  expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(zh['promptPart.runtime/work'])
  await click(tab(zh['tab.trigger']))
  await remount()
  await click(tab(zh['tab.settings']))
  expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(zh['promptPart.runtime/work'])
})
