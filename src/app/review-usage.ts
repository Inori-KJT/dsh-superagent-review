/**
 * 一次评审的成本记账。
 *
 * 只记能从工单上真实读到的两样：执行器主会话一个，以及从工人收到这次请求到提交评审结果的耗时。
 * 子会话与 token 宿主当前没有按会话暴露，因此不计；面板把缺的项显示为未采集，而不是补零。
 */
import type { Assignment, Ticket } from '../core/model.ts'
import type { ReviewUsage } from '../review/records.ts'

/** 取最近的执行；没有任何执行时返回 undefined。 */
function latest(assignments: readonly Assignment[] | undefined): Assignment | undefined {
  return assignments?.at(-1)
}

/**
 * 由工单算一次评审的成本。
 *
 * 起算点取工人最近一次收到请求的时刻：同一张工单上的第二轮评审会挂成新输入，
 * 若从执行开始算，会把整张工单的寿命都算进来。没有投递时间才退回执行开始时间。
 * @param ticket 产出这次评审的工单
 * @param now 提交评审结果的时刻，便于测试注入
 * @returns 有起算时间时返回会话数与耗时；没有时返回 undefined，表示这轮无法记账
 */
export function reviewUsageOf(ticket: Pick<Ticket, 'assignments'>, now = Date.now()): ReviewUsage | undefined {
  const assignment = latest(ticket.assignments)
  const from = assignment?.deliveredAt ?? assignment?.startedAt
  const started = from ? Date.parse(from) : Number.NaN
  if (!Number.isFinite(started)) return undefined
  return { sessions: 1, durationMs: Math.max(0, now - started) }
}
