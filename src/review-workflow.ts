/** Durable review state for one PR delivery, including prior rounds when its head changes. */
import type { ReviewFinding } from './app/pr-reviewer.ts'
import type { RoleModel } from './policy.ts'
export interface ReviewRound {
  head: string
  base: string
  model: RoleModel
  at: string
  risk: 'low' | 'ordinary' | 'high'
  findings: ReviewFinding[]
  checks: string[]
}
export interface ReviewWorkflow {
  ticketId: string
  pr: number
  url: string
  head: string
  base: string
  summary: string
  model: RoleModel
  phase: 'queued' | 'fix' | 'approval' | 'manual' | 'ready' | 'closed'
  rounds: ReviewRound[]
  repairs: number
  challenge: string
  required: number
  authorModel?: string
  approvalAt?: string
  readyAt?: string
  lastError?: string
  pipeline?: {
    id: string
    environments: string[]
    strategy: string
    state: 'new' | 'submitting' | 'running' | 'passed' | 'failed'
    runId?: string
  }
  approvals: Array<{ login: string; evidence: string }>
  reason: string
  nextAt: number
  failures: number
}
