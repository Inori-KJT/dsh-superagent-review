// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it } from 'vitest'
import { ExternalTranscriptRow, externalTranscriptDefinition as definition, EXTERNAL_TRANSCRIPT } from '../src/client/external-transcript.tsx'

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean }
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const event = (text: string, kind = 'dsh-superagent', form = 'notice') => ({
  type: 'user/message', seq: 12, time: 123, surfaceOp: 'append',
  data: { id: 'dsh-superagent:echo', role: 'user', source: { kind, form, summary: 'executor output' }, content: [{ type: 'text', text }] },
})

it.each(['Codex', 'Claude Code'])('projects restored and live %s notices as visible top-level Chat rows', backend => {
  const value = event(`[${backend}] output`)
  const parsed = JSON.parse(JSON.stringify(value))
  for (const input of [value, parsed]) {
    const match = definition.match(input as never)
    expect(match).toEqual({ id: value.data.id, role: 'start' })
    const start = { event: input, location: { kind: 'session' }, ...match }
    const state = definition.start({} as never, start as never, {} as never)
    const node = definition.buildViewNode!({ key: 'echo', id: 'echo', state, start } as never)
    expect(node).toMatchObject({ kind: EXTERNAL_TRANSCRIPT, target: 'chat', anchorSeq: 12, visibility: 'visible', groupTree: 'input', data: { text: `[${backend}] output` } })
  }
})
it('leaves human input, main-agent notices, relays and other producers to the host', () => {
  for (const value of [event('[Codex] output', 'user'), event('Settings saved'), event('[Codex] output', 'other'), event('[Codex] output', 'dsh-superagent', 'relay'), { ...event('[Codex] output'), surfaceOp: 'replace' }]) {
    expect(definition.match(value as never)).toBeNull()
  }
})
it('renders agent text, expandable tool diagnostics, plain input and malformed JSON without HTML execution', async () => {
  const container = document.createElement('div'); document.body.append(container)
  const root = createRoot(container)
  const show = async (text: string) => { await act(async () => root.render(<ExternalTranscriptRow node={{ data: { text } }} />)) }
  try {
    await show('[Codex] '+JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'核对完成：旧工单继续执行'}}))
    expect(container.textContent).toContain('核对完成：旧工单继续执行')
    expect(container.querySelector('details')).toBeNull()
    await show('[Codex] '+JSON.stringify({type:'item.completed',item:{type:'command_execution',aggregated_output:'<script>bad()</script>'}}))
    expect(container.querySelector('details summary')?.textContent).toContain('command_execution')
    expect(container.querySelector('pre')?.textContent).toContain('<script>bad()</script>')
    expect(container.querySelector('script')).toBeNull()
    await show('[Claude Code] 输入\n\nhello')
    expect(container.textContent).toContain('hello')
    await show('[Codex] {broken')
    expect(container.textContent).toContain('{broken')
  } finally { await act(async () => root.unmount()); container.remove() }
})

it('renders App Server completed assistant text and strict reports while retaining tool details', async () => {
  const container = document.createElement('div'); document.body.append(container)
  const root = createRoot(container)
  const show = async (item: object) => { await act(async () => root.render(<ExternalTranscriptRow node={{ data: { text: '[Codex] '+JSON.stringify({method:'item/completed',params:{threadId:'t',turnId:'turn',item}}) } }} />)) }
  try {
    await show({type:'agentMessage',phase:'commentary',text:'正在检查回显'})
    expect(container.textContent).toContain('正在检查回显'); expect(container.querySelector('details')).toBeNull()
    await show({type:'agentMessage',phase:'final_answer',text:JSON.stringify({state:'ready',summary:'回显已修复'})})
    expect(container.textContent).toMatchInlineSnapshot(`"Codex助手回显已修复"`);expect(container.textContent).not.toContain('"state"')
    await show({type:'commandExecution',command:'git status',aggregatedOutput:'clean'})
    expect(container.querySelector('summary')?.textContent).toContain('commandExecution')
    expect(container.querySelector('pre')?.textContent).toContain('git status')
    expect(container.querySelector('pre')?.textContent).toContain('clean')
  } finally { await act(async () => root.unmount()); container.remove() }
})
