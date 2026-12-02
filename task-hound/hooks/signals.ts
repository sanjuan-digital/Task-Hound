import type { AgentRun, BackgroundTask, Budgets, NotifyKind, Plan, Unit } from '../types'
import { LIVE } from './agents'
import { amountText, limitText, measure } from './pricing'
import { allSteps, isGateReady, phaseStatus, progress } from './plan'

/** What the plan's phases have spent this session, in the unit: the agents linked to their steps. */
export function phaseSpend(plan: Plan, runs: readonly AgentRun[], unit: Unit = 'usd'): Map<string, number> {
  const spend = new Map<string, number>()
  for (const phase of plan.phases) {
    const ids = new Set(phase.steps.map(step => step.id).filter(id => id !== null))
    const sum = runs.reduce((total, run) => total + (run.stepId !== null && ids.has(run.stepId) ? (measure(run, unit) ?? 0) : 0), 0)
    spend.set(phase.title, sum)
  }
  return spend
}

/** The level a spend has reached against a budget: 100, 80, or 0. */
export const budgetLevel = (spent: number, budget: number | null) =>
  budget === null || budget <= 0 ? 0 : spent >= budget ? 100 : spent >= budget * 0.8 ? 80 : 0

/**
 * Every condition worth a notification now, by a key that names it for good: a key already notified is never
 * notified again, so each gate, failure, finished phase and budget level is told once.
 */
export function conditions(
  plan: Plan | null,
  runs: readonly AgentRun[],
  /** The session's spend in the budgets' unit: dollars, or all its tokens. */
  sessionSpent: number,
  budgets: Budgets,
  kinds: ReadonlySet<NotifyKind>,
  /** Background tasks (phase 26): a failed one is a failure, told once like an agent's. */
  background: readonly BackgroundTask[] = [],
): Map<string, string> {
  const unit = budgets.unit
  // Dollar keys as before (a key told is never told again); token levels are their own.
  const tag = unit === 'usd' ? 'budget' : 'budget:tokens'
  const found = new Map<string, string>()
  if (kinds.has('failed')) {
    for (const run of runs) {
      if (run.status === 'failed' || run.outcome === 'failed') found.set(`failed:${run.id}`, `Agent failed: ${run.description}`)
    }
    for (const task of background) {
      if (task.status === 'failed') found.set(`failed:bg:${task.id}`, `Background task failed: ${task.description}`)
    }
  }
  if (kinds.has('budget')) {
    for (const run of runs) {
      const spent = measure(run, unit)
      const level = budgetLevel(spent ?? 0, budgets.agent)
      if (level > 0) found.set(`${tag}:agent:${run.id}:${level}`, `${run.description}: ${amountText(spent, unit)} is ${level === 100 ? 'over' : '80% of'} its ${limitText(budgets.agent ?? 0, unit)} budget`)
    }
    const level = budgetLevel(sessionSpent, budgets.session)
    if (level > 0) found.set(`${tag}:session:${level}`, `Session ${unit === 'usd' ? 'cost' : 'tokens'} ${amountText(sessionSpent, unit)} is ${level === 100 ? 'over' : '80% of'} its ${limitText(budgets.session ?? 0, unit)} budget`)
  }
  if (plan === null) return found

  for (const phase of plan.phases) {
    if (kinds.has('gate')) {
      for (const step of phase.steps) {
        if (isGateReady(phase, step)) found.set(`gate:${step.id ?? step.line}`, `Gate ${step.id ?? ''} waits on you: ${step.text}`)
      }
    }
    if (kinds.has('phase-done') && phase.steps.length > 0 && phaseStatus(phase) === 'done') {
      found.set(`phase:${phase.title}`, `Phase done: ${phase.title}`)
    }
  }
  if (kinds.has('budget')) {
    for (const [title, spent] of phaseSpend(plan, runs, unit)) {
      const level = budgetLevel(spent, budgets.phase)
      if (level > 0) found.set(`${tag}:phase:${title}:${level}`, `${title}: ${amountText(spent, unit)} is ${level === 100 ? 'over' : '80% of'} its ${limitText(budgets.phase ?? 0, unit)} budget`)
    }
  }

  return found
}

/** One line for the widget and the status line: `▶ 3.2 · 4/12 · 2 agents · $1.84 of $20`. */
export function glanceText(plan: Plan | null, runs: readonly AgentRun[], sessionSpent: number, budgets: Budgets): string {
  if (plan === null) return 'Task-Hound: no plan'
  const steps = allSteps(plan)
  const doing = steps.filter(step => step.status === 'doing')
  const { done, total } = progress(steps)
  const live = runs.filter(run => LIVE.has(run.status)).length
  const parts = [
    doing.length === 0 ? '○ idle' : `▶ ${doing.map(step => step.id ?? step.text.slice(0, 12)).slice(0, 3).join(',')}${doing.length > 3 ? '…' : ''}`,
    `${done}/${total}`,
    ...(live > 0 ? [`${live} agent${live === 1 ? '' : 's'}`] : []),
    ...(sessionSpent > 0 ? [budgets.session === null ? amountText(sessionSpent, budgets.unit) : `${amountText(sessionSpent, budgets.unit)} of ${limitText(budgets.session, budgets.unit)}`] : []),
  ]

  return parts.join(' · ')
}
