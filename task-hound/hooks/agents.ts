import type { AgentInfo } from 'claude-code'

import type { AgentOutcome, AgentRun, AgentRunStatus, Unit } from '../types'
import { limitText, measure } from './pricing'

export const LIVE: ReadonlySet<AgentRunStatus> = new Set(['pending', 'running', 'waiting'])

/** No tool call and no token movement for this long: the agent looks stalled. */
export const STALL_MS = 3 * 60_000
/** Context share that earns a flag. */
export const CONTEXT_WARN = 0.8
/** Per-agent budget until phase 10 makes it a setting: a flag at 80%, another at 100%. */
export const AGENT_BUDGET_USD = 2
const KEEP_FILES = 30
const KEEP_REPORT = 4000

export function newRun(fields: {
  id: string
  description: string
  type: string
  model: string
  now: number
  stepId: string | null
  parentId?: string | null
}): AgentRun {
  return {
    id: fields.id,
    description: fields.description,
    type: fields.type,
    model: fields.model,
    status: 'running',
    startedAt: fields.now,
    endedAt: null,
    tools: 0,
    lastTool: null,
    stepId: fields.stepId,
    label: null,
    tokens: 0,
    contextWindow: null,
    samples: [],
    costUsd: null,
    effort: null,
    parentId: fields.parentId ?? null,
    activeAt: fields.now,
    files: [],
    outcome: null,
    report: null,
  }
}

/** A run with what the engine's agent list says of it now. */
export function withInfo(run: AgentRun, info: AgentInfo, now: number): AgentRun {
  const status = info.status as AgentRunStatus
  const isLive = LIVE.has(status)
  const label = info.label.trim() !== '' && info.label.trim() !== info.description.trim() ? info.label.trim() : null
  const hasMoved = info.tokenCount !== run.tokens

  return {
    ...run,
    status,
    endedAt: isLive ? null : (run.endedAt ?? now),
    model: info.model ?? run.model,
    label,
    tokens: info.tokenCount,
    contextWindow: info.contextWindowSize ?? run.contextWindow,
    samples: [...info.tokenSamples],
    costUsd: info.cost?.usd ?? run.costUsd,
    effort: info.effort === undefined ? run.effort : String(info.effort),
    parentId: info.parentId ?? run.parentId,
    activeAt: hasMoved ? now : run.activeAt,
  }
}

/** A run that called a tool: counted, and the file kept when it edited one. */
export function withTool(run: AgentRun, tool: string, file: string | undefined, now: number): AgentRun {
  const files = file === undefined ? run.files : [...run.files.filter(one => one !== file), file].slice(-KEEP_FILES)

  return { ...run, tools: run.tools + 1, lastTool: tool, status: 'running', endedAt: null, activeAt: now, files }
}

/** A run whose report came back. */
export function withReport(run: AgentRun, outcome: AgentOutcome, text: string, now: number): AgentRun {
  const status: AgentRunStatus = outcome === 'completed' ? 'completed' : outcome === 'failed' ? 'failed' : 'killed'
  const report = text.length > KEEP_REPORT ? text.slice(0, KEEP_REPORT) + '…' : text

  return { ...run, status, outcome, report: report === '' ? run.report : report, endedAt: run.endedAt ?? now, activeAt: now }
}

/** The share of its context window the run has used, 0 to 1; null where the window is unknown. */
export function contextShare(run: AgentRun): number | null {
  return run.contextWindow === null || run.contextWindow <= 0 ? null : Math.min(1, run.tokens / run.contextWindow)
}

export type Flag = { kind: 'failed' | 'stalled' | 'context' | 'budget' | 'over-budget'; text: string }

/** What is wrong with a run, worst first. */
export function flagsOf(run: AgentRun, now: number, budget: number | null = AGENT_BUDGET_USD, unit: Unit = 'usd'): Flag[] {
  const flags: Flag[] = []
  if (run.status === 'failed' || run.outcome === 'failed') flags.push({ kind: 'failed', text: 'failed' })
  if (LIVE.has(run.status) && now - run.activeAt >= STALL_MS) {
    flags.push({ kind: 'stalled', text: `stalled ${Math.floor((now - run.activeAt) / 60_000)}m` })
  }
  const share = contextShare(run)
  if (share !== null && share >= CONTEXT_WARN) flags.push({ kind: 'context', text: `context ${Math.round(share * 100)}%` })
  // In the project's unit (phase 24): dollars, or all its tokens.
  const spent = measure(run, unit)
  if (budget !== null && spent !== null && spent >= budget) {
    flags.push({ kind: 'over-budget', text: `over ${limitText(budget, unit)} budget` })
  } else if (budget !== null && spent !== null && spent >= budget * 0.8) {
    flags.push({ kind: 'budget', text: `80% of ${limitText(budget, unit)} budget` })
  }

  return flags
}

const SPARKS = '▁▂▃▄▅▆▇█'

/** How fast the tokens moved between readings, as one line of blocks. */
export function sparkline(samples: readonly number[]): string {
  if (samples.length < 2) return ''
  const steps = samples.slice(1).map((value, i) => Math.max(0, value - (samples[i] ?? 0)))
  const top = Math.max(...steps)
  if (top === 0) return SPARKS[0]?.repeat(steps.length) ?? ''

  return steps.map(step => SPARKS[Math.min(SPARKS.length - 1, Math.round((step / top) * (SPARKS.length - 1)))]).join('')
}

/** A budget as people write it: `$2`, `$1.50`. */
export const budgetText = (usd: number) => (Number.isInteger(usd) ? `$${usd}` : `$${usd.toFixed(2)}`)

export function money(usd: number | null): string {
  if (usd === null) return ''
  return usd > 0 && usd < 0.01 ? '<$0.01' : `$${usd.toFixed(2)}`
}

export function tokens(count: number): string {
  return count >= 1_000_000 ? `${(count / 1_000_000).toFixed(1)}M` : count >= 1000 ? `${Math.round(count / 1000)}k` : String(count)
}

/** Order for the agents view: what needs a look first, then live, then finished (newest first within each). */
export function byAttention(runs: readonly AgentRun[], now: number, budget: number | null = AGENT_BUDGET_USD, unit: Unit = 'usd'): AgentRun[] {
  const rank = (run: AgentRun) => (flagsOf(run, now, budget, unit).length > 0 ? 0 : LIVE.has(run.status) ? 1 : 2)
  return [...runs].reverse().sort((a, b) => rank(a) - rank(b))
}
