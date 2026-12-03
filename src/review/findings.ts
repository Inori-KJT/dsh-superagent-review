/**
 * 审核评论的结构块解析。
 *
 * 设计取舍：写作端只要求最小形状（四个必填字段），严格全部放在这里。
 * 理由：写作端严格会逼模型硬凑字段或干脆不报，而解析端严格只会让一条发现降级成"需人工确认"。
 * 因此本模块的行为是"尽量收下，并把收下的代价写进 warnings"。
 */
import { createHash } from 'node:crypto'
import { z } from 'zod'

/** 结构块的标记行。取最后一次出现，避免正文里引用旧块。 */
export const MARKER = '<!-- superagent-review:v1 -->'

/** 单次提交的发现上限，超出截断并记警告。 */
export const MAX_FINDINGS = 50

const SEVERITIES = ['blocker', 'major', 'minor', 'nit'] as const
export type Severity = (typeof SEVERITIES)[number]

/** 常见同义写法到四档的映射。模型写成中文或 critical 都不至于丢掉整条。 */
const SEVERITY_ALIASES: Record<string, Severity> = {
  blocker: 'blocker',
  critical: 'blocker',
  severe: 'blocker',
  high: 'blocker',
  阻塞: 'blocker',
  需要处理: 'blocker',
  必须修改: 'blocker',
  major: 'major',
  important: 'major',
  medium: 'major',
  重要: 'major',
  严重: 'major',
  minor: 'minor',
  moderate: 'minor',
  low: 'minor',
  建议: 'minor',
  改进: 'minor',
  nit: 'nit',
  trivial: 'nit',
  minor_nit: 'nit',
  小项: 'nit',
  提示: 'nit',
}

export interface ParsedFinding {
  file: string
  line: number
  severity: Severity
  title: string
  category?: string
  trigger?: string
  outcome?: string
  detail?: string
  evidence?: string
  introducedByChange?: 'yes' | 'no' | 'unknown'
  confidence?: 'high' | 'medium' | 'low'
  warnings: string[]
}

export interface ParsedReview {
  review: {
    head: string
    base: string
    verdict: 'needs_fix' | 'approve' | 'needs_human'
    mode: 'full' | 'incremental'
    round?: number
    checks: string[]
    gaps: string[]
  }
  findings: ParsedFinding[]
  warnings: string[]
}

/** 供页面显示的计数，避免页面自己再算一遍。 */
export interface ParseIndicators {
  findings: number
  blockers: number
  important: number
  lowConfidence: number
  located: number
  unlocated: number
}

export type ParseResult =
  | { ok: true; value: ParsedReview; indicators: ParseIndicators }
  | { ok: false; reason: 'no-marker' | 'no-json' | 'invalid-json' | 'invalid-review'; message: string }

const sha = z.string().trim().regex(/^[0-9a-f]{7,64}$/i, 'head 与 base 需要 7 到 64 位提交号')

const Envelope = z.looseObject({
  review: z.looseObject({
    head: sha,
    base: sha,
    verdict: z.enum(['needs_fix', 'approve', 'needs_human']),
    mode: z.enum(['full', 'incremental']).optional(),
    round: z.number().int().min(1).max(99).optional(),
    checks: z.array(z.string()).optional(),
    gaps: z.array(z.string()).optional(),
  }),
  findings: z.array(z.unknown()).optional(),
})

function asText(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed ? trimmed : undefined
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

function asSeverity(value: unknown, warnings: string[]): Severity {
  const text = asText(value)?.toLowerCase()
  if (!text) {
    warnings.push('缺少 severity，按 minor 处理')
    return 'minor'
  }
  const direct = SEVERITY_ALIASES[text]
  if (direct) return direct
  warnings.push(`severity 取值 ${text} 无法识别，按 minor 处理`)
  return 'minor'
}

function asLine(value: unknown, warnings: string[]): number {
  const numeric = typeof value === 'number' ? value : Number(asText(value) ?? Number.NaN)
  if (Number.isInteger(numeric) && numeric > 0) return numeric
  warnings.push('line 不是正整数，按 1 处理')
  return 1
}

function asEnum<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  const text = asText(value)?.toLowerCase()
  return text && (allowed as readonly string[]).includes(text) ? (text as T) : undefined
}

/** 从标记之后取第一个 JSON 对象：优先取 json 围栏，其次按括号配平扫描。 */
function firstJsonObject(text: string): string | undefined {
  const fenced = /```(?:json)?[ \t]*\r?\n([\s\S]*?)```/i.exec(text)
  if (fenced?.[1]?.includes('{')) return fenced[1].trim()
  const start = text.indexOf('{')
  if (start < 0) return undefined
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < text.length; index += 1) {
    const char = text[index]!
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') inString = true
    else if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) return text.slice(start, index + 1)
    }
  }
  return undefined
}

/**
 * 解析一条审核评论。
 * @param text 评论正文
 * @param changedFiles 本次改动涉及的文件；给出时用它核对发现的位置，缺失只记警告
 */
export function parseReviewComment(text: string, changedFiles?: readonly string[]): ParseResult {
  const markerAt = text.lastIndexOf(MARKER)
  if (markerAt < 0) return { ok: false, reason: 'no-marker', message: '没有找到结构块标记，这条评论按散文处理' }
  const tail = text.slice(markerAt + MARKER.length)
  const json = firstJsonObject(tail)
  if (!json) return { ok: false, reason: 'no-json', message: '标记之后没有可解析的 json 对象' }

  let raw: unknown
  try {
    raw = JSON.parse(json)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return { ok: false, reason: 'invalid-json', message: `结构块不是合法 JSON：${detail}` }
  }

  const parsed = Envelope.safeParse(raw)
  if (!parsed.success) {
    const first = parsed.error.issues[0]
    const where = first?.path.join('.') ?? 'review'
    return { ok: false, reason: 'invalid-review', message: `评审字段 ${where} 不合法：${first?.message ?? '未知原因'}` }
  }

  const warnings: string[] = []
  const envelope = parsed.data
  const files = changedFiles ? new Set(changedFiles) : undefined
  const findings: ParsedFinding[] = []
  const rawFindings = envelope.findings ?? []
  if (envelope.findings === undefined) warnings.push('结构块里没有 findings 字段，按零发现处理')
  if (rawFindings.length > MAX_FINDINGS) {
    warnings.push(`发现数 ${rawFindings.length} 超过上限 ${MAX_FINDINGS}，只保留前 ${MAX_FINDINGS} 条`)
  }

  for (const item of rawFindings.slice(0, MAX_FINDINGS)) {
    if (!item || typeof item !== 'object') {
      warnings.push('有一条发现不是对象，已跳过')
      continue
    }
    const record = item as Record<string, unknown>
    const itemWarnings: string[] = []
    const file = asText(record.file)
    const title = asText(record.title)
    if (!file) {
      warnings.push(`有一条发现缺少 file，已跳过：${title ?? '(无标题)'}`)
      continue
    }
    if (!title) {
      warnings.push(`有一条发现缺少 title，已跳过：${file}`)
      continue
    }
    const trigger = asText(record.trigger)
    const outcome = asText(record.outcome)
    const detail = asText(record.detail)
    if (!detail && !trigger && !outcome) itemWarnings.push('既没有触发条件与错误结果，也没有 detail，需人工补充')
    if (files && !files.has(file)) itemWarnings.push(`位置未确认：${file} 不在本次改动清单里`)
    const introduced = asEnum(record.introducedByChange, ['yes', 'no', 'unknown'] as const)
    const confidence = asEnum(record.confidence, ['high', 'medium', 'low'] as const)
    findings.push({
      file,
      line: asLine(record.line, itemWarnings),
      severity: asSeverity(record.severity, itemWarnings),
      title,
      ...(asText(record.category) ? { category: asText(record.category) } : {}),
      ...(trigger ? { trigger } : {}),
      ...(outcome ? { outcome } : {}),
      ...(detail ? { detail } : {}),
      ...(asText(record.evidence) ? { evidence: asText(record.evidence) } : {}),
      ...(introduced ? { introducedByChange: introduced } : {}),
      ...(confidence ? { confidence } : {}),
      warnings: itemWarnings,
    })
  }

  const review = envelope.review
  if (review.verdict === 'approve' && findings.some(item => item.severity === 'blocker' || item.severity === 'major')) {
    warnings.push('结论写的是 approve，但发现了 blocker 或 major，建议核对结论')
  }
  if (review.verdict === 'needs_fix' && !findings.some(item => item.severity === 'blocker' || item.severity === 'major')) {
    warnings.push('结论写的是 needs_fix，但没有 blocker 或 major 级别的发现')
  }

  const value: ParsedReview = {
    review: {
      head: review.head.trim(),
      base: review.base.trim(),
      verdict: review.verdict,
      mode: review.mode ?? 'full',
      ...(review.round !== undefined ? { round: review.round } : {}),
      checks: review.checks ?? [],
      gaps: review.gaps ?? [],
    },
    findings,
    warnings,
  }

  const important = findings.filter(item => item.severity === 'blocker' || item.severity === 'major')
  const unlocated = findings.filter(item => item.warnings.some(text => text.startsWith('位置未确认')))
  const lowConfidence = findings.filter(item => item.confidence === 'low' || item.warnings.some(text => text.includes('需人工补充')))
  return {
    ok: true,
    value,
    indicators: {
      findings: findings.length,
      blockers: findings.filter(item => item.severity === 'blocker').length,
      important: important.length,
      lowConfidence: lowConfidence.length,
      located: findings.length - unlocated.length,
      unlocated: unlocated.length,
    },
  }
}

/** 一条发现的稳定身份：路径、行号与归一化后的标题。跨轮次比对与去重都用它。 */
export function fingerprintOf(finding: Pick<ParsedFinding, 'file' | 'line' | 'title'>): string {
  const normalized = finding.title.replace(/\s+/g, ' ').trim().toLowerCase()
  return createHash('sha1').update(`${finding.file.trim()}\n${finding.line}\n${normalized}`).digest('hex').slice(0, 16)
}

/** 把已解析的评审结果写成评论里那段标准结构块，保证库里存的与评论里贴的是同一份。 */
export function canonicalBlock(value: ParsedReview): string {
  const findings = value.findings.map(finding => ({
    file: finding.file,
    line: finding.line,
    severity: finding.severity,
    title: finding.title,
    ...(finding.category ? { category: finding.category } : {}),
    ...(finding.trigger ? { trigger: finding.trigger } : {}),
    ...(finding.outcome ? { outcome: finding.outcome } : {}),
    ...(finding.detail ? { detail: finding.detail } : {}),
    ...(finding.evidence ? { evidence: finding.evidence } : {}),
    ...(finding.introducedByChange ? { introducedByChange: finding.introducedByChange } : {}),
    ...(finding.confidence ? { confidence: finding.confidence } : {}),
  }))
  const review = {
    head: value.review.head,
    base: value.review.base,
    verdict: value.review.verdict,
    mode: value.review.mode,
    ...(value.review.round !== undefined ? { round: value.review.round } : {}),
    ...(value.review.checks.length ? { checks: value.review.checks } : {}),
    ...(value.review.gaps.length ? { gaps: value.review.gaps } : {}),
  }
  return `${MARKER}\n\`\`\`json\n${JSON.stringify({ review, findings })}\n\`\`\``
}
