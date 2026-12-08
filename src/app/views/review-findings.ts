/**
 * 评审结果的入库与读取。
 *
 * 一次评审对应一条记录，键是仓库、请求号与提交号；记录内的发现按指纹去重，
 * 因此同一次评审被提交两遍只会增加修订号，不会产生重复条目。
 */
import { KV } from '../../kv.ts'
import { canonicalBlock, fingerprintOf, MARKER, parseReviewComment, type ParsedReview } from '../../review/findings.ts'
import { REVIEW_WINDOWS } from '../../review/metrics.ts'
import { earliestOutcomeAt, outcomeWindowOpen, type OutcomeMetric, type OutcomeObservation } from '../../review/outcomes.ts'
import type { FindingVerdict, ReviewFindingRecord, ReviewFollowups, ReviewUsage, StoredReviewFinding } from '../../review/records.ts'
import type { Store } from '../store.ts'

export interface SaveReviewFindingsInput {
  /** 仓库全名，例如 TokensService/agentic-xds。 */
  repo: string
  /** 合并请求编号。 */
  pr: number
  /** 产出这次评审的工单，便于回溯。 */
  ticketId?: string
  /** 工人提交的评审对象，形如 { review, findings }。 */
  payload: unknown
  /** 合并请求的网页地址，面板用它做跳转。 */
  url?: string
  /** 增量复审的起点提交，留给大点五，当前只存不算。 */
  since?: string
  /** 这次评审的成本；没有采集时不传。 */
  usage?: ReviewUsage
  /** 这次评审之后的追问计数；没有采集时不传。 */
  followups?: ReviewFollowups
  now?: number
}

export interface SavedReviewFindings {
  stored: true
  repository: string
  pr: number
  head: string
  base: string
  verdict: ReviewFindingRecord['verdict']
  /** 本次新收下的发现条数，已存在的按指纹跳过。 */
  added: number
  /** 记录里现有的发现总数。 */
  findings: number
  revision: number
  /** 贴回评论用的标准结构块，与库里存的是同一份。 */
  block: string
  /** 整条记录级别的提示，例如结论与发现不自洽。 */
  warnings: string[]
}

/** 一条评审记录的键。仓库名统一小写，避免大小写造成两条记录。 */
export function reviewFindingsKey(repo: string, pr: number, head: string) {
  return KV.review.findings(JSON.stringify([repo.trim().toLowerCase(), pr, head.trim().toLowerCase()]))
}

/**
 * 收下工人提交的评审结果。
 * @throws 当提交的内容不满足最小形状（缺头部提交号、缺 base、结论取值不认识）时抛出，消息里写明原因。
 */
/**
 * 把工具交上来的对象解析成评审值。
 * @throws 当缺字段或结构不对时抛出
 */
export function parseReviewPayload(payload: unknown): ParsedReview {
  const parsed = parseReviewComment(`${MARKER}\n\`\`\`json\n${JSON.stringify(payload)}\n\`\`\``)
  if (!parsed.ok) throw new Error(`评审结果不合法：${parsed.message}`)
  return parsed.value
}

export function saveReviewFindings(store: Store, input: SaveReviewFindingsInput): SavedReviewFindings {
  const parsed = { ok: true as const, value: parseReviewPayload(input.payload) }
  const repo = input.repo.trim().toLowerCase()
  const key = reviewFindingsKey(repo, input.pr, parsed.value.review.head)
  const now = new Date(input.now ?? Date.now()).toISOString()
  return store.atomic(() => {
    const previous = store.get(key)
    const merged = new Map<string, StoredReviewFinding>()
    for (const finding of previous?.findings ?? []) merged.set(finding.fingerprint, finding)
    let added = 0
    for (const finding of parsed.value.findings) {
      const fingerprint = fingerprintOf(finding)
      if (merged.has(fingerprint)) continue
      merged.set(fingerprint, { ...finding, fingerprint })
      added += 1
    }
    const value: ReviewFindingRecord = {
      repo,
      pr: input.pr,
      head: parsed.value.review.head,
      base: parsed.value.review.base,
      ...(input.url ? { url: input.url } : previous?.url ? { url: previous.url } : {}),
      ...(input.since ?? previous?.since ? { since: input.since ?? previous!.since! } : {}),
      ...(input.usage ? { usage: input.usage } : previous?.usage ? { usage: previous.usage } : {}),
      ...(input.followups ? { followups: input.followups } : previous?.followups ? { followups: previous.followups } : {}),
      verdict: parsed.value.review.verdict,
      mode: parsed.value.review.mode,
      ...(parsed.value.review.round !== undefined ? { round: parsed.value.review.round } : {}),
      checks: parsed.value.review.checks,
      gaps: parsed.value.review.gaps,
      findings: [...merged.values()],
      ...(input.ticketId ? { ticketId: input.ticketId } : {}),
      storedAt: previous?.storedAt ?? now,
      revision: (previous?.revision ?? 0) + 1,
    }
    store.set(key, value)
    return {
      stored: true as const,
      repository: value.repo,
      pr: value.pr,
      head: value.head,
      base: value.base,
      verdict: value.verdict,
      added,
      findings: value.findings.length,
      revision: value.revision,
      block: canonicalBlock(parsed.value),
      warnings: parsed.value.warnings,
    }
  })
}

/** 读取某个仓库的评审记录，可按请求号与提交号收窄。 */
export function readReviewFindings(store: Store, repo: string, pr?: number, head?: string): ReviewFindingRecord[] {
  const rows = store.db
    .prepare('SELECT value FROM kv WHERE key GLOB ?')
    .all(KV.review.findings.prefix + '*')
    .map(row => JSON.parse(String(row.value)) as ReviewFindingRecord)
  const name = repo.trim().toLowerCase()
  return rows
    .filter(record => record.repo === name && (pr === undefined || record.pr === pr) && (head === undefined || record.head === head.trim().toLowerCase()))
    .sort((a, b) => b.storedAt.localeCompare(a.storedAt))
}

/** 面板一行：一次评审的记录加上它的判决统计。 */
export interface ReviewFindingsRow extends ReviewFindingRecord {
  counts: Record<FindingVerdict, number>
}

const emptyCounts = (): Record<FindingVerdict, number> =>
  ({ pending: 0, confirmed: 0, incorrect: 0, intentional: 0, preexisting: 0, deferred: 0 })

function count(record: ReviewFindingRecord): Record<FindingVerdict, number> {
  const counts = emptyCounts()
  for (const finding of record.findings) counts[finding.verdict ?? 'pending'] += 1
  return counts
}

/** 面板要的列表：全部评审记录，按时间倒序；给出仓库时只取该仓库。 */
export function listReviewFindings(store: Store, repo?: string): ReviewFindingsRow[] {
  const name = repo?.trim().toLowerCase()
  const rows = store.db
    .prepare('SELECT value FROM kv WHERE key GLOB ?')
    .all(KV.review.findings.prefix + '*')
    .map(row => JSON.parse(String(row.value)) as ReviewFindingRecord)
    .filter(record => !name || record.repo === name)
    .sort((a, b) => b.storedAt.localeCompare(a.storedAt))
  return rows.map(record => ({ ...record, counts: count(record) }))
}

/**
 * 记下这一次评审发布出去的评论编号：锚点一条，每条发现一条。
 * @param input 锚点编号与逐条发现的编号
 */
export function saveReviewComments(store: Store, input: {
  repo: string
  pr: number
  head: string
  anchor: string
  findings: ReadonlyArray<{ fingerprint: string; commentId: string }>
}): { revision: number } {
  const key = reviewFindingsKey(input.repo, input.pr, input.head)
  return store.atomic(() => {
    const record = store.get(key)
    if (!record) throw new Error('没有这次评审的记录，请刷新页面')
    const byFingerprint = new Map(input.findings.map(entry => [entry.fingerprint, entry.commentId]))
    const next: ReviewFindingRecord = {
      ...record,
      findings: record.findings.map(finding => byFingerprint.has(finding.fingerprint)
        ? { ...finding, commentId: byFingerprint.get(finding.fingerprint)! }
        : finding),
      review: { commentId: input.anchor, state: record.review?.state ?? 'pending',
        observedAt: record.review?.observedAt ?? new Date().toISOString(), events: record.review?.events ?? [] },
      revision: record.revision + 1,
    }
    store.set(key, next)
    return { revision: next.revision }
  })
}
/** 找这个合并请求在观察记录里的合并或关闭时间；没有就返回 undefined。 */
export function closedAtOf(store: Store, repo: string, pr: number): string | undefined {
  const name = repo.trim().toLowerCase()
  const candidates = [
    `https://gitcode.com/${name}/merge_requests/${pr}`,
    `https://github.com/${name}/pull/${pr}`,
  ]
  for (const row of store.db.prepare('SELECT value FROM kv WHERE key GLOB ?').all(KV.review.pulls.prefix + '*')) {
    const value = JSON.parse(String(row.value)) as { url?: string; state?: string; closedAt?: string }
    if (!value.url || !candidates.some(candidate => candidate.toLowerCase() === value.url!.toLowerCase())) continue
    if (value.closedAt && (value.state === 'merged' || value.state === 'closed')) return value.closedAt
  }
  return undefined
}

export interface SaveOutcomeInput {
  repo: string
  pr: number
  head: string
  metric: OutcomeMetric
  happened: boolean
  note?: string
  by: string
  /** 合并或关闭的时刻；由调用方查好，便于把窗口判定留在同一处。 */
  closedAt: string
  now?: number
}

/**
 * 追加一条结果回看记录。
 * @throws 当窗口未满时抛出，消息里写明这一项要等到哪一天
 */
export function saveReviewOutcome(store: Store, input: SaveOutcomeInput): { revision: number; observation: OutcomeObservation } {
  const now = input.now ?? Date.now()
  if (!outcomeWindowOpen(input.metric, input.closedAt, now)) {
    const earliest = earliestOutcomeAt(input.metric, input.closedAt)
    throw new Error(`这一项的回看窗口未满，最早可在 ${earliest?.slice(0, 10) ?? '合并后'} 录入`)
  }
  const key = reviewFindingsKey(input.repo, input.pr, input.head)
  return store.atomic(() => {
    const record = store.get(key)
    if (!record) throw new Error('没有这次评审的记录，请刷新页面')
    const observation: OutcomeObservation = {
      metric: input.metric,
      happened: input.happened,
      at: new Date(now).toISOString(),
      by: input.by,
      ...(input.note ? { note: input.note } : {}),
    }
    const next: ReviewFindingRecord = {
      ...record,
      outcomes: [...(record.outcomes ?? []), observation],
      revision: record.revision + 1,
    }
    store.set(key, next)
    return { revision: next.revision, observation }
  })
}

/** 写入一次追问采集结果，覆盖旧的计数并抬高修订号。 */
export function saveReviewFollowups(store: Store, input: {
  repo: string
  pr: number
  head: string
  followups: ReviewFollowups
}): { revision: number; followups: ReviewFollowups } {
  const key = reviewFindingsKey(input.repo, input.pr, input.head)
  return store.atomic(() => {
    const record = store.get(key)
    if (!record) throw new Error('没有这次评审的记录，请刷新页面')
    const next: ReviewFindingRecord = { ...record, followups: input.followups, revision: record.revision + 1 }
    store.set(key, next)
    return { revision: next.revision, followups: input.followups }
  })
}

/** 待判提醒：只看没有判定的发现；暂缓算已判，不催。 */
export interface ReviewPendingSummary {
  /** 没有判定的发现条数。 */
  pending: number
  /** 已判为暂缓的发现条数，提示里说明不催。 */
  deferred: number
  /** 其中超过阈值仍未判的条数。 */
  overdue: number
  /** 最早一条未判发现所属评审的入库时间。 */
  oldestAt?: string
  /** 当前阈值，小时。 */
  thresholdHours: number
}

/**
 * 汇总需要人处理的评审发现。
 * @param now 当前毫秒时间，便于测试注入
 */
export function reviewPendingSummary(store: Store, now = Date.now()): ReviewPendingSummary {
  const rows = store.db
    .prepare('SELECT value FROM kv WHERE key GLOB ?')
    .all(KV.review.findings.prefix + '*')
    .map(row => JSON.parse(String(row.value)) as ReviewFindingRecord)
  const thresholdMs = REVIEW_WINDOWS.pendingHours * 3_600_000
  let pending = 0
  let deferred = 0
  let overdue = 0
  let oldest: number | undefined
  for (const row of rows) {
    const at = Date.parse(row.storedAt)
    for (const finding of row.findings) {
      if (finding.verdict === 'deferred') { deferred += 1; continue }
      // 已处理 = 有旧判定，或评论区赞踩已经给出明确态度（认同或不认同）。
      const judged = finding.verdict !== undefined && finding.verdict !== 'pending'
      const reacted = finding.reaction !== undefined && finding.reaction.state !== 'pending'
      if (judged || reacted) continue
      pending += 1
      if (!Number.isFinite(at)) continue
      oldest = oldest === undefined ? at : Math.min(oldest, at)
      if (now - at > thresholdMs) overdue += 1
    }
  }
  return {
    pending,
    deferred,
    overdue,
    ...(oldest === undefined ? {} : { oldestAt: new Date(oldest).toISOString() }),
    thresholdHours: REVIEW_WINDOWS.pendingHours,
  }
}

export interface SaveVerdictInput {
  repo: string
  pr: number
  head: string
  fingerprint: string
  verdict: FindingVerdict
  /** 判定人写的备注，可空。 */
  note?: string
  /** 读到的那一版记录，冲突时拒绝写入，要求刷新。 */
  revision: number
  /** 判定人；面板写 panel。 */
  by: string
  now?: number
}

/**
 * 写入一条发现的人工判定。
 * @throws 当记录不存在、版本已变或发现不在记录里时抛出，消息说明该刷新还是该换目标。
 */
export function saveReviewVerdict(store: Store, input: SaveVerdictInput): { revision: number } {
  const key = reviewFindingsKey(input.repo, input.pr, input.head)
  return store.atomic(() => {
    const record = store.get(key)
    if (!record) throw new Error('没有这次评审的记录，请刷新页面')
    if (record.revision !== input.revision) throw new Error('这条评审记录已经变化，请刷新后再判')
    const finding = record.findings.find(item => item.fingerprint === input.fingerprint)
    if (!finding) throw new Error('这条发现不在当前记录里，请刷新页面')
    const at = new Date(input.now ?? Date.now()).toISOString()
    const change = { verdict: input.verdict, by: input.by, at, ...(input.note ? { note: input.note } : {}) }
    const next: ReviewFindingRecord = {
      ...record,
      findings: record.findings.map(item => item.fingerprint === input.fingerprint
        ? { ...item, verdict: input.verdict, verdictBy: input.by, verdictAt: at,
          ...(input.note ? { verdictReason: input.note } : {}),
          history: [...(item.history ?? []), change] }
        : item),
      revision: record.revision + 1,
    }
    store.set(key, next)
    return { revision: next.revision }
  })
}
