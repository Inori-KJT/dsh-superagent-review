import { expect, it } from 'vitest'
import { MARKER, MAX_FINDINGS, parseReviewComment } from '../src/review/findings.ts'

const head = '0bede5ddd1525b30d47bd26e0460d0a487930f8b'
const base = '22dd9d45624cd5ebd4dfe60bdce20229b711d67a'
const finding = (extra = '') => `{"file":"ci/pipeline-build.sh","line":15,"severity":"major","title":"默认组件名仍为 xds"${extra}}`
const review = (extra = '') => `{"head":"${head}","base":"${base}","verdict":"needs_fix"${extra}}`
const body = (findings: string, extra = '') => `{"review":${review(extra)},"findings":[${findings}]}`
const comment = (json: string) => `这是一段人读的正文。\n\n${MARKER}\n\`\`\`json\n${json}\n\`\`\``

it('收下只有四个必填字段的最小发现，并把它计为低置信', () => {
  const result = parseReviewComment(comment(body(finding())))
  expect(result.ok).toBe(true)
  if (!result.ok) return
  expect(result.value.findings).toHaveLength(1)
  expect(result.value.findings[0]).toMatchObject({ file: 'ci/pipeline-build.sh', line: 15, severity: 'major' })
  expect(result.value.review).toMatchObject({ head, base, verdict: 'needs_fix', mode: 'full' })
  // 没有触发条件也没有 detail，说明这条不可复现，因此计入低置信。
  expect(result.indicators).toMatchObject({ findings: 1, blockers: 0, important: 1, lowConfidence: 1 })
})

it('把 detail 当说不清时的出口，不产生补齐警告', () => {
  const result = parseReviewComment(comment(body(finding(',"detail":"并发标签去重依赖共享 HOME，独立 HOME 时会撞出同一秒的 tag","confidence":"low"'))))
  expect(result.ok).toBe(true)
  if (!result.ok) return
  expect(result.value.findings[0]?.detail).toContain('共享 HOME')
  expect(result.value.findings[0]?.warnings).toHaveLength(0)
  expect(result.indicators.lowConfidence).toBe(1)
})

it('既无触发条件也无 detail 时记提示，但不丢弃', () => {
  const result = parseReviewComment(comment(body(finding())))
  expect(result.ok).toBe(true)
  if (!result.ok) return
  expect(result.value.findings[0]?.warnings.join()).toContain('需人工补充')
  expect(result.indicators.lowConfidence).toBe(1)
})

it('没有标记时明确报 no-marker', () => {
  const result = parseReviewComment('只有散文，没有结构块')
  expect(result).toEqual({ ok: false, reason: 'no-marker', message: expect.stringContaining('结构块标记') })
})

it('标记之后没有 JSON 时报 no-json', () => {
  const result = parseReviewComment(`${MARKER}\n这里什么都没有`)
  expect(result.ok).toBe(false)
  if (result.ok) return
  expect(result.reason).toBe('no-json')
})

it('JSON 坏掉时报 invalid-json 并带上原因', () => {
  const result = parseReviewComment(comment('{"review":{'))
  expect(result.ok).toBe(false)
  if (result.ok) return
  expect(result.reason).toBe('invalid-json')
})

it('评审字段缺 head 时报 invalid-review', () => {
  const result = parseReviewComment(comment(`{"review":{"base":"${base}","verdict":"approve"},"findings":[]}`))
  expect(result.ok).toBe(false)
  if (result.ok) return
  expect(result.reason).toBe('invalid-review')
  expect(result.message).toContain('review.head')
})

it('把中文与 critical 这类同义严重度收下', () => {
  const result = parseReviewComment(comment(body(finding().replace('"major"', '"重要"'))))
  expect(result.ok).toBe(true)
  if (!result.ok) return
  expect(result.value.findings[0]?.severity).toBe('major')
  const critical = parseReviewComment(comment(body(finding().replace('"major"', '"critical"'))))
  expect(critical.ok && critical.value.findings[0]?.severity).toBe('blocker')
})

it('line 是字符串时转成数字，非法时按 1 并记警告', () => {
  const coerced = parseReviewComment(comment(body(finding().replace('"line":15', '"line":"15"'))))
  expect(coerced.ok && coerced.value.findings[0]?.line).toBe(15)
  const fallback = parseReviewComment(comment(body(finding().replace('"line":15', '"line":"见上"'))))
  expect(fallback.ok).toBe(true)
  if (!fallback.ok) return
  expect(fallback.value.findings[0]?.line).toBe(1)
  expect(fallback.value.findings[0]?.warnings.join()).toContain('按 1 处理')
})

it('给出改动清单时核对位置，越界只记警告', () => {
  const inside = parseReviewComment(comment(body(finding())), ['ci/pipeline-build.sh'])
  expect(inside.ok && inside.indicators).toMatchObject({ located: 1, unlocated: 0 })
  const outside = parseReviewComment(comment(body(finding())), ['other.sh'])
  expect(outside.ok).toBe(true)
  if (!outside.ok) return
  expect(outside.indicators.unlocated).toBe(1)
  expect(outside.value.findings[0]?.warnings.join()).toContain('位置未确认')
})

it('正文里有多块时取最后一块', () => {
  const first = comment(body(finding().replace('xds', '旧块')))
  const last = `${first}\n\n${MARKER}\n\`\`\`json\n${body(finding().replace('xds', '新块'))}\n\`\`\``
  const result = parseReviewComment(last)
  expect(result.ok).toBe(true)
  if (!result.ok) return
  expect(result.value.findings[0]?.title).toContain('新块')
})

it('发现数超过上限时截断并记警告', () => {
  const many = Array.from({ length: MAX_FINDINGS + 3 }, () => finding()).join(',')
  const result = parseReviewComment(comment(body(many)))
  expect(result.ok).toBe(true)
  if (!result.ok) return
  expect(result.value.findings).toHaveLength(MAX_FINDINGS)
  expect(result.value.warnings.join()).toContain('超过上限')
})

it('结论与发现不自洽时提示核对', () => {
  const result = parseReviewComment(comment(body(finding(), ',"verdict":"approve"')))
  expect(result.ok).toBe(true)
  if (!result.ok) return
  expect(result.value.warnings.join()).toContain('建议核对结论')
})

it('缺 findings 字段按零发现处理并提示', () => {
  const result = parseReviewComment(comment(`{"review":${review()}}`))
  expect(result.ok).toBe(true)
  if (!result.ok) return
  expect(result.value.findings).toHaveLength(0)
  expect(result.value.warnings.join()).toContain('没有 findings 字段')
})

it('缺 title 或 file 的发现被跳过且不影响其它条', () => {
  const broken = '{"file":"a.ts","line":1,"severity":"nit"}'
  const result = parseReviewComment(comment(body(`${broken},${finding()}`)))
  expect(result.ok).toBe(true)
  if (!result.ok) return
  expect(result.value.findings).toHaveLength(1)
  expect(result.value.warnings.join()).toContain('缺少 title')
})
