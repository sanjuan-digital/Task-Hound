import { atom, read, update } from 'claude-code'
import type { ConfigValue, EngineInterface, Register, Timer } from 'claude-code'

import type { AgentRun, BackgroundTask, GitState, History, TokenUse, Unit, WorkflowRun } from '../types'
import { LIVE, newRun, withInfo, withReport, withTool } from './agents'
import { GIT_LOG, GIT_STATUS, GIT_WORKTREES, NO_REPO, gitShow, parseLog, parseStatus, parseWorktrees, trimDiff } from './git'
import { EMPTY_HISTORY, hasHistory, historyFileFor, historyKey, historyText, movesBetween, parseHistory, withMoves, withRecord, withRuns, withStepUse } from './history'
import { addIds, adoptText, checkPlan, checkReport } from './adopt'
import {
  afterReload as backgroundAfterReload,
  backgroundKey,
  cronsOf,
  isSame,
  lastLineOf,
  notifiedBy,
  reconcile,
  startedBy,
  stoppedBy,
  withEnded,
  withLine,
  withTask,
} from './background'
import { parsePlan, stepIdIn } from './plan'
import { REPORT_KINDS, report } from './report'
import type { ReportKind } from './report'
import { TEMPLATE_NAMES, isTemplate, template } from './templates'
import { budgetsOf, notifyKindsOf } from './settings'
import { conditions, glanceText } from './signals'
import { STATUSES, applyUpdate } from './write'
import type { Update } from './write'
import { DEFAULT_SIZES, TEXT_SIZES, drawPane, projectOf, stepKey } from './view'
import { sweepItems, sweepPrompt } from './sweep'
import { hasBlock, planPathFor, withBlock } from './claudemd'
import { NO_USE, addUse, costOfUse, priceFor, totalOf, useOf } from './pricing'
import { pricesOf } from './settings'
import {
  afterReload,
  workflowsKey,
  endedBy,
  isWorkflowAgent,
  metaOf,
  newWorkflowRun,
  usageTokens,
  withAgentEnded,
  withAgentStarted,
  withAgentTool,
  withRun,
  withRunEnded,
} from './workflows'
import type { PaneActions, Sizes, TextSize } from './view'

// The plan's fields grew in v2: a value an earlier version stored is read as none, and re-parsed.
const plan = atom({ plugin: 'task-hound', key: 'plan' } as const, null, { shape: 'plan-2' })
const planFile = atom({ plugin: 'task-hound', key: 'planFile' } as const, '')
// A plan file `/task-hound <path>` chose for this session; '' means the project's own.
const planOverride = atom({ plugin: 'task-hound', key: 'planOverride' } as const, '')
const planMtime = atom({ plugin: 'task-hound', key: 'planMtime' } as const, 0)
// Runs grew fields in 0.4 (tokens, cost, files, report): older stored runs are dropped.
const agents = atom({ plugin: 'task-hound', key: 'agents' } as const, [], { shape: 'agents-2' })
const clockAt = atom({ plugin: 'task-hound', key: 'clockAt' } as const, 0)
const view = atom({ plugin: 'task-hound', key: 'view' } as const, 'plan')
const phaseOpen = atom({ plugin: 'task-hound', key: 'phaseOpen' } as const, {})
const openSteps = atom({ plugin: 'task-hound', key: 'openSteps' } as const, [])
const git = atom({ plugin: 'task-hound', key: 'git' } as const, null)
const openDiff = atom({ plugin: 'task-hound', key: 'openDiff' } as const, null)

const sessionUsd = atom({ plugin: 'task-hound', key: 'sessionUsd' } as const, 0)
const notified = atom({ plugin: 'task-hound', key: 'notified' } as const, [])
const isSignalSeeded = atom({ plugin: 'task-hound', key: 'isSignalSeeded' } as const, false)
const history = atom({ plugin: 'task-hound', key: 'history' } as const, EMPTY_HISTORY)
const scrollOffsets = atom({ plugin: 'task-hound', key: 'scrollOffsets' } as const, {})
const agentsOpen = atom({ plugin: 'task-hound', key: 'agentsOpen' } as const, true)
const pinSurfaces = atom({ plugin: 'task-hound', key: 'pinSurfaces' } as const, [])
const workflows = atom({ plugin: 'task-hound', key: 'workflows' } as const, [], { shape: 'workflows-1' })
const openRuns = atom({ plugin: 'task-hound', key: 'openRuns' } as const, [])
// Phase 26: background tasks (kept per project in $.store) and the session's crons (as the last turn end listed them).
const background = atom({ plugin: 'task-hound', key: 'background' } as const, [], { shape: 'background-1' })
const crons = atom({ plugin: 'task-hound', key: 'crons' } as const, [])
const unplanned = atom({ plugin: 'task-hound', key: 'unplanned' } as const, [])
const unit = atom({ plugin: 'task-hound', key: 'unit' } as const, 'usd')
const sessionUse = atom({ plugin: 'task-hound', key: 'sessionUse' } as const, NO_USE)

// 22.4, the turn-end nudge: files the main turn (and its agents) edited, whether any step moved meanwhile, and the
// note waiting for the next prompt. Plain values: nothing draws them.
const turnEdits = new Set<string>()
let isTurnMoved = false
let pendingNudge = ''

const SIGNAL_POLL_MS = 15_000
const TOOL = 'update'
const TOOL_NAME = `mcp__task-hound__${TOOL}`
const GIT_POLL_MS = 10_000
const GIT_TIMEOUT_MS = 10_000

const PANE = 'task-hound'
const TITLE = 'Task-Hound'
// Tried in order when planPath is empty: v1 plans keep working.
const DEFAULT_PLANS = ['.claude/task-hound-plan.md', '.claude/task-hound.md', '.claude/taskdog.md', '.claude/tracker.md'] as const
const PLAN_POLL_MS = 3000
const AGENT_POLL_MS = 5000
const KEEP_AGENTS = 20
// Below this many body rows there is no room to pin a header: the pane scrolls whole.
const PIN_MIN_ROWS = 16

const isAbsolute = (path: string) => /^([A-Za-z]:[\\/]|[\\/])/.test(path)
const normal = (path: string) => path.replace(/\\/g, '/').toLowerCase()

function joinPath(root: string, relative: string): string {
  if (isAbsolute(relative)) return relative
  const sep = root.includes('\\') ? '\\' : '/'

  return root.replace(/[\\/]+$/, '') + sep + relative.replace(/[\\/]/g, sep)
}

// Module variables are lost on a reload; so are the timers, so both start over together.
// The planPath option; '' means the defaults, the first that exists.
let configured = ''
let agentPoll: Timer | undefined
// Kept so a second session.start (a resume, a clear) replaces the polls instead of stacking them.
let planPoll: Timer | undefined
let gitPoll: Timer | undefined
let signalPoll: Timer | undefined

/** A run the engine may still move: anything but a finished one (an idle teammate still works later). */
const isOpenRun = (run: AgentRun) => run.status !== 'completed' && run.status !== 'failed' && run.status !== 'killed'

type Located = { file: string; stat: Awaited<ReturnType<EngineInterface['fs']['stat']>> | undefined }

/** The plan file to show: the session's override, else the planPath option, else the first default that exists. */
async function locatePlan($: EngineInterface): Promise<Located> {
  const override = await read($, planOverride)
  const root = override !== '' ? '' : await $.session.root()
  const candidates =
    override !== ''
      ? [override]
      : configured !== ''
        ? [joinPath(root, configured)]
        : DEFAULT_PLANS.map(one => joinPath(root, one))
  for (const file of candidates) {
    const stat = await $.fs.stat(file).catch(() => undefined)
    if (stat?.kind === 'file') return { file, stat }
  }
  // None exists: name the first, where a new plan belongs.
  return { file: candidates[0] ?? '', stat: undefined }
}

// Each atom is written only when its value changed, so its readers redraw only then.
// It never rejects: a file that can't be read now (locked, mid-save) is tried again on the next tick.
async function refreshPlan($: EngineInterface, force = false) {
  const { file, stat } = await locatePlan($)
  // Another file (an older default gave way to task-hound-plan.md, or an override): its mtime says nothing about the last one.
  const isMoved = (await read($, planFile)) !== file
  if (!stat) {
    if (isMoved) await update($, planFile, () => file)
    if ((await read($, plan)) !== null) await update($, plan, () => null)
    if ((await read($, planMtime)) !== 0) await update($, planMtime, () => 0)
    return
  }
  if (!force && !isMoved && stat.mtimeMs === (await read($, planMtime))) return
  const text = await $.fs.read(file).then(String, () => undefined)
  // Unread, nothing is recorded: planFile still names the last file, so the next tick tries this one again.
  if (text === undefined) return
  const parsed = parsePlan(text)
  if (isMoved) await update($, planFile, () => file)
  if (isMoved || loadedHistoryFor !== file) await loadHistory($, file)
  const before = await read($, plan)
  if (JSON.stringify(before) !== JSON.stringify(parsed)) {
    await update($, plan, () => parsed)
    // A switch of file is no move: only a step that changed in the same plan is.
    if (!isMoved) {
      const moves = movesBetween(before, parsed, await $.clock.now())
      if (moves.length > 0) {
        await keepHistory($, history => withMoves(history, moves))
        // The plan moved: the work is accounted for (22.3, 22.4).
        isTurnMoved = true
        await update($, unplanned, () => [])
      }
    }
    await signalSoon($)
  }
  await update($, planMtime, () => stat.mtimeMs)
}

// Which plan file's history the atom holds; a reload or another file reads it from $.store again.
let loadedHistoryFor = ''

// Set at session start when the plan exists but no surface is attached yet: the first session.attach opens the pane.
let isOpenOnAttach = false

const folderKey = (prefix: string, root: string) => `${prefix}:${root.replace(/\\/g, '/').toLowerCase()}`

/**
 * Phase 24: the project's unit, and the session's tokens. The tokens are kept with the session's start time, so a
 * reload of the same session picks its total up again and a new session starts from nothing.
 */
async function loadUnitAndUse($: EngineInterface) {
  const root = await $.session.root()
  const kept = await $.store.get(folderKey('unit', root)).catch(() => undefined)
  await update($, unit, () => (kept === 'tokens' ? 'tokens' : 'usd'))
  const started = (await $.session.usage().catch(() => undefined))?.startedAt
  const stored = (await $.store.get(folderKey('session-use', root)).catch(() => undefined)) as { startedAt?: number; use?: TokenUse } | undefined
  const isSame = started !== undefined && stored?.startedAt === started && stored.use !== undefined
  await update($, sessionUse, () => (isSame && stored?.use ? stored.use : NO_USE))
}

async function addSessionUse($: EngineInterface, use: TokenUse) {
  await update($, sessionUse, before => addUse(before, use))
  const started = (await $.session.usage().catch(() => undefined))?.startedAt
  if (started !== undefined) {
    await $.store.set(folderKey('session-use', await $.session.root()), { startedAt: started, use: await read($, sessionUse) }).catch(() => undefined)
  }
}

/** The project's budgets, in its unit. */
async function budgetsNow($: EngineInterface) {
  return budgetsOf((await read($, plan))?.meta, personal, await read($, unit))
}

/** The project's workflow runs from $.store, as a reload finds them (a run still going then is interrupted). */
async function loadWorkflows($: EngineInterface) {
  const stored = await $.store.get(workflowsKey(await $.session.root())).catch(() => undefined)
  const now = await $.clock.now()
  await update($, workflows, () => afterReload(stored, now))
}

/**
 * Changes the workflow runs and keeps them in $.store, so they outlive a reload. Called on a run's launch, an agent's
 * start and end, and the run's end; an agent's tool calls change only the atom (too frequent to write each one).
 */
async function keepWorkflows($: EngineInterface, change: (runs: readonly WorkflowRun[]) => WorkflowRun[]) {
  await update($, workflows, runs => change(runs))
  await $.store.set(workflowsKey(await $.session.root()), await read($, workflows)).catch(() => undefined)
}

/** The project's background tasks from $.store, as a reload finds them (one still running then is interrupted). */
async function loadBackground($: EngineInterface) {
  const stored = await $.store.get(backgroundKey(await $.session.root())).catch(() => undefined)
  const now = await $.clock.now()
  await update($, background, () => backgroundAfterReload(stored, now))
}

/** Changes the background tasks and keeps them in $.store, so they outlive a reload; written only when something changed. */
async function keepBackground($: EngineInterface, change: (tasks: readonly BackgroundTask[]) => BackgroundTask[]) {
  const before = await read($, background)
  const after = change(before)
  if (isSame(before, after)) return
  await update($, background, () => after)
  await saveBackground($)
}

const saveBackground = async ($: EngineInterface) => {
  await $.store.set(backgroundKey(await $.session.root()), await read($, background)).catch(() => undefined)
}

const TAIL_BYTES = 4096

/**
 * The last line of a background task's output file. The path is the engine's internal `backgroundOutputPath`, so this
 * may stop working: any failure reads as no line, and the row draws without it. Only the file's last few KB are read.
 */
async function tailOf($: EngineInterface, path: string): Promise<string | null> {
  try {
    const size = (await $.fs.stat(path))?.size ?? 0
    const text = await $.fs.read(path, { offset: Math.max(0, size - TAIL_BYTES), length: TAIL_BYTES })
    return typeof text === 'string' ? lastLineOf(text) : null
  } catch {
    return null
  }
}

/** The last line of each running task's output, from their files (the atom only: a line is no reason to write the store). */
async function refreshLines($: EngineInterface, only?: string) {
  for (const task of await read($, background)) {
    if (task.outputPath === undefined || (only !== undefined ? task.id !== only : task.status !== 'running')) continue
    const line = await tailOf($, task.outputPath)
    if (line !== null) await update($, background, list => withLine(list, task.id, line))
  }
}

/** The steps a task is linked to: its agent's step, else the steps in progress now. */
async function stepsFor($: EngineInterface, agentId: string | undefined): Promise<string[]> {
  if (agentId !== undefined) {
    const own =
      (await read($, agents)).find(run => run.id === agentId)?.stepId ??
      (await read($, workflows)).flatMap(run => run.agents).find(agent => agent.id === agentId)?.stepId
    if (own) return [own]
  }
  return ((await read($, plan))?.phases ?? []).flatMap(phase => phase.steps.filter(one => one.status === 'doing' && one.id !== null).map(one => one.id as string))
}

type StopLike = { background_tasks?: readonly { id: string; type: string; status: string; description: string; command?: string }[]; session_crons?: unknown }

/**
 * A turn end's list of what is in flight (Stop, SubagentStop): adds tasks never seen starting, closes those that
 * ended unheard, and keeps the crons. `agentId` (a SubagentStop) limits the closing to that agent's own tasks.
 */
async function reconcileBackground($: EngineInterface, e: StopLike, agentId?: string) {
  if (e.session_crons !== undefined) {
    const found = cronsOf(e.session_crons)
    if (JSON.stringify(found) !== JSON.stringify(await read($, crons))) await update($, crons, () => found)
  }
  if (e.background_tasks === undefined) return
  const now = await $.clock.now()
  const stepIds = await stepsFor($, undefined)
  await keepBackground($, list => reconcile(list, e.background_tasks ?? [], now, { stepIds, ...(agentId !== undefined ? { agentId } : {}) }))
  await refreshLines($)
  await update($, clockAt, () => now)
  await signalSoon($)
}

/**
 * The plan's history (22.7), from the first of: its file beside the plan; the history of the plan this one replaces
 * when that file is gone (a rename: the history follows the plan); Task-Hound's store, where history lived before
 * (brought over once). Whatever came from the second or third is written to the file at once.
 */
async function loadHistory($: EngineInterface, file: string) {
  const fromFile = parseHistory(await $.fs.read(historyFileFor(file)).then(String, () => undefined))
  let loaded = fromFile
  if (loaded === null) {
    const previous = loadedHistoryFor
    const held = await read($, history)
    const isRenamed =
      previous !== '' && previous !== file && hasHistory(held) && !(await $.fs.stat(previous).then(() => true, () => false))
    if (isRenamed) loaded = held
  }
  if (loaded === null) {
    const stored = (await $.store.get(historyKey(file)).catch(() => undefined)) as History | undefined
    loaded = stored && Array.isArray(stored.moves) && Array.isArray(stored.runs) ? stored : null
  }
  await update($, history, () => loaded ?? EMPTY_HISTORY)
  loadedHistoryFor = file
  if (fromFile === null && loaded !== null && hasHistory(loaded)) await writeHistory($, file, loaded)
}

/** The history into its file beside the plan, and into the store as a fallback. */
async function writeHistory($: EngineInterface, file: string, kept: History) {
  await $.fs.write(historyFileFor(file), historyText(kept)).catch(() => undefined)
  await $.store.set(historyKey(file), kept).catch(() => undefined)
}

/** Changes the plan's history and keeps it in $.store, under the plan's path. */
async function keepHistory($: EngineInterface, change: (history: History) => History) {
  const file = await read($, planFile)
  if (file === '') return
  const before = await read($, history)
  const after = change(before)
  if (JSON.stringify(after) === JSON.stringify(before)) return
  await update($, history, () => after)
  await writeHistory($, file, after)
}

const COMMAND = {
  name: 'task-hound',
  description: 'Show the Task-Hound pane; init a plan from a template; report on the plan',
  argumentHint: '[plan file | reset | init [template] [title] | report [day|phase|all] | check | adopt [file] [numbered] | ids | sweep | claude-md | settings | set <setting> <value> | prices [...]]',
} as const

/** /task-hound with /th; when another command holds th (which refuses the whole registration), /task-hound alone. */
async function registerCommand($: EngineInterface) {
  try {
    await $.command.register({ ...COMMAND, aliases: ['th'] })
  } catch {
    await $.command.register(COMMAND).catch(() => undefined)
  }
}

/** Today in the person's clock, as plan notes date things: 2026-12-01. */
function dayOf(at: number): string {
  const day = new Date(at)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`
}

/** The sweep (phase 21) as instructions for Claude, from the plan as it stands on disk now. */
async function sweepInstructions($: EngineInterface): Promise<{ count: number; text: string }> {
  await refreshPlan($, true)
  const current = await read($, plan)
  const file = await read($, planFile)
  const now = await $.clock.now()
  const repeated = new Set<string>()
  const items = sweepItems(
    current,
    await read($, agents),
    budgetsOf(current?.meta, personal, await read($, unit)),
    await read($, history),
    now,
    step => stepKey(step, repeated),
    await read($, unplanned),
    await read($, background),
  )
  return { count: items.length, text: sweepPrompt(items, file === '' ? 'the plan' : file, dayOf(now)) }
}

async function pollAgents($: EngineInterface) {
  const tracked = await read($, agents)
  if (!tracked.some(isOpenRun)) {
    agentPoll?.cancel()
    agentPoll = undefined
    return
  }
  const listed = new Map((await $.agent.list()).map(info => [info.id, info]))
  const now = await $.clock.now()
  await update($, agents, list =>
    list.map(run => {
      const info = listed.get(run.id)
      if (info) return withInfo(run, info, now)
      // An agent that dropped off the list has finished.
      return isOpenRun(run) ? { ...run, status: 'completed', endedAt: now } : run
    }),
  )
  await update($, clockAt, () => now)
  await signalSoon($)
}

/** Git runs where the plan lives: another project's plan (`/task-hound <path>`) shows that project's repository. */
async function gitDir($: EngineInterface): Promise<string> {
  const file = await read($, planFile)
  if (file === '') return $.session.root()
  const dir = file.replace(/[\\/][^\\/]*$/, '')
  // A plan at a drive's or the file system's root: `C:` alone would mean that drive's current folder.
  return dir === '' ? '/' : /^[A-Za-z]:$/.test(dir) ? dir + '\\' : dir
}

let isGitBusy = false
// A forced look asked for while one runs (a commit during the poll's look): run once more after it.
let isGitAgain = false

/** Reads branch, changes, commits and worktrees; a folder outside git, or no git at all, is NO_REPO. */
async function refreshGit($: EngineInterface, force = false): Promise<void> {
  if (isGitBusy) {
    if (force) isGitAgain = true
    return
  }
  // Unforced (the poll), it looks only while the pane is up; a list it can't read counts as up.
  if (!force) {
    const panes = await $.ui.panes().catch(() => undefined)
    if (panes && !panes.some(pane => pane.id === PANE)) return
  }
  isGitBusy = true
  try {
    const init = { cwd: await gitDir($), timeoutMs: GIT_TIMEOUT_MS }
    const run = (argv: readonly string[]) => $.process.run(argv, init).catch(() => undefined)
    const status = await run(GIT_STATUS)
    const last = await read($, git)
    // Only git's own word makes a folder "not a repository"; a timeout or a lock leaves what was shown.
    const isOutside = status !== undefined && status.exitCode !== 0 && /not a git repository/i.test(status.stderr)
    if (status === undefined || (status.exitCode !== 0 && !isOutside)) {
      if (last === null) await update($, git, () => NO_REPO)
      return
    }
    let next: GitState = NO_REPO
    if (status.exitCode === 0) {
      const log = await run(GIT_LOG)
      const trees = await run(GIT_WORKTREES)
      next = {
        isRepo: true,
        ...parseStatus(status.stdout),
        // A repository with no commit yet answers the log with an error: no commits.
        commits: log?.exitCode === 0 ? parseLog(log.stdout) : [],
        worktrees: trees?.exitCode === 0 ? parseWorktrees(trees.stdout) : [],
      }
    }
    if (JSON.stringify(last) !== JSON.stringify(next)) await update($, git, () => next)
    const now = await $.clock.now()
    await update($, clockAt, () => now)
  } finally {
    isGitBusy = false
    if (isGitAgain) {
      isGitAgain = false
      await refreshGit($, true)
    }
  }
}

function startAgentPoll($: EngineInterface) {
  agentPoll ??= $.clock.every(AGENT_POLL_MS, () => void pollAgents($).catch(() => undefined))
}

/** `/task-hound init [template] [title]`: writes a starter plan where the project's plan belongs; never overwrites one. */
async function initPlan($: EngineInterface, args: readonly string[]): Promise<string> {
  const [first = 'feature', ...words] = args
  const name = first === '' ? 'feature' : first
  if (!isTemplate(name)) return `No template "${name}". Templates: ${TEMPLATE_NAMES.join(', ')}.`
  const { file, stat } = await locatePlan($)
  if (stat) return `A plan already exists at ${file}; init never overwrites one. Edit it, or /task-hound <other file> to look at another.`
  if (file === '') return 'Task-Hound could not tell where the plan belongs.'
  const root = await $.session.root()
  const title = words.join(' ').trim() || (root.split(/[\\/]/).filter(Boolean).at(-1) ?? 'Plan')
  await $.fs.write(file, template(name, title))
  await refreshPlan($, true)
  await $.ui.open({ id: PANE, title: TITLE }).catch(() => undefined)

  const offered = await offerClaudeBlock($)
  return [`Wrote a ${name} plan to ${file}. Fill in each step's what:, files: and run: bullets, or ask Claude to.`, offered].filter(Boolean).join('\n')
}

const SETTINGS_PREFIX = 'task-hound.'

/** Task-Hound's own rows of the settings menu, as Claude Code has them now. */
async function settingRows($: EngineInterface) {
  return (await $.config.list().catch(() => [])).filter(row => row.key.startsWith(SETTINGS_PREFIX))
}

const shown = (value: unknown) => (value === '' || value === undefined || value === null ? '(empty)' : Array.isArray(value) ? value.join(', ') : String(value))

/**
 * `/task-hound settings`, `/task-hound set <setting> <value>`, `/task-hound prices [...]`: Task-Hound's settings from the
 * prompt, through the same call the settings menu makes, for where that menu doesn't edit them.
 */
async function settingsCommand($: EngineInterface, verb: string, rest: readonly string[]): Promise<string> {
  const rows = await settingRows($)
  if (rows.length === 0) return "Claude Code lists no Task-Hound settings in this session, so they can't be changed from here."
  const list = () =>
    ['Task-Hound settings (/task-hound set <setting> <value>):', ...rows.map(row => `- ${row.key.slice(SETTINGS_PREFIX.length)}: ${shown(row.value)}  (${row.label})`)].join('\n')
  if (verb === 'settings') return list()

  const [named = '', ...words] = verb === 'prices' ? ['prices', ...rest] : rest
  const row = rows.find(one => one.key.slice(SETTINGS_PREFIX.length).toLowerCase() === named.toLowerCase())
  if (!row) return `No setting "${named}".\n${list()}`
  const field = row.key.slice(SETTINGS_PREFIX.length)
  const text = words.join(' ').trim()
  if (verb === 'prices' && text === '') {
    return `Your prices: ${shown(row.value)}. Set them with /task-hound prices opus-5-5 = 4/20; sonnet = 2/10 ($ per million tokens: input/output, then optionally 5-minute cache write/1-hour cache write/cache read). /task-hound prices off goes back to Anthropic's rates.`
  }
  const isClear = /^(off|none|clear|empty)$/i.test(text)
  let value: ConfigValue
  if (row.kind === 'boolean') {
    if (!/^(on|off|true|false|yes|no|1|0)$/i.test(text)) return `${field} is on or off.`
    value = /^(on|true|yes|1)$/i.test(text)
  } else if (row.kind === 'number') {
    value = isClear ? 0 : Number(text)
    if (!Number.isFinite(value)) return `${field} takes a number.`
  } else {
    value = isClear ? '' : text
    if (row.options && !row.options.includes(value)) return `${field} is one of: ${row.options.join(', ')}.`
  }
  const set = await $.config.set({ key: row.key, value }).catch((error: unknown) => ({ deny: error instanceof Error ? error.message : String(error) }))
  if ('deny' in set && set.deny) return `Couldn't set ${field}: ${set.deny}`
  // The module read its options at load: keep them in step until the next load.
  personal = { ...personal, [field]: value }
  await signalSoon($)
  return `${field} is now ${shown(value)}.`
}

/** The turn-end nudge (22.4): what Claude reads beside the next prompt when the last turn edited files and moved no step. */
export function nudgeText(file: string, names: readonly string[]): string {
  const listed = names.slice(0, 6).join(', ') + (names.length > 6 ? ` and ${names.length - 6} more` : '')
  return `Task-Hound: the last turn edited ${listed} but no step in ${file} moved. If that work belongs to a step, update its checkbox; if it matches none, add a step (or ask the person). Say nothing about this note.`
}

const ADD_BLOCK = 'Add it'

/** Writes (or refreshes) the Task-Hound section in the project's CLAUDE.md; the person's own lines stay as they are. */
async function writeClaudeBlock($: EngineInterface): Promise<string> {
  const root = await $.session.root()
  const file = await read($, planFile)
  if (file === '') return 'No plan yet, so no CLAUDE.md section: /task-hound init first.'
  const target = joinPath(root, 'CLAUDE.md')
  const text = await $.fs.read(target).then(String, () => '')
  const had = hasBlock(text)
  await $.fs.write(target, withBlock(text, planPathFor(root, file)))
  return had ? `Refreshed the Task-Hound section in ${target}.` : `Added a Task-Hound section to ${target}: Claude keeps the plan even where Task-Hound isn't loaded.`
}

/** After a plan is made or adopted: offers the CLAUDE.md section once, and writes it on yes (22.1). */
async function offerClaudeBlock($: EngineInterface): Promise<string> {
  const target = joinPath(await $.session.root(), 'CLAUDE.md')
  const text = await $.fs.read(target).then(String, () => '')
  if (hasBlock(text)) return ''
  const answer = await $.ui
    .ask("Add a short Task-Hound section to this project's CLAUDE.md, so Claude keeps the plan true even where Task-Hound isn't loaded? Your own lines stay as they are.", {
      header: 'CLAUDE.md',
      options: [ADD_BLOCK, 'Not now'],
    })
    .catch(() => '')
  return answer === ADD_BLOCK ? await writeClaudeBlock($) : 'CLAUDE.md left as it is; /task-hound claude-md adds the section any time.'
}

/** `/task-hound check`: what Task-Hound makes of every line of the plan, and its problems. Reads only. */
async function checkCommand($: EngineInterface): Promise<string> {
  await refreshPlan($, true).catch(() => undefined)
  const file = await read($, planFile)
  const text = file === '' ? undefined : await $.fs.read(file).then(String, () => undefined)
  if (text === undefined) return `No plan to check at ${file || 'the default path'}.`
  return checkReport(file, checkPlan(text))
}

/**
 * `/task-hound adopt [source] [numbered]`: an existing plan brought in as a new .claude/task-hound-plan.md. The source is
 * never touched; the new file is the source with ids added (and, with `numbered`, numbered items made steps),
 * proven line for line before it is written.
 */
async function adoptCommand($: EngineInterface, args: readonly string[]): Promise<string> {
  const isNumbered = args.includes('numbered')
  const named = args.filter(arg => arg !== 'numbered').join(' ').trim().replace(/^["']|["']$/g, '')
  const root = await $.session.root()
  const source = named !== '' ? joinPath(root, named) : await read($, planFile)
  const target = joinPath(root, configured !== '' ? configured : DEFAULT_PLANS[0])
  if (source === '') return 'Name the plan to adopt: /task-hound adopt path/to/PLAN.md'
  if (normal(source) === normal(target)) return `${source} is already Task-Hound's plan file. /task-hound ids adds ids to it in place.`
  if ((await $.fs.stat(target).catch(() => undefined))?.kind === 'file') {
    return `${target} already exists; adopt never overwrites. Move it aside, or /task-hound ${target} to look at it.`
  }
  const text = await $.fs.read(source).then(String, () => undefined)
  if (text === undefined) return `Could not read ${source}.`
  let made: ReturnType<typeof adoptText>
  try {
    made = adoptText(text, source, root.split(/[\\/]/).filter(Boolean).at(-1) ?? 'Plan', isNumbered)
  } catch (error) {
    return `Adopt stopped, nothing written: ${error instanceof Error ? error.message : String(error)}`
  }
  await $.fs.write(target, made.text)
  // Looking at the source by override: follow the plan to its new home.
  if ((await read($, planOverride)) !== '') await update($, planOverride, () => target)
  await refreshPlan($, true)
  const sourceLines = text.replace(/^﻿/, '').split(/\r?\n/).length

  return [
    `Adopted ${source} as ${target}. The source is untouched.`,
    `All ${sourceLines} source lines are kept, in order. Changes: ${made.added.length} ids added${made.converted.length > 0 ? `, ${made.converted.length} numbered items made steps` : ''}${made.prefixLines > 0 ? `, ${made.prefixLines} lines of front matter and title put on top` : ''}.`,
    ...made.added.slice(0, 20).map(one => `- line ${one.line}: id ${one.id}`),
    ...(made.added.length > 20 ? [`- and ${made.added.length - 20} more`] : []),
    ...made.converted.slice(0, 10).map(one => `- line ${one.line} was: ${one.was.trim()}`),
    `Compare them: git diff --no-index "${source}" "${target}"`,
    await offerClaudeBlock($),
  ]
    .filter(Boolean)
    .join('\n')
}

/** `/task-hound ids`: the one in-place change. Numbers the steps that have none, after a backup copy. */
async function idsCommand($: EngineInterface): Promise<string> {
  await refreshPlan($, true).catch(() => undefined)
  const file = await read($, planFile)
  const text = file === '' ? undefined : await $.fs.read(file).then(String, () => undefined)
  if (text === undefined) return `No plan at ${file || 'the default path'}.`
  let made: ReturnType<typeof addIds>
  try {
    made = addIds(text)
  } catch (error) {
    return `Stopped, nothing written: ${error instanceof Error ? error.message : String(error)}`
  }
  if (made.added.length === 0) return 'Every step already has an id. Nothing written.'
  const stamp = new Date(await $.clock.now()).toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const name = file.split(/[\\/]/).at(-1) ?? 'plan.md'
  const backup = joinPath(file.replace(/[\\/][^\\/]*$/, ''), `task-hound-backups/${name.replace(/\.md$/i, '')}-${stamp}.md`)
  await $.fs.write(backup, text)
  await $.fs.write(file, made.text)
  await refreshPlan($, true)

  return [
    `Added ${made.added.length} ids to ${file}; no other line changed. The file as it was is at ${backup}.`,
    ...made.added.slice(0, 30).map(one => `- line ${one.line}: ${one.id}`),
    ...(made.added.length > 30 ? [`- and ${made.added.length - 30} more`] : []),
  ].join('\n')
}

/** `/task-hound report day|phase|all`: markdown in the transcript, which Claude reads too. */
async function reportOn($: EngineInterface, asked: string): Promise<string> {
  const kind = (REPORT_KINDS as readonly string[]).includes(asked) ? (asked as ReportKind) : null
  if (kind === null) return `Reports: ${REPORT_KINDS.join(', ')}.`
  await refreshPlan($, true).catch(() => undefined)
  const current = await read($, plan)
  if (current === null) return `No plan yet at ${await read($, planFile)}. /task-hound init [template] writes one.`
  const runs = await read($, agents)
  await keepHistory($, kept => withRuns(kept, runs)).catch(() => undefined)
  const now = await $.clock.now()
  const day = new Date(now)
  day.setHours(0, 0, 0, 0)

  return report(kind, {
    plan: current,
    history: await read($, history),
    git: await read($, git),
    now,
    dayStart: day.getTime(),
    sessionUsd: await read($, sessionUsd),
    sessionUse: await read($, sessionUse),
    budgets: budgetsOf(current.meta, personal, await read($, unit)),
  })
}

// The person's options (budgets, status line, updateVia), read at register; a change reloads the module.
let personal: Readonly<Record<string, unknown>> = {}

/** The person's text sizes; an unknown or empty value keeps the default. */
function sizesOf(options: Readonly<Record<string, unknown>>): Sizes {
  const pick = (option: string, fallback: TextSize): TextSize => {
    const value = String(options[option] ?? '').trim()
    return (TEXT_SIZES as readonly string[]).includes(value) ? (value as TextSize) : fallback
  }
  return {
    title: pick('titleSize', DEFAULT_SIZES.title),
    phase: pick('phaseSize', DEFAULT_SIZES.phase),
    step: pick('stepSize', DEFAULT_SIZES.step),
    detail: pick('detailSize', DEFAULT_SIZES.detail),
  }
}

// The furthest the pinned body can scroll, as the last drawing estimated it; the scroll hook clamps to it.
// What each surface last drew: its seat, and while pinned how far the body may scroll and how many rows show.
// A scroll names no surface, so the hook looks up the sender here.
const drawn = new Map<string, { placement: string; pinned: { maxOffset: number; window: number } | null }>()

/**
 * Reads the session's cost, then notifies each condition (a gate next, an agent failed, a phase done, a budget
 * level passed) once. The conditions standing when the session starts are taken as already told, so a reload
 * or a resume doesn't replay them. Also keeps the status line, when the person turned it on.
 */
async function signal($: EngineInterface) {
  const usd = (await $.session.usage().catch(() => undefined))?.cost?.usd
  if (usd !== undefined && usd !== (await read($, sessionUsd))) await update($, sessionUsd, () => usd)
  const current = await read($, plan)
  const runs = await read($, agents)
  const budgets = budgetsOf(current?.meta, personal, await read($, unit))
  // The session's spend in the project's unit: Claude Code's dollars, or every loop's tokens.
  const spent = budgets.unit === 'usd' ? await read($, sessionUsd) : totalOf(await read($, sessionUse))
  await keepHistory($, kept => withRuns(kept, runs))
  const found = conditions(current, runs, spent, budgets, notifyKindsOf(current?.meta), await read($, background))
  const told = new Set(await read($, notified))
  const fresh = [...found].filter(([key]) => !told.has(key))
  if (fresh.length > 0) {
    if (await read($, isSignalSeeded)) {
      for (const [key, text] of fresh) await $.ui.notify(text, { title: 'Task-Hound', key }).catch(() => undefined)
    }
    // Capped: a long session keeps the newest few hundred keys.
    await update($, notified, list => [...list, ...fresh.map(([key]) => key)].slice(-500))
  }
  if (!(await read($, isSignalSeeded))) await update($, isSignalSeeded, () => true)
  if (personal.statusLine === true) $.ui.status(glanceText(current, runs, spent, budgets))
}

const signalSoon = ($: EngineInterface) => signal($).catch(() => undefined)

/** Serves the update tool: one step's status (and a note), by the write protocol. */
async function runUpdate($: EngineInterface, input: Update): Promise<string> {
  const file = await read($, planFile)
  if (file === '') return 'Task-Hound has no plan file yet.'
  const text = await $.fs.read(file).then(String, () => undefined)
  if (text === undefined) return `Could not read ${file}; nothing was written.`
  const applied = applyUpdate(text, input)
  if ('error' in applied) return applied.error
  await $.fs.write(file, applied.text)
  await refreshPlan($, true)
  await signalSoon($)

  return `${input.step} is now ${input.status} (was ${applied.was}), line ${applied.line} of ${file}.${input.note ? ' Note added.' : ''}`
}

export const register: Register = (on, options) => {
  configured = String(options.planPath ?? '').trim()
  personal = options

  // The pane waits for the first surface when none was attached at session start (16.17).
  on('session.attach', async ($, e, next) => {
    const attached = await next(e)
    if (isOpenOnAttach && (await read($, plan)) !== null) {
      isOpenOnAttach = false
      void $.ui.open({ id: PANE, title: TITLE }).catch(() => undefined)
    }
    return attached
  })

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await registerCommand($)
    // The poll starts first, so nothing that goes wrong below can stop it.
    planPoll?.cancel()
    gitPoll?.cancel()
    signalPoll?.cancel()
    // A new session reads the history from disk again, even for the same plan file.
    loadedHistoryFor = ''
    planPoll = $.clock.every(PLAN_POLL_MS, () => void refreshPlan($).catch(() => undefined))
    gitPoll = $.clock.every(GIT_POLL_MS, () => void refreshGit($).catch(() => undefined))
    signalPoll = $.clock.every(SIGNAL_POLL_MS, () => void signalSoon($))
    await refreshPlan($, true).catch(() => undefined)
    await refreshGit($, true).catch(() => undefined)
    await loadWorkflows($).catch(() => undefined)
    await loadBackground($).catch(() => undefined)
    await loadUnitAndUse($).catch(() => undefined)
    await signalSoon($)
    if ((await read($, agents)).some(isOpenRun)) startAgentPoll($)
    // 16.17: in VS Code the session starts before the editor attaches, and an open with no surface fails
    // ("no-surface"). Open now only where a surface is there; otherwise the first session.attach opens it.
    isOpenOnAttach = false
    if ((await read($, plan)) !== null) {
      const surfaces = await $.session.surfaces().catch(() => [] as const)
      if (surfaces.length > 0) void $.ui.open({ id: PANE, title: TITLE }).catch(() => undefined)
      else isOpenOnAttach = true
    }
    // Deferred: it costs no context until the model looks it up. Edit stays the way the prompt recommends by default.
    await $.tool
      .register({
        name: TOOL,
        isDeferred: true,
        description:
          "Set one step's status in the Task-Hound plan file, and optionally add a note under it. Finds the step by its id, changes only its checkbox (and adds one `- note:` bullet), keeps every other line as it was. Refuses to mark a GATE step done or skipped: a person passes gates.",
        inputSchema: {
          type: 'object',
          properties: {
            step: { type: 'string', description: 'The step id, as in the plan: "3.2", "3.G".' },
            status: { type: 'string', enum: STATUSES, description: 'todo, doing (in progress), review (ready for the person), done, blocked, skipped.' },
            note: { type: 'string', description: 'Optional: one line added as a note bullet under the step (for blocked, the reason).' },
          },
          required: ['step', 'status'],
          additionalProperties: false,
        },
      })
      .catch(() => undefined)

    return started
  })

  on('command.run', { command: COMMAND.name }, async ($, e) => {
    const asked = e.args.trim().replace(/^["']|["']$/g, '')
    const [verb = '', ...rest] = asked.split(/\s+/)
    if (verb === 'init') return { text: await initPlan($, rest) }
    if (verb === 'check') return { text: await checkCommand($) }
    if (verb === 'adopt') return { text: await adoptCommand($, rest) }
    if (verb === 'ids') return { text: await idsCommand($) }
    if (verb === 'claude-md') return { text: await writeClaudeBlock($) }
    if (verb === 'settings' || verb === 'set' || verb === 'prices') return { text: await settingsCommand($, verb, rest) }
    if (verb === 'report') return { text: await reportOn($, rest[0] ?? 'phase') }
    if (verb === 'sweep') {
      // The person sees one line; Claude reads the batch and runs it.
      const swept = await sweepInstructions($)
      return {
        text: swept.count === 0 ? 'Task-Hound sweep: nothing needs you right now.' : `Task-Hound sweep: ${swept.count} item${swept.count === 1 ? '' : 's'} to settle.`,
        context: [swept.text],
      }
    }
    if (asked === 'reset') await update($, planOverride, () => '')
    else if (asked !== '') {
      const chosen = joinPath(await $.session.root(), asked)
      // 22.6: a lone word that names no file is a mistyped command, not a plan path (/th claude-md on an older
      // version became a plan named "claude-md").
      const isWord = /^[\w-]+$/.test(asked)
      if (isWord && !(await $.fs.stat(chosen).then(() => true, () => false))) {
        return { text: `Unknown command "${asked}". Commands: ${COMMAND.argumentHint}. A plan file is named by its path, e.g. docs/plan.md.` }
      }
      await update($, planOverride, () => chosen)
    }
    await refreshPlan($, true)
    await refreshGit($, true).catch(() => undefined)
    await $.ui.open({ id: PANE, title: TITLE })
    const file = await read($, planFile)
    const found = (await read($, plan)) !== null

    return { text: found ? `Task-Hound opened on ${file}.` : `Task-Hound opened. No plan file yet at ${file}.` }
  })

  on('agent.spawn', async ($, e, next) => {
    const started = await next(e)
    const id = started.agentId
    if (id === undefined) return started
    const now = await $.clock.now()
    // A workflow's agent: the engine's agent list never names it (the poll would close it at once), so it is
    // kept under its run, and its end is heard at turn.complete.
    if (e.workflow) {
      const { runId, agentIndex } = e.workflow
      await keepWorkflows($, runs =>
        withAgentStarted(runs, {
          runId: runId || `run:${e.tool_use_id}`,
          toolUseId: e.tool_use_id,
          agentId: id,
          index: agentIndex,
          description: e.description,
          model: started.model,
          stepId: stepIdIn(e.description),
          now,
        }),
      )
      await update($, clockAt, () => now)
      return started
    }
    const run = newRun({
      id,
      description: e.description,
      type: e.subagentType,
      model: started.model,
      now,
      stepId: stepIdIn(e.description),
      parentId: e.parentAgentId ?? null,
    })
    await update($, agents, list => [...list.filter(one => one.id !== id), run].slice(-KEEP_AGENTS))
    await update($, clockAt, () => now)
    startAgentPoll($)

    return started
  }).catch(($, e, next) => next(e))

  on('tool.call', async ($, e, next) => {
    const id = e.agentId
    const path = e.tool === 'Edit' || e.tool === 'Write' ? e.file_path : e.tool === 'NotebookEdit' ? e.notebook_path : undefined
    if (id !== undefined && (await read($, agents)).some(run => run.id === id)) {
      const tool = String(e.tool)
      const now = await $.clock.now()
      await update($, agents, list => list.map(run => (run.id !== id ? run : withTool(run, tool, path, now))))
      startAgentPoll($)
    }
    if (isWorkflowAgent(await read($, workflows), id)) {
      const now = await $.clock.now()
      await update($, workflows, runs => withAgentTool(runs, id as string, String(e.tool), path, now))
      await update($, clockAt, () => now)
    }
    const ran = await next(e)
    // A Workflow run launched: its answer names the run and the background task whose notification ends it.
    if (e.tool === 'Workflow' && ran.result !== undefined) {
      const launched = ran.result as { runId?: string; taskId?: string; workflowName?: string }
      if (typeof launched.runId === 'string' && launched.runId !== '') {
        const meta = typeof e.script === 'string' ? metaOf(e.script) : { name: null, description: null, phases: [] }
        const now = await $.clock.now()
        const run = {
          ...newWorkflowRun({
            runId: launched.runId,
            now,
            toolUseId: e.tool_use_id,
            ...(launched.taskId ? { taskId: launched.taskId } : {}),
            ...((launched.workflowName ?? meta.name ?? e.name) ? { name: launched.workflowName ?? meta.name ?? e.name } : {}),
          }),
          description: meta.description,
          phases: meta.phases,
        }
        await keepWorkflows($, runs => withRun(runs, run))
        await update($, clockAt, () => now)
      }
    }
    // Phase 26: a background shell or monitor started (the answer names its task), or a TaskStop killed one. Read
    // defensively from the answer; a failure here never touches the call.
    if (ran.deny === undefined && ran.result !== undefined) {
      try {
        const input = e as unknown as Record<string, unknown>
        const now = await $.clock.now()
        const task = startedBy(String(e.tool), input, ran.result, { now, ...(id !== undefined ? { agentId: id } : {}), stepIds: await stepsFor($, id) })
        if (task) {
          await keepBackground($, list => withTask(list, task))
          await update($, clockAt, () => now)
        } else if (e.tool === 'TaskStop') {
          const stopped = stoppedBy(await read($, background), input)
          if (stopped !== null) {
            await keepBackground($, list => withEnded(list, stopped, 'killed', now))
            await update($, clockAt, () => now)
          }
        }
      } catch {
        // Never breaks the call.
      }
    }
    if (path !== undefined) {
      const file = await read($, planFile)
      if (file !== '' && (normal(path) === normal(file) || normal(file).endsWith('/' + normal(path)))) {
        await refreshPlan($, true)
      } else if (file !== '' && ran.deny === undefined) {
        // Work outside the plan file: the turn's edits (22.4), and unplanned work while no step is in progress (22.3).
        turnEdits.add(path)
        const current = await read($, plan)
        if (current !== null && !current.phases.some(phase => phase.steps.some(one => one.status === 'doing'))) {
          await update($, unplanned, list => (list.includes(path) ? list : [...list, path].slice(-30)))
        }
      }
    }
    // A commit, checkout or push moves what the Git view shows: look again now, not at the next poll.
    if (e.tool === 'Bash' && /\bgit\b/.test(e.command)) await refreshGit($, true).catch(() => undefined)

    return ran
  }).catch(($, e, next) => next(e))

  // Watches the report go by: keeps how the run ended and what it said, and delivers what the chain answered.
  on('agent.report', async ($, e, next) => {
    const answered = await next(e)
    if ((await read($, agents)).some(run => run.id === e.agentId)) {
      const now = await $.clock.now()
      await update($, agents, list =>
        list.map(run => (run.id !== e.agentId ? run : withReport(run, e.status, e.text, now))),
      )
      await update($, clockAt, () => now)
      await signalSoon($)
    }

    return answered
  }).catch(($, e, next) => next(e))

  // A workflow agent's turn ended: that is its end (no agent.report is raised for a workflow's agents).
  // The main loop's turn ended: when it edited files but moved no step, a note waits for the next prompt (22.4).
  on('turn.complete', async ($, e, next) => {
    const answered = await next(e)
    // Phase 24: every turn's tokens, split: into the session's total, then the agent's, or (the main loop's) the
    // steps in progress. A workflow agent's are added at its end below, with their cost at the person's prices.
    const use = useOf(e.usage)
    if (totalOf(use) > 0) {
      await addSessionUse($, use)
      if (e.agentId === undefined) {
        const doing = ((await read($, plan))?.phases ?? []).flatMap(phase => phase.steps.filter(one => one.status === 'doing' && one.id !== null).map(one => one.id as string))
        if (doing.length > 0) await keepHistory($, kept => withStepUse(kept, doing, use))
      } else if ((await read($, agents)).some(run => run.id === e.agentId)) {
        await update($, agents, list => list.map(run => (run.id === e.agentId ? { ...run, use: addUse(run.use, use) } : run)))
      }
    }
    if (e.agentId === undefined) {
      const file = await read($, planFile)
      if (turnEdits.size > 0 && !isTurnMoved && file !== '' && (await read($, plan)) !== null) {
        const names = [...turnEdits].map(path => path.replace(/\\/g, '/').split('/').slice(-2).join('/'))
        pendingNudge = nudgeText(file, names)
      }
      turnEdits.clear()
      isTurnMoved = false
    }
    if (isWorkflowAgent(await read($, workflows), e.agentId)) {
      const now = await $.clock.now()
      const price = priceFor(e.usage?.model, pricesOf((await read($, plan))?.meta, personal))
      const costUsd = price === null ? null : costOfUse(use, price)
      await keepWorkflows($, runs =>
        withAgentEnded(runs, e.agentId as string, { reason: e.reason, tokens: usageTokens(e.usage), answer: e.answer, now, use, costUsd }),
      )
      // Kept with the plan's history like any agent run, so its step's card counts it across sessions.
      const ended = (await read($, workflows)).flatMap(run => run.agents).find(agent => agent.id === e.agentId)
      if (ended) {
        await keepHistory($, kept =>
          withRecord(kept, {
            id: ended.id,
            stepId: ended.stepId,
            description: ended.description,
            startedAt: ended.startedAt,
            endedAt: ended.endedAt,
            costUsd: ended.costUsd ?? null,
            tokens: ended.tokens,
            ...(ended.use ? { use: ended.use } : {}),
            ...(ended.files.length > 0 ? { files: ended.files.slice(-20) } : {}),
            ...(ended.answer ? { report: ended.answer.slice(0, 600) } : {}),
            outcome: ended.status === 'done' ? 'completed' : ended.status === 'failed' ? 'failed' : 'stopped',
          }),
        )
      }
      await update($, clockAt, () => now)
    }

    return answered
  }).catch(($, e, next) => next(e))

  // A background task's notification naming a run's task: the run ended.
  on('prompt.submit', async ($, e, next) => {
    if (e.origin?.kind === 'task-notification') {
      const runs = await read($, workflows)
      const ended = endedBy(runs, e.text)
      if (ended) {
        const now = await $.clock.now()
        await keepWorkflows($, list => withRunEnded(list, ended.runId, ended.status, now))
        await update($, clockAt, () => now)
      }
      // A background task's notification: it ended (status), or a Monitor reported a line.
      try {
        const heard = notifiedBy(await read($, background), e.text)
        if (heard) {
          const now = await $.clock.now()
          const { status, line, exitCode, id } = heard
          if (status !== null) {
            await keepBackground($, list => withEnded(list, id, status, now, exitCode))
            await refreshLines($, id)
            await saveBackground($)
            await signalSoon($)
          } else if (line !== null) {
            await update($, background, list => withLine(list, id, line))
          }
          await update($, clockAt, () => now)
        }
      } catch {
        // Never breaks the prompt.
      }
    }
    // The turn-end nudge rides on the next prompt, for Claude alone (22.4): a few dozen tokens, only when needed.
    if (pendingNudge !== '') {
      const note = pendingNudge
      pendingNudge = ''
      return next({ ...e, context: [...(e.context ?? []), note] })
    }

    return next(e)
  }).catch(($, e, next) => next(e))

  // Phase 26: at a turn's end the engine lists what is still in flight (and the session's crons). Observed only.
  on('classic.Stop', async ($, e, next) => {
    await reconcileBackground($, e).catch(() => undefined)
    return next(e)
  }).catch(($, e, next) => next(e))
  on('classic.SubagentStop', async ($, e, next) => {
    await reconcileBackground($, e, e.agent_id).catch(() => undefined)
    return next(e)
  }).catch(($, e, next) => next(e))

  on('tool.run', { tool: TOOL_NAME }, async ($, e) => {
    const input = e as unknown as Record<string, unknown>
    const note = typeof input.note === 'string' ? input.note : undefined
    const text = await runUpdate($, {
      step: String(input.step ?? '').trim(),
      status: String(input.status ?? '').trim() as Update['status'],
      ...(note !== undefined ? { note } : {}),
    })

    return { result: text }
  })

  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    if ((await read($, plan)) === null) return composed
    const file = await read($, planFile)
    const text = [
      '# Task-Hound work plan',
      `This project's plan is in ${file}: phases are \`##\` headings, steps are checkbox lines (\`- [ ] 3.2 text\`).`,
      personal.updateVia === 'tool'
        ? `When a step's status changes, call ${TOOL_NAME} (load it with ToolSearch) with the step id and status; it adds a note when you pass one. Otherwise:`
        : '',
      "When a step's status changes, flip its checkbox with one Edit: `[ ]` to do, `[~]` in progress, `[?]` ready for the person to review, `[x]` done, `[!]` blocked (put the reason in a `note:` bullet under it), `[-]` skipped. Mark a GATE step done only once the person approves it.",
      'Give each step the detail a person needs without looking anything up, as bullets indented under it: `what:`, `why:`, `done:` (with nested `- [ ]` checks), `files:`, `run:`, `link:`, `note:`, and `ask:` for a question only the person can answer (the sweep puts it to them). The step line may carry `@owner #tag est:2h dep:3.1 gh:42`.',
      'Step ids are permanent: never renumber; a new step takes the next free number or a letter (`3.2a`).',
      // 22.2: the scope guard. Nothing happens off the plan: no garden paths, no redundant or lost work.
      'Work that matches no step gets a step first (in the phase it belongs to, marked `[~]`), or a question to the person when it is not clearly wanted; then the work. Before starting a step, check the plan for one that already covers it, so work is never done twice.',
      "The plan is the person's document: keep its existing wording, order and ids. Add bullets or flip checkboxes; never reword, reorder, renumber or delete existing lines unless the person asks.",
      'Put the step id in brackets in an Agent call\'s description ("[3.2] guard tests") and in commit subjects ("fix the poll [3.2]"), so Task-Hound links them to the step.',
    ]
      .filter(Boolean)
      .join('\n')

    return { sections: [...composed.sections, { id: 'task-hound:plan', text, scope: 'session' }] }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const actions: PaneActions = {
      setView: async shown => {
        await update($, view, () => shown)
        await update($, scrollOffsets, () => ({}))
      },
      togglePhase: (title, isOpenByDefault) =>
        update($, phaseOpen, map => ({ ...map, [title]: !(map[title] ?? isOpenByDefault) })),
      toggleStep: key =>
        update($, openSteps, list => (list.includes(key) ? list.filter(one => one !== key) : [...list, key])),
      openPhases: async titles => {
        await update($, phaseOpen, () => Object.fromEntries(titles.map(title => [title, true])))
        if (titles.length === 0) await update($, openSteps, () => [])
      },
      closePhases: async titles => {
        await update($, phaseOpen, () => Object.fromEntries(titles.map(title => [title, false])))
        await update($, openSteps, () => [])
        await update($, scrollOffsets, () => ({}))
      },
      openPlan: async press => {
        const file = await read($, planFile)
        if (file === '') return
        // VS Code's `code` opens the file in this window (-r). On Windows it is a .cmd script, which runs through cmd
        // (the engine runs no shell). Neither there, the path goes to the clipboard instead.
        for (const argv of [['code', '-r', file], ['cmd', '/c', 'code', '-r', file]]) {
          const ran = await $.process.run(argv, { timeoutMs: 10_000 }).catch(() => undefined)
          if (ran?.exitCode === 0) return
        }
        await $.ui.copy({ text: file, surface: press.surface }).catch(() => undefined)
        $.ui.toast(`Couldn't open the editor; copied the plan's path: ${file}`)
      },
      settle: async () => {
        const swept = await sweepInstructions($)
        await update($, view, () => 'plan')
        await $.prompt.submit({ text: swept.text })
      },
      copy: (text, press) => $.ui.copy({ text, surface: press.surface }),
      viewAgent: agentId => $.ui.view({ agentId }),
      toggleDiff: async hash => {
        if ((await read($, openDiff))?.hash === hash) return update($, openDiff, () => null)
        const shown = await $.process
          .run(gitShow(hash), { cwd: await gitDir($), timeoutMs: GIT_TIMEOUT_MS })
          .catch(() => undefined)
        const diff = shown?.exitCode === 0 ? trimDiff(shown.stdout) : { text: '', isCut: false }
        return update($, openDiff, () => ({ hash, ...diff }))
      },
      toggleAgents: () => update($, agentsOpen, isOpen => !isOpen),
      toggleUnit: async () => {
        const next: Unit = (await read($, unit)) === 'usd' ? 'tokens' : 'usd'
        await update($, unit, () => next)
        await $.store.set(folderKey('unit', await $.session.root()), next).catch(() => undefined)
        await signalSoon($)
      },
      toggleRun: runId => update($, openRuns, list => (list.includes(runId) ? list.filter(one => one !== runId) : [...list, runId])),
      measured: pinned => {
        drawn.set(e.surface, { placement: e.props.placement, pinned })
      },
      jumpToStep: async (phaseTitle, key) => {
        await update($, view, () => 'plan')
        await update($, phaseOpen, map => ({ ...map, [phaseTitle]: true }))
        await update($, openSteps, list => (list.includes(key) ? list : [...list, key]))
      },
    }

    const isPinned =
      personal.pinHeader !== false &&
      (await read($, pinSurfaces)).includes(e.surface) &&
      e.props.placement === 'dock' &&
      e.props.scroll.bodyRows >= PIN_MIN_ROWS
    // Unpinned until the drawing says otherwise (frame() reports it, or falls back when there is no room).
    drawn.set(e.surface, { placement: e.props.placement, pinned: null })
    const file = await read($, planFile)

    return drawPane(
      $.ui.resolve(e),
      {
        project: projectOf(file),
        surface: e.surface,
        sizes: sizesOf(personal),
        pinned: isPinned ? { rows: e.props.scroll.bodyRows, offset: (await read($, scrollOffsets))[e.surface] ?? 0 } : null,
        plan: await read($, plan),
        runs: await read($, agents),
        now: await read($, clockAt),
        file,
        view: await read($, view),
        phaseOpen: await read($, phaseOpen),
        openSteps: await read($, openSteps),
        agentsOpen: await read($, agentsOpen),
        workflows: await read($, workflows),
        background: await read($, background),
        crons: await read($, crons),
        openRuns: await read($, openRuns),
        unplanned: await read($, unplanned),
        git: await read($, git),
        openDiff: await read($, openDiff),
        sessionUsd: await read($, sessionUsd),
        history: await read($, history),
        budgets: await budgetsNow($),
        sessionUse: await read($, sessionUse),
        placement: e.props.placement,
        columns: e.props.bodyColumns,
      },
      actions,
    )
  })

  // Pinning: once a surface reports a scroll on the pane, the module scrolls the plan under a fixed header there
  // itself (the tree then fits the body exactly, so the engine has nothing to move). A surface that scrolls the
  // pane natively, never reporting it, keeps the whole-pane scroll.
  on('ui.scroll', { component: 'Pane', requestId: PANE }, async ($, e, next) => {
    if (personal.pinHeader === false || e.bodyRows < PIN_MIN_ROWS) return next(e)
    // The input names no surface: take the only one attached, or the terminal among several (it reports scrolls).
    const attached = await $.session.surfaces()
    const sender = attached.length === 1 ? attached[0] : attached.includes('terminal') ? 'terminal' : undefined
    const seen = sender === undefined ? undefined : drawn.get(sender)
    if (sender === undefined || seen === undefined || seen.placement !== 'dock') return next(e)
    if (!(await read($, pinSurfaces)).includes(sender)) {
      // The first scroll there: from now on it draws pinned, the plan from its top plus this move.
      await update($, pinSurfaces, list => [...list, sender])
      await update($, scrollOffsets, map => ({ ...map, [sender]: Math.max(0, e.by) }))
      return {}
    }
    // Drawn unpinned (too little room): the engine scrolls the whole pane.
    if (seen.pinned === null) return next(e)
    const { maxOffset, window } = seen.pinned
    // A page key asks for the body's rows (Home and End too, as the pinned tree is one body tall): a window's worth.
    const by = Math.abs(e.by) >= e.bodyRows ? Math.sign(e.by) * Math.max(1, window - 1) : e.by
    const before = Math.min((await read($, scrollOffsets))[sender] ?? 0, maxOffset)
    const after = Math.max(0, Math.min(maxOffset, before + by))
    if (after !== ((await read($, scrollOffsets))[sender] ?? 0)) await update($, scrollOffsets, map => ({ ...map, [sender]: after }))
    return {}
  })
}
