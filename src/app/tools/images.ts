/** Read the image page's shared registry configuration through the authenticated worktable API. */
import { z } from 'zod'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

/** Push a local Docker image, optionally pulling it first, to the shared registry. */
export const ImagesPushSchema = z.object({
  source: z.string().min(1).max(512).regex(/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]*$/),
  repository,
  tag: z.string().min(1).max(128).regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/),
  pull: z.boolean().default(false),
  timeout_seconds: z.number().int().min(1).max(86400).default(10800),
}).strict()

/** Execute Docker without a shell; credentials and raw subprocess output never enter results. */
async function docker(args: string[], config: string, signal: AbortSignal, password?: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn('docker', ['--config', config, ...args], { stdio: ['pipe', 'ignore', 'ignore'], signal,
      killSignal: 'SIGKILL' })
    child.stdin.on('error', () => {})
    child.stdin.end(password)
    child.once('error', () => reject(new Error(`Docker ${args[0]} could not start or was cancelled`)))
    child.once('close', code => code === 0 ? resolve() : reject(new Error(`Docker ${args[0]} failed (exit ${code ?? 'signal'})`)))
  })
}

/** Registry queries use the worktable proxy; pushes run Docker on the Superagent host. */
class ImagesBackend extends WorktableWebApi {
  private async api(path: string, init?: RequestInit): Promise<any> {
    const response = await this.request(path, init)
    if (!response.ok) throw new Error(`Worktable image API failed: HTTP ${response.status}`)
    try { return await response.json() } catch { throw new Error('Invalid worktable image JSON response') }
  }
  async push(input: z.infer<typeof ImagesPushSchema>, signal: AbortSignal) {
    const cfg = await this.api('/api/worktable/images/settings')
    if (!cfg || typeof cfg.host !== 'string' || !cfg.host || /[\s/@?#]/.test(cfg.host)) {
      throw new Error('Invalid image registry host in worktable image settings')
    }
    let registry: URL
    try { registry = new URL(`https://${cfg.host}`) } catch { throw new Error('Invalid image registry host in worktable image settings') }
    if (!!cfg.user !== !!cfg.pass) throw new Error('Image registry needs both username and password, or neither')
    const reference = `${registry.host}/${input.repository}:${input.tag}`
    const abort = AbortSignal.any([signal, AbortSignal.timeout(input.timeout_seconds * 1000)])
    abort.throwIfAborted()
    const config = await mkdtemp(join(tmpdir(), 'superagent-docker-'))
    try {
      if (input.pull) await docker(['pull', input.source], config, abort)
      if (cfg.user && cfg.pass) await docker(['login', registry.host, '--username', cfg.user, '--password-stdin'], config, abort, cfg.pass)
      await docker(['tag', input.source, reference], config, abort)
      await docker(['push', reference], config, abort)
      return { pushed: true, reference, source: input.source }
    } finally {
      await rm(config, { recursive: true, force: true })
    }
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

/** Image operations use the existing web account; registry credentials never enter tool output. */
export class ImagesClient {
  private backend?: ImagesBackend
  constructor(private readonly settings: () => Settings) {}
  private connection() {
    const cfg = this.settings().pipeline
    if (!cfg.auth.username) throw new Error('Image tools need the worktable web account in pipeline.auth (management panel).')
    if (!this.backend || this.backend.baseUrl !== cfg.baseUrl || this.backend.username !== cfg.auth.username) {
      this.backend = new ImagesBackend(cfg.baseUrl, cfg.auth.username, () => this.settings().pipeline.auth.password)
    }
    return this.backend
  }
  list(input: z.infer<typeof ImagesQuerySchema>) {
    return this.connection().list(ImagesQuerySchema.parse(input))
  }
  push(input: z.infer<typeof ImagesPushSchema>, signal: AbortSignal) {
    return this.connection().push(ImagesPushSchema.parse(input), signal)
  }
}

export function imagesTools(client: ImagesClient) {
  return [tool({ name: 'images_list',
    description: 'Read the image page: repositories with descriptions, or tags/image references for repository. Follow next_cursor with cursor; read only.',
    schema: ImagesQuerySchema,
    execute: async args => client.list(args),
  }), tool({ name: 'images_push',
    description: 'Push an existing image from Docker on the Superagent host to the image page shared registry. Set pull=true to pull a public source first. Explicit repository/tag required; may overwrite that tag. Requires user authorization. Waits for completion, cancellation stops Docker; no remote SSH execution.',
    schema: ImagesPushSchema,
    execute: async (args, signal) => client.push(args, signal),
  })]
}
