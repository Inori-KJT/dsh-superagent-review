import '../src/app/assessment.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SettingsSchema } from '../src/policy.ts'
import { ImagesClient, ImagesQuerySchema, imagesTools } from '../src/app/tools/images.ts'

const settings = () => SettingsSchema.parse({ pipeline: { auth: { username: 'bot', password: 'worktable-secret' } } })
const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status })
function fixture(options: { tags?: string[] | null; link?: string; status?: number; body?: string; host?: string; reauth?: boolean } = {}) {
  let logins = 0
  let reads = 0
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.endsWith('/auth/login')) {
      logins++
      return new Response(null, { status: 302, headers: { 'set-cookie': `dsh_auth=session-${logins}; Path=/; HttpOnly` } })
    }
    expect(init?.headers).toMatchObject({ authorization: `Bearer session-${logins}` })
    if (options.reauth && reads++ === 0) return response({}, 401)
    if (url.endsWith('/images/settings')) return response({ host: options.host ?? '127.0.0.1:5000', proto: 'http',
      user: 'registry-user', pass: 'registry-secret', timeoutMs: 5000 })
    if (url.endsWith('/images/descriptions')) return response({ descriptions: {
      'team/model': { text: 'Model image', user: 'lihaifeng', updatedAt: 123 },
    } })
    if (url.endsWith('/proxy')) {
      expect(init?.method).toBe('POST')
      const request = JSON.parse(String(init?.body))
      expect(request.method).toBe('GET')
      expect(request.headers.authorization).toBe('Basic ' + Buffer.from('registry-user:registry-secret').toString('base64'))
      expect(new URL(request.url).origin).toBe('http://127.0.0.1:5000')
      return response({ status: options.status ?? 200,
        body: options.body ?? JSON.stringify(request.url.includes('/tags/list')
          ? { name: 'team/model', tags: options.tags === undefined ? ['latest', 'v1'] : options.tags }
          : { repositories: ['team/model', 'empty'] }),
        headers: options.link ? { link: options.link } : {},
      })
    }
    throw new Error('Unexpected worktable request')
  })
  vi.stubGlobal('fetch', fetch)
  const client = new ImagesClient(settings)
  const query = (args: unknown) => client.list(ImagesQuerySchema.parse(args))
  return { client, fetch, query, logins: () => logins }
}

afterEach(() => vi.unstubAllGlobals())
describe('worktable image queries', () => {
  it('lists repositories with shared descriptions without returning credentials', async () => {
    const f = fixture()
    const result = await f.query({})
    expect(result).toEqual({ registry: '127.0.0.1:5000', repositories: [
      { name: 'team/model', description: 'Model image', updatedBy: 'lihaifeng', updatedAt: 123 },
      { name: 'empty', description: '' },
    ], next_cursor: null })
    expect(JSON.stringify(result)).not.toMatch(/registry-secret|registry-user|worktable-secret|session-1/)
    await f.query({})
    expect(f.logins()).toBe(1)
  })
  it('lists tags and usable image references for nested repositories', async () => {
    const f = fixture()
    expect(await f.query({ repository: 'team/model' })).toEqual({ registry: '127.0.0.1:5000', repository: 'team/model',
      tags: [{ tag: 'latest', reference: '127.0.0.1:5000/team/model:latest' },
        { tag: 'v1', reference: '127.0.0.1:5000/team/model:v1' }], next_cursor: null })
    expect(f.fetch.mock.calls.some(([url]) => String(url).endsWith('/images/descriptions'))).toBe(false)
  })
  it('handles null tag lists', async () => {
    expect(await fixture({ tags: null }).query({ repository: 'team/model' })).toMatchObject({ tags: [] })
  })
  it('returns and accepts pagination cursors, without following arbitrary links', async () => {
    const f = fixture({ link: '</v2/_catalog?n=2&last=team%2Fmodel>; rel="next"' })
    expect(await f.query({ limit: 2 })).toMatchObject({ next_cursor: 'team/model' })
    const second = fixture()
    await second.query({ cursor: 'team/model', limit: 2 })
    const proxy = second.fetch.mock.calls.find(([url]) => String(url).endsWith('/proxy'))!
    expect(new URL(JSON.parse(String(proxy[1]?.body)).url).searchParams.get('last')).toBe('team/model')
  })
  it.each(['<http://evil.example/v2/_catalog?last=x>; rel="next"', '</auth/login?last=x>; rel="next"',
    '</v2/_catalog>; rel="next"'])('rejects unsafe or invalid pagination: %s', async link => {
    await expect(fixture({ link }).query({})).rejects.toThrow(/pagination/)
  })
  it('relogs in once on an expired worktable session', async () => {
    const f = fixture({ reauth: true })
    await f.query({})
    expect(f.logins()).toBe(2)
  })
  it.each([401, 404, 500])('reports registry HTTP %s without echoing sensitive error bodies', async status => {
    await expect(fixture({ status, body: 'registry-secret' }).query({})).rejects.toThrow(`HTTP ${status}`)
    await fixture({ status, body: 'registry-secret' }).query({}).catch(error => expect(String(error)).not.toContain('registry-secret'))
  })
  it.each(['not json', '{"repositories":42}', '{"repositories":[1]}'])('rejects malformed data: %s', async body => {
    await expect(fixture({ body }).query({})).rejects.toThrow(/Invalid image registry/)
  })
  it.each(['user:secret@localhost', 'localhost/path', 'localhost?token=x', 'localhost#hash'])('rejects host injection: %s', async host => {
    const f = fixture({ host })
    await expect(f.query({})).rejects.toThrow(/Invalid image registry host/)
    expect(f.fetch.mock.calls.some(([url]) => String(url).endsWith('/proxy'))).toBe(false)
  })
  it('validates schema and reports missing worktable authentication before issuing requests', async () => {
    const f = fixture()
    for (const args of [{ repository: '../bad' }, { repository: 'bad?x=1' }, { limit: 0 }, { limit: 1001 }, { delete: true }]) {
      expect(() => ImagesQuerySchema.parse(args)).toThrow()
    }
    const client = new ImagesClient(() => SettingsSchema.parse({}))
    expect(() => client.list(ImagesQuerySchema.parse({}))).toThrow(/pipeline.auth/)
    expect(f.fetch).not.toHaveBeenCalled()
  })
  it('registers one read-only worker tool with the query schema', async () => {
    const f = fixture()
    const tools = imagesTools(f.client)
    expect(tools.map(t => t.name)).toEqual(['images_list'])
    expect(await tools[0]!.execute(tools[0]!.schema.parse({}), new AbortController().signal))
      .toMatchObject({ registry: '127.0.0.1:5000' })
  })
})
