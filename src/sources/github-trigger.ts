/** Normalizes GitHub issues, pull requests, comments, reviews, and CI transitions into domain Triggers. */
import { z } from 'zod'
import { key, type ChannelRef, type Trigger } from '../core/index.ts'
import { escapeRegExp, sameName } from '../infra/text.ts'
import type { RepositoryPlatform } from '../deployment.ts'

export const SOURCE = 'github'
/** GitHub reply address: issue/PR conversation, or a review thread when `url` points at a discussion comment. */
export const githubChannel = (number: number, url?: string): ChannelRef =>
  ({ source: SOURCE, thread: `github:${number}`, address: { number: String(number), ...(url ? { url } : {}) } })
export const githubPage = (repository: string, number: number, pr = false, platform: RepositoryPlatform = 'github'): string =>
  platform === 'gitcode' ? `https://gitcode.com/${repository}/${pr ? 'merge_requests' : 'issues'}/${number}`
    : `https://github.com/${repository}/${pr ? 'pull' : 'issues'}/${number}`
const GITHUB_ADDRESS = /^https:\/\/(?:api\.github\.com\/repos|github\.com|(?:api\.)?gitcode\.com\/api\/v5\/repos|gitcode\.com)\/([^/]+\/[^/]+)\/(issues|pulls?|merge_requests)\/(\d+)\/?(?:#discussion_r(\d+)|#note_(\d+)|#[\w-]*)?$/i
/** Repository named by a supported GitHub or GitCode Issue, PR, or review-comment URL. */
export function githubRepository(url: string): string | undefined { return GITHUB_ADDRESS.exec(url)?.[1] }
/** Parses a web or API URL for an Issue, PR, or review comment in `repository`; returns undefined for other URLs or repositories. */
export function githubAddress(url: string, repository: string): { number: number; pr: boolean; discussion?: number } | undefined {
  const match = GITHUB_ADDRESS.exec(url)
  if (!match || !sameName(match[1]!, repository)) return undefined
  const discussion = match[4] ?? match[5]
  return { number: Number(match[3]), pr: match[2]!.toLowerCase() !== 'issues', ...discussion ? { discussion: Number(discussion) } : {} }
}
/** Keeps a comment permalink only when it identifies the item read from the repository. */
export function githubReplyUrl(repository: string, number: number, pr: boolean, platform: RepositoryPlatform, url?: string | null): string {
  const address = githubAddress(url ?? '', repository)
  return url && address?.number === number && address.pr === pr ? url : githubPage(repository, number, pr, platform)
}
/** GitHub returns a deleted account as `null` and displays it as `ghost`. */
export const UserSchema = z.looseObject({ login: z.string(), type: z.string().optional() }).nullable()
  .transform(user => user ?? { login: 'ghost', type: 'User' })
/**
 * A GitHub comment or review; a review carries `state` and `commit_id`, and an inline review comment carries its file,
 * line, diff hunk, and `in_reply_to_id` (the root comment ID of its review thread).
 */
export const CommentSchema = z.looseObject({
  id: z.number(), body: z.string().nullish(), user: UserSchema, html_url: z.string().nullish(),
  created_at: z.string().nullish(), updated_at: z.string().nullish(), submitted_at: z.string().nullish(),
  state: z.string().nullish(), commit_id: z.string().nullish(),
  path: z.string().nullish(), line: z.number().nullish(), original_line: z.number().nullish(), diff_hunk: z.string().nullish(),
  in_reply_to_id: z.number().nullish(),
})
export type GithubComment = z.infer<typeof CommentSchema>
/** An Issue as `issues/<number>` returns it; GitHub sets `pull_request` when the number is a pull request. */
export const IssueSchema = CommentSchema.extend({
  number: z.number(), title: z.string(), state: z.string(), created_at: z.string(), html_url: z.string(),
  pull_request: z.looseObject({ url: z.string() }).nullish(),
})
export type GithubIssue = z.infer<typeof IssueSchema>
type Opened = Pick<GithubIssue, 'number' | 'title' | 'body' | 'user' | 'created_at' | 'html_url'>
export interface PullRef { number: number; isPr: boolean; url?: string; replyUrl?: string; prAuthor?: string }
/**
 * True when GitHub reports the account as a regular user rather than a bot or GitHub App.
 * Review bots running under ordinary user accounts count as human here; the prompts identify which accounts are automated.
 */
export const isHumanLogin = (user: { login: string; type?: string }): boolean =>
  !/\[bot\]$/.test(user.login) && (!user.type || user.type === 'User')
/** Formats an inline review comment's file:line and the trailing lines of its diff hunk, which GitHub ends at the commented line. */
export function reviewPlace(comment: GithubComment): string {
  const line = comment.line ?? comment.original_line
  const hunk = (comment.diff_hunk ?? '').split('\n').slice(-3).join('\n')
  return [`${comment.path}${line != null ? `:${line}` : ''}`, hunk].filter(Boolean).join('\n')
}
function commentText(comment: GithubComment, kind: 'conversation' | 'inline' | 'review'): string {
  const decided = kind === 'review' && comment.state && comment.state !== 'COMMENTED'
  const decision = decided ? `${comment.state} review of commit ${comment.commit_id ?? 'unknown'}` : ''
  const place = kind === 'inline' && comment.path ? reviewPlace(comment) : ''
  return [decision, place, comment.body ?? ''].filter(Boolean).join('\n\n')
}
export const mentions = (text: string, login: string): boolean =>
  new RegExp(`(?:^|[^a-zA-Z0-9_@])@${escapeRegExp(login)}(?![a-zA-Z0-9_-])`, 'i').test(text)
const author = (user: { login: string; type?: string }, agent: string) =>
  ({ actor: { source: SOURCE, id: user.login }, human: isHumanLogin(user) && !sameName(user.login, agent) })
/** Builds a trigger for a comment or review; text is empty for a bodyless comment or a `COMMENTED` review without a body. */
export function commentTrigger(comment: GithubComment, ref: PullRef, kind: 'conversation' | 'inline' | 'review', agent: string): Trigger {
  const at = comment.updated_at ?? comment.submitted_at ?? comment.created_at ?? new Date().toISOString()
  const version = comment.updated_at ?? comment.submitted_at ?? ''
  // 同一条评论可能从两条观察路径到达：仓库级评论流给出带 #note_ 的链接，订阅 PR 的评论读取在 GitCode 上不给评论链接。
  // 编号因此只认仓库、会话号、评论号与版本，不认链接形态；否则同一条评论会得到两个触发器，被处理两次。
  const address = ref.replyUrl ?? ref.url ?? comment.html_url ?? ''
  const repository = githubRepository(address)
  const id = key('github-comment', repository
    ? githubPage(repository, ref.number, ref.isPr, /gitcode\.com/i.test(address) ? 'gitcode' : 'github')
    : `github:${ref.number}`, String(comment.id), version)
  return { id, source: SOURCE, threads: [{ source: SOURCE, id: String(ref.number) }], ...author(comment.user, agent), at,
    // The review gate reads signed evidence directly from the PR. It is not a new work request.
    text: kind === 'conversation' && /^\s*\/review-approve [0-9a-f]{40}(?:[0-9a-f]{24})? [0-9a-f-]{36}\s/i.test(comment.body ?? '')
      ? '' : commentText(comment, kind),
    ...(mentions(comment.body ?? '', agent) ? { addressed: 'mention' as const } : {}),
    // GitCode comments may omit html_url. Keep the parent PR URL so replies
    // still select the merge-request comments endpoint in that case.
    channel: githubChannel(ref.number, ref.replyUrl ?? comment.html_url ?? ref.url),
    ...(comment.html_url ?? ref.url ? { url: comment.html_url ?? ref.url } : {}),
    meta: { number: ref.number, isPr: ref.isPr, ...(ref.prAuthor ? { prAuthor: ref.prAuthor } : {}), commentId: comment.id, kind,
      ...comment.path ? { path: comment.path, line: comment.line ?? comment.original_line ?? null } : {},
      ...comment.in_reply_to_id ? { inReplyTo: comment.in_reply_to_id } : {} } }
}
/**
 * Builds the trigger for a newly opened Issue's title and body.
 * The ID is the same as when Issue bodies were stored previously, so already-stored bodies are not ingested again.
 */
export function issueTrigger(issue: Opened, agent: string): Trigger {
  const body = issue.body ?? ''
  return { id: key('github-issue', String(issue.number)), source: SOURCE,
    threads: [{ source: SOURCE, id: String(issue.number) }], ...author(issue.user, agent), at: issue.created_at,
    text: `${issue.title}\n\n${body}`,
    ...(mentions(body, agent) ? { addressed: 'mention' as const } : {}),
    channel: githubChannel(issue.number, issue.html_url), url: issue.html_url, meta: { number: issue.number, isPr: false, kind: 'issue' } }
}
/**
 * Builds the trigger for a newly opened PR's title and description.
 * PR and Issue numbers share one sequence in GitHub and never collide, so this reuses `issueTrigger`'s `github-issue` ID format.
 */
export function pullTrigger(pull: Opened, agent: string): Trigger {
  return { ...issueTrigger(pull, agent), meta: { number: pull.number, isPr: true, prAuthor: pull.user.login, kind: 'pull' } }
}
/** Builds a trigger for a default-branch CI transition; default-branch CI has no person to reply to, so it has no `channel`. */
export function branchCiTrigger(branch: string, sha: string, revision: number, summary: string, url: string): Trigger {
  return { id: key('github-ci', `branch:${branch}`, String(revision)), source: SOURCE,
    threads: [{ source: SOURCE, id: `ci:${branch}` }], actor: { source: SOURCE, id: '' }, human: false, at: new Date().toISOString(),
    text: summary, url, meta: { ci: true, branch, sha, revision } }
}
export function ciTrigger(pr: { number: number; html_url: string; user: { login: string } }, revision: number, summary: string): Trigger {
  return { id: key('github-ci', String(pr.number), String(revision)), source: SOURCE, threads: [{ source: SOURCE, id: String(pr.number) }],
    actor: { source: SOURCE, id: '' }, human: false, at: new Date().toISOString(),
    text: summary, channel: githubChannel(pr.number, pr.html_url), url: pr.html_url,
    meta: { number: pr.number, isPr: true, prAuthor: pr.user.login, ci: true, revision } }
}

/**
 * GitCode 把评论的回复嵌在父评论的 `reply` 数组里，不会作为独立条目返回。
 * 采集前先把它们摊平成普通评论，并继承父评论的文件与行号，否则回复永远不会被读到。
 * @param comments 平台返回的评论列表
 */
export function withReplies<T extends { id: number; path?: string | null; line?: number | null; reply?: unknown }>(comments: readonly T[]): T[] {
  return comments.flatMap(comment => {
    const replies = Array.isArray(comment.reply) ? comment.reply as Array<Record<string, unknown>> : []
    const flattened = replies.map(reply => ({
      ...reply,
      in_reply_to_id: typeof reply.in_reply_to_id === 'number' ? reply.in_reply_to_id : comment.id,
      path: reply.path ?? comment.path ?? null,
      line: reply.line ?? comment.line ?? null,
    })) as unknown as T[]
    return [comment, ...flattened]
  })
}