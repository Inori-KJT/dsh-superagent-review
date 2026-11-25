/** GitHub outbound channel: posts issue/PR comments and review thread replies under the agent account. */
import { z } from 'zod'
import type { OutboundMessage } from '../core/index.ts'
import { CliError } from '../infra/commands.ts'
import { sameName } from '../infra/text.ts'
import type { SourceContext } from './host.ts'
import type { ChannelLink, ChannelLinks } from './kind.ts'
import { githubAddress, githubPage, githubRepository } from './github-trigger.ts'
import type { GithubConfig } from './github.ts'

const CommentSchema = z.looseObject({
  id: z.number(), body: z.string().nullish(), in_reply_to_id: z.number().nullish(), user: z.looseObject({ login: z.string() }).nullish(),
})
/** True when a target is permanently unreachable. GitHub 404 remains retryable because it can hide lost private-repo access. */
const gone = (error: unknown, platform: string, knownGitCodeTarget: boolean): boolean => error instanceof CliError
  && (error.code === 410 || (error.code === 403 && /locked/i.test(error.message))
    || (platform === 'gitcode' && knownGitCodeTarget && (error.code === 404
      || (error.code === 405 && /merged|closed/i.test(error.message)))))
const missing = (error: unknown): boolean => error instanceof CliError && (error.code === 404 || error.code === 410)
/** Posts a comment or review-thread reply with an embedded HTML marker so retries do not create duplicate comments. */
export async function sendGithub(host: Pick<SourceContext, 'commands'>, message: OutboundMessage, config: GithubConfig): Promise<'sent' | 'gone'> {
  const url = message.channel.address.url ?? ''
  const target = githubRepository(url)
  const configured = config.repositories?.length ? config.repositories : [host.commands.deployment.repository]
  if (target && !configured.some(repository => sameName(repository, target))) {
    throw new Error(`GitHub reply target is not a configured repository: ${target}`)
  }
  if (!target && (url || configured.some(repository => !sameName(repository, configured[0]!)))) {
    throw new Error('GitHub reply has no unambiguous repository')
  }
  // Repository polling scopes reads with Commands.forRepository; replies must use
  // the same repository instead of always posting through the primary deployment.
  const destination = target ?? configured[0]!
  const commands = sameName(destination, host.commands.repository) ? host.commands : host.commands.forRepository(destination)
  const { repository, github } = commands.deployment
  const number = Number(message.channel.address.number)
  if (!number) throw new Error('Missing GitHub reply target')
  const platform = github.platform ?? 'github'
  let knownGitCodeTarget = platform === 'gitcode' && !!url
  try {
    // Retained trigger URLs also route replies queued before thread-aware delivery.
    const address = githubAddress(url, repository)
    if (address && address.number !== number) throw new Error('GitHub reply URL does not match the issue or PR number')
    let rootId: number | undefined
    if (platform === 'github' && address?.pr && address.discussion && address.number === number) {
      // Fall back to a top-level PR comment if the target inline review comment was deleted.
      const source = await commands.api(CommentSchema, `pulls/comments/${address.discussion}`)
        .catch((error: unknown) => { if (missing(error)) return undefined; throw error })
      rootId = source ? source.in_reply_to_id ?? source.id : undefined
    }
    let isGitCodePr = platform === 'gitcode' && !!address?.pr
    // Older persisted messages can have only a number in their channel
    // address. Probe the PR endpoint before falling back to an Issue so those
    // messages can be delivered after the source learned the PR URL.
    if (platform === 'gitcode' && !address?.pr && !url) {
      try {
        await commands.api(z.unknown(), `pulls/${number}`)
        isGitCodePr = true
        knownGitCodeTarget = true
      } catch (error) {
        if (!missing(error)) throw error
      }
    }
    const path = rootId !== undefined ? `pulls/${number}/comments` : isGitCodePr ? `pulls/${number}/comments` : `issues/${number}/comments`
    const marker = `<!-- dsh-superagent:${message.id} -->`
    const mine = (comment: z.infer<typeof CommentSchema>) => sameName(comment.user?.login ?? '', github.login)
      && (rootId === undefined || comment.in_reply_to_id === rootId) && (comment.body ?? '').includes(marker)
    if ((await commands.pages(CommentSchema, path)).some(mine)) return 'sent'
    const target = rootId === undefined ? path : `${path}/${rootId}/replies`
    await commands.api(z.unknown(), target, '--method', 'POST', '-f', `body=${message.text}\n\n${marker}`)
    return 'sent'
  } catch (error) {
    if (gone(error, platform, knownGitCodeTarget)) return 'gone'
    throw error
  }
}
export function githubLink(address: Record<string, string>, links: ChannelLinks): ChannelLink {
  const number = address.number ?? ''
  const review = !!links.repository && !!githubAddress(address.url ?? '', links.repository)?.discussion
  const platform = links.github?.platform === 'gitcode' ? 'GitCode' : 'GitHub'
  return { url: address.url ?? (links.repository ? githubPage(links.repository, Number(number), false, links.github?.platform) : ''),
    label: review ? { zh: `${platform} #${number} 的 review 讨论`, en: `Review discussion on ${platform} #${number}` }
      : { zh: `${platform} #${number}`, en: `${platform} #${number}` } }
}
