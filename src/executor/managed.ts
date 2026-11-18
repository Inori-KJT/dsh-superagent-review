/** Per-ticket executor dispatch; a ticket retains the agent selected at acceptance even after the global setting changes. */
import type { AssessmentOutcome, Assignment, Executor, Ticket } from '../core/index.ts'
import type { DshExecutor } from './dsh.ts'
import type { CliExecutor } from './cli.ts'

/** Composes the DSH and external CLI executors behind the Engine's one Executor port. */
export class ManagedExecutor implements Executor {
  constructor(readonly dsh: DshExecutor, readonly cli: CliExecutor) {}
  private for(ticket: Ticket): DshExecutor | CliExecutor { return ticket.execution?.agent && ticket.execution.agent !== 'dsh' ? this.cli : this.dsh }
  /** Execution metadata records the selected agent before the Engine accepts the ticket. */
  prepare(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>): Ticket { return this.dsh.prepare(ticket, outcome) }
  start(ticket: Ticket, assignment: Assignment): void { this.for(ticket).start(ticket, assignment) }
  deliver(ticket: Ticket, assignment: Assignment): void { this.for(ticket).deliver(ticket, assignment) }
  stop(ticket: Ticket, assignment: Assignment, reason: string): void { this.for(ticket).stop(ticket, assignment, reason) }
  /** Install both effect handlers and event listeners; only one receives any ticket. */
  async install(): Promise<void> { this.dsh.install(); await this.cli.install() }
  resume(): void { this.dsh.resume(); this.cli.resume() }
  async shutdown(): Promise<void> { await Promise.allSettled([this.dsh.shutdown(), this.cli.shutdown()]) }
  dispose(): void { this.dsh.dispose(); this.cli.dispose() }
  activeCount(): number { return this.dsh.activeCount() + this.cli.activeCount() }
  /** Used by the shared concurrency budget across both implementations. */
  running(ticket: Ticket): boolean { return this.for(ticket).running(ticket) }
}
