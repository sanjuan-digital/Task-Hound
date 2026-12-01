import type { AgentRun, History, Move, Plan, RunRecord, Step, TokenUse } from '../types'
import { allSteps } from './plan'
import { addUse } from './pricing'

const KEEP_MOVES = 2000
const KEEP_RUNS = 500
const KEEP_FILES = 20
const KEEP_REPORT = 600

/**
 * The plan's history file (22.7): beside the plan, named after it, `task-hound-plan.md` -> `task-hound-plan.history.json`.
 * In the project folder, it travels with the project, syncs, goes into git, and outlives the plugin's id.
 */
export const historyFileFor = (planFile: string) => planFile.replace(/\.md$/i, '') + '.history.json'

/** The history as its file holds it: JSON, one move or run per line, so a change is a line or two in a diff. */
export function historyText(history: History): string {
  const NL = '\n'
  const block = (open: string, close: string, lines: readonly string[]) =>
    lines.length === 0 ? open + close : open + NL + lines.map(line => '    ' + line).join(',' + NL) + NL + '  ' + close
  const moves = block('[', ']', history.moves.map(move => JSON.stringify(move)))
  const runs = block('[', ']', history.runs.map(run => JSON.stringify(run)))
  const stepUse = block('{', '}', Object.entries(history.stepUse ?? {}).map(([id, use]) => JSON.stringify(id) + ': ' + JSON.stringify(use)))
  return ['{', '  "version": 1,', `  "moves": ${moves},`, `  "runs": ${runs},`, `  "stepUse": ${stepUse}`, '}', ''].join(NL)
}

/** A history file's text read back; null when it isn't one (missing fields, not JSON). */
export function parseHistory(text: string | undefined): History | null {
  if (text === undefined || text.trim() === '') return null
  try {
    const data = JSON.parse(text.replace(/^\uFEFF/, '')) as Partial<History>
    if (!Array.isArray(data.moves) || !Array.isArray(data.runs)) return null
    return { moves: data.moves, runs: data.runs, ...(data.stepUse && typeof data.stepUse === 'object' ? { stepUse: data.stepUse } : {}) }
  } catch {
    return null
  }
}

/** Whether a history holds anything worth carrying over. */
export const hasHistory = (history: History) => history.moves.length > 0 || history.runs.length > 0 || Object.keys(history.stepUse ?? {}).length > 0

export const EMPTY_HISTORY: History = { moves: [], runs: [] }

/** The `$.store` key a plan's history is kept under: one per plan file, across sessions. */
export const historyKey = (planFile: string) => `history:${planFile.replace(/\\/g, '/').toLowerCase()}`

/** Steps whose status changed between two parses of the same plan. A first read records nothing. */
export function movesBetween(before: Plan | null, after: Plan, at: number): Move[] {
  if (before === null) return []
  const was = new Map(allSteps(before).flatMap(step => (step.id === null ? [] : [[step.id, step.status] as const])))
  return allSteps(after).flatMap(step => {
    const from = step.id === null ? undefined : was.get(step.id)
    return step.id !== null && from !== undefined && from !== step.status ? [{ id: step.id, from, to: step.status, at }] : []
  })
}

export function withMoves(history: History, moves: readonly Move[]): History {
  return moves.length === 0 ? history : { ...history, moves: [...history.moves, ...moves].slice(-KEEP_MOVES) }
}

/** The session's runs folded into the kept ones, by id: a run's latest numbers win. */
export function withRuns(history: History, runs: readonly AgentRun[]): History {
  const kept = new Map(history.runs.map(run => [run.id, run]))
  for (const run of runs) {
    kept.set(run.id, {
      id: run.id,
      stepId: run.stepId,
      description: run.description,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      costUsd: run.costUsd,
      tokens: run.tokens,
      ...(run.use ? { use: run.use } : {}),
      ...(run.files.length > 0 ? { files: run.files.slice(-KEEP_FILES) } : {}),
      ...(run.report ? { report: run.report.slice(0, KEEP_REPORT) } : {}),
      outcome: run.outcome ?? (run.status === 'failed' ? 'failed' : run.status === 'completed' ? 'completed' : null),
    })
  }
  return { ...history, runs: [...kept.values()].sort((a, b) => a.startedAt - b.startedAt).slice(-KEEP_RUNS) }
}

/** `2h`, `30m`, `1.5d` (a day is 8 working hours), `1w` (5 days) as milliseconds; null when it doesn't read. */
export function estimateMs(est: string | null): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*(m|min|h|hr|d|w)$/i.exec(est?.trim() ?? '')
  if (!m) return null
  const hour = 3_600_000
  const unit = { m: hour / 60, min: hour / 60, h: hour, hr: hour, d: 8 * hour, w: 40 * hour }[(m[2] ?? 'h').toLowerCase() as 'h']
  return Number(m[1]) * unit
}

export type StepTiming = {
  /** When it took its current status; null where that happened before Task-Hound watched. */
  since: number | null
  /** First start to last finish, once it is done. */
  cycleMs: number | null
  estimateMs: number | null
}

export function timingOf(history: History, step: Step): StepTiming {
  const moves = step.id === null ? [] : history.moves.filter(move => move.id === step.id)
  const since = [...moves].reverse().find(move => move.to === step.status)?.at ?? null
  const started = moves.find(move => move.to === 'doing' || move.to === 'review')?.at
  const finished = step.status === 'done' ? [...moves].reverse().find(move => move.to === 'done')?.at : undefined
  // Done in one jump (never seen in progress): the cycle is unknown, not zero.
  const cycleMs = started !== undefined && finished !== undefined && finished >= started ? finished - started : null

  return { since, cycleMs, estimateMs: estimateMs(step.est) }
}

/**
 * What the steps cost, across sessions: dollars of the agent runs kept for them, how many runs, and tokens, split,
 * of those runs and of the main loop's turns while the steps were in progress. `use` is undefined with no tokens.
 */
export function costOf(history: History, ids: ReadonlySet<string>): { usd: number; runs: number; use: TokenUse | undefined } {
  const runs = history.runs.filter(run => run.stepId !== null && ids.has(run.stepId))
  let use: TokenUse | undefined
  for (const run of runs) if (run.use) use = addUse(use, run.use)
  for (const id of ids) {
    const direct = history.stepUse?.[id]
    if (direct) use = addUse(use, direct)
  }
  return { usd: runs.reduce((sum, run) => sum + (run.costUsd ?? 0), 0), runs: runs.length, use }
}

/** One run kept as is (a workflow's agent, which the engine's agent list never names), by id. */
export function withRecord(history: History, record: RunRecord): History {
  const runs = [...history.runs.filter(one => one.id !== record.id), record].sort((a, b) => a.startedAt - b.startedAt).slice(-KEEP_RUNS)
  return { ...history, runs }
}

/** The main loop's turn tokens added to the steps in progress, split evenly among them (phase 24). */
export function withStepUse(history: History, ids: readonly string[], use: TokenUse): History {
  if (ids.length === 0) return history
  const share = (n: number) => Math.round(n / ids.length)
  const part: TokenUse = {
    input: share(use.input),
    output: share(use.output),
    cacheRead: share(use.cacheRead),
    cacheWrite5m: share(use.cacheWrite5m),
    cacheWrite1h: share(use.cacheWrite1h),
  }
  const stepUse = { ...(history.stepUse ?? {}) }
  for (const id of ids) stepUse[id] = addUse(stepUse[id], part)
  return { ...history, stepUse }
}

/** 45s, 12m, 3h10m, 2d4h. */
export function duration(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000))
  if (minutes < 1) return '<1m'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h${minutes % 60 > 0 ? `${minutes % 60}m` : ''}`
  return `${Math.floor(hours / 24)}d${hours % 24 > 0 ? `${hours % 24}h` : ''}`
}
