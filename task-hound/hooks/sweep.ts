import type { AgentRun, BackgroundTask, Budgets, History, Phase, Plan, Step } from '../types'
import { LIVE, flagsOf } from './agents'
import { dependentsOf, isFinished, isGateReady } from './plan'

/**
 * The hound sweep (phase 21): everything that needs the person, from the plan and the agent list alone (no model
 * call), ranked cheapest to settle first. The pane only lists it; every answer goes through Claude.
 */

/** Cheapest first: a confirm is one click's worth of thought, a blocked step may need a decision with consequences. */
export type SweepKind = 'confirm' | 'gate' | 'ask' | 'review' | 'blocked' | 'agent' | 'background' | 'drift'

export const SWEEP_ORDER: readonly SweepKind[] = ['confirm', 'gate', 'ask', 'review', 'blocked', 'agent', 'background', 'drift']

/** A step in progress this long with no agent on it has likely drifted from what is really going on (22.3). */
export const STALE_MS = 24 * 60 * 60_000

export const SWEEP_LABEL: Record<SweepKind, string> = {
  confirm: 'confirm',
  gate: 'gate',
  ask: 'question',
  review: 'review',
  blocked: 'blocked',
  agent: 'agent',
  background: 'background',
  drift: 'drift',
}

export type SweepItem = {
  kind: SweepKind
  /** The step's id, or null for an unnumbered step or an agent. */
  id: string | null
  /** The step's text, or the agent's description. */
  title: string
  /** One line: why it is in the sweep. */
  reason: string
  /** The step's phase title (to jump to it); null for an agent. */
  phase: string | null
  /** The step's line in the plan file (1-based); null for an agent. */
  line: number | null
  /** The pane's step key, to open its card; null for an agent. */
  key: string | null
  /** The agent's id, for an agent item. */
  agentId: string | null
  /** Ranking within a kind: how many steps wait on this one, and since when it has been waiting. */
  unblocks: number
  since: number
}

/** When the step last moved into its current status, from the kept history; 0 when the history doesn't say. */
function sinceOf(history: History, step: Step): number {
  if (step.id === null) return 0
  for (let i = history.moves.length - 1; i >= 0; i--) {
    const move = history.moves[i]
    if (move && move.id === step.id && move.to === step.status) return move.at
  }
  return 0
}

const first = (list: readonly string[]) => list[0] ?? ''

/**
 * What needs the person now, ranked: by kind (cheapest first), then what unblocks most, then oldest.
 * `keyOf` gives the pane's key for a step, so a bullet can open the step's card.
 */
export function sweepItems(
  plan: Plan | null,
  runs: readonly AgentRun[],
  budgets: Budgets,
  history: History,
  now: number,
  keyOf: (step: Step) => string = step => step.id ?? `line:${step.line}`,
  /** Files edited this session while no step was in progress (22.3): work the plan doesn't know about. */
  unplanned: readonly string[] = [],
  /** Background tasks (phase 26): one that failed lately is an item. */
  background: readonly BackgroundTask[] = [],
): SweepItem[] {
  const items: SweepItem[] = []
  const ofStep = (phase: Phase, step: Step, kind: SweepKind, reason: string): SweepItem => ({
    kind,
    id: step.id,
    title: step.text,
    reason,
    phase: phase.title,
    line: step.line,
    key: keyOf(step),
    agentId: null,
    unblocks: dependentsOf(plan as Plan, step.id).filter(one => !isFinished(one)).length,
    since: sinceOf(history, step),
  })

  for (const phase of plan?.phases ?? []) {
    for (const step of phase.steps) {
      const checks = step.detail.done
      const ticked = checks.filter(one => one.isDone).length
      if (step.status === 'review') {
        const isConfirm = checks.length > 0 && ticked === checks.length
        items.push(
          ofStep(
            phase,
            step,
            isConfirm ? 'confirm' : step.isGate ? 'gate' : 'review',
            isConfirm
              ? `all ${checks.length} done check${checks.length === 1 ? '' : 's'} ticked: confirm it works`
              : checks.length > 0
                ? `${ticked} of ${checks.length} done checks ticked`
                : first(step.detail.what) || 'ready for you to review',
          ),
        )
      } else if (step.status === 'blocked') {
        items.push(ofStep(phase, step, 'blocked', first(step.notes) || 'blocked, no reason written'))
      } else if (isGateReady(phase, step)) {
        items.push(ofStep(phase, step, 'gate', first(step.detail.what) || 'the rest of the phase is done'))
      }
      // A question to the person, under any step not yet finished (a review or blocked step may carry one too).
      if (!isFinished(step)) for (const question of step.detail.ask) items.push(ofStep(phase, step, 'ask', question))
      // Drift (22.3): the plan says one thing, the work another.
      if (step.status === 'done' && checks.length > ticked) {
        items.push(ofStep(phase, step, 'drift', `done, but ${checks.length - ticked} of ${checks.length} done checks are unticked`))
      }
      if (step.status === 'doing' && step.id !== null) {
        const since = sinceOf(history, step)
        const isWorked = runs.some(run => run.stepId === step.id && LIVE.has(run.status))
        if (since > 0 && now - since >= STALE_MS && !isWorked) {
          items.push(ofStep(phase, step, 'drift', `in progress for ${Math.floor((now - since) / 3_600_000)}h with no agent on it: still going?`))
        }
      }
    }
  }

  for (const run of runs) {
    const flags = flagsOf(run, now, budgets.agent).filter(flag => flag.kind === 'failed' || flag.kind === 'over-budget')
    if (flags.length === 0) continue
    items.push({
      kind: 'agent',
      id: run.stepId,
      title: run.description,
      reason: flags.map(flag => flag.text).join(' · '),
      phase: null,
      line: null,
      key: null,
      agentId: run.id,
      unblocks: 0,
      since: run.endedAt ?? run.startedAt,
    })
  }

  // A failed background task, for a day after it failed (older ones would nag for good).
  for (const task of background) {
    if (task.status !== 'failed' || now - (task.endedAt ?? task.startedAt) >= STALE_MS) continue
    items.push({
      kind: 'background',
      id: null,
      title: task.description,
      reason: [`failed${task.exitCode !== undefined && task.exitCode !== null ? ` (exit ${task.exitCode})` : ''}`, task.command !== null ? task.command.slice(0, 120) : '', task.stepIds.length > 0 ? `for ${task.stepIds.join(', ')}` : '', task.lastLine ?? '']
        .filter(Boolean)
        .join(' · '),
      phase: null,
      line: null,
      key: null,
      agentId: null,
      unblocks: 0,
      since: task.endedAt ?? task.startedAt,
    })
  }

  if (unplanned.length > 0) {
    const names = unplanned.map(path => path.replace(/\\/g, '/').split('/').slice(-2).join('/'))
    items.push({
      kind: 'drift',
      id: null,
      title: `${unplanned.length} file${unplanned.length === 1 ? '' : 's'} edited with no step in progress`,
      reason: names.slice(0, 5).join(', ') + (names.length > 5 ? ` and ${names.length - 5} more` : ''),
      phase: null,
      line: null,
      key: null,
      agentId: null,
      unblocks: 0,
      since: 0,
    })
  }

  const rank = (item: SweepItem) => SWEEP_ORDER.indexOf(item.kind)
  // Stable: plan order breaks the last tie.
  return items
    .map((item, at) => ({ item, at }))
    .sort((a, b) => rank(a.item) - rank(b.item) || b.item.unblocks - a.item.unblocks || a.item.since - b.item.since || a.at - b.at)
    .map(one => one.item)
}

/** How one item reads in the instructions: `[confirm] 16.3 Header restyle (line 182): all 3 done checks ticked`. */
function itemLine(item: SweepItem, at: number): string {
  const where = item.line !== null ? ` (plan line ${item.line})` : item.agentId !== null ? ` (agent ${item.agentId})` : ''
  const name = `${item.id !== null ? `${item.id} ` : ''}${item.title}`
  return `${at + 1}. [${SWEEP_LABEL[item.kind]}] ${name}${where}: ${item.reason}`
}

/**
 * The sweep as instructions for Claude: ask the person in batches, record each answer in the plan, end with what
 * stays open. `today` is the date the notes carry (YYYY-MM-DD).
 */
export function sweepPrompt(items: readonly SweepItem[], file: string, today: string): string {
  if (items.length === 0) return `Task-Hound sweep: nothing in ${file} needs the person right now. Say so in one line.`
  return [
    `Task-Hound sweep: ${items.length} item${items.length === 1 ? '' : 's'} in ${file} need the person. Settle them with the person now, as one batch.`,
    '',
    ...items.map(itemLine),
    '',
    'How to run it:',
    '- Read each step in the plan first, so every question carries the detail the person needs to answer without looking anything up.',
    '- Ask with AskUserQuestion, up to 4 questions per call, in the order above (cheapest first). One question per item.',
    '- Options per kind. confirm, review, gate: Approve; Send back (with a note); Skip for now. question: the choices the ask implies, else Answer in a note; Skip. blocked: Unblock with a decision (the options the reason implies); Skip the step; Leave blocked. agent: Retry; Drop it; Ignore. background: Look into why it failed; Run it again; Ignore. drift: Fix the plan (tick the checks, flip the step, or add a step for the unplanned files); Leave it as it is.',
    '- Where an answer has implications (a gate passed opens the next phase, a send-back reopens work, an unblock changes a plan), ask the follow-up in the next batch before writing.',
    `- Record every answer in the plan with Edit, by the plan's write rules: flip the checkbox (approve → [x]; send back → [~] or [ ] with the person's reason; unblock → [ ] or [~]; skip the step → [-]) and add a \`note: ${today}: <the answer, in a few words>\` bullet under the step. A question answered: turn its \`ask:\` bullet into such a note. Skipped for now: change nothing.`,
    '- Never mark a GATE done unless the person approved it in this sweep.',
    '- End with one short list: what was settled, and what stays open.',
  ].join('\n')
}
