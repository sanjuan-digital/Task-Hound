export type StepStatus = 'todo' | 'doing' | 'review' | 'done' | 'blocked' | 'skipped'

/** One "done when" line: a nested checkbox under a step's `done:` key. */
export type Criterion = { text: string; isDone: boolean }

/** The keyed bullets under a step: what the step card shows so nobody looks up notes elsewhere. */
export type StepDetail = {
  what: string[]
  why: string[]
  done: Criterion[]
  files: string[]
  run: string[]
  links: string[]
  /** Questions to the person (`ask:` bullets): the sweep puts each to them. */
  ask: string[]
}

export type Step = {
  id: string | null
  /** The step's text with its tokens taken out. */
  text: string
  status: StepStatus
  isGate: boolean
  /** `note:` bullets and any indented line under the step that has no key. */
  notes: string[]
  /** `@who` */
  owner: string | null
  /** `#tag` */
  tags: string[]
  /** `est:2h` */
  est: string | null
  /** `dep:3.1,3.2`: ids this step waits on. */
  deps: string[]
  /** `gh:42` */
  issue: string | null
  detail: StepDetail
  /** The step's line in the plan file, counted from 1. */
  line: number
}

export type Phase = {
  title: string
  steps: Step[]
  /** Lines under the heading before its first step. */
  notes: string[]
}

export type Plan = {
  title: string
  phases: Phase[]
  /** Lines between the title and the first phase. */
  notes: string[]
  /** `key: value` lines of the front matter, if the file has one. */
  meta: Record<string, string>
}

export type AgentRunStatus =
  | 'pending'
  | 'running'
  | 'waiting'
  | 'idle'
  | 'completed'
  | 'failed'
  | 'killed'

export type AgentOutcome = 'completed' | 'failed' | 'stopped'

/** What budgets and costs are measured in, per project (phase 24): dollars, or tokens. */
export type Unit = 'usd' | 'tokens'

/** Tokens split as the API bills them (phase 24): a turn's usage, or a sum of them. */
export type TokenUse = { input: number; output: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number }

export type AgentRun = {
  id: string
  description: string
  type: string
  model: string
  status: AgentRunStatus
  startedAt: number
  endedAt: number | null
  tools: number
  lastTool: string | null
  stepId: string | null
  /** Its latest progress summary (the engine's `label`), when it differs from the description. */
  label: string | null
  /** Its latest request's input and all its output. */
  tokens: number
  /** The model's context window; null where the engine gives none. */
  contextWindow: number | null
  /** The last 16 token readings, about 5 s apart. */
  samples: number[]
  /** What /cost credited it, in dollars; null before the first priced request. */
  costUsd: number | null
  effort: string | null
  /** The agent that spawned it; null for the main loop's. */
  parentId: string | null
  /** When it last did anything: a tool call, or its tokens moved. */
  activeAt: number
  /** Files it edited or wrote, newest last. */
  files: string[]
  /** How its last run ended, and what it reported (cut to a few thousand characters). */
  outcome: AgentOutcome | null
  report: string | null
  /** Its tokens over all its turns, split (from each turn's end); absent before its first turn ended. */
  use?: TokenUse
}

export type PaneView = 'plan' | 'agents' | 'git' | 'workflows' | 'background' | 'sweep'

/** Budgets in the project's unit (dollars or tokens); null is off. Warnings only. */
export type Budgets = { unit: Unit; agent: number | null; session: number | null; phase: number | null }

export type NotifyKind = 'gate' | 'failed' | 'phase-done' | 'budget'

/** One status change of a step, seen between two reads of the plan. */
export type Move = { id: string; from: StepStatus; to: StepStatus; at: number }

/** What is kept of an agent run once the session is gone. */
export type RunRecord = {
  id: string
  stepId: string | null
  description: string
  startedAt: number
  endedAt: number | null
  costUsd: number | null
  tokens: number
  outcome: AgentOutcome | null
  use?: TokenUse
  /** The files it edited (the last 20), and the start of its report: what a step card shows after the session (22.7). */
  files?: string[]
  report?: string
}

/** A plan's history, kept in $.store across sessions under its path. */
export type History = {
  moves: Move[]
  runs: RunRecord[]
  /** Tokens of the main loop's turns, by the step in progress at each turn's end (phase 24); agents' are in runs. */
  stepUse?: Record<string, TokenUse>
}

/** One changed file in the working tree: `M`, `A`, `D`, `R`, `C`, `U` (conflict) or `?` (untracked). */
export type GitFile = { path: string; code: string }

export type Commit = {
  hash: string
  short: string
  /** Commit time, ms since the epoch. */
  at: number
  author: string
  subject: string
  /** Steps it names: `[3.2]` in the subject or a `Task: 3.2` trailer. */
  stepIds: string[]
  files: number
  added: number
  removed: number
}

export type Worktree = { path: string; branch: string | null }

export type GitState = {
  isRepo: boolean
  branch: string | null
  upstream: string | null
  ahead: number
  behind: number
  changed: GitFile[]
  /** The newest 100 on this branch. */
  commits: Commit[]
  worktrees: Worktree[]
}

export type WorkflowAgentStatus = 'running' | 'done' | 'failed' | 'stopped'

/** One agent a workflow script's agent() started; known from its spawn, its tool calls and its turn's end. */
export type WorkflowAgent = {
  id: string
  /** Its place among the run's agent() calls, from 1. */
  index: number
  description: string
  model: string
  stepId: string | null
  status: WorkflowAgentStatus
  startedAt: number
  endedAt: number | null
  /** When it last called a tool, or ended. */
  activeAt: number
  tools: number
  lastTool: string | null
  files: string[]
  /** Tokens its turn reported at its end (cache reads and writes included); 0 while it runs. */
  tokens: number
  /** The start of what it answered. */
  answer: string | null
  /** Its tokens, split, and their cost at the person's prices (the engine prices no workflow agent). */
  use?: TokenUse
  costUsd?: number | null
}

/** A run of the Workflow tool, from its launch (or its first agent) to the task notification that ends it. */
export type WorkflowRun = {
  runId: string
  /** The background task's id (the Workflow tool's answer), which its end notification names. */
  taskId: string | null
  toolUseId: string | null
  /** The script's meta name, description and phase titles. */
  name: string | null
  description: string | null
  phases: string[]
  /** interrupted: it was still running when the window reloaded, so its end was never heard. */
  status: 'running' | 'completed' | 'failed' | 'stopped' | 'interrupted'
  startedAt: number
  endedAt: number | null
  agents: WorkflowAgent[]
}

/** What a background task is: a shell command, a Monitor watch, or another kind the engine lists. */
export type BackgroundKind = 'shell' | 'monitor' | 'other'

/**
 * How a background task stands. interrupted: it was running when the window reloaded, so its end was never heard.
 * ended: the engine's list no longer names it and no notification said how it ended (outcome unknown).
 */
export type BackgroundStatus = 'running' | 'completed' | 'failed' | 'killed' | 'interrupted' | 'ended'

/** One task a session ran in the background (phase 26): from its start, to the notification (or the list) that ends it. */
export type BackgroundTask = {
  /** The engine's task id, which its notification and TaskStop name. */
  id: string
  kind: BackgroundKind
  description: string
  command: string | null
  startedAt: number
  endedAt: number | null
  status: BackgroundStatus
  /** The agent that started it; null for the main loop. */
  agentId: string | null
  /** The steps it is linked to: its agent's step, else the steps in progress at its start. */
  stepIds: string[]
  /** The exit code its notification gave, when it did. */
  exitCode?: number | null
  /** The engine's file of its output (marked internal there): read only for the last line, behind a catch. */
  outputPath?: string
  /** The last line of its output, when it could be read (a Monitor's last event). */
  lastLine?: string
}

/** A task as the Stop event lists the engine's in-flight background work (the part Task-Hound reads). */
export type BackgroundSummary = { id: string; type: string; status: string; description: string; command?: string }

/** A session cron: a scheduled wakeup or a /loop. */
export type BackgroundCron = { id: string; schedule: string; recurring: boolean; prompt: string }

/** The patch of the commit the person opened in the Git view. */
export type OpenDiff = { hash: string; text: string; isCut: boolean }

declare module 'claude-code' {
  interface PluginState {
    'task-hound': {
      plan: Shaped<Plan | null>
      planFile: string
      planOverride: string
      planMtime: number
      agents: Shaped<AgentRun[]>
      clockAt: number
      view: PaneView
      /** Phases the person opened (true) or closed (false), by title; the rest follow the default. */
      phaseOpen: Record<string, boolean>
      /** Step cards the person opened, by step key. */
      openSteps: string[]
      /** The plan's repository; null before the first look. */
      git: GitState | null
      /** The commit opened in the Git view, with its patch. */
      openDiff: OpenDiff | null
      /** The session's cost as /cost has it, in dollars. */
      sessionUsd: number
      /** Conditions already told (a notification each), and whether the ones standing at start were taken as told. */
      notified: string[]
      isSignalSeeded: boolean
      /** The plan's history as loaded from $.store (and written back on each change). */
      history: History
      /** How far the pinned body is scrolled under the header, in rows, per surface (the module scrolls it, not the engine). */
      scrollOffsets: Record<string, number>
      /** Whether the pane's agents box is open (true) or folded to its title line. */
      agentsOpen: boolean
      /** The surfaces that sent a scroll for the pane: they report scrolls, so the header can be pinned there. */
      pinSurfaces: string[]
      /** Workflow runs this session (phase 23): the engine's agent list leaves their agents out. */
      workflows: Shaped<WorkflowRun[]>
      /** Finished runs the person opened in the Workflows view (running ones are always open), by runId. */
      openRuns: string[]
      /** Background tasks this project's sessions started (phase 26): the engine keeps no list to poll. */
      background: Shaped<BackgroundTask[]>
      /** The session's crons as the last turn end listed them. */
      crons: BackgroundCron[]
      /** Files edited this session while no step was in progress (22.3); cleared when a step moves. */
      unplanned: string[]
      /** The project's unit (phase 24), kept in $.store per project folder; switched from the header. */
      unit: Unit
      /** The session's tokens over every loop (main, agents, workflows), split; kept per session id. */
      sessionUse: TokenUse
    }
  }
}
