/** 评审发现的入库形态。与 src/review/findings.ts 的解析结果共用字段，另外带稳定身份与轮次信息。 */
import type { ParsedFinding, ParsedReview } from './findings.ts'

/** 一条发现的人工判定。没有判决时视为待定。 */
export type FindingVerdict = 'pending' | 'confirmed' | 'incorrect' | 'intentional' | 'preexisting' | 'deferred'

/** 一次判决变更，按时间累积，最新的在后。 */
export interface VerdictChange {
  verdict: FindingVerdict
  by: string
  at: string
  /** 判定人写的备注，可空。 */
  note?: string
}

/** 入库的一条发现：解析结果加上指纹，以及人的判决与判决历史。 */
export interface StoredReviewFinding extends ParsedFinding {
  fingerprint: string
  /** 人的判定；缺省表示还没有人看。 */
  verdict?: FindingVerdict
  /** 判定人，由面板写入。 */
  verdictBy?: string
  verdictAt?: string
  verdictReason?: string
  /** 每次改判都追加一条，撤销也记一条。 */
  history?: VerdictChange[]
}

/** 一次评审在库里的形态：一个仓库加一个请求号加一个提交号对应一条记录。 */
export interface ReviewFindingRecord {
  repo: string
  pr: number
  head: string
  base: string
  /** 合并请求的网页地址，面板用它做跳转；来源没有给出时可缺省。 */
  url?: string
  verdict: ParsedReview['review']['verdict']
  mode: ParsedReview['review']['mode']
  round?: number
  checks: string[]
  gaps: string[]
  findings: StoredReviewFinding[]
  ticketId?: string
  storedAt: string
  revision: number
}
