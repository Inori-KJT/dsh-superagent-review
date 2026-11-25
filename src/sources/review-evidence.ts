import { KV } from '../kv.ts'
import type { ObservedPull, VerificationEvidence } from '../review-operations.ts'
import type { SourceContext } from './host.ts'
import { githubAddress, githubPage, githubRepository } from './github-trigger.ts'

/** Canonical repository and platform identity also disambiguates equal PR numbers across repositories. */
export function pullUrl(raw: string): string | undefined {
  const repo = githubRepository(raw)
  const address = repo && githubAddress(raw, repo)
  if (!repo || !address || !address.pr) return undefined
  return githubPage(
    repo.toLowerCase(),
    address.number,
    true,
    new URL(raw).hostname.endsWith('gitcode.com') ? 'gitcode' : 'github'
  )
}
export function recordPull(ctx: SourceContext, raw: string, patch: Partial<Omit<ObservedPull, 'url'>>, at: string): void {
  const url = pullUrl(raw)
  if (!url) return
  const key = KV.review.pulls(url)
  const previous = ctx.state.get(key)
  const next = { openedAt: at, head: '', state: 'open' as const, ...previous, ...patch, url }
  if (next.state === 'open') delete next.closedAt
  if (JSON.stringify(previous) !== JSON.stringify(next)) ctx.state.set(key, next)
}
export function recordVerification(ctx: SourceContext, evidence: VerificationEvidence): void {
  const url = pullUrl(evidence.url)
  if (!url) return
  const key = KV.review.runs(JSON.stringify([url, evidence.sha, evidence.runId ?? evidence.state]))
  ctx.state.set(key, { ...evidence, url })
}
