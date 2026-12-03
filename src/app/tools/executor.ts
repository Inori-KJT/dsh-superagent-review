import { verificationAllowed, sourceRepositories } from '../../verification-repositories.ts'
import { githubRepository } from '../../sources/github-trigger.ts'
/** Executor Session tools for reading ticket context, acknowledging requests, managing threads, handing back out-of-scope triggers, reporting status, and verifying delivery through worktable pipelines. */
import { z } from 'zod'
import { key, liveTicket, type EngineForExecutor, type OutboundMessage, type Ticket, type Trigger } from '../../core/index.ts'
import { IM_WORDS } from '../../infra/text.ts'
import { claimPull, pullContext, pullsOf, readPull } from '../../sources/github-pull.ts'
import type { SourceContext } from '../../sources/host.ts'
import { readResource, type ResourceHost } from '../resources.ts'
import type { Store } from '../store.ts'
import { reportRelay, threadFollowedNotice } from '../notices.ts'
import type { Sessions } from '../sessions.ts'
import { AcknowledgementSchema, readTool, tool, type Tool } from './tool.ts'
import { pipelineRunShareText, pipelineTools, type PipelineClient, type PipelineRun, type PipelineRunObserver, type PipelineShare } from './pipeline.ts'
import { imagesTools, type ImagesClient } from './images.ts'
import type { PipelineConfig } from '../../policy.ts'

/**
 * 工人提交评审结果时用的形状。
 *
 * 字段尽量宽松：只有 file 与 title 是硬要求，其余交给解析器降级处理，
 * 这样模型宁愿把说不清的部分写成 detail，也不会为了凑字段而编造。
 */
export const reviewResultSchema = z.looseObject({
  review: z.looseObject({
    head: z.string().trim().min(7).max(64).describe('The reviewed head commit SHA, from the pull request head.'),
    base: z.string().trim().min(7).max(64).describe('The base commit SHA the review compared against.'),
    verdict: z.enum(['needs_fix', 'approve', 'needs_human']).describe('needs_fix with any blocker or major finding; needs_human when the evidence is not enough.'),
    mode: z.enum(['full', 'incremental']).optional().describe('incremental only when the review covered the diff since the previous head.'),
    round: z.number().int().min(1).max(99).optional(),
    checks: z.array(z.string()).optional().describe('Commands actually run and their results; leave empty when nothing ran.'),
    gaps: z.array(z.string()).optional().describe('What this environment could not verify but matters for merging.'),
  }),
  findings: z.array(z.looseObject({
    file: z.string().trim().min(1),
    title: z.string().trim().min(1),
    line: z.number().int().positive().optional(),
    severity: z.string().optional().describe('blocker, major, minor or nit; leave it out when unsure.'),
    category: z.string().optional(),
    trigger: z.string().optional(),
    outcome: z.string().optional(),
    detail: z.string().optional().describe('A paragraph in plain words when trigger and outcome cannot be separated.'),
    evidence: z.string().optional(),
    introducedByChange: z.string().optional(),
    confidence: z.string().optional(),
  })).max(50).optional(),
})

/** 评审结果入库的入口：校验、按指纹去重、写库，并返回贴回评论的标准结构块。 */
export interface ReviewFindingsHost {
  save(ticket: Ticket, payload: unknown): import('../views/review-findings.ts').SavedReviewFindings
}

export interface ExecutorToolsHost {
  readonly review?: Pick<import('../pr-workflow.ts').PrWorkflow,'get'|'enabled'|'submit'|'preflight'>
  /** 不提供时不注册 `orchestrator_review_result`。 */
  readonly reviewFindings?: ReviewFindingsHost
  readonly engine: Pick<EngineForExecutor, 'report' | 'reply' | 'markUnrelated' | 'handback' | 'followForContext'>
  readonly store: Pick<Store, 'tickets' | 'replyStatus' | 'atomic'>
  readonly sessions: Pick<Sessions, 'relay' | 'notify'>
  readonly resources: ResourceHost
  /** GitHub Source context whose pull-request rules govern claiming a reported PR. */
  readonly github: SourceContext
  /** Read-only queries against the worktable image page, using its shared registry settings. */
  readonly images: ImagesClient
  /** Pipeline verification client (in-process worktable service, HTTP fallback, or unavailable). */
  readonly pipeline: PipelineClient
  /** Defaults for the pipeline verification tools (wait timeout, run attribution). */
  pipelineDefaults(): PipelineConfig
  sendReplies(): Promise<void>
}

/** The share comment `pipeline_run` posts back where the ticket started: the worktable page's 执行记录 → 分享 text
 *  (流水线名称 / 流水线运行ID / 运行链接) on the GitHub or GitCode Issue conversation. PR conversations already carry
 *  the automatic verification comments, and a non-GitHub source (Feishu) has no Issue to comment on, so both skip. */
export function pipelineShareNotice(ticket: Pick<Ticket, 'id' | 'origin'>, trigger: Trigger | undefined, run: PipelineRun, share: PipelineShare | null): OutboundMessage | undefined {
  const channel = trigger?.channel
  if (!channel || channel.source !== 'github' || trigger.meta.isPr === true) return undefined
  return { id: key('pipeline-share', ticket.id, run.runId), channel,
    text: pipelineRunShareText(run.pipelineName, run.runId, share), kind: 'notice', ticketId: ticket.id }
}

export function executorTools(host: ExecutorToolsHost, ticket: Ticket): Tool[] {
  const ticketId = ticket.id
  // A worker's pipeline_run reposts the run's share content on the ticket's source Issue.
  const shareRun: PipelineRunObserver = (run, share) => {
    const notice = pipelineShareNotice(ticket, host.github.triggers.get(ticket.origin.triggerId), run, share)
    if (notice) host.github.notify(notice)
  }
  const pipelineDefaults = () => {
    const config = host.pipelineDefaults()
    if (!config.verificationRepositories) return config
    const trigger = host.github.triggers.get(ticket.origin.triggerId)
    const repository = githubRepository(trigger?.channel?.address.url || trigger?.url || '')
    const available = sourceRepositories(host.github.config('github'))
    return { ...config, verification: config.verification && verificationAllowed(config.verificationRepositories, repository)
      && verificationAllowed(available, repository) }
  }
  return [
    ...(host.review?.enabled(ticket) ? [tool({
      name:'orchestrator_pre_review',description:'Run independent read-only pre-PR review on the committed ticket checkout before opening a PR. Provide the target base SHA and test evidence.',
      schema:z.object({base_sha:z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i),test_evidence:z.string().trim().min(1).max(10000)}).strict(),
      execute:(args,signal)=>host.review!.preflight(ticket,args.base_sha,args.test_evidence,signal),
    })] : []),
    ...(host.reviewFindings ? [tool({
      name: 'orchestrator_review_result',
      description: 'Store this code review for the ticket pull request and receive the canonical block to append to the comment. Call it once, after finishing the review and before posting the comment. Pass the same review object and findings the comment will carry, then paste the returned block field verbatim at the end of the comment.',
      schema: reviewResultSchema,
      execute: (args: z.infer<typeof reviewResultSchema>) => Promise.resolve(host.reviewFindings!.save(ticket, args)),
    })] : []),
    ...imagesTools(host.images),
    ...pipelineTools(host.pipeline, pipelineDefaults, shareRun),
    readTool('Read one page of a resource of this ticket that the resource parameter lists. Follow next_offset, and next_resource where a page names one.',
      true, (resource, offset, limit, signal) => {
        let resources = host.resources
        if (resource.startsWith('github/')) {
          const origin = host.github.triggers.get(ticket.origin.triggerId)
          const url = host.review?.get(ticketId)?.url ?? origin?.channel?.address.url ?? origin?.url
          resources = { ...resources, commands: pullContext(host.github, url).commands }
        }
        return readResource(resources, resource, offset, limit, ticketId, signal)
      }),
    tool({
      name: 'orchestrator_ack',
      description: 'Acknowledge one original human request before substantial work, as the replies section says; it posts as a reply to that message.',
      schema: z.object({
        trigger_id: z.string(),
        text: AcknowledgementSchema.describe(`At most ${IM_WORDS} words; Markdown is supported.`),
      }).strict(),
      execute: async args => {
        const reply = host.engine.reply({ purpose: 'acknowledgement', ticketId, triggerId: args.trigger_id, text: args.text })
        if (reply.status !== 'sent') await host.sendReplies()
        return { trigger_id: args.trigger_id, acknowledgement: host.store.replyStatus(reply.id)!, reused: reply.reused }
      },
    }),
    tool({
      name: 'orchestrator_thread_unrelated',
      description: 'Stop following an attached thread that is not about this ticket, as the work section says; its own threads cannot be dropped.',
      schema: z.object({
        thread: z.string().min(1).describe('The thread key, which trigger/<id> of one of its messages shows as thread, such as feishu:<chat>:<root> or github:<number>.'),
        reason: z.string().trim().min(1).max(300).describe('One sentence on why the thread is not about this ticket.'),
      }).strict(),
      execute: async args => { host.engine.markUnrelated(ticketId, args.thread, args.reason); return { removed: true, thread: args.thread } },
    }),
    tool({
      name: 'orchestrator_thread_follow',
      description: 'Follow a related thread, such as an Issue or another PR, for context only.',
      schema: z.object({
        thread: z.string().describe('Thread key, such as github:<number>.'),
        reason: z.string().trim().min(1).max(300).describe('How it relates, in one sentence.'),
      }).strict(),
      execute: async args => host.store.atomic(() => {
        const at = args.thread.indexOf(':')
        if (at < 1 || at === args.thread.length - 1) throw new Error('A thread key is <source>:<id>, such as github:<number>')
        const followed = host.engine.followForContext(ticketId, { source: args.thread.slice(0, at), id: args.thread.slice(at + 1) })
        if (followed) host.sessions.notify(...threadFollowedNotice(ticketId, args.thread, args.reason))
        return { followed, thread: args.thread }
      }),
    }),
    tool({
      name: 'orchestrator_trigger_handback',
      description: 'Hand back a message that asks for work beyond this ticket or for another one, for a fresh assessment; once per message. queued is false while another ticket still decides it, and for a message that was never this ticket\'s to decide, such as a bot\'s, which is assessed without it.',
      schema: z.object({
        trigger_id: z.string().min(1),
        reason: z.string().trim().min(1).max(300).describe('One sentence on what it asks for beyond this ticket.'),
      }).strict(),
      execute: async args => ({ trigger_id: args.trigger_id, queued: host.engine.handback(ticketId, args.trigger_id, args.reason) }),
    }),
    tool({
      name: 'orchestrator_report',
      description: 'Report progress, ready, blocked, failed or dropped, as the work and handoff sections say.',
      schema: z.object({
        state: z.enum(['progress', 'ready', 'blocked', 'failed', 'dropped']),
        summary: z.string().min(1),
        human_action: z.string().trim().min(1).max(1000).nullish().describe('One concrete question for a person, also with state=progress; omit to keep the pending one, null to clear it.'),
        question_for_trigger_id: z.string().optional().describe('With human_action: the human message that raised the question, which is asked where that person wrote.'),
        pr_number: z.number().int().positive().nullish().describe(`The ticket's PR: its source PR, or one by ${host.github.deployment.github.login} from a branch named after this ticket (DSH_SUPERAGENT_NAME).`),
        reply_to_trigger_id: z.string().optional().describe('The explicit human question this report answers; never for ordinary progress.'),
      }).strict(),
      execute: async (args, signal) => {
        const current = host.store.tickets.get(ticketId)
        if (!current || !liveTicket(current)) throw new Error('Ticket ended (PR was closed or work finished); do not resume it')
        const reviewing = args.state === 'ready' && host.review?.enabled(current)
        const origin = reviewing ? host.github.triggers.get(current.origin.triggerId) : undefined
        const source = reviewing ? pullContext(host.github, host.review?.get(current.id)?.url ?? origin?.channel?.address.url ?? origin?.url) : host.github
        let number = args.pr_number
        if (reviewing && number == null) {
          const open = pullsOf(current, true)
          if (open.length > 1) throw new Error('Name the PR number for this delivery.')
          number = host.review?.get(current.id)?.pr ?? open[0] ?? (origin?.source === 'github' && origin.meta.isPr === true
            && typeof origin.meta.number === 'number' ? origin.meta.number : undefined)
        }
        if (reviewing && number == null && current.execution) {
          const tally = { skipped: 0 }
          const openPRs = await source.commands.withSignal(signal).pages(z.looseObject({number:z.number().int().positive(),
            user:z.looseObject({login:z.string()}).nullish(),head:z.looseObject({ref:z.string(),repo:z.looseObject({full_name:z.string()}).nullish()})}),
            'pulls?state=open&per_page=100', tally)
          if (tally.skipped) throw new Error('Could not identify every open PR. Supply the delivery PR number or retry.')
          const own=openPRs.filter(p=>p.user?.login.toLowerCase()===source.deployment.github.login.toLowerCase() &&
            p.head.repo?.full_name.toLowerCase()===source.deployment.repository.toLowerCase() &&
            p.head.ref.split('/').at(-1)===current.execution?.name)
          if (own.length>1) throw new Error('Multiple open PRs match this ticket. Specify pr_number.')
          number=own[0]?.number
        }
        const pull = number != null ? await readPull(source, number, signal) : undefined
        // Claim the PR, record the report, and queue the relay atomically so a rejected PR claim or invalid report leaves no partial state, and a recorded report always reaches the main Session.
        return host.store.atomic(() => {
          const refused = pull && claimPull(source, ticketId, pull)
          if (refused) throw new Error(refused)
          if (reviewing && pull && host.review) {
            const job = host.review.submit(current,pull,args.summary)
            if (job.phase !== 'ready') host.engine.report(ticketId,{state:'waiting',summary:job.reason,question:null})
            return {reported:true, notification:'independent_review', phase:job.phase, head:job.head, detail:job.reason}
          }
          const report = { state: args.state, summary: args.summary, ...(args.human_action !== undefined ? { question: args.human_action } : {}),
            ...(args.question_for_trigger_id ? { askedBy: args.question_for_trigger_id } : {}),
            ...(args.reply_to_trigger_id ? { answers: args.reply_to_trigger_id } : {}) }
          const updated = host.engine.report(ticketId, report)
          const relay = reportRelay(updated, report)
          if (relay) host.sessions.relay(relay.id, relay.text)
          const notification = relay ? 'orchestrator' : 'internal_only'
          return { reported: true, notification, ...(updated.attention ? { attention: updated.attention } : {}) }
        })
      },
    }),
  ]
}
