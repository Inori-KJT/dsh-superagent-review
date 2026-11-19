/** External CLI transcripts use their own Chat rows: ordinary injected context is hidden by the host. */
import type { Context } from '@deepseek-ai/cordis'
import type { ConversationNodeDefinition } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'

interface Transcript { text: string }
declare module '@deepseek-ai/dsh-client-ui-chat/client' {
  interface ChatNodeDataMap { 'dsh-superagent-external-transcript': Transcript }
}
export const EXTERNAL_TRANSCRIPT = 'dsh-superagent-external-transcript'

/** Project persisted external executor notices without rewriting history or claiming human/model attribution. */
export const externalTranscriptDefinition: ConversationNodeDefinition<Transcript> = {
  kind: EXTERNAL_TRANSCRIPT,
  target: 'chat',
  match: event => {
    if (event.type !== 'user/message' || event.surfaceOp !== 'append') return null
    const message = event.data
    if (message.source.kind !== 'dsh-superagent' || message.source.form !== 'notice'
      || !message.content.some(block => block.type === 'text' && /^\[(Codex|Claude Code)\] /.test(block.text))) return null
    return { id: String(message.id), role: 'start' }
  },
  start: (_context, match) => {
    if (match.event.type !== 'user/message') throw new Error('External transcript requires user/message')
    return { text: match.event.data.content.filter(block => block.type === 'text').map(block => block.text).join('\n') }
  },
  update: context => context.state,
  buildViewNode: context => !context.state || !context.start ? null : ({
    key: context.key, id: context.id, kind: EXTERNAL_TRANSCRIPT, target: 'chat',
    anchorSeq: context.start.event.seq, location: context.start.location,
    visibility: 'visible', groupTree: 'input', data: context.state,
  }),
}

/** A strict final report is shown as its human-readable summary; diagnostics remain expandable. */
function reportText(text: string): string {
  try {
    const report = JSON.parse(text) as { state?: unknown; summary?: unknown }
    if (typeof report.state === 'string' && typeof report.summary === 'string') return report.summary
  } catch { /* Native commentary is ordinary text. */ }
  return text
}

function eventItem(event: { method?: string; params?: { item?: Record<string, unknown> }; item?: Record<string, unknown> }): Record<string, unknown> {
  return event.params?.item ?? event.item ?? {}
}

function itemSummary(item: Record<string, unknown>, event: { method?: string }): string {
  const type = String(item.type ?? event.method ?? 'event')
  const command = typeof item.command === 'string' ? item.command : typeof item.tool === 'string' ? item.tool : ''
  const status = typeof item.status === 'string' ? ` · ${item.status}` : ''
  return `${type}${command ? ` · ${command}` : ''}${status}`
}

/** Display readable assistant output; reasoning and protocol details stay collapsed. */
export function ExternalTranscriptRow({ node }: { node: { data: Transcript } }) {
  const text = node.data.text
  const prefix = text.match(/^\[(Codex|Claude Code)\] /)?.[0] ?? ''
  const raw = text.slice(prefix.length)
  try {
    const event = JSON.parse(raw) as { type?: string; method?: string; params?: { item?: Record<string, unknown> }; item?: Record<string, unknown> }
    const item = eventItem(event)
    const type = String(item.type ?? event.method ?? event.type ?? 'event')
    const phase = typeof item.phase === 'string' ? item.phase : ''
    if (['agent_message', 'agentMessage'].includes(type) && typeof item.text === 'string') {
      const reasoning = phase === 'reasoning' || phase === 'commentary' && !item.text.trim()
      if (reasoning) return <details data-external-transcript className="dt-external-reasoning" style={{ padding: '6px 0' }}><summary>{prefix}思考过程（已折叠）</summary><div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{item.text}</div></details>
      return <article data-external-transcript style={{ padding: '12px 0' }}><strong>{prefix.trim()}</strong><div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{reportText(item.text)}</div></article>
    }
    return <details data-external-transcript style={{ padding: '8px 0' }}><summary>{prefix}{itemSummary(item, event)}</summary><pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{JSON.stringify(event, null, 2)}</pre></details>
  } catch {
    const plain = raw.trim()
    const reasoning = /^(reasoning|analysis)(\s|$)/i.test(plain)
    const protocol = plain.match(/^(mcpToolCall|commandExecution|item\.completed)(?:\s*[·:]\s*(.*))?$/i)
    if (reasoning) return <details data-external-transcript className="dt-external-reasoning" style={{ padding: '6px 0' }}><summary>{prefix}思考过程（已折叠）</summary><div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{plain}</div></details>
    if (protocol) return <details data-external-transcript style={{ padding: '8px 0' }}><summary>{prefix}{protocol[1]}{protocol[2] ? ` · ${protocol[2]}` : ''}</summary><pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{plain}</pre></details>
    return <article data-external-transcript style={{ padding: '12px 0' }}><strong>{prefix.trim()}</strong><div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{raw}</div></article>
  }
}

/** Register a separate visible Chat node for both existing history and live CLI output. */
export function registerExternalTranscript(ctx: Context): void {
  ctx.effect(() => ctx.uiConversation.events.register(externalTranscriptDefinition))
  ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
    name: 'conversation.chat.node', key: EXTERNAL_TRANSCRIPT,
  }, ExternalTranscriptRow))
}
