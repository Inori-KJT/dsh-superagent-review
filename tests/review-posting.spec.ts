import { expect, it } from 'vitest'
import { anchorComment, findingComment, FINDING_MARKER_PREFIX } from '../src/review/posting.ts'
import { listPosted } from '../src/app/review-posting.ts'
import type { ParsedFinding, ParsedReview } from '../src/review/findings.ts'

const finding = (over: Partial<ParsedFinding> = {}): ParsedFinding => ({
  file: 'eligibility.mjs', line: 2, severity: 'major', title: '金额恰好等于门槛时被判定为不符合',
  trigger: '调用 qualifies(amount, minimum) 且 amount === minimum', outcome: '相等时返回 false',
  warnings: [], ...over,
} as ParsedFinding)

const review = (over: Partial<ParsedReview['review']> = {}): ParsedReview => ({
  review: {
    head: '26626518e5992042763d0ca97a0d269ee0ed1153', base: '394c579314d2dcc0c7ef9001f5c9c9ec26bc7327',
    verdict: 'needs_fix', mode: 'full', checks: ['pytest → 36 passed'], gaps: ['未连接真实工作台'], ...over,
  },
  findings: [],
  warnings: [],
} as unknown as ParsedReview)

it('行内评论带上短号、严重度中文、触发条件与错误结果，并以标记结尾', () => {
  const { index, body } = findingComment(finding(), 1, 'd80504cffbe93715', '26626518')
  expect(index).toBe(1)
  expect(body).toContain('#1 重要｜金额恰好等于门槛时被判定为不符合')
  expect(body).toContain('触发条件：调用 qualifies(amount, minimum) 且 amount === minimum')
  expect(body).toContain('错误结果：相等时返回 false')
  expect(body.trimEnd().endsWith(`review=26626518 -->`)).toBe(true)
  expect(body).toContain(FINDING_MARKER_PREFIX)
})

it('没有触发条件与结果时退回 detail，不出现空段落', () => {
  const { body } = findingComment(finding({ trigger: undefined, outcome: undefined, detail: '一句说明' }), 3, 'f1', 'h1')
  expect(body).toContain('一句说明')
  expect(body).not.toContain('触发条件：')
})

it('锚点评论给索引、检查与缺口，并说明表态方式', () => {
  const text = anchorComment(review(), [{ finding: finding(), fingerprint: 'f1' }], { block: '<!-- superagent-review:v1 -->' })
  expect(text).toContain('1. `eligibility.mjs:2` 金额恰好等于门槛时被判定为不符合')
  expect(text).toContain('已执行的检查')
  expect(text).toContain('未能验证的缺口')
  expect(text).toContain('点赞表示认同')
  expect(text.trimEnd().endsWith('<!-- superagent-review:v1 -->')).toBe(true)
})

it('有自定义叙述时放在最前面，没有时用模板', () => {
  const custom = anchorComment(review(), [], { summary: '这次只看了边界条件' })
  expect(custom.indexOf('这次只看了边界条件')).toBeGreaterThan(custom.indexOf('This is by an automated agent'))
  const plain = anchorComment(review(), [])
  expect(plain).toContain('共 0 条发现')
})

it('没有检查与缺口时不写那两个小节', () => {
  const text = anchorComment(review({ checks: [], gaps: [] }), [])
  expect(text).not.toContain('已执行的检查')
  expect(text).not.toContain('未能验证的缺口')
})

it('发布前按提交号与指纹认领已有评论，避免重复发', async () => {
  const head = 'aaaabbbbccccdddd'
  const anchorBody = '<!-- superagent-review:v1 -->\n```json\n' + JSON.stringify({
    review: { head, base: '1111222233334444', verdict: 'needs_fix', checks: [], gaps: [] }, findings: [] }) + '\n```'
  const inlineBody = '#1 重要｜金额等于门槛时被拒绝\n<!-- superagent-review-finding:v1 fingerprint=fp1 review=' + head + ' -->'
  const source = { commands: { pages: async () => [
    { id: 11, body: anchorBody },
    { id: 12, body: inlineBody },
    { id: 13, body: '#1 重要｜同一指纹的另一条\n<!-- superagent-review-finding:v1 fingerprint=fp1 review=' + head + ' -->' },
    { id: 14, body: '别的请求的评论' },
  ] } } as unknown as import('../src/sources/host.ts').SourceContext
  const posted = await listPosted(source, 53, head)
  expect(posted.anchor).toBe('11')
  // 同一指纹只认第一条，后来的重复评论不会被认领成新的一条
  expect(posted.findings.get('fp1')).toBe('12')
  expect(posted.findings.size).toBe(1)
})

it('提交号不匹配时不认领，交给发布流程新发', async () => {
  const source = { commands: { pages: async () => [
    { id: 21, body: '#1 重要｜x\n<!-- superagent-review-finding:v1 fingerprint=fp1 review=otherhead -->' },
  ] } } as unknown as import('../src/sources/host.ts').SourceContext
  const posted = await listPosted(source, 53, 'aaaabbbbccccdddd')
  expect(posted.anchor).toBeUndefined()
  expect(posted.findings.size).toBe(0)
})
