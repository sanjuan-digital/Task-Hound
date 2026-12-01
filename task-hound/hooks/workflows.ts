import type { TokenUse, WorkflowAgent, WorkflowAgentStatus, WorkflowRun } from '../types'
import { addUse } from './pricing'

/**
 * Workflow runs (phase 23), followed from the engine's events alone: the engine's agent list leaves a workflow's
 * agents out, and no agent.report is raised for them. What is raised:
 * - the Workflow tool's answer: the run launched (`runId`, `taskId`, `workflowName`)
 * - agent.spawn with `e.workflow` (`runId`, `agentIndex`): one of its agents starts
 * - tool.call with the agent's `agentId`: what it is doing
 * - turn.complete with the agent's `agentId`: it ended, with its token usage
 * - a task notification (prompt.submit, origin `task-notification`) naming the task: the run ended
 */

export const KEEP_RUNS = 8

/** The `$.store` key the project's workflow runs are kept under across reloads: one per project folder. */
export const workflowsKey = (root: string) => `workflows:${root.replace(/\\/g, '/').toLowerCase()}`

/**
 * Runs as a reload finds them in the store: one still running then is `interrupted` (its end notification went to
 * the session that is gone), and its running agents `stopped`. Anything that doesn't look like a run is dropped.
 */
export function afterReload(stored: unknown, now: number): WorkflowRun[] {
  if (!Array.isArray(stored)) return []
  return stored
    .filter((run): run is WorkflowRun => typeof run === 'object' && run !== null && typeof run.runId === 'string' && Array.isArray(run.agents))
    .slice(-KEEP_RUNS)
    .map(run =>
      run.status !== 'running'
        ? run
        : {
            ...run,
            status: 'interrupted' as const,
            endedAt: now,
            agents: run.agents.map(agent => (agent.status === 'running' ? { ...agent, status: 'stopped' as const, endedAt: now } : agent)),
          },
    )
}
const KEEP_AGENTS_PER_RUN = 80
const KEEP_ANSWER = 600

/** A run first heard of: by its launch, or by an agent of a run Task-Hound never saw launch. */
export function newWorkflowRun(fields: { runId: string; now: number; toolUseId?: string; taskId?: string; name?: string }): WorkflowRun {
  return {
    runId: fields.runId,
    taskId: fields.taskId ?? null,
    toolUseId: fields.toolUseId ?? null,
    name: fields.name ?? null,
    description: null,
    phases: [],
    status: 'running',
    startedAt: fields.now,
    endedAt: null,
    agents: [],
  }
}

/** The meta block's description and phase titles, read from a script's text (a pure literal, by the tool's rule). */
export function metaOf(script: string): { name: string | null; description: string | null; phases: string[] } {
  const head = /export\s+const\s+meta\s*=\s*\{([\s\S]*?)\n\}/.exec(script)?.[1] ?? script.slice(0, 2000)
  const quoted = (key: string) => new RegExp(`\\b${key}\\s*:\\s*(['"\`])((?:\\\\.|(?!\\1).)*)\\1`).exec(head)?.[2] ?? null
  const phaseBlock = /\bphases\s*:\s*\[([\s\S]*?)\]/.exec(head)?.[1] ?? ''
  const phases = [...phaseBlock.matchAll(/\btitle\s*:\s*(['"`])((?:\\.|(?!\1).)*)\1/g)].map(m => m[2] ?? '').filter(Boolean)
  return { name: quoted('name'), description: quoted('description'), phases }
}

/** Puts a run in the list (or merges into the one it is), newest last, keeping the last few. */
export function withRun(runs: readonly WorkflowRun[], run: WorkflowRun): WorkflowRun[] {
  const had = runs.find(one => one.runId === run.runId)
  const merged: WorkflowRun = had
    ? {
        ...had,
        taskId: had.taskId ?? run.taskId,
        toolUseId: had.toolUseId ?? run.toolUseId,
        name: had.name ?? run.name,
        description: had.description ?? run.description,
        phases: had.phases.length > 0 ? had.phases : run.phases,
      }
    : run
  return [...runs.filter(one => one.runId !== run.runId), merged].slice(-KEEP_RUNS)
}

/** One of the run's agents started. A run Task-Hound never saw launch is made on the spot. */
export function withAgentStarted(
  runs: readonly WorkflowRun[],
  fields: { runId: string; toolUseId: string; agentId: string; index: number; description: string; model: string; stepId: string | null; now: number },
): WorkflowRun[] {
  const run = runs.find(one => one.runId === fields.runId) ?? newWorkflowRun({ runId: fields.runId, now: fields.now, toolUseId: fields.toolUseId || undefined })
  const agent: WorkflowAgent = {
    id: fields.agentId,
    index: fields.index,
    description: fields.description,
    model: fields.model,
    stepId: fields.stepId,
    status: 'running',
    startedAt: fields.now,
    endedAt: null,
    activeAt: fields.now,
    tools: 0,
    lastTool: null,
    files: [],
    tokens: 0,
    answer: null,
  }
  const agents = [...run.agents.filter(one => one.id !== fields.agentId), agent].slice(-KEEP_AGENTS_PER_RUN)
  // An agent starting reopens a run a notification closed early (a resume of the same runId).
  return withRun(runs.filter(one => one.runId !== run.runId), { ...run, agents, status: 'running', endedAt: null })
}

const mapAgent = (runs: readonly WorkflowRun[], agentId: string, change: (agent: WorkflowAgent) => WorkflowAgent) =>
  runs.map(run => (run.agents.some(one => one.id === agentId) ? { ...run, agents: run.agents.map(one => (one.id === agentId ? change(one) : one)) } : run))

/** Whether an id is one of the tracked runs' agents. */
export const isWorkflowAgent = (runs: readonly WorkflowRun[], agentId: string | undefined) =>
  agentId !== undefined && runs.some(run => run.agents.some(one => one.id === agentId))

/** A workflow agent called a tool. */
export function withAgentTool(runs: readonly WorkflowRun[], agentId: string, tool: string, path: string | undefined, now: number): WorkflowRun[] {
  return mapAgent(runs, agentId, agent => ({
    ...agent,
    tools: agent.tools + 1,
    lastTool: tool,
    activeAt: now,
    files: path === undefined ? agent.files : [...agent.files.filter(one => one !== path), path].slice(-30),
  }))
}

/** The tokens a turn's usage reports, all of them (cache reads and writes included). */
export function usageTokens(usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number } | undefined): number {
  return usage === undefined ? 0 : usage.input_tokens + usage.output_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens
}

/** A workflow agent's turn ended: answered, stopped, refused or failed. */
export function withAgentEnded(
  runs: readonly WorkflowRun[],
  agentId: string,
  fields: { reason: 'answer' | 'aborted' | 'refusal' | 'error'; tokens: number; answer: string; now: number; use?: TokenUse; costUsd?: number | null },
): WorkflowRun[] {
  const status: WorkflowAgentStatus = fields.reason === 'aborted' ? 'stopped' : fields.reason === 'answer' ? 'done' : 'failed'
  return mapAgent(runs, agentId, agent => ({
    ...agent,
    status,
    endedAt: fields.now,
    activeAt: fields.now,
    tokens: agent.tokens + fields.tokens,
    ...(fields.use ? { use: addUse(agent.use, fields.use) } : {}),
    ...(fields.costUsd !== undefined && fields.costUsd !== null ? { costUsd: (agent.costUsd ?? 0) + fields.costUsd } : {}),
    answer: fields.answer.trim() === '' ? agent.answer : fields.answer.trim().slice(0, KEEP_ANSWER),
  }))
}

/**
 * A task notification's text, when it reports on one of the runs: which run, and how it ended. Matched by the run's
 * task id or run id appearing in the text; the status is the first of completed, failed, killed or stopped it names.
 */
export function endedBy(runs: readonly WorkflowRun[], text: string): { runId: string; status: WorkflowRun['status'] } | null {
  const run = [...runs].reverse().find(one => (one.taskId !== null && text.includes(one.taskId)) || text.includes(one.runId))
  if (!run) return null
  const word = /<status>\s*(\w+)\s*<\/status>/i.exec(text)?.[1] ?? /\b(completed|failed|killed|stopped)\b/i.exec(text)?.[1] ?? 'completed'
  const lower = word.toLowerCase()
  const status: WorkflowRun['status'] = lower === 'failed' ? 'failed' : lower === 'killed' || lower === 'stopped' ? 'stopped' : 'completed'
  return { runId: run.runId, status }
}

/** The run ended: any agent still marked running is closed with it. */
export function withRunEnded(runs: readonly WorkflowRun[], runId: string, status: WorkflowRun['status'], now: number): WorkflowRun[] {
  return runs.map(run =>
    run.runId !== runId
      ? run
      : {
          ...run,
          status,
          endedAt: now,
          agents: run.agents.map(agent => (agent.status === 'running' ? { ...agent, status: status === 'completed' ? 'done' : 'stopped', endedAt: now } : agent)),
        },
  )
}

/** Running agents across the runs, and runs still going. */
export function workflowCounts(runs: readonly WorkflowRun[]): { runs: number; agents: number } {
  const live = runs.filter(run => run.status === 'running')
  return { runs: live.length, agents: live.reduce((sum, run) => sum + run.agents.filter(one => one.status === 'running').length, 0) }
}
