/**
 * 同一合并请求的相邻两轮之间，哪些问题新出现、哪些不再出现。
 *
 * 比较用指纹，不用文字：指纹由路径、行号与归一化标题算出，因此同一条问题跨轮次能对上。
 * 第一轮没有可比的上一轮，差集为空。
 */
import type { StoredReviewFinding } from './records.ts'

/** 一条变化的身份与标题，标题取它所属那一轮的原文。 */
export interface RoundChange {
  fingerprint: string
  title: string
}

/** 一轮相对上一轮的增减。 */
export interface RoundDiff {
  added: readonly RoundChange[]
  gone: readonly RoundChange[]
}

const EMPTY: RoundDiff = { added: [], gone: [] }

const changes = (findings: readonly StoredReviewFinding[], fingerprints: readonly string[]): RoundChange[] =>
  fingerprints.map(fingerprint => ({
    fingerprint,
    title: findings.find(finding => finding.fingerprint === fingerprint)?.title ?? fingerprint,
  }))

/**
 * 按时间正序给出每一轮相对上一轮的差异。
 * @param rounds 同一合并请求的评审记录，必须已按时间从早到晚排好
 * @returns 与 `rounds` 等长的数组，第一个元素恒为空
 */
export function roundDiffs(rounds: ReadonlyArray<{ findings: readonly StoredReviewFinding[] }>): RoundDiff[] {
  return rounds.map((round, index) => {
    const previous = rounds[index - 1]
    if (!previous) return EMPTY
    const before = new Set(previous.findings.map(finding => finding.fingerprint))
    const now = new Set(round.findings.map(finding => finding.fingerprint))
    return {
      added: changes(round.findings, [...now].filter(fingerprint => !before.has(fingerprint))),
      gone: changes(previous.findings, [...before].filter(fingerprint => !now.has(fingerprint))),
    }
  })
}
