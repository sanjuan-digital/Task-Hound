import type { Budgets, GitState, History, Plan, Step, TokenUse } from '../types'
import { money } from './agents'
import { limitText, tokenText, totalOf } from './pricing'
import { commitsFor } from './git'
import { costOf, duration, timingOf } from './history'
import { allSteps, currentPhase, needsYou, phaseStatus, progress } from './plan'

export const REPORT_KINDS = ['day', 'phase', 'all'] as const
export type ReportKind = (typeof REPORT_KINDS)[number]

export type ReportInput = {
  plan: Plan
  history: History
  git: GitState | null
  now: number
  /** Local midnight of `now`'s day, for the day report. */
  dayStart: number
  sessionUsd: number
  /** The session's tokens over every loop (phase 24); absent where unknown. */
  sessionUse?: TokenUse
  budgets: Budgets
}

const MARK: Record<Step['status'], string> = { todo: '[ ]', doing: '[~]', review: '[?]', done: '[x]', blocked: '[!]', skipped: '[-]' }

const name = (step: Step) => `${step.id ?? ''} ${step.text}`.trim()

/** One step's line: its mark, name, and the time, cost and commits Task-Hound knows of. */
function stepLine(input: ReportInput, step: Step): string {
  const { history, now } = input
  const timing = timingOf(history, step)
  const cost = step.id === null ? { usd: 0, runs: 0, use: undefined } : costOf(history, new Set([step.id]))
  const commits = commitsFor(input.git, step.id).length
  const facts = [
    timing.since !== null && step.status !== 'done' && step.status !== 'todo' ? `${duration(now - timing.since)} in this status` : '',
    timing.cycleMs !== null ? `cycle ${duration(timing.cycleMs)}` : '',
    step.est !== null ? `est ${step.est}` : '',
    timing.cycleMs !== null && timing.estimateMs !== null ? (timing.cycleMs > timing.estimateMs ? 'over estimate' : 'within estimate') : '',
    cost.runs > 0 ? `${money(cost.usd)} over ${cost.runs} run${cost.runs === 1 ? '' : 's'}` : '',
    cost.use !== undefined ? `${tokenText(totalOf(cost.use))} tokens` : '',
    commits > 0 ? `${commits} commit${commits === 1 ? '' : 's'}` : '',
  ].filter(Boolean)

  return `- ${MARK[step.status]} ${step.isGate ? 'GATE ' : ''}${name(step)}${facts.length > 0 ? ` (${facts.join(', ')})` : ''}`
}

function header(input: ReportInput, kind: ReportKind): string[] {
  const { plan } = input
  const { done, total } = progress(allSteps(plan))
  // Cost and tokens side by side (phase 24); the budget goes with the project's unit.
  const tokensUsed = totalOf(input.sessionUse)
  const unit = input.budgets.unit
  const dollarsText = unit === 'usd' && input.budgets.session !== null ? `${money(input.sessionUsd)} of ${limitText(input.budgets.session, 'usd')}` : money(input.sessionUsd) || '$0.00'
  const tokensText = unit === 'tokens' && input.budgets.session !== null ? `${tokenText(tokensUsed)} of ${limitText(input.budgets.session, 'tokens')}` : `${tokenText(tokensUsed)} tokens`
  const spent = `${dollarsText} · ${tokensText}`
  const lines = [`# ${plan.title || 'Plan'}: ${kind === 'day' ? 'today' : kind === 'phase' ? 'this phase' : 'every phase'}`, '', `${done}/${total} steps done · session ${spent} (estimates)`]
  const waiting = needsYou(plan)
  if (waiting.length > 0) lines.push(`Waiting on you: ${waiting.map(name).join('; ')}`)

  return lines
}

/** `/task-hound report day|phase|all` as markdown: what moved, where things stand, what it took. */
export function report(kind: ReportKind, input: ReportInput): string {
  const { plan, history } = input
  const lines = header(input, kind)
  const byId = new Map(allSteps(plan).flatMap(step => (step.id === null ? [] : [[step.id, step] as const])))

  if (kind === 'day') {
    const today = history.moves.filter(move => move.at >= input.dayStart)
    const finished = [...new Set(today.filter(move => move.to === 'done').map(move => move.id))]
    const started = [...new Set(today.filter(move => move.to === 'doing').map(move => move.id))].filter(id => !finished.includes(id))
    const runs = history.runs.filter(run => run.startedAt >= input.dayStart)
    const commits = (input.git?.commits ?? []).filter(commit => commit.at >= input.dayStart)
    lines.push('', '## Done today', ...(finished.length > 0 ? finished.map(id => (byId.get(id) ? stepLine(input, byId.get(id) as Step) : `- ${id}`)) : ['- nothing yet']))
    lines.push('', '## Started today', ...(started.length > 0 ? started.map(id => (byId.get(id) ? stepLine(input, byId.get(id) as Step) : `- ${id}`)) : ['- nothing']))
    lines.push(
      '',
      `## Agents today: ${runs.length}, ${money(runs.reduce((sum, run) => sum + (run.costUsd ?? 0), 0)) || '$0.00'}`,
      ...runs.map(run => `- ${run.outcome ?? 'running'}: ${run.description}${run.costUsd !== null ? ` (${money(run.costUsd)})` : ''}`),
    )
    if (commits.length > 0) {
      lines.push('', `## Commits today: ${commits.length}`, ...commits.map(commit => `- ${commit.short} ${commit.subject}`))
    }
    return lines.join('\n')
  }

  const phases = kind === 'phase' ? [currentPhase(plan) ?? plan.phases.at(-1)].filter(phase => phase !== undefined) : plan.phases
  for (const phase of phases) {
    const { done, total } = progress(phase.steps)
    const ids = new Set(phase.steps.map(step => step.id).filter(id => id !== null))
    const cost = costOf(history, ids)
    lines.push('', `## ${phase.title}: ${done}/${total}, ${phaseStatus(phase)}${cost.runs > 0 ? `, ${money(cost.usd)} over ${cost.runs} agent runs` : ''}`)
    lines.push(...phase.steps.map(step => stepLine(input, step)))
  }

  if (kind === 'all') {
    const timed = allSteps(plan).flatMap(step => {
      const timing = timingOf(history, step)
      return timing.cycleMs !== null && timing.estimateMs !== null ? [{ step, ...timing }] : []
    })
    if (timed.length > 0) {
      const ratio = timed.reduce((sum, one) => sum + (one.cycleMs ?? 0), 0) / timed.reduce((sum, one) => sum + (one.estimateMs ?? 1), 0)
      lines.push('', `## Estimates`, `${timed.length} steps with an estimate and a measured cycle took ${ratio.toFixed(1)}× their estimates in all.`)
    }
  }

  return lines.join('\n')
}
