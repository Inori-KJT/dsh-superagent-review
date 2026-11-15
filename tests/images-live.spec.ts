/** Optional read-only smoke against an existing worktable; never changes registry or worktable data. */
import '../src/app/assessment.ts'
import { expect, it } from 'vitest'
import { SettingsSchema } from '../src/policy.ts'
import { ImagesClient, ImagesQuerySchema } from '../src/app/tools/images.ts'

it.runIf(!!process.env.WORKTABLE_LIVE_PASS)('reads the configured worktable registry and one repository tag page', async () => {
  const client = new ImagesClient(() => SettingsSchema.parse({ pipeline: {
    baseUrl: process.env.WORKTABLE_LIVE_URL ?? 'http://127.0.0.1:3051',
    auth: { username: process.env.WORKTABLE_LIVE_USER ?? 'lihaifeng', password: process.env.WORKTABLE_LIVE_PASS! },
  } }))
  const catalog = await client.list(ImagesQuerySchema.parse({ limit: 10 }))
  expect(catalog).toHaveProperty('registry')
  expect(catalog).toHaveProperty('repositories')
  if ('repositories' in catalog && catalog.repositories?.length) {
    const repository = catalog.repositories[0]!.name
    const tags = await client.list(ImagesQuerySchema.parse({ repository, limit: 10 }))
    expect(tags).toHaveProperty('repository', repository)
    expect(tags).toHaveProperty('tags')
    console.log(JSON.stringify({ registry: catalog.registry, repositoriesInPage: catalog.repositories.length,
      repository, tagsInPage: 'tags' in tags ? tags.tags?.length : 0 }))
  }
  expect(JSON.stringify(catalog)).not.toContain(process.env.WORKTABLE_LIVE_PASS)
}, 120000)
