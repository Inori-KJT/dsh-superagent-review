import { expect, it } from 'vitest'
import { appendEvents, addedCount, diffReactions, parseReactionItems, reactionTime, stateOf } from '../src/review/reactions.ts'

const item = (reactionId: string, emojiName = 'like', login = 'Inori-KJT') =>
  ({ reactionId, emojiName, login, at: reactionTime(reactionId) ?? '' })

it('从编号解出时刻，编号形态不对时不给时间', () => {
  expect(reactionTime('6b166331fd132d559fe962b6')).toBe('2026-12-07T07:41:37.000Z')
  expect(reactionTime('6b166490d3a3762bbd9783fa')).toBe('2026-12-07T07:47:28.000Z')
  expect(reactionTime('not-an-object-id')).toBeUndefined()
  expect(reactionTime('000000000000000000000000')).toBeUndefined()
})

it('解析平台返回，缺字段的条目被丢弃而不是猜', () => {
  const raw = [
    { id: '6b166331fd132d559fe962b6', emoji: '👍🏻', emoji_name: 'like', user: { login: 'Inori-KJT' } },
    { id: '6b166332fd132d559fe962b7', emoji: '👍🏻', user: { login: 'Inori-KJT' } },
    { emoji_name: 'like', user: { login: 'nobody' } },
  ]
  expect(parseReactionItems(raw)).toEqual([
    { reactionId: '6b166331fd132d559fe962b6', emojiName: 'like', login: 'Inori-KJT', at: '2026-12-07T07:41:37.000Z' },
  ])
  expect(parseReactionItems({ not: 'array' })).toEqual([])
})

it('赞与踩同时存在时按多数决，平票回到待处理', () => {
  const like = item('6b16633ce57c950ef3a6c097', 'like')
  const dislike = item('6b16648ed9bace0b1f5c2a80', 'dislike')
  // 一赞一踩票数相等，按人定的规则回到尚未反馈
  expect(stateOf([like, dislike])).toMatchObject({ state: 'pending', like: 1, dislike: 1 })
  // 两赞一踩则赞多
  const like2 = item('6b166490d3a3762bbd9783fa', 'like', 'someone-else')
  expect(stateOf([like, dislike, like2])).toMatchObject({ state: 'accepted', like: 2, dislike: 1 })
  // 两踩一赞则踩多
  const dislike2 = item('6b16648ed9bace0b1f5c2a80', 'dislike', 'someone-else')
  expect(stateOf([like, dislike, dislike2])).toMatchObject({ state: 'rejected', like: 1, dislike: 2 })
})

it('没有表态或只有未知表情时是尚未反馈', () => {
  expect(stateOf([])).toMatchObject({ state: 'pending' })
  expect(stateOf([item('6b166331fd132d559fe962b6', 'smile')])).toMatchObject({ state: 'pending', like: 0, dislike: 0 })
})

it('快照比对得出新增与撤销，撤销靠前后两次的快照差', () => {
  const a = item('6b166331fd132d559fe962b6')
  const b = item('6b166490d3a3762bbd9783fa', 'dislike')
  expect(diffReactions([a], [a, b])).toEqual({ added: [b], removed: [] })
  expect(diffReactions([a, b], [a])).toEqual({ added: [], removed: [b] })
  expect(diffReactions([a], [a])).toEqual({ added: [], removed: [] })
})

it('历史按观察顺序累积，撤销也记一条', () => {
  const a = item('6b166331fd132d559fe962b6')
  const first = appendEvents([], { added: [a], removed: [] }, '2026-12-07T08:00:00.000Z')
  const second = appendEvents(first, { added: [], removed: [a] }, '2026-12-07T08:05:00.000Z')
  expect(second.map(event => [event.kind, event.observedAt])).toEqual([['add', '2026-12-07T08:00:00.000Z'], ['remove', '2026-12-07T08:05:00.000Z']])
  expect(addedCount(second)).toBe(1)
})
