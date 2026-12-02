import type { ElementTable, RenderElement, UiPressArgument } from 'claude-code'

import type { AgentRun, AgentRunStatus, BackgroundCron, BackgroundStatus, BackgroundTask, Budgets, Commit, GitState, History, OpenDiff, PaneView, Phase, Plan, Step, StepStatus, TokenUse, WorkflowAgentStatus, WorkflowRun } from '../types'
import { budgetLevel, glanceText, phaseSpend } from './signals'
import { costOf, duration, timingOf } from './history'
import {
  allSteps,
  currentPhase,
  dependentsOf,
  isFinished,
  isGateReady,
  needsYou,
  nextReady,
  phaseStatus,
  progress,
  waitingOn,
} from './plan'
import { LIVE, budgetText, byAttention, contextShare, flagsOf, money, sparkline, tokens } from './agents'
import type { Flag } from './agents'
import { branchStep, commitsFor } from './git'
import { SWEEP_LABEL, sweepItems } from './sweep'
import { workflowCounts } from './workflows'
import { endText, ordered, runningCount } from './background'
import { amountText, cacheShare, limitText, measure, tokenText, totalOf } from './pricing'
import type { SweepKind } from './sweep'

type Els = Pick<ElementTable, 'Box' | 'Text' | 'Button' | 'Code' | 'Link' | 'Markdown'>

/** A Text size step; the terminal has one size and ignores it. */
export type TextSize = 'caption' | 'footnote' | 'body' | 'heading' | 'title'
export const TEXT_SIZES: readonly TextSize[] = ['caption', 'footnote', 'body', 'heading', 'title']

/** The tabs: bold, at body size (the user, 2026-12-01: a step above body; 2026-12-02: a bit smaller). */
const TAB_SIZE: TextSize = 'body'

/** The person's text sizes: the header's project name, phase titles, step rows, and the lines under them. */
export type Sizes = { title: TextSize; phase: TextSize; step: TextSize; detail: TextSize }
export const DEFAULT_SIZES: Sizes = { title: 'heading', phase: 'body', step: 'body', detail: 'footnote' }

/** Below this many body columns an open phase's progress bar drops under its title. */
export const PHASE_BAR_INLINE_MIN = 56

/** The fewest plan rows worth pinning a header over; fewer, and the whole pane scrolls. */
export const MIN_PINNED_ROOM = 6

/** What the pane draws from: the module's state, read by the render hook. */
export type PaneInput = {
  /** The project's name, shown in place of the plan's `# title`. */
  project: string
  /** The surface drawing the pane: mobile gets no SEE PLAN button. */
  surface: string
  sizes: Sizes
  /**
   * Set while the header and agents box are pinned: the body's rows, and how far the plan under the header is
   * scrolled (the module scrolls it, not the engine). Null draws one tall tree the engine scrolls.
   */
  pinned: { rows: number; offset: number } | null
  plan: Plan | null
  runs: readonly AgentRun[]
  now: number
  file: string
  view: PaneView
  phaseOpen: Readonly<Record<string, boolean>>
  openSteps: readonly string[]
  /** Whether the agents box is open (its rows) or folded to its title line. */
  agentsOpen: boolean
  /** Workflow runs this session, and the finished ones the person opened. */
  workflows: readonly WorkflowRun[]
  openRuns: readonly string[]
  /** Background tasks (phase 26) and the session's crons. */
  background: readonly BackgroundTask[]
  crons: readonly BackgroundCron[]
  /** Files edited while no step was in progress (22.3): the sweep lists them as drift. */
  unplanned: readonly string[]
  git: GitState | null
  openDiff: OpenDiff | null
  /** The session's cost so far (the engine's estimate), its tokens over every loop, and the budgets in force (in the project's unit). */
  sessionUsd: number
  sessionUse: TokenUse
  budgets: Budgets
  /** Where the surface seated the pane; a widget draws the one-line glance. */
  placement: 'dock' | 'inline' | 'widget'
  /** The plan's kept history: status changes and agent runs across sessions. */
  history: History
  columns: number
}

/** What the pane's buttons do: each writes the module's state (a drawing never writes). */
export type PaneActions = {
  setView: (view: PaneView) => Promise<unknown>
  /** Flips a phase; `isOpenByDefault` is what it shows while the person never touched it. */
  togglePhase: (title: string, isOpenByDefault: boolean) => Promise<unknown>
  toggleStep: (key: string) => Promise<unknown>
  /** Opens these phases; an empty list goes back to the default (the current phase alone) and closes every step card. */
  openPhases: (titles: readonly string[]) => Promise<unknown>
  /** Closes every phase, the current one included, and every step card. */
  closePhases: (titles: readonly string[]) => Promise<unknown>
  /** Opens the plan file in the editor; where no editor opens it, copies its path instead. */
  openPlan: (press: UiPressArgument) => Promise<unknown>
  /** Hands the sweep to Claude as a prompt: Claude asks the person and records the answers (the pane settles nothing). */
  settle: () => Promise<unknown>
  copy: (text: string, press: UiPressArgument) => Promise<unknown>
  /** Shows the agent's transcript in the main view. */
  viewAgent: (agentId: string) => Promise<unknown>
  /** Opens a commit's patch in the Git view, or closes it when it is the one open. */
  toggleDiff: (hash: string) => Promise<unknown>
  /** Back to the plan with the step's phase and card open. */
  jumpToStep: (phaseTitle: string, key: string) => Promise<unknown>
  /** Folds the agents box to its title line, or opens it. */
  toggleAgents: () => Promise<unknown>
  /** Opens a finished workflow run's agents in the Workflows view, or folds it again. */
  toggleRun: (runId: string) => Promise<unknown>
  /** Switches the project's unit between dollars and tokens (phase 24). */
  toggleUnit: () => Promise<unknown>
  /**
   * Told, while pinned, the furthest the body can scroll (an estimate from the drawn tree) and how many of its
   * rows show; null when there was too little room and the pane was drawn whole.
   */
  measured: (pinned: { maxOffset: number; window: number } | null) => void
}

/** A plan file's project: the folder that holds `.claude/`, else the plan's own folder. */
export function projectOf(file: string): string {
  const parts = file.replace(/\\/g, '/').split('/').filter(Boolean)
  const dot = parts.lastIndexOf('.claude')
  const folder = dot > 0 ? parts[dot - 1] : dot === 0 ? undefined : parts.at(-2)
  // A drive alone (`C:`) names no project.
  return folder === undefined || /^[A-Za-z]:$/.test(folder) ? 'Plan' : folder
}

/** A path segment percent-encoded, `( ) ' ! *` too, so the URL can sit inside a Markdown link. */
const encodeSegment = (part: string) =>
  encodeURIComponent(part).replace(/[()'!*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)

/** A `file:` URL for an absolute local path: a drive (`C:\…`), a share (`\\host\share\…`) or a posix path. */
export function fileUrl(path: string): string {
  const slashed = path.replace(/\\/g, '/')
  const share = /^\/\/([^/]+)(\/.*)?$/.exec(slashed)
  if (share) return `file://${share[1]}${(share[2] ?? '').split('/').map(encodeSegment).join('/')}`
  const encoded = slashed
    .split('/')
    .map(part => (/^[A-Za-z]:$/.test(part) ? part : encodeSegment(part)))
    .join('/')
  return /^[A-Za-z]:/.test(slashed) ? `file:///${encoded}` : `file://${encoded.startsWith('/') ? '' : '/'}${encoded}`
}

type Node = RenderElement | string | number | boolean | null | undefined

const textOf = (node: Node): string => {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  const children = (node as { children?: Node[] }).children ?? []
  const own = (node as { props?: { label?: unknown; text?: unknown; source?: unknown } }).props
  // A Markdown link reads as its text, not its address.
  if (children.length === 0 && typeof own?.text === 'string') return own.text.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  if (children.length === 0 && typeof own?.source === 'string') return own.source
  return children.map(textOf).join('')
}

/**
 * About how many rows a tree takes at a width: wrapped text, borders, padding, margins. An estimate (a surface
 * may set text larger), used only to stop a pinned body scrolling far past its end.
 */
export function estimateRows(node: Node, width: number): number {
  if (node === null || node === undefined || typeof node === 'boolean') return 0
  const cells = Math.max(8, width)
  const linesOf = (text: string) =>
    text.split('\n').reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / cells)), 0)
  if (typeof node === 'string' || typeof node === 'number') return linesOf(String(node))
  const element = node as { type: string; props?: Record<string, unknown>; children?: Node[] }
  const props = element.props ?? {}
  const num = (value: unknown) => (typeof value === 'number' ? value : 0)
  if (props.display === 'none') return 0
  if (element.type === 'Box') {
    const border = typeof props.borderStyle === 'string' ? 2 : 0
    const padY = num(props.paddingY) * 2 + num(props.padding) * 2 + num(props.paddingTop) + num(props.paddingBottom)
    const padX = num(props.paddingX) * 2 + num(props.padding) * 2 + num(props.paddingLeft) + num(props.marginLeft)
    const marginY = Math.max(0, num(props.marginTop)) + num(props.marginBottom) + num(props.marginY) * 2
    const inner = cells - padX - (border > 0 ? 2 : 0)
    const children = element.children ?? []
    const frameRows = border + padY + marginY
    if (props.flexDirection !== 'row') {
      return children.reduce<number>((sum, child) => sum + estimateRows(child, inner), 0) + frameRows
    }
    if (props.flexWrap === 'wrap') {
      // Wrapping chips: their text laid end to end over the width, two cells of gap each.
      const length = children.reduce<number>((sum, child) => sum + textOf(child).length + 2, 0)
      return (length === 0 ? 0 : Math.ceil(length / Math.max(8, inner))) + frameRows
    }
    // A plain row: a child with a fixed width keeps it, the rest share what is left.
    const widthOf = (child: Node) => {
      const width = typeof child === 'object' && child !== null ? (child as { props?: { width?: unknown } }).props?.width : undefined
      return typeof width === 'number' ? width : null
    }
    const rest = Math.max(8, inner - children.reduce<number>((sum, child) => sum + (widthOf(child) ?? 0), 0))
    return Math.max(0, ...children.map(child => estimateRows(child, widthOf(child) ?? rest))) + frameRows
  }
  const text = textOf(node)
  if (text === '') return element.type === 'Text' ? 0 : 1
  const rows = linesOf(text)
  return typeof props.maxLines === 'number' ? Math.min(rows, props.maxLines) : rows
}

/**
 * The pane's own tints, raw colors tuned for a dark theme (a mod cannot read whether the editor is light or dark).
 * Entry text is near white with a trace of its label's hue; borders and titles carry the stronger hue.
 */
export const TINT = {
  workingText: '#F3E3D3',
  needsText: '#DCE6F5',
  needsMark: '#E5484D',
  phaseWorking: '#E8913A',
  phaseOpen: '#4A90D9',
  phaseDoneTitle: '#7FC98A',
  agentsBox: '#9B6DD7',
} as const

const LEVEL_COLOR: Record<number, string> = { 0: 'success', 80: 'warning', 100: 'error' }

const FLAG_COLOR: Record<Flag['kind'], string> = {
  failed: 'error',
  'over-budget': 'error',
  stalled: 'warning',
  context: 'warning',
  budget: 'warning',
}

const age = (ms: number) => {
  const minutes = Math.max(0, Math.floor(ms / 60000))
  return minutes < 1 ? '<1m' : minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h${minutes % 60}m`
}

/** The last two parts of a path: enough to tell files apart in a narrow pane. */
const shortPath = (path: string) => path.replace(/\\/g, '/').split('/').slice(-2).join('/')

const RUN_COLOR: Record<WorkflowRun['status'], string> = { running: TINT.phaseWorking, completed: 'success', failed: 'error', stopped: 'subtle', interrupted: 'warning' }
const RUN_GLYPH: Record<WorkflowRun['status'], string> = { running: '◐', completed: '✓', failed: '✗', stopped: '■', interrupted: '◌' }
const BG_COLOR: Record<BackgroundStatus, string> = { running: TINT.phaseWorking, completed: 'success', failed: 'error', killed: 'subtle', interrupted: 'warning', ended: 'subtle' }
const BG_GLYPH: Record<BackgroundStatus, string> = { running: '◐', completed: '✓', failed: '✗', killed: '■', interrupted: '◌', ended: '○' }
const WF_AGENT_COLOR: Record<WorkflowAgentStatus, string> = { running: TINT.phaseWorking, done: 'success', failed: 'error', stopped: 'subtle' }
const WF_AGENT_GLYPH: Record<WorkflowAgentStatus, string> = { running: '●', done: '✓', failed: '✗', stopped: '■' }

/** The sweep's kinds: green to confirm, the gate's color, red for what is stuck. */
const SWEEP_COLOR: Record<SweepKind, string> = {
  confirm: 'success',
  gate: 'permission',
  ask: 'claude',
  review: 'warning',
  blocked: 'error',
  agent: 'warning',
  background: 'error',
  drift: 'warning',
}

export const STEP_GLYPH: Record<StepStatus, string> = {
  todo: '○',
  doing: '▶',
  review: '◐',
  done: '✓',
  blocked: '✗',
  skipped: '–',
}
const STEP_COLOR: Record<StepStatus, string | undefined> = {
  todo: undefined,
  doing: 'claude',
  review: 'warning',
  done: 'success',
  blocked: 'error',
  skipped: undefined,
}
const STATUS_WORD: Record<StepStatus, string> = {
  todo: 'to do',
  doing: 'in progress',
  review: 'in review',
  done: 'done',
  blocked: 'blocked',
  skipped: 'skipped',
}
const AGENT_GLYPH: Record<AgentRunStatus, string> = {
  pending: '…',
  running: '●',
  waiting: '◌',
  idle: '◌',
  completed: '✓',
  failed: '✗',
  killed: '■',
}

/** The address of a step's row and card: its id; its line too where the id is not unique, or the line alone. */
export const stepKey = (step: Step, repeated: ReadonlySet<string> = new Set()) =>
  step.id === null ? `L${step.line}` : repeated.has(step.id) ? `${step.id}@${step.line}` : step.id

function bar(done: number, total: number, width: number): string {
  const cells = Math.max(1, width)
  // Clamped: an agent's tokens can pass its reported window, and a bar never draws past its width.
  const filled = total <= 0 ? 0 : Math.min(cells, Math.max(0, Math.round((done / total) * cells)))
  return '█'.repeat(filled) + '░'.repeat(cells - filled)
}

const shorten = (text: string, most: number) => (text.length <= most ? text : text.slice(0, Math.max(1, most - 1)) + '…')

const baseName = (path: string) => path.split(/[\\/]/).at(-1) ?? path

/** The pane: a header card, then the plan's phases (or the agents view). */
export function drawPane(els: Els, input: PaneInput, act: PaneActions) {
  const { Box, Text, Button, Code, Link, Markdown } = els
  const { plan: current, runs, now, file, view: shown, phaseOpen: opened, columns, git, sizes } = input
  const cards = new Set(input.openSteps)
  const isNarrow = columns < 44
  // Inside a card: its border and padding take four columns.
  const inner = Math.max(16, columns - 4)

  // The desktop app's minimized pane: one line, read at a glance (clicks may not reach it).
  if (input.placement === 'widget') {
    return (
      <Box flexDirection="column">
        <Text wrap="truncate">{glanceText(current, runs, input.sessionUsd, input.budgets)}</Text>
      </Box>
    )
  }

  if (current === null) {
    return (
      <Box flexDirection="column">
        <Text bold>No plan yet</Text>
        <Text wrap="truncate-start" dimColor>
          {file === '' ? 'Looking for the plan file…' : file}
        </Text>
        <Text dimColor>Write phases (##) and checkbox steps there, or ask Claude to.</Text>
      </Box>
    )
  }

  const open = currentPhase(current)
  const isPhaseOpen = (phase: Phase) => opened[phase.title] ?? phase === open
  const togglePhase = (phase: Phase) => () => act.togglePhase(phase.title, phase === open)
  const toggleStep = (key: string) => () => act.toggleStep(key)
  const needs = new Set(needsYou(current))
  const next = nextReady(current)
  const seenIds = new Set<string>()
  const repeatedIds = new Set<string>()
  for (const one of allSteps(current)) {
    if (one.id === null) continue
    if (seenIds.has(one.id)) repeatedIds.add(one.id)
    seenIds.add(one.id)
  }
  // The hound sweep: what needs the person, ranked cheapest first. The pane lists it; Claude settles it.
  const sweep = sweepItems(current, runs, input.budgets, input.history, now, one => stepKey(one, repeatedIds), input.unplanned, input.background)
  const stepsById = new Map(
    current.phases.flatMap(phase => phase.steps.flatMap(step => (step.id === null ? [] : [[step.id, { phase, step }] as const]))),
  )
  /** The phase an agent works in, through its step; `short` is `Phase 8` where the title has a number. */
  const phaseOf = (run: AgentRun, isShort = false): string | null => {
    const title = run.stepId === null ? undefined : stepsById.get(run.stepId)?.phase.title
    if (title === undefined) return null
    const numbered = /^(phase\s+\d+)/i.exec(title)?.[1]
    return isShort ? (numbered ?? shorten(title, 16)) : title
  }
  // Drift is only worth showing once commits name steps at all.
  const isLinking = (git?.commits ?? []).some(commit => commit.stepIds.length > 0)
  const branchFor = branchStep(git?.branch ?? null)

  /** One commit: short hash, subject, the steps it names, age and size. */
  const commitLine = (commit: Commit, withSteps = true) => (
    <Text>
      <Text color="suggestion">{commit.short}</Text> {commit.subject.replace(/\s*\[[^\]]*\]\s*/g, ' ').trim()}
      {withSteps && commit.stepIds.length > 0 ? <Text color="claude"> [{commit.stepIds.join(', ')}]</Text> : ''}
      <Text dimColor> · {age(now - commit.at)}</Text>
      {commit.added + commit.removed > 0 ? (
        <Text>
          {' '}
          <Text color="diffAdded">+{commit.added}</Text> <Text color="diffRemoved">−{commit.removed}</Text>
        </Text>
      ) : (
        ''
      )}
    </Text>
  )

  // ── The Git view: branch, changes, worktrees, commits (each opens its patch), drift between plan and git ──
  const gitView = () => {
    if (git === null) return <Text dimColor>Looking at git…</Text>
    if (!git.isRepo) {
      return (
        <Box flexDirection="column">
          <Text>Not a git repository.</Text>
          <Text dimColor>The plan's folder is outside git (or git is not installed). `git init` there, and the commits that name a step show on its card.</Text>
        </Box>
      )
    }
    const opened = input.openDiff
    const changed = git.changed.slice(0, 12)
    const doneWithout = steps.filter(one => one.status === 'done' && one.id !== null && commitsFor(git, one.id).length === 0)
    const recent = git.commits.slice(0, 20)
    const loose = recent.filter(commit => commit.stepIds.length === 0)
    const unknown = [...new Set(recent.flatMap(commit => commit.stepIds))].filter(id => !stepsById.has(id))

    return (
      <Box flexDirection="column">
        <Text>
          <Text bold>⎇ {git.branch ?? 'detached HEAD'}</Text>
          {git.upstream !== null ? <Text dimColor> → {git.upstream}</Text> : <Text dimColor> · no upstream</Text>}
          {git.ahead > 0 ? ` ↑${git.ahead} to push` : ''}
          {git.behind > 0 ? <Text color="warning"> ↓{git.behind} to pull</Text> : ''}
        </Text>
        {branchFor !== null && (
          <Text dimColor>
            this branch is for step {branchFor}
            {stepsById.get(branchFor) ? `: ${stepsById.get(branchFor)?.step.text}` : ''}
          </Text>
        )}

        <Text bold>{git.changed.length === 0 ? 'Working tree clean' : `Changed (${git.changed.length})`}</Text>
        {changed.map(one => (
          // The code stays whole; a long path loses its start, where the folders are.
          <Box flexDirection="row" flexWrap="nowrap" columnGap={1}>
            <Box flexShrink={0}>
              <Text color={one.code === '?' ? 'subtle' : one.code === 'D' ? 'diffRemoved' : one.code === 'U' ? 'error' : 'warning'}>{one.code}</Text>
            </Box>
            <Text wrap="truncate-start">{one.path}</Text>
          </Box>
        ))}
        {git.changed.length > changed.length && <Text dimColor>+{git.changed.length - changed.length} more</Text>}

        {git.worktrees.length > 1 && <Text bold>Worktrees ({git.worktrees.length})</Text>}
        {git.worktrees.length > 1 &&
          git.worktrees.map(tree => (
            <Box flexDirection="column">
              <Text dimColor>
                ⎇ {tree.branch ?? 'detached'} {branchStep(tree.branch) !== null ? `[${branchStep(tree.branch)}]` : ''}
              </Text>
              <Box paddingLeft={2}>
                <Text wrap="truncate-start" dimColor>
                  {tree.path}
                </Text>
              </Box>
            </Box>
          ))}

        <Text bold>Commits</Text>
        {git.commits.length === 0 && <Text dimColor>No commits yet.</Text>}
        {git.commits.slice(0, 15).map(commit => {
          const isOpen = opened?.hash === commit.hash

          return (
            <Box key={`commit-row:${commit.short}`} flexDirection="column">
              <Button key={`commit:${commit.short}`} plain onPress={() => act.toggleDiff(commit.hash)}>
                <Text dimColor>{isOpen ? '▾ ' : '› '}</Text>
                <Text color="suggestion">{commit.short}</Text> {commit.subject.replace(/\s*\[[^\]]*\]\s*/g, ' ').trim()}
                {commit.stepIds.length > 0 ? <Text color="claude"> [{commit.stepIds.join(', ')}]</Text> : ''}
                <Text dimColor> {age(now - commit.at)}</Text>
              </Button>
              {isOpen && (
                <Box key={`diff:${commit.short}`} flexDirection="column" marginLeft={2}>
                  <Text dimColor>
                    {commit.author} · {commit.files} file{commit.files === 1 ? '' : 's'} ·{' '}
                    <Text color="diffAdded">+{commit.added}</Text> <Text color="diffRemoved">−{commit.removed}</Text>
                  </Text>
                  {opened.text === '' ? (
                    <Text dimColor>No patch to show (a merge, or git could not read it).</Text>
                  ) : (
                    <Code source={opened.text} format="diff" wrap="truncate-end" />
                  )}
                  {opened.isCut && <Text dimColor>Cut to its first hunks; `git show {commit.short}` has the rest.</Text>}
                  <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
                    <Button key={`hash:${commit.short}`} plain dimColor onPress={press => act.copy(commit.hash, press)}>
                      copy hash
                    </Button>
                    {commit.stepIds.flatMap(id => {
                      const found = stepsById.get(id)
                      return found
                        ? [
                            <Button key={`jump:${commit.short}:${id}`} plain dimColor onPress={() => act.jumpToStep(found.phase.title, id)}>
                              {`→ step ${id}`}
                            </Button>,
                          ]
                        : []
                    })}
                  </Box>
                </Box>
              )}
            </Box>
          )
        })}

        <Text bold>Plan and git</Text>
        {!isLinking ? (
          <Text dimColor>No commit names a step yet. Put the step id in brackets in the subject: "fix the poll [2.2]".</Text>
        ) : (
          <Box flexDirection="column">
            {doneWithout.length > 0 ? (
              <Text color="warning">
                ⚑ {doneWithout.length} done step{doneWithout.length === 1 ? '' : 's'} with no commit: {doneWithout.map(one => one.id).join(', ')}
              </Text>
            ) : (
              <Text color="success">✓ every done step has a commit</Text>
            )}
            {loose.length > 0 && (
              <Text color="warning">
                ⚑ {loose.length} of the last {recent.length} commits name no step
              </Text>
            )}
            {unknown.length > 0 && <Text color="warning">⚑ commits name steps the plan doesn't have: {unknown.join(', ')}</Text>}
          </Box>
        )}
      </Box>
    )
  }

  const taskOf = (run: AgentRun) => run.description.replace(/\s*\[[^\]]*\]\s*/, ' ').trim()
  const agentColor = (run: AgentRun) => (run.status === 'failed' ? 'error' : LIVE.has(run.status) ? 'claude' : undefined)

  /** One line per agent: what it does, how long, how much, and anything wrong. */
  const agentLine = (run: AgentRun, withStep = false) => {
    const isLive = LIVE.has(run.status)
    const share = contextShare(run)
    const flags = flagsOf(run, now, input.budgets.agent, input.budgets.unit)
    const parts = [
      taskOf(run),
      ...(isNarrow ? [] : [run.type, run.model.replace(/^claude-/, '')]),
      age((run.endedAt ?? now) - run.startedAt),
      `${run.tools} tool${run.tools === 1 ? '' : 's'}`,
      ...(share !== null && !isNarrow ? [`${Math.round(share * 100)}% ctx`] : []),
      ...(run.costUsd !== null ? [money(run.costUsd)] : []),
      ...(run.lastTool && isLive ? [run.lastTool] : []),
    ]

    return (
      <Text size={sizes.detail} dimColor={!isLive && flags.length === 0}>
        <Text color={agentColor(run)}>{AGENT_GLYPH[run.status]}</Text> {withStep && run.stepId !== null ? `[${run.stepId}${phaseOf(run, true) !== null ? ` · ${phaseOf(run, true)}` : ''}] ` : ''}
        {parts.join(' · ')}
        {flags.length > 0 ? <Text color={FLAG_COLOR[flags[0]?.kind ?? 'failed']}> ⚑ {flags.map(flag => flag.text).join(', ')}</Text> : ''}
      </Text>
    )
  }

  /** The agents view's block for one agent, with its children under it. */
  const agentBlock = (run: AgentRun, depth: number): RenderElement => {
    const isLive = LIVE.has(run.status)
    const share = contextShare(run)
    const flags = flagsOf(run, now, input.budgets.agent, input.budgets.unit)
    const children = byAttention(
      runs.filter(one => one.parentId === run.id),
      now, input.budgets.agent, input.budgets.unit,
    )
    const spark = sparkline(run.samples)
    const contextText =
      share === null
        ? `${tokens(run.tokens)} tokens`
        : `ctx ${bar(run.tokens, run.contextWindow ?? 1, 10)} ${Math.round(share * 100)}% ${tokens(run.tokens)}/${tokens(run.contextWindow ?? 0)}`
    const files = run.files.map(shortPath)

    return (
      <Box key={`agent:${run.id}`} flexDirection="column" marginLeft={depth * 2} marginBottom={depth === 0 ? 1 : 0}>
        <Text size={sizes.step} weight={isLive ? 'semibold' : 'regular'}>
          <Text color={agentColor(run)}>{AGENT_GLYPH[run.status]}</Text> {taskOf(run)}
          {run.stepId !== null ? <Text color="suggestion"> [{run.stepId}]</Text> : ''}
          {phaseOf(run) !== null ? <Text color="claude"> · {phaseOf(run)}</Text> : ''}
          <Text dimColor> · {age((run.endedAt ?? now) - run.startedAt)}</Text>
        </Text>
        <Box flexDirection="column" paddingLeft={2}>
          <Text size={sizes.detail} dimColor>
            {[run.type, run.model.replace(/^claude-/, ''), ...(run.effort ? [`effort ${run.effort}`] : []), `${run.tools} tools`, ...(isLive && run.lastTool ? [`now ${run.lastTool}`] : [])].join(' · ')}
          </Text>
          <Text size={sizes.detail}>
            <Text color={share !== null && share >= 0.8 ? 'warning' : 'subtle'}>{contextText}</Text>
            {spark !== '' ? <Text color="claude"> {spark}</Text> : ''}
            {run.costUsd !== null ? <Text> {money(run.costUsd)}</Text> : ''}
          </Text>
          {flags.map(flag => (
            <Text color={FLAG_COLOR[flag.kind]}>⚑ {flag.text}</Text>
          ))}
          {run.label !== null && isLive && (
            <Text size={sizes.detail} dimColor italic maxLines={2}>
              {run.label}
            </Text>
          )}
          {run.report !== null && (
            <Text size={sizes.detail} dimColor maxLines={3}>
              ↳ {run.report}
            </Text>
          )}
          {files.length > 0 && (
            <Text size={sizes.detail} dimColor>
              edited {files.slice(-3).join(', ')}
              {files.length > 3 ? ` +${files.length - 3}` : ''}
            </Text>
          )}
          <Box flexDirection="row" columnGap={2}>
            <Button key={`transcript:${run.id}`} plain dimColor onPress={() => act.viewAgent(run.id)}>
              transcript
            </Button>
            {run.report !== null && (
              <Button key={`report:${run.id}`} plain dimColor onPress={press => act.copy(run.report ?? '', press)}>
                copy report
              </Button>
            )}
          </Box>
        </Box>
        {children.map(child => agentBlock(child, depth + 1))}
      </Box>
    )
  }

  // ── Header card ──
  const steps = allSteps(current)
  const total = progress(steps)
  const percent = total.total === 0 ? 0 : Math.round((total.done / total.total) * 100)
  const doing = steps.filter(one => one.status === 'doing')
  const live = runs.filter(run => LIVE.has(run.status))
  // Phase 24: the project's unit, and the session's tokens over every loop.
  const unit = input.budgets.unit
  const sessionTokens = totalOf(input.sessionUse)
  const sessionCache = cacheShare(input.sessionUse)
  // Workflow agents are not in the agent list: counted from their runs.
  const flows = workflowCounts(input.workflows)
  const flagged = runs.filter(run => flagsOf(run, now, input.budgets.agent, input.budgets.unit).length > 0)
  const spent = runs.reduce((sum, run) => sum + (measure(run, input.budgets.unit) ?? 0), 0)
  const label = (step: Step) => `${step.id ?? ''}${step.id !== null ? ' ' : ''}${step.text}`
  const nowText =
    doing.length === 1 && doing[0] ? label(doing[0]) : doing.map(one => one.id ?? shorten(one.text, 12)).join(' · ')
  const needsText = [...needs]
    .map(one => {
      const word =
        one.status === 'review' || one.status === 'blocked'
          ? STATUS_WORD[one.status]
          : one.isGate && !isFinished(one) && current.phases.some(phase => phase.steps.includes(one) && isGateReady(phase, one))
            ? 'gate'
            : 'question'
      return `${one.id ?? shorten(one.text, 12)} ${word}`
    })
    .join(' · ')

  // SEE PLAN beside the title opens the plan file in the editor (the module runs VS Code's `code`; a `file:` link
  // opened nothing in VS Code's webview). Its key carries the file, so the address follows the plan shown.
  // Not on mobile: the file is on the computer.
  const planLink =
    input.surface === 'mobile' ? null : (
      <Button key={`plan-link:${file}`} plain dimColor onPress={press => act.openPlan(press)}>
        SEE PLAN
      </Button>
    )

  /**
   * A light rule between the header's parts. Caption size (16.16): VS Code and the desktop app draw it smaller, so the
   * line is thinner and takes less height; the terminal has one size and draws it as before.
   */
  const divider = (name: string) => (
    <Box key={`rule:${name}`} flexShrink={0}>
      <Text color="subtle" size="caption" wrap="clip">
        {'─'.repeat(Math.max(4, inner - 2))}
      </Text>
    </Box>
  )

  const isAllOpen = current.phases.length > 0 && current.phases.every(isPhaseOpen)

  /** The header's status lines that have something to say, in order, each named for its rule's key. */
  const statusLines: [string, JSX.Element][] = []
  if (nowText !== '') {
    statusLines.push([
      'working',
      <Text key="working">
        <Text color="claude" weight="bold">
          WORKING{' '}
        </Text>
        <Text color={TINT.workingText}>{nowText}</Text>
      </Text>,
    ])
  }
  if (needsText !== '' || sweep.length > 0) {
    statusLines.push([
      'needs',
      // ❗ NEEDS YOU, the hound sweep (phase 21), then the list: the user's order (2026-12-01).
      <Box key="needs" flexDirection="row" flexWrap="wrap" columnGap={1} alignItems="center">
        <Box flexShrink={0}>
          <Text color={TINT.needsMark} weight="bold">
            ❗ NEEDS YOU
          </Text>
        </Box>
        {sweep.length > 0 && (
          <Box flexShrink={0}>
            <Button key="sweep" plain hotkey="s" onPress={() => act.setView(shown === 'sweep' ? 'plan' : 'sweep')}>
              <Text color={TINT.needsMark} weight="bold">{`Sweep ${sweep.length}`}</Text>
            </Button>
          </Box>
        )}
        {needsText !== '' && (
          <Box flexShrink={1} minWidth={0}>
            <Text color={TINT.needsText}>{needsText}</Text>
          </Box>
        )}
      </Box>,
    ])
  }
  if (next) {
    statusLines.push([
      'next',
      <Text key="next" dimColor>
        <Text weight="bold">UP NEXT </Text>
        {label(next)}
      </Text>,
    ])
  }

  const header = (
    <Box key="header" flexDirection="column" borderStyle="round" borderColor="claude" paddingX={1} flexShrink={0}>
      <Box flexDirection="row" flexWrap="wrap" columnGap={2} alignItems="center">
        <Box flexDirection="row" columnGap={1} alignItems="center">
          <Text size={sizes.title} weight="bold">
            {input.project}
          </Text>
          {planLink}
        </Box>
        {/* In line with the name and SEE PLAN: 11 cells at most (it was 16), so the three fit one row. */}
        <Text tabular>
          <Text color="success">{bar(total.done, total.total, Math.min(11, inner - 14))}</Text> {total.done}/{total.total} · {percent}%
        </Text>
      </Box>
      {git?.isRepo && (
        <Text dimColor>
          ⎇ {git.branch ?? 'detached'}
          {branchFor !== null ? <Text color="claude"> [{branchFor}]</Text> : ''}
          {git.ahead > 0 ? ` ↑${git.ahead}` : ''}
          {git.behind > 0 ? <Text color="warning"> ↓{git.behind}</Text> : ''}
          {git.changed.length > 0 ? ` · ${git.changed.length} changed` : ' · clean'}
          {git.commits[0] ? ` · last ${age(now - git.commits[0].at)} ago` : ''}
        </Text>
      )}
      {/* WORKING, NEEDS YOU and UP NEXT, each with a rule above it (16.16: the user wants them divided too). */}
      {statusLines.flatMap(([name, line]) => [divider(name), line])}
      {divider('agents')}
      {/* Always drawn, 0 included: a line that came and went moved everything under it. */}
      <Text>
        {/* Purple, as the agents box is: the color that means agents across the pane, 0 running included. */}
        <Text color={TINT.agentsBox}>
          ● {live.length + flows.agents} agent{live.length + flows.agents === 1 ? '' : 's'} running
        </Text>
        {/* Workflows beside the agents, 0 included as the agents are (the user, 2026-12-01). */}
        <Text color={TINT.agentsBox}>
          {' · '}
          {flows.runs} workflow{flows.runs === 1 ? '' : 's'} running
        </Text>
        {spent > 0 ? <Text dimColor> · {amountText(spent, input.budgets.unit)} so far</Text> : ''}
        {flagged.length > 0 ? <Text color="warning"> · ⚑ {flagged.length} to look at</Text> : ''}
      </Text>
      {(input.sessionUsd > 0 || sessionTokens > 0) && (
        // The session: its cost and its tokens side by side (phase 24); the project's unit carries the budget and its
        // bar, and the switch beside them changes it.
        <Box key="session" flexDirection="row" flexWrap="wrap" columnGap={1} alignItems="center">
          <Box flexShrink={1} minWidth={0}>
            <Text>
              <Text color={unit === 'usd' ? LEVEL_COLOR[budgetLevel(input.sessionUsd, input.budgets.session)] : undefined} dimColor={unit !== 'usd'}>
                {unit === 'usd' && input.budgets.session !== null
                  ? `$ ${bar(input.sessionUsd, input.budgets.session, 4)} ${money(input.sessionUsd)} of ${limitText(input.budgets.session, 'usd')}`
                  : `$ ${money(input.sessionUsd) || '$0.00'}`}
              </Text>
              {/* Tokens once a turn has reported some, or always when they are the unit. */}
              {sessionTokens > 0 || unit === 'tokens' ? (
                <Text>
                  <Text dimColor> · </Text>
                  <Text color={unit === 'tokens' ? LEVEL_COLOR[budgetLevel(sessionTokens, input.budgets.session)] : undefined} dimColor={unit !== 'tokens'}>
                    {unit === 'tokens' && input.budgets.session !== null
                      ? `${bar(sessionTokens, input.budgets.session, 4)} ${tokenText(sessionTokens)} of ${limitText(input.budgets.session, 'tokens')}`
                      : `${tokenText(sessionTokens)} tok`}
                  </Text>
                </Text>
              ) : (
                ''
              )}
              {sessionCache !== null ? <Text dimColor> ({Math.round(sessionCache * 100)}% cached)</Text> : ''}
              <Text dimColor> session</Text>
              {open && input.budgets.phase !== null ? (
                <Text color={LEVEL_COLOR[budgetLevel(phaseSpend(current, runs, unit).get(open.title) ?? 0, input.budgets.phase)]}>
                  {' '}
                  · {amountText(phaseSpend(current, runs, unit).get(open.title) ?? 0, unit)} of {limitText(input.budgets.phase, unit)} this phase
                </Text>
              ) : (
                ''
              )}
              <Text dimColor> (estimates)</Text>
            </Text>
          </Box>
          <Box flexShrink={0}>
            <Button key="unit" plain dimColor hotkey="u" onPress={() => act.toggleUnit()}>
              {unit === 'usd' ? 'budget in $ ⇄' : 'budget in tokens ⇄'}
            </Button>
          </Box>
        </Box>
      )}
      {/* A rule above the tabs (the user, 2026-12-02). */}
      {divider('tabs')}
      {/* Wrapped onto a second row, the buttons keep ~2px apart (a tenth of a row); the terminal can't draw less than a row. */}
      <Box flexDirection="row" flexWrap="wrap" columnGap={2} rowGap={input.surface === 'terminal' ? 0 : 0.1} {...(input.surface === 'terminal' ? { marginTop: 1 } : { marginTop: 0.5, marginBottom: 0.5 })}>
        <Button key="view:plan" plain hotkey="1" dimColor={shown !== 'plan'} onPress={() => act.setView('plan')}>
          <Text size={TAB_SIZE} weight="bold">
            Plan
          </Text>
        </Button>
        <Button key="view:agents" plain hotkey="2" dimColor={shown !== 'agents'} onPress={() => act.setView('agents')}>
          <Text size={TAB_SIZE} weight="bold">
            {`Agents${runs.length > 0 ? ` ${runs.length}` : ''}`}
          </Text>
        </Button>
        {/* Plan, Agents, Workflows, Background, Git: the user's order (2026-12-01, Background before Git 2026-12-02), the hotkeys numbered along it. */}
        <Button key="view:workflows" plain hotkey="3" dimColor={shown !== 'workflows'} onPress={() => act.setView('workflows')}>
          <Text size={TAB_SIZE} weight="bold">
            {`Workflows${flows.agents > 0 ? ` ${flows.agents}` : input.workflows.length > 0 ? ` ${input.workflows.length}` : ''}`}
          </Text>
        </Button>
        {/* Phase 26: named Background, not Tasks (a task here already means a step). Its count is what runs now, else what it holds. */}
        <Button key="view:background" plain hotkey="4" dimColor={shown !== 'background'} onPress={() => act.setView('background')}>
          <Text size={TAB_SIZE} weight="bold">
            {`Background${runningCount(input.background) > 0 ? ` ${runningCount(input.background)}` : input.background.length > 0 ? ` ${input.background.length}` : ''}`}
          </Text>
        </Button>
        <Button key="view:git" plain hotkey="5" dimColor={shown !== 'git'} onPress={() => act.setView('git')}>
          <Text size={TAB_SIZE} weight="bold">
            {`Git${git?.isRepo && git.changed.length > 0 ? ` ${git.changed.length}` : ''}`}
          </Text>
        </Button>
      </Box>
    </Box>
  )

  /**
   * The pane: header, body, footer. Pinned, the tree is exactly the body's rows: the header and footer stay, and
   * the body between them shows from `offset` down (the module scrolls it). Else one tall tree the engine scrolls.
   */
  const frame = (body: RenderElement, pinnedFooter: RenderElement | null, plainFooter: RenderElement | null = null) => {
    const whole = (
      <Box flexDirection="column">
        {header}
        {body}
        {plainFooter}
      </Box>
    )
    if (input.pinned === null) return whole
    const { rows } = input.pinned
    const fixed = estimateRows(header, columns) + (pinnedFooter === null ? 0 : estimateRows(pinnedFooter, columns))
    // The rows left for the plan between header and footer; too few, and the whole pane scrolls instead.
    const room = rows - fixed
    if (room < MIN_PINNED_ROOM) {
      act.measured(null)
      return whole
    }
    // A little slack past the estimate (word wrap, larger text in a webview), never a whole blank window.
    const maxOffset = Math.max(0, Math.ceil(estimateRows(body, columns) * 1.1) + 2 - room)
    // The rows of plan that show once scrolled: the room less the "rows above" line.
    act.measured({ maxOffset, window: room - 1 })
    const offset = Math.min(input.pinned.offset, maxOffset)

    return (
      <Box flexDirection="column" height={rows}>
        {header}
        <Box key="scroller" flexDirection="column" flexGrow={1} flexShrink={1}>
          {offset > 0 && (
            <Box key="above" flexShrink={0}>
              <Text dimColor size="caption">
                ↑ {offset} row{offset === 1 ? '' : 's'} above
              </Text>
            </Box>
          )}
          <Box key="window" flexDirection="column" flexGrow={1} flexShrink={1} overflow="hidden">
            <Box key="scrolled" flexDirection="column" flexShrink={0} marginTop={-offset}>
              {body}
            </Box>
          </Box>
        </Box>
        {pinnedFooter}
      </Box>
    )
  }

  /** The agents box: under the plan, or pinned to the pane's bottom. */
  // Always drawn, 0 included, so nothing under it moves; its title folds it to one line.
  const agentsBox = (list: readonly AgentRun[], more = 0, isPinned = false) => (
    <Box key="agents" flexDirection="column" paddingX={1} marginTop={1} flexShrink={0} {...(isPinned ? { borderStyle: 'round', borderColor: TINT.agentsBox } : {})}>
      <Button key="agents:toggle" plain onPress={() => act.toggleAgents()}>
        <Text>
          <Text dimColor>{input.agentsOpen ? '▾ ' : '› '}</Text>
          <Text weight="bold">Agents</Text>
          <Text color={live.length > 0 ? 'claude' : undefined} dimColor={live.length === 0}>
            {' '}
            · {live.length} running
          </Text>
          {spent > 0 ? <Text dimColor> · {money(spent)}</Text> : ''}
          {flagged.length > 0 ? <Text color="warning"> · ⚑ {flagged.length}</Text> : ''}
          {input.agentsOpen && more > 0 ? <Text dimColor> · {more} more in the Agents view</Text> : ''}
        </Text>
      </Button>
      {input.agentsOpen && list.map(run => agentLine(run, true))}
    </Box>
  )
  /** Pinned, the footer always shows the agents: live ones first, then the newest, four at most. */
  const PINNED_AGENTS = 4
  const pinnedAgents = () => {
    const shownRuns = [...byAttention(runs, now, input.budgets.agent, input.budgets.unit)].slice(0, PINNED_AGENTS)
    return agentsBox(shownRuns, runs.length - shownRuns.length, true)
  }

  // ── A workflow run: its name and state, then one line per agent (running runs always open) ──
  function workflowBlock(run: WorkflowRun) {
    const isLive = run.status === 'running'
    const isOpen = isLive || input.openRuns.includes(run.runId)
    const done = run.agents.filter(one => one.status !== 'running').length
    const running = run.agents.filter(one => one.status === 'running').length
    const failed = run.agents.filter(one => one.status === 'failed').length
    const used = run.agents.reduce((sum, one) => sum + one.tokens, 0)
    // Priced at the person's prices (the engine prices no workflow agent); shown where any agent had a price.
    const priced = run.agents.some(one => typeof one.costUsd === 'number')
    const runUsd = run.agents.reduce((sum, one) => sum + (one.costUsd ?? 0), 0)
    const took = duration((run.endedAt ?? now) - run.startedAt)
    const facts = [
      `${done}/${run.agents.length} agents done`,
      running > 0 ? `${running} running` : '',
      failed > 0 ? `${failed} failed` : '',
      used > 0 ? `${tokens(used)} tokens` : '',
      priced ? money(runUsd) || '$0.00' : '',
      took,
    ].filter(Boolean)
    return (
      <Box key={`run:${run.runId}`} flexDirection="column" borderStyle="round" borderColor={RUN_COLOR[run.status]} paddingX={1} marginTop={0.5}>
        <Box flexDirection="row" flexWrap="nowrap" columnGap={1}>
          <Box flexShrink={0}>
            <Button key={`run-toggle:${run.runId}`} plain dimColor={!isLive} onPress={() => (isLive ? Promise.resolve() : act.toggleRun(run.runId))}>
              <Text>
                <Text dimColor>{isOpen ? '▾' : '›'}</Text> <Text color={RUN_COLOR[run.status]}>{RUN_GLYPH[run.status]}</Text>
              </Text>
            </Button>
          </Box>
          <Box flexShrink={1} minWidth={0}>
            <Text>
              <Text weight="bold">{run.name ?? 'workflow'}</Text>
              <Text color={RUN_COLOR[run.status]}> {run.status}</Text>
              <Text dimColor> · {facts.join(' · ')}</Text>
            </Text>
          </Box>
        </Box>
        {isOpen && run.description !== null && <Text dimColor>{run.description}</Text>}
        {isOpen && run.phases.length > 0 && <Text dimColor>phases: {run.phases.join(' → ')}</Text>}
        {isOpen &&
          run.agents.map(agent => (
            <Box key={`wf-agent:${agent.id}`} flexDirection="column" marginLeft={1}>
              <Text>
                <Text color={WF_AGENT_COLOR[agent.status]}>{WF_AGENT_GLYPH[agent.status]}</Text>
                <Text dimColor> #{agent.index}</Text> {agent.description}
                {agent.stepId !== null && !agent.description.includes(`[${agent.stepId}]`) ? <Text color="claude"> [{agent.stepId}]</Text> : ''}
              </Text>
              <Text dimColor>
                {'   '}
                {[
                  agent.model.replace(/^claude-/, ''),
                  agent.status === 'running'
                    ? `${agent.lastTool !== null ? `▸ ${agent.lastTool}` : 'starting'} · ${agent.tools} tool${agent.tools === 1 ? '' : 's'} · ${duration(now - agent.startedAt)}`
                    : `${agent.tools} tool${agent.tools === 1 ? '' : 's'} · ${duration((agent.endedAt ?? now) - agent.startedAt)}`,
                  agent.tokens > 0 ? `${tokens(agent.tokens)} tokens` : '',
                  agent.files.length > 0 ? `${agent.files.length} file${agent.files.length === 1 ? '' : 's'} edited` : '',
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </Text>
              {agent.status === 'failed' && agent.answer !== null && (
                <Text color="error" maxLines={2}>
                  {'   '}
                  {agent.answer}
                </Text>
              )}
            </Box>
          ))}
      </Box>
    )
  }

  if (shown === 'agents') {
    return frame(
      <Box key="agents-view" flexDirection="column" paddingX={1} marginTop={1}>
        {/* Workflow agents stay grouped under their run in the Workflows tab; here, one line per run points there,
            so the header's count and this list agree (the user, 2026-12-01). */}
        {input.workflows.length > 0 && (
          <Box key="in-workflows" flexDirection="column" marginBottom={1}>
            <Text dimColor weight="bold" size={sizes.detail}>
              IN WORKFLOWS
            </Text>
            {[...input.workflows].reverse().map(run => {
              const running = run.agents.filter(one => one.status === 'running').length
              const state =
                run.status === 'running'
                  ? `${running} of ${run.agents.length} agent${run.agents.length === 1 ? '' : 's'} running`
                  : `${run.status} · ${run.agents.length} agent${run.agents.length === 1 ? '' : 's'}`
              return (
                <Box key={`in-run:${run.runId}`} flexDirection="row" flexWrap="nowrap" columnGap={1}>
                  <Box flexShrink={0}>
                    <Button key={`in-run-open:${run.runId}`} plain onPress={() => act.setView('workflows')}>
                      <Text color={RUN_COLOR[run.status]}>{RUN_GLYPH[run.status]}</Text>
                    </Button>
                  </Box>
                  <Box flexShrink={1} minWidth={0}>
                    <Text>
                      <Text weight="bold">{run.name ?? 'workflow'}</Text>
                      <Text dimColor> · {state} → Workflows (3)</Text>
                    </Text>
                  </Box>
                </Box>
              )
            })}
          </Box>
        )}
        {runs.length === 0 ? (
          <Text dimColor>{input.workflows.length > 0 ? 'No agents outside workflows this session.' : 'No agents this session yet.'}</Text>
        ) : (
          // Roots first (an agent whose parent Task-Hound never saw is a root), what needs a look on top.
          byAttention(
            runs.filter(run => run.parentId === null || !runs.some(one => one.id === run.parentId)),
            now, input.budgets.agent, input.budgets.unit,
          ).map(run => agentBlock(run, 0))
        )}
      </Box>,
      null,
    )
  }

  if (shown === 'sweep') {
    return frame(
      <Box key="sweep-view" flexDirection="column" paddingX={1} marginTop={1}>
        {/* A title, as PHASES and IN WORKFLOWS have, so the view says what it is (the user, 2026-12-01). */}
        <Text key="sweep-title" dimColor weight="bold" size={sizes.detail}>
          SWEEP
        </Text>
        {sweep.length === 0 ? (
          <Text dimColor>Nothing needs you right now.</Text>
        ) : (
          <Box flexDirection="column">
            {/* The actions first, above what they settle: Settle in the working orange, back to plan dim. VS Code draws
                any Button label in its link blue whatever the color; the terminal shows the orange. */}
            <Box flexDirection="row" flexWrap="wrap" columnGap={2} marginTop={0.5}>
              <Button key="settle" plain onPress={() => act.settle()}>
                <Text color={TINT.phaseWorking} weight="bold">
                  Settle with Claude
                </Text>
              </Button>
              <Button key="sweep-back" plain dimColor onPress={() => act.setView('plan')}>
                back to plan
              </Button>
            </Box>
            <Box marginTop={0.5}>
              <Text dimColor>
                {sweep.length} thing{sweep.length === 1 ? '' : 's'} need{sweep.length === 1 ? 's' : ''} you, cheapest to settle first. Click for info, Settle with Claude to resolve.
              </Text>
            </Box>
            {sweep.map((item, at) => (
              <Box key={`sweep:${at}`} flexDirection="column" marginTop={0.5}>
                {/* VS Code draws a Button's label on one line: the Button holds the short part, the title wraps beside it. */}
                <Box flexDirection="row" flexWrap="nowrap" columnGap={1}>
                  <Box flexShrink={0}>
                    <Button
                      key={`sweep-item:${item.key ?? item.agentId ?? at}`}
                      plain
                      onPress={() =>
                        item.agentId !== null
                          ? act.viewAgent(item.agentId)
                          : item.phase !== null && item.key !== null
                            ? act.jumpToStep(item.phase, item.key)
                            : Promise.resolve()
                      }
                    >
                      <Text size={sizes.step}>
                        • <Text color={SWEEP_COLOR[item.kind]}>{SWEEP_LABEL[item.kind]}</Text>
                        {item.id !== null ? <Text weight="bold"> {item.id}</Text> : ''}
                      </Text>
                    </Button>
                  </Box>
                  <Box flexShrink={1} minWidth={0}>
                    <Text size={sizes.step}>{item.title}</Text>
                  </Box>
                </Box>
                {/* The reason wraps too, under the title. */}
                <Box paddingLeft={2} flexShrink={1}>
                  <Text size={sizes.detail} dimColor>
                    {item.reason}
                  </Text>
                </Box>
              </Box>
            ))}
          </Box>
        )}
      </Box>,
      pinnedAgents(),
    )
  }

  if (shown === 'workflows') {
    return frame(
      <Box key="workflows-view" flexDirection="column" paddingX={1} marginTop={1}>
        {input.workflows.length === 0 ? (
          <Text dimColor>No workflows this session yet. A run shows here from its launch: its agents, what each is doing, and how it ended.</Text>
        ) : (
          [...input.workflows].reverse().map(run => workflowBlock(run))
        )}
      </Box>,
      pinnedAgents(),
    )
  }

  if (shown === 'background') {
    const listed = ordered(input.background)
    const groups: [string, BackgroundTask[]][] = [
      ['RUNNING', listed.filter(task => task.status === 'running')],
      ['FAILED', listed.filter(task => task.status === 'failed')],
      ['FINISHED', listed.filter(task => task.status !== 'running' && task.status !== 'failed')],
    ]
    const who = (task: BackgroundTask) => {
      const agent = task.agentId === null ? undefined : runs.find(run => run.id === task.agentId)
      return task.agentId === null ? 'main' : `agent ${shorten(agent?.description ?? task.agentId, 28)}`
    }
    const taskRow = (task: BackgroundTask) => (
      <Box key={`bg-task:${task.id}`} flexDirection="column" marginTop={0.5}>
        <Box flexDirection="row" flexWrap="nowrap" columnGap={1}>
          <Box flexShrink={0}>
            <Text color={BG_COLOR[task.status]}>{BG_GLYPH[task.status]}</Text>
          </Box>
          <Box flexShrink={1} minWidth={0}>
            <Text>
              <Text weight="bold">{task.description}</Text>
              <Text color={BG_COLOR[task.status]}> {endText(task)}</Text>
              <Text dimColor> · {duration((task.endedAt ?? now) - task.startedAt)}</Text>
            </Text>
          </Box>
        </Box>
        {task.command !== null && (
          <Box paddingLeft={2} flexShrink={1} minWidth={0}>
            <Text size={sizes.detail} dimColor wrap="truncate">
              {shorten(`${task.kind === 'monitor' ? '◉' : '$'} ${task.command.replace(/\s+/g, ' ')}`, Math.max(12, inner - 2))}
            </Text>
          </Box>
        )}
        <Box paddingLeft={2} flexShrink={1} minWidth={0}>
          <Text size={sizes.detail} dimColor wrap="truncate">
            {[who(task), task.stepIds.length > 0 ? task.stepIds.map(id => `[${id}]`).join(' ') : '', task.kind === 'monitor' ? 'monitor' : ''].filter(Boolean).join(' · ')}
          </Text>
        </Box>
        {task.lastLine !== undefined && (
          <Box paddingLeft={2} flexShrink={1} minWidth={0}>
            <Text size={sizes.detail} dimColor wrap="truncate">
              {shorten(`▸ ${task.lastLine}`, Math.max(12, inner - 2))}
            </Text>
          </Box>
        )}
      </Box>
    )
    return frame(
      <Box key="background-view" flexDirection="column" paddingX={1} marginTop={1}>
        {input.background.length === 0 && input.crons.length === 0 ? (
          <Text dimColor>No background tasks this session yet. A command run in the background (or moved there with Ctrl+B) or a Monitor shows here from its start, and how it ended; scheduled wakeups and loops are listed too.</Text>
        ) : (
          <Box flexDirection="column">
            {groups
              .filter(([, tasks]) => tasks.length > 0)
              .map(([title, tasks]) => (
                <Box key={`bg-group:${title}`} flexDirection="column" marginBottom={0.5}>
                  <Text dimColor weight="bold" size={sizes.detail}>
                    {title}
                  </Text>
                  {tasks.map(taskRow)}
                </Box>
              ))}
            {input.crons.length > 0 && (
              <Box key="bg-scheduled" flexDirection="column" marginTop={0.5}>
                <Text dimColor weight="bold" size={sizes.detail}>
                  SCHEDULED
                </Text>
                {input.crons.map(cron => (
                  <Box key={`bg-cron:${cron.id}`} flexDirection="column" marginTop={0.5}>
                    <Text>
                      <Text color="claude">⏱ </Text>
                      <Text weight="bold">{cron.schedule}</Text>
                      <Text dimColor> · {cron.recurring ? 'recurring' : 'once'}</Text>
                    </Text>
                    <Box paddingLeft={2} flexShrink={1} minWidth={0}>
                      <Text size={sizes.detail} dimColor wrap="truncate">
                        {shorten(cron.prompt.replace(/\s+/g, ' '), Math.max(12, inner - 2))}
                      </Text>
                    </Box>
                  </Box>
                ))}
              </Box>
            )}
          </Box>
        )}
      </Box>,
      pinnedAgents(),
    )
  }

  if (shown === 'git') {
    return frame(
      <Box key="git-view" flexDirection="column" paddingX={1} marginTop={1}>
        {gitView()}
      </Box>,
      pinnedAgents(),
    )
  }

  // ── A step's card: everything about the step, so nobody looks it up elsewhere ──
  const field = (name: string, lines: readonly (string | ReturnType<typeof Text>)[]) =>
    lines.length === 0 ? null : (
      <Box key={`field:${name}`} flexDirection="row" flexWrap="nowrap">
        <Box width={9} flexShrink={0}>
          <Text dimColor>{name}</Text>
        </Box>
        <Box flexDirection="column" flexShrink={1} minWidth={0}>
          {lines.map(line => (typeof line === 'string' ? <Text>{line}</Text> : line))}
        </Box>
      </Box>
    )

  const stepCard = (phase: Phase, step: Step) => {
    const key = stepKey(step, repeatedIds)
    const { detail } = step
    const linked = runs.filter(run => step.id !== null && run.stepId === step.id)
    const byId = new Map(steps.flatMap(one => (one.id === null ? [] : [[one.id, one] as const])))
    const facts = [
      ...(step.owner ? [`@${step.owner}`] : []),
      ...(step.est ? [`est ${step.est}`] : []),
      ...step.tags.map(tag => `#${tag}`),
      ...(step.issue ? [`gh:${step.issue}`] : []),
      `line ${step.line}`,
    ]
    const isEmpty =
      detail.what.length + detail.why.length + detail.done.length + detail.files.length + detail.run.length + detail.links.length + detail.ask.length + step.notes.length === 0
    const timing = timingOf(input.history, step)
    const spentOn = step.id === null ? { usd: 0, runs: 0, use: undefined } : costOf(input.history, new Set([step.id]))
    const timeLine = [
      timing.since !== null ? `${STATUS_WORD[step.status]} for ${duration(now - timing.since)}` : '',
      timing.cycleMs !== null ? `cycle ${duration(timing.cycleMs)}` : '',
      timing.cycleMs !== null && timing.estimateMs !== null
        ? `${timing.cycleMs > timing.estimateMs ? 'over' : 'within'} its ${step.est} estimate`
        : '',
    ].filter(Boolean)
    // The newest report from an agent on this step: the handoff, read first.
    // This session's agents first; past sessions' from the plan's history (22.7), so the card outlives the session.
    const kept = step.id === null ? [] : input.history.runs.filter(run => run.stepId === step.id)
    const handoff =
      [...linked].reverse().find(run => run.report !== null) ??
      [...kept].reverse().find(run => run.report !== undefined && run.report !== '')
    const touched = [...new Set([...kept.flatMap(run => run.files ?? []), ...linked.flatMap(run => run.files)])].map(shortPath)

    return (
      <Box key={`card:${key}`} flexDirection="column" borderStyle="round" borderColor={STEP_COLOR[step.status] ?? 'subtle'} paddingX={1} marginLeft={2}>
        <Text>
          <Text color={STEP_COLOR[step.status]} bold>
            {STATUS_WORD[step.status]}
          </Text>
          {step.isGate ? <Text color="permission"> · gate: a person approves it</Text> : ''}
          <Text dimColor> · {facts.join(' · ')}</Text>
        </Text>
        {handoff &&
          field('handoff', [
            <Text maxLines={4}>
              <Text color={handoff.outcome === 'failed' ? 'error' : 'success'}>{handoff.outcome ?? 'report'}: </Text>
              {handoff.report ?? ''}
            </Text>,
          ])}
        {field('time', timeLine.length > 0 ? [timeLine.join(' · ')] : [])}
        {field(
          'cost',
          spentOn.runs > 0 || spentOn.use !== undefined
            ? [
                [
                  spentOn.runs > 0 ? `${money(spentOn.usd) || '$0.00'} over ${spentOn.runs} agent run${spentOn.runs === 1 ? '' : 's'}` : '',
                  spentOn.use !== undefined ? `${tokenText(totalOf(spentOn.use))} tok${cacheShare(spentOn.use) !== null ? ` (${Math.round((cacheShare(spentOn.use) ?? 0) * 100)}% cached)` : ''}` : '',
                ]
                  .filter(Boolean)
                  .join(' · ') + ' (all sessions)',
              ]
            : [],
        )}
        {field('ask', detail.ask.map(question => <Text color={TINT.needsMark}>❓ {question}</Text>))}
        {field('what', detail.what)}
        {field('why', detail.why)}
        {field(
          'done',
          detail.done.map(check => (
            <Text dimColor={check.isDone}>
              <Text color={check.isDone ? 'success' : undefined}>{check.isDone ? '☑' : '☐'}</Text> {check.text}
            </Text>
          )),
        )}
        {field('files', detail.files)}
        {field('edited', touched.length > 6 ? [...touched.slice(-6), `+${touched.length - 6} more`] : touched)}
        {field(
          'commits',
          commitsFor(git, step.id)
            .slice(0, 5)
            .map(commit => commitLine(commit, false)),
        )}
        {isLinking && step.status === 'done' && commitsFor(git, step.id).length === 0 && (
          <Text color="warning">⚑ done, but no commit names [{step.id}]</Text>
        )}
        {field('run', detail.run.map(cmd => <Text color="suggestion">{cmd}</Text>))}
        {field('links', detail.links)}
        {field(
          'notes',
          step.notes.map(note => <Text color={step.status === 'blocked' ? 'error' : undefined}>{note}</Text>),
        )}
        {field(
          'needs',
          step.deps.map(id => {
            const dep = byId.get(id)
            return (
              <Text>
                <Text color={dep ? STEP_COLOR[dep.status] : 'warning'}>{dep ? STEP_GLYPH[dep.status] : '?'}</Text> {id}
                <Text dimColor> {dep ? dep.text : 'not in the plan'}</Text>
              </Text>
            )
          }),
        )}
        {field(
          'unblocks',
          dependentsOf(current, step.id).map(one => (
            <Text>
              {one.id ?? ''} <Text dimColor>{one.text}</Text>
            </Text>
          )),
        )}
        {field('agents', linked.map(run => agentLine(run)))}
        {isEmpty && <Text dimColor>No detail yet: add what:, why:, done:, files:, run: bullets under this step.</Text>}
        {isGateReady(phase, step) && <Text color="permission">Everything else in this phase is done: this gate waits on you.</Text>}
        <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
          {linked.length > 0 && (
            <Button key={`step-transcript:${key}`} plain dimColor onPress={() => act.viewAgent(linked.at(-1)?.id ?? '')}>
              transcript
            </Button>
          )}
          {step.id !== null && (
            <Button key={`copy:${key}`} plain dimColor onPress={press => act.copy(step.id ?? '', press)}>
              copy id
            </Button>
          )}
          <Button
            key={`where:${key}`}
            plain
            dimColor
            onPress={press => act.copy(`${file}:${step.line}`, press)}
          >
            copy location
          </Button>
          <Button key={`close:${key}`} plain dimColor onPress={toggleStep(key)}>
            close
          </Button>
        </Box>
      </Box>
    )
  }

  // ── A step's row: status, id, text, chips; one line of its detail under it while it is still to do ──
  const stepRow = (phase: Phase, step: Step) => {
    const key = stepKey(step, repeatedIds)
    const isOpen = cards.has(key)
    const waiting = waitingOn(current, step)
    const since = timingOf(input.history, step).since
    const sinceText = since !== null && (step.status === 'doing' || step.status === 'review' || step.status === 'blocked') ? duration(now - since) : ''
    const linked = runs.filter(run => step.id !== null && run.stepId === step.id)
    const checks = step.detail.done
    const stepTokens = step.id === null ? 0 : totalOf(costOf(input.history, new Set([step.id])).use)
    const isDim = isFinished(step) || waiting.length > 0
    const preview = isFinished(step) || isOpen ? undefined : (step.detail.what[0] ?? step.notes[0])

    return (
      <Box key={`row:${key}`} flexDirection="column">
        {/* VS Code draws a Button's label on one line: the Button holds the short part, the text wraps beside it. */}
        {/* nowrap and minWidth 0: narrowed, VS Code otherwise dropped the text under its glyph (a flex item won't shrink
            past its longest word unless told). Every glyph-beside-text row here does the same. */}
        <Box flexDirection="row" flexWrap="nowrap" columnGap={1}>
          <Box flexShrink={0}>
            <Button key={`step:${key}`} plain dimColor={isDim} onPress={toggleStep(key)}>
              <Text size={sizes.step}>
                <Text dimColor>{isOpen ? '▾' : '›'}</Text> <Text color={STEP_COLOR[step.status]}>{STEP_GLYPH[step.status]}</Text>
                {step.isGate ? (
                  <Text color="permission" bold>
                    {' '}◆
                  </Text>
                ) : (
                  ''
                )}
                {step.id !== null ? <Text bold> {step.id}</Text> : ''}
              </Text>
            </Button>
          </Box>
          <Box flexShrink={1} minWidth={0}>
            <Text size={sizes.step} dimColor={isDim}>
              {step.text}
              {step.owner ? <Text dimColor> @{step.owner}</Text> : ''}
              {step.est ? <Text dimColor> {step.est}</Text> : ''}
              {checks.length > 0 ? (
                <Text dimColor>
                  {' '}
                  ☑{checks.filter(one => one.isDone).length}/{checks.length}
                </Text>
              ) : (
                ''
              )}
              {waiting.length > 0 ? <Text color="warning"> ⧗{waiting.join(',')}</Text> : ''}
              {sinceText !== '' ? <Text dimColor> {sinceText}</Text> : ''}
              {/* Its tokens so far, while in progress and once done (phase 24): agents tagged with it, and the main
                  loop's turns while it was in progress. */}
              {stepTokens > 0 ? <Text dimColor> ◇{tokenText(stepTokens)}</Text> : ''}
              {commitsFor(git, step.id).length > 0 ? <Text color="suggestion"> ◈{commitsFor(git, step.id).length}</Text> : ''}
              {step === next ? <Text color="suggestion"> ← next</Text> : ''}
              {needs.has(step) ? <Text color={TINT.needsMark}> ❗</Text> : ''}
            </Text>
          </Box>
        </Box>
        {preview !== undefined && (
          <Box paddingLeft={4}>
            <Text size={sizes.detail} maxLines={3} dimColor color={step.status === 'blocked' ? 'error' : undefined}>
              {preview}
            </Text>
          </Box>
        )}
        {linked.length > 0 && (
          <Box key={`agents-${key}`} flexDirection="column" paddingLeft={4}>
            {linked.slice(-3).map(run => agentLine(run))}
          </Box>
        )}
        {isOpen && stepCard(phase, step)}
      </Box>
    )
  }

  // ── A phase: one row when closed, a card when open ──
  const phaseCounts = (phase: Phase) => {
    const count = (status: StepStatus) => phase.steps.filter(one => one.status === status).length
    return [
      count('doing') > 0 ? `▶${count('doing')}` : '',
      count('review') > 0 ? `◐${count('review')}` : '',
      count('blocked') > 0 ? `✗${count('blocked')}` : '',
      phase.steps.some(one => isGateReady(phase, one)) ? '❗' : '',
    ]
      .filter(Boolean)
      .join(' ')
  }

  const phaseBlock = (phase: Phase, index: number) => {
    const status = phaseStatus(phase)
    const { done, total: count } = progress(phase.steps)
    const counts = phaseCounts(phase)
    const phaseCost = costOf(input.history, new Set(phase.steps.map(one => one.id).filter(id => id !== null)))
    // Done: a green title. At work (a step in progress): an orange card. Any other open phase: a blue card.
    const isAtWork = phase.steps.some(one => one.status === 'doing')
    const titleColor = status === 'done' ? TINT.phaseDoneTitle : undefined
    const cardColor = status === 'done' ? 'success' : isAtWork ? TINT.phaseWorking : TINT.phaseOpen

    // A row of space around each open phase card; closed phase rows stay tight together.
    const prior = current.phases[index - 1]
    const isAfterCard = prior !== undefined && isPhaseOpen(prior)

    if (!isPhaseOpen(phase)) {
      // The Button holds the marker and glyph; the title wraps beside it (VS Code draws a Button on one line).
      const row = (
        <Box key={`phase-line:${index}`} flexDirection="row" flexWrap="nowrap" columnGap={1}>
          <Box flexShrink={0}>
            <Button key={`phase:${index}`} plain dimColor={status === 'done'} onPress={togglePhase(phase)}>
              <Text size={sizes.phase}>
                <Text dimColor>›</Text> <Text color={STEP_COLOR[status]}>{STEP_GLYPH[status]}</Text>
              </Text>
            </Button>
          </Box>
          <Box flexShrink={1} minWidth={0}>
            <Text size={sizes.phase} dimColor={status === 'done' && titleColor === undefined}>
              <Text color={titleColor}>{phase.title}</Text>{' '}
              <Text dimColor>
                {done}/{count}
                {phaseCost.use !== undefined ? ` · ${tokenText(totalOf(phaseCost.use))} tok` : ''}
              </Text>
              {counts !== '' ? <Text color={TINT.needsMark}> {counts}</Text> : ''}
            </Text>
          </Box>
        </Box>
      )
      return isAfterCard ? (
        <Box key={`phase-row:${index}`} marginTop={1}>
          {row}
        </Box>
      ) : (
        row
      )
    }

    // The bar sits beside the title in a wide pane, under it in a narrow one.
    const isInline = columns >= PHASE_BAR_INLINE_MIN
    return (
      <Box key={`phase-card:${index}`} flexDirection="column" borderStyle="round" borderColor={cardColor} paddingX={1} marginTop={index > 0 ? 1 : 0}>
        <Box flexDirection={isInline ? 'row' : 'column'} flexWrap="wrap" columnGap={2} justifyContent="space-between">
          <Box flexDirection="row" flexWrap="nowrap" columnGap={1} flexShrink={1} minWidth={0}>
            <Box flexShrink={0}>
              <Button key={`phase:${index}`} plain onPress={togglePhase(phase)}>
                <Text size={sizes.phase} weight="bold">
                  <Text dimColor>▾</Text> <Text color={STEP_COLOR[status]}>{STEP_GLYPH[status]}</Text>
                </Text>
              </Button>
            </Box>
            <Box flexShrink={1} minWidth={0}>
              <Text size={sizes.phase} weight="bold" color={titleColor}>
                {phase.title}
              </Text>
            </Box>
          </Box>
          <Text dimColor tabular>
            <Text color={STEP_COLOR[status] ?? 'success'}>{bar(done, count, isInline ? 10 : Math.min(16, inner - 18))}</Text> {done}/{count}
            {phaseCost.runs > 0 ? ` · ${money(phaseCost.usd)}` : ''}
            {phaseCost.use !== undefined ? ` · ${tokenText(totalOf(phaseCost.use))} tok` : ''}
            {counts !== '' ? (
              <Text>
                {' · '}
                <Text color={TINT.needsMark}>{counts}</Text>
              </Text>
            ) : (
              ''
            )}
          </Text>
        </Box>
        {phase.notes.map(note => (
          <Text size={sizes.detail} dimColor italic>
            {note}
          </Text>
        ))}
        {phase.steps.map(step => stepRow(phase, step))}
      </Box>
    )
  }

  return frame(
    <Box key="plan-body" flexDirection="column">
      {current.notes.length > 0 && (
        <Box key="plan-notes" flexDirection="column" paddingX={1}>
          {current.notes.map(note => (
            <Text dimColor italic size={sizes.detail}>
              {note}
            </Text>
          ))}
        </Box>
      )}
      <Box key="phases" flexDirection="column" marginTop={1}>
        {/* The phase controls sit on the phases they act on, not among the tabs (the user, 2026-12-01). */}
        <Box key="phase-tools" flexDirection="row" flexWrap="wrap" justifyContent="space-between" columnGap={2} paddingX={1}>
          <Text dimColor weight="bold" size={sizes.detail}>
            PHASES
          </Text>
          <Box flexDirection="row" columnGap={2}>
            {/* One button that flips: open all while any phase is closed, close all once every one is open. */}
            <Button
              key="open-all"
              plain
              hotkey="a"
              dimColor
              onPress={() =>
                isAllOpen
                  ? act.closePhases(current.phases.map(one => one.title))
                  : act.openPhases(current.phases.map(one => one.title))
              }
            >
              {isAllOpen ? 'close all' : 'open all'}
            </Button>
            <Button key="open-now" plain hotkey="n" dimColor onPress={() => act.openPhases([])}>
              current only
            </Button>
          </Box>
        </Box>
        {current.phases.map(phaseBlock)}
      </Box>
    </Box>,
    // No agents box under the plan (the user, 2026-12-01: redundant with the Agents tab); a step's agents still show
    // on its row, and the header counts them.
    null,
  )
}
