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

/** Display native agent text directly and keep diagnostic/tool events expandable. */
export function ExternalTranscriptRow({ node }: { node: { data: Transcript } }) {
  const text = node.data.text
  const prefix = text.match(/^\[(Codex|Claude Code)\] /)?.[0] ?? ''
  const raw = text.slice(prefix.length)
  try {
    const event = JSON.parse(raw) as { type?: string; method?: string; params?: { item?: { type?: string; text?: string; command?: string; aggregatedOutput?: string } }; item?: { type?: string; text?: string } }
    const item = event.params?.item ?? event.item
    if (['agent_message', 'agentMessage'].includes(item?.type ?? '') && typeof item?.text === 'string') {
      return <article data-external-transcript style={{ padding: '12px 0' }}><strong>{prefix.trim()}</strong><div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{reportText(item.text)}</div></article>
    }
    return <details data-external-transcript style={{ padding: '8px 0' }}><summary>{prefix}{item?.type ?? event.method ?? event.type}</summary>
      <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{JSON.stringify(event, null, 2)}</pre></details>
  } catch {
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
