import type { BackgroundCron, BackgroundKind, BackgroundStatus, BackgroundSummary, BackgroundTask } from '../types'

/**
 * Background tasks (phase 26): the shells, monitors and the like a session leaves running. The engine gives no list to
 * poll, so they are followed from events, as workflows are:
 * - tool.call on Bash or PowerShell whose answer carries `backgroundTaskId` (asked for with `run_in_background`, or moved
 *   there with Ctrl+B), and on Monitor (`taskId`): the task started
 * - a task notification (prompt.submit, origin `task-notification`) naming the task: it ended, or a Monitor spoke
 * - a TaskStop call naming the task: it was killed
 * - the Stop and SubagentStop events' `background_tasks`: the engine's own list of what is in flight, which adds a task
 *   never seen starting and closes one whose end was missed
 */

export const KEEP_TASKS = 30

/** The `$.store` key the project's background tasks are kept under across reloads: one per project folder. */
export const backgroundKey = (root: string) => `background:${root.replace(/\\/g, '/').toLowerCase()}`

const STATUSES: readonly BackgroundStatus[] = ['running', 'completed', 'failed', 'killed', 'interrupted', 'ended']

/** A task whose end is not known for sure: it may still be running, or may have ended unheard. */
const isOpen = (task: BackgroundTask) => task.status === 'running' || task.status === 'interrupted' || task.status === 'ended'

const clip = (text: string, most: number) => (text.length <= most ? text : text.slice(0, most - 1) + '…')
const textOf = (value: unknown) => (typeof value === 'string' ? value.trim() : '')

/**
 * Tasks as a reload finds them in the store: one still running then is `interrupted` (its end notification went to
 * the session that is gone; the next turn end's list says whether it still runs). Anything that isn't a task is dropped.
 */
export function afterReload(stored: unknown, now: number): BackgroundTask[] {
  if (!Array.isArray(stored)) return []
  return stored
    .filter(
      (task): task is BackgroundTask =>
        typeof task === 'object' && task !== null && typeof task.id === 'string' && task.id !== '' && STATUSES.includes(task.status) && Array.isArray(task.stepIds),
    )
    .slice(-KEEP_TASKS)
    .map(task => (task.status === 'running' ? { ...task, status: 'interrupted' as const, endedAt: now } : task))
}

/** The list cut to the last few, finished ones going first so a task still running is never dropped for them. */
function trimmed(list: readonly BackgroundTask[]): BackgroundTask[] {
  const out = [...list]
  while (out.length > KEEP_TASKS) {
    const at = out.findIndex(task => task.status !== 'running')
    out.splice(at === -1 ? 0 : at, 1)
  }
  return out
}

/** Puts a task in the list (replacing the one of its id), newest last. */
export const withTask = (list: readonly BackgroundTask[], task: BackgroundTask): BackgroundTask[] => trimmed([...list.filter(one => one.id !== task.id), task])

/**
 * The task a finished tool call started, or null when it started none. `result` is the tool's answer, read defensively:
 * Bash and PowerShell name `backgroundTaskId` (and `backgroundOutputPath`, internal there), Monitor `taskId`.
 */
export function startedBy(
  tool: string,
  input: Readonly<Record<string, unknown>>,
  result: unknown,
  ctx: { now: number; agentId?: string; stepIds: readonly string[] },
): BackgroundTask | null {
  if (typeof result !== 'object' || result === null) return null
  const out = result as Record<string, unknown>
  const isShell = tool === 'Bash' || tool === 'PowerShell'
  if (!isShell && tool !== 'Monitor') return null
  const id = textOf(isShell ? out.backgroundTaskId : out.taskId)
  if (id === '') return null
  const ws = typeof input.ws === 'object' && input.ws !== null ? textOf((input.ws as { url?: unknown }).url) : ''
  const command = textOf(input.command) || ws
  const kind: BackgroundKind = isShell ? 'shell' : 'monitor'
  const outputPath = textOf(out.backgroundOutputPath)

  return {
    id,
    kind,
    description: textOf(input.description) || clip(command, 80) || (isShell ? 'background command' : 'monitor'),
    command: command === '' ? null : command,
    startedAt: ctx.now,
    endedAt: null,
    status: 'running',
    agentId: ctx.agentId ?? null,
    stepIds: [...ctx.stepIds],
    ...(outputPath !== '' ? { outputPath } : {}),
  }
}

/** What a task notification said: whose it is, and how it ended (null: it only reported, as a Monitor does per event). */
export type Heard = { id: string; status: BackgroundStatus | null; exitCode: number | null; line: string | null }

const WORDS: Record<string, BackgroundStatus> = {
  completed: 'completed',
  complete: 'completed',
  success: 'completed',
  succeeded: 'completed',
  failed: 'failed',
  error: 'failed',
  timeout: 'failed',
  timed_out: 'failed',
  killed: 'killed',
  stopped: 'killed',
  cancelled: 'killed',
  canceled: 'killed',
}

/**
 * A task notification's text, when it names one of the tracked tasks that is not known to have ended: by its
 * `<task-id>` (else its id appearing in the text). The status is `<status>`'s word; a notification with an `<event>` is a
 * Monitor's line, not an end (its text becomes the task's last line). A failed exit code makes a "completed" one failed.
 */
export function notifiedBy(list: readonly BackgroundTask[], text: string): Heard | null {
  const named = /<task-id>\s*([^<\s]+)\s*<\/task-id>/i.exec(text)?.[1]
  const open = list.filter(isOpen)
  const task = named !== undefined ? open.find(one => one.id === named) : [...open].reverse().find(one => text.includes(one.id))
  if (!task) return null
  const tag = /<status>\s*([\w-]+)\s*<\/status>/i.exec(text)?.[1]
  const event = /<event>([\s\S]*?)<\/event>/i.exec(text)?.[1]
  const word = tag ?? (event === undefined ? /\b(completed|failed|killed|stopped|cancelled)\b/i.exec(text)?.[1] : undefined)
  const exit = /exit code[:\s]+(-?\d+)/i.exec(text)?.[1]
  const exitCode = exit === undefined ? null : Number(exit)
  let status: BackgroundStatus | null = word === undefined ? null : (WORDS[word.toLowerCase()] ?? null)
  if (status === 'completed' && exitCode !== null && exitCode !== 0) status = 'failed'
  if (status === null && event === undefined && exitCode !== null) status = exitCode === 0 ? 'completed' : 'failed'
  const line = event === undefined ? null : lastLineOf(event.replace(/<[^>]+>/g, ''))
  if (status === null && line === null) return null

  return { id: task.id, status, exitCode, line }
}

/** The task a TaskStop call names (`task_id`, or `shell_id` in its older spelling), when it is tracked and not known to have ended. */
export function stoppedBy(list: readonly BackgroundTask[], input: Readonly<Record<string, unknown>>): string | null {
  const id = textOf(input.task_id) || textOf(input.shell_id)
  return id !== '' && list.some(task => task.id === id && isOpen(task)) ? id : null
}

/** The task has ended: how, and when. */
export function withEnded(list: readonly BackgroundTask[], id: string, status: BackgroundStatus, now: number, exitCode: number | null = null): BackgroundTask[] {
  return list.map(task => (task.id !== id ? task : { ...task, status, endedAt: now, ...(exitCode !== null ? { exitCode } : {}) }))
}

/** The task's last line of output. */
export const withLine = (list: readonly BackgroundTask[], id: string, line: string): BackgroundTask[] =>
  list.map(task => (task.id === id && task.lastLine !== line ? { ...task, lastLine: line } : task))

/** The kind of task the engine's list names, or null for the ones with their own tabs (subagents, workflows). */
function kindOfListed(type: string): BackgroundKind | null {
  const lower = type.toLowerCase()
  if (lower === 'shell') return 'shell'
  if (lower === 'monitor') return 'monitor'
  return lower === 'subagent' || lower === 'workflow' || lower.includes('agent') ? null : 'other'
}

/**
 * The engine's list of what is in flight (a Stop or SubagentStop event's `background_tasks`) against the tracked tasks:
 * - a listed task never seen starting (after a reload) is added, linked to `stepIds` (the steps in progress now)
 * - a tracked task that is listed again after being interrupted or ended reads running again
 * - a tracked task not listed that is still marked running (or interrupted) has ended unheard: `ended`. With
 *   `agentId` (a SubagentStop), only that agent's own tasks are closed, so a list scoped to the agent can't close the rest.
 */
export function reconcile(
  list: readonly BackgroundTask[],
  listed: readonly BackgroundSummary[],
  now: number,
  opts: { stepIds?: readonly string[]; agentId?: string } = {},
): BackgroundTask[] {
  const ids = new Set(listed.map(one => one.id))
  const next = list.map((task): BackgroundTask => {
    if (ids.has(task.id)) {
      return task.status === 'interrupted' || task.status === 'ended' ? { ...task, status: 'running', endedAt: null } : task
    }
    const isMine = opts.agentId === undefined || task.agentId === opts.agentId
    return isMine && (task.status === 'running' || task.status === 'interrupted') ? { ...task, status: 'ended', endedAt: now } : task
  })
  const known = new Set(list.map(task => task.id))
  for (const one of listed) {
    const kind = kindOfListed(one.type)
    if (kind === null || known.has(one.id)) continue
    next.push({
      id: one.id,
      kind,
      description: textOf(one.description) || clip(textOf(one.command), 80) || (kind === 'monitor' ? 'monitor' : 'background task'),
      command: textOf(one.command) === '' ? null : textOf(one.command),
      startedAt: now,
      endedAt: null,
      status: 'running',
      agentId: null,
      stepIds: [...(opts.stepIds ?? [])],
    })
  }

  return trimmed(next)
}

/** Whether a reconcile would change anything: so the store is written only then. */
export const isSame = (a: readonly BackgroundTask[], b: readonly BackgroundTask[]) => JSON.stringify(a) === JSON.stringify(b)

/** The last line of some output: ANSI codes out, blank lines skipped, cut to a line's worth. */
export function lastLineOf(text: string): string | null {
  // eslint-disable-next-line no-control-regex
  const lines = text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .split(/\r?\n|\r/)
    .map(line => line.trim())
    // The engine's own end marker (`[exited with code 3]`) is not the command's output; the row shows the exit code already.
    .filter(line => line !== '' && !/^\[exited with code -?\d+\]$/i.test(line))
  const last = lines.at(-1)
  return last === undefined ? null : clip(last, 200)
}

/** The session crons the Stop event listed (scheduled wakeups and /loop), as far as they look like crons. */
export function cronsOf(raw: unknown): BackgroundCron[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((cron): cron is BackgroundCron => typeof cron === 'object' && cron !== null && typeof cron.id === 'string' && typeof cron.schedule === 'string')
    .map(cron => ({ id: cron.id, schedule: cron.schedule, recurring: cron.recurring === true, prompt: clip(textOf(cron.prompt), 300) }))
}

/** What the tab lists, in order: running first, then failed, then the finished; newest first within each. */
export function ordered(list: readonly BackgroundTask[]): BackgroundTask[] {
  const rank = (task: BackgroundTask) => (task.status === 'running' ? 0 : task.status === 'failed' ? 1 : 2)
  return [...list].sort((a, b) => rank(a) - rank(b) || b.startedAt - a.startedAt)
}

/** Tasks running now. */
export const runningCount = (list: readonly BackgroundTask[]) => list.filter(task => task.status === 'running').length

/** How the task stands, in a few words: `running`, `completed`, `failed (exit 1)`, `stopped`, `lost at reload`, `ended, outcome unknown`. */
export function endText(task: BackgroundTask): string {
  switch (task.status) {
    case 'running':
      return 'running'
    case 'completed':
      return 'completed'
    case 'failed':
      return task.exitCode !== undefined && task.exitCode !== null ? `failed (exit ${task.exitCode})` : 'failed'
    case 'killed':
      return 'stopped'
    case 'interrupted':
      return 'lost at reload'
    case 'ended':
      return 'ended, outcome unknown'
  }
}
