/**
 * 发布格式：一次评审由一条锚点评论与每条发现一条行内评论组成。
 *
 * 锚点评论给索引与汇总，行内评论挂在具体代码行上；两者都带机器标记，
 * 于是表态能按评论编号落到单条发现，下一个人与下一个机器人都能按编号找到它。
 */
import type { ParsedFinding, ParsedReview } from './findings.ts'

/** 行内评论的标记：同一行用指纹与评审批次号绑定。 */
export const FINDING_MARKER_PREFIX = '<!-- superagent-review-finding:v1'

/** 严重度的中文标签，与人读的评论一致。 */
const SEVERITY_LABEL: Record<ParsedFinding['severity'], string> = {
  blocker: '阻塞', major: '重要', minor: '次要', nit: '提示',
}

/** 一条发现的行内评论正文。 */
export interface FindingComment {
  /** 第几条，从 1 开始，与锚点里的索引一致。 */
  index: number
  body: string
}

/**
 * 生成一条发现的评论正文。
 * @param finding 解析后的发现
 * @param index 它在本次评审里的序号，从 1 开始
 * @param fingerprint 它的指纹
 * @param reviewId 本次评审的批次号，取源提交号
 */
export function findingComment(finding: ParsedFinding, index: number, fingerprint: string, reviewId: string): FindingComment {
  const lines: string[] = [`#${index} ${SEVERITY_LABEL[finding.severity]}｜${finding.title}`, '']
  if (finding.trigger) lines.push(`触发条件：${finding.trigger}`)
  if (finding.outcome) lines.push(`错误结果：${finding.outcome}`)
  if (!finding.trigger && !finding.outcome && finding.detail) lines.push(finding.detail)
  if (finding.evidence) lines.push(`证据：${finding.evidence}`)
  if (finding.confidence === 'low') lines.push('置信度：低（评审方自己不确定）')
  lines.push('', `${FINDING_MARKER_PREFIX} fingerprint=${fingerprint} review=${reviewId} -->`)
  return { index, body: lines.join('\n') }
}

/**
 * 生成锚点评论正文：一条索引加汇总，外加兼容旧格式的结构块。
 * @param review 解析后的评审
 * @param findings 每条发现有指纹，顺序即编号
 * @param options 叙述与结构块由调用方给出，缺省用模板
 */
export function anchorComment(value: ParsedReview, findings: ReadonlyArray<{ finding: ParsedFinding; fingerprint: string }>,
  options: { summary?: string; block?: string } = {}): string {
  const review = value.review
  const lines: string[] = ['This is by an automated agent, not a human.', '']
  if (options.summary) lines.push(options.summary.trim(), '')
  else lines.push(`已检视 ${review.head.slice(0, 8)} → ${review.base.slice(0, 8)}，结论：${review.verdict}，共 ${findings.length} 条发现。`, '')
  if (findings.length > 0) {
    lines.push('这次评审的发现（每条挂在自己的代码行上，点开可看）：', '')
    findings.forEach((entry, index) => {
      const where = `${entry.finding.file}:${entry.finding.line}`
      lines.push(`${index + 1}. \`${where}\` ${entry.finding.title}`)
    })
    lines.push('')
  }
  if (review.checks.length > 0) {
    lines.push('已执行的检查：', '', ...review.checks.map(check => `- ${check}`), '')
  }
  if (review.gaps.length > 0) {
    lines.push('未能验证的缺口：', '', ...review.gaps.map(gap => `- ${gap}`), '')
  }
  lines.push('对任意一条发现点赞表示认同，点踩表示不认同；需要说明时直接回复。', '')
  if (options.block) lines.push(options.block)
  return lines.join('\n')
}
