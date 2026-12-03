import { expect, it } from 'vitest'
import type { StoredReviewFinding } from '../src/review/records.ts'
import { roundDiffs } from '../src/review/thread.ts'

const finding = (fingerprint: string, title = `问题 ${fingerprint}`): StoredReviewFinding =>
  ({ file: `${fingerprint}.ts`, line: 1, severity: 'major', title, fingerprint, warnings: [] })

it('第一轮没有可比对象，差异为空', () => {
  expect(roundDiffs([{ findings: [finding('a')] }])).toEqual([{ added: [], gone: [] }])
})

it('第二轮新增与消失都按指纹算出来，并带上各自那一轮的标题', () => {
  const diffs = roundDiffs([
    { findings: [finding('a'), finding('b')] },
    { findings: [finding('b'), finding('c', '新问题')] },
  ])
  expect(diffs[1]).toEqual({
    added: [{ fingerprint: 'c', title: '新问题' }],
    gone: [{ fingerprint: 'a', title: '问题 a' }],
  })
})

it('三轮之间各算各的，不累积', () => {
  const diffs = roundDiffs([
    { findings: [finding('a')] },
    { findings: [finding('b')] },
    { findings: [finding('b')] },
  ])
  expect(diffs[1]).toMatchObject({ added: [{ fingerprint: 'b' }], gone: [{ fingerprint: 'a' }] })
  expect(diffs[2]).toEqual({ added: [], gone: [] })
})

it('完全相同时没有增减', () => {
  const diffs = roundDiffs([{ findings: [finding('a')] }, { findings: [finding('a')] }])
  expect(diffs[1]).toEqual({ added: [], gone: [] })
})
