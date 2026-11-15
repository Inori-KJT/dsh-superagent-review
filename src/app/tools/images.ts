/** Read the image page's shared registry configuration through the authenticated worktable API. */
import { z } from 'zod'
import type { Settings } from '../../policy.ts'
import { tool } from './tool.ts'
import { WorktableWebApi } from './worktable-http.ts'

const repository = z.string().min(1).max(255)
  .regex(/^[a-z0-9]+(?:[._-]+[a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-]+[a-z0-9]+)*)*$/)
export const ImagesQuerySchema = z.object({
  repository: repository.optional(),
  cursor: z.string().max(1024).optional(),
  limit: z.number().int().min(1).max(1000).default(100),
}).strict()

/** Registry reads via the worktable proxy; only fixed read endpoints are exposed. */
class ImagesBackend extends WorktableWebApi {
  private async api(path: string, init?: RequestInit): Promise<any> {
    const response = await this.request(path, init)
    if (!response.ok) throw new Error(`Worktable image API failed: HTTP ${response.status}`)
    try { return await response.json() } catch { throw new Error('Invalid worktable image JSON response') }
  }
  async list(input: z.infer<typeof ImagesQuerySchema>) {
    const cfg = await this.api('/api/worktable/images/settings')
    // Accept only a registry authority; the existing proxy enforces its private-network boundary.
    if (!cfg || typeof cfg.host !== 'string' || !cfg.host || /[\s/@?#]/.test(cfg.host)) {
      throw new Error('Invalid image registry host in worktable image settings')
    }
    const origin = `${cfg.proto === 'https' ? 'https' : 'http'}://${cfg.host}`
    let registry: URL
    try { registry = new URL(origin) } catch { throw new Error('Invalid image registry host in worktable image settings') }
    const path = input.repository ? `/v2/${input.repository}/tags/list` : '/v2/_catalog'
    const query = new URLSearchParams({ n: String(input.limit) })
    if (input.cursor) query.set('last', input.cursor)
    const headers: Record<string, string> = {}
    if (cfg.user && cfg.pass) headers.authorization = 'Basic ' + Buffer.from(`${cfg.user}:${cfg.pass}`).toString('base64')
    const timeoutMs = Number(cfg.timeoutMs) > 0 ? Math.min(Number(cfg.timeoutMs), 600000) : 60000
    const response = await this.api('/api/worktable/proxy', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: `${registry.origin}${path}?${query}`, method: 'GET', headers, timeoutMs }),
    })
    // Never echo upstream bodies: registry errors can contain credentials or HTML login pages.
    if (response?.status !== 200) throw new Error(`Image registry query failed: HTTP ${Number(response?.status) || 'unknown'}`)
    let page: any
    try { page = JSON.parse(response.body) } catch { throw new Error('Invalid image registry JSON response') }
    const items = input.repository ? page?.tags : page?.repositories
    if (items !== null && (!Array.isArray(items) || items.some((item: unknown) => typeof item !== 'string'))) {
      throw new Error('Invalid image registry list response')
    }
    const link = response.headers?.link || response.headers?.Link || ''
    const match = typeof link === 'string' ? /<([^>]+)>\s*;\s*rel="?next"?/.exec(link) : null
    let next_cursor: string | null = null
    if (match) {
      const next = new URL(match[1]!, registry)
      if (next.origin !== registry.origin || next.pathname !== path) throw new Error('Invalid image registry pagination link')
      next_cursor = next.searchParams.get('last')
      if (!next_cursor || next_cursor === input.cursor) throw new Error('Invalid image registry pagination cursor')
    }
    const names: string[] = (items ?? []).slice(0, input.limit)
    if (!next_cursor && (items?.length ?? 0) > input.limit) next_cursor = names.at(-1) ?? null
    if (input.repository) return { registry: registry.host, repository: input.repository,
      tags: names.map(tag => ({ tag, reference: `${registry.host}/${input.repository}:${tag}` })), next_cursor }
    const descriptions = await this.api('/api/worktable/images/descriptions')
    return { registry: registry.host, repositories: names.map(name => {
      const d = descriptions?.descriptions?.[name]
      return { name, description: d && typeof d.text === 'string' ? d.text : '',
        ...(d && typeof d.user === 'string' ? { updatedBy: d.user } : {}),
        ...(d && typeof d.updatedAt === 'number' ? { updatedAt: d.updatedAt } : {}) }
    }), next_cursor }
  }
}

/** Image reads use the existing worktable web account; registry credentials never enter tool output. */
export class ImagesClient {
  private backend?: ImagesBackend
  constructor(private readonly settings: () => Settings) {}
  list(input: z.infer<typeof ImagesQuerySchema>) {
    const cfg = this.settings().pipeline
    if (!cfg.auth.username) throw new Error('Image tools need the worktable web account in pipeline.auth (management panel).')
    if (!this.backend || this.backend.baseUrl !== cfg.baseUrl || this.backend.username !== cfg.auth.username) {
      this.backend = new ImagesBackend(cfg.baseUrl, cfg.auth.username, () => this.settings().pipeline.auth.password)
    }
    return this.backend.list(ImagesQuerySchema.parse(input))
  }
}

export function imagesTools(client: ImagesClient) {
  return [tool({ name: 'images_list',
    description: 'Read the image page: repositories with descriptions, or tags/image references for repository. Follow next_cursor with cursor; read only.',
    schema: ImagesQuerySchema,
    execute: async args => client.list(args),
  })]
}
