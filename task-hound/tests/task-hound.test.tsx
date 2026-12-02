import { expect, mock, test } from 'claude-code/testing'
import type { AgentInfo, AgentStatus, CommandSpec, On } from 'claude-code'

import { STALL_MS, flagsOf, newRun, sparkline, withReport, withTool } from '../hooks/agents'
import { branchStep, parseLog, parseStatus, parseWorktrees, stepIdsOf, trimDiff } from '../hooks/git'
import { budgetsOf, notifyKindsOf } from '../hooks/settings'
import { conditions, glanceText } from '../hooks/signals'
import { applyUpdate } from '../hooks/write'
import { EMPTY_HISTORY, costOf, duration, estimateMs, historyFileFor, historyText, movesBetween, parseHistory, timingOf, withMoves, withRuns } from '../hooks/history'
import { TEMPLATE_NAMES, template } from '../hooks/templates'
import { addIds, checkPlan, checkReport, proveIds } from '../hooks/adopt'
import { TINT, estimateRows, fileUrl, projectOf } from '../hooks/view'
import { currentPhase, needsYou, nextReady, parsePlan, phaseStatus, progress, stepIdIn, waitingOn } from '../hooks/plan'
import { sweepItems, sweepPrompt } from '../hooks/sweep'
import { afterReload, endedBy, metaOf, withAgentStarted } from '../hooks/workflows'
import * as bg from '../hooks/background'
import type { BackgroundStatus } from '../types'
import { BLOCK_END, BLOCK_START, planPathFor, withBlock } from '../hooks/claudemd'
import { amountText, cacheShare, costOfUse, limitText, parsePrices, priceFor, tokenAmount, totalOf, useOf } from '../hooks/pricing'
import { nudgeText } from '../hooks/register'

const PLAN = `# Checkout payment integration

## Phase 3: Gateway build
- [x] 3.1 Fork the vendor plugin into git
- [~] 3.2 Route guard, sweep exception, monitor check
  - note lines (indented) are drawn dim under their step
- [ ] GATE 3.G Opus review passes
- [!] 3.3 Blocked step (the reason goes in a note line)

## Phase 4: Full verify and deploy
- [ ] 4.1 Full verify (Tier 2)
- [ ] GATE 4.G The user approves the deploy (ask mode)
`

const PANE = {
  plugin: 'task-hound',
  component: 'Pane',
  requestId: 'task-hound',
  props: {
    title: 'Task-Hound',
    isFocused: false,
    bodyColumns: 80,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

const SURFACES = ['terminal', 'desktop', 'vscode', 'mobile'] as const

/** What a test reads of a mounted pane: `find`/`findAll` and the element they return. */
type Found = { type: string; key: string | undefined; props: Record<string, unknown>; text: string; children: unknown[] }
type Query = { type?: string; key?: string; text?: string | RegExp }
type Probe = { find: (query: Query) => Promise<Found | undefined>; findAll: (query: Query) => Promise<Found[]> }

/** Whether the pane draws a phase with this title: tells one plan's phases from another's. */
async function shows(ui: Probe, title: string): Promise<boolean> {
  return (await ui.find({ type: 'Text', text: title })) !== undefined
}

/** The header's project name: a Text of exactly that name (`find` matches by inclusion, and paths hold names). */
async function projectName(ui: Probe, name: string): Promise<boolean> {
  return (await ui.findAll({ type: 'Text', text: name })).some(one => one.text === name)
}

/**
 * The plan file the header's link points at, by name (the link itself is only an arrow, "↗"): read from the Markdown
 * link's address (vscode, desktop) or the Link's href (terminal). Undefined when none is drawn (mobile, no plan yet).
 */
async function planLinkFile(ui: Probe): Promise<string | undefined> {
  const button = (await ui.findAll({ type: 'Button' })).find(one => one.key?.startsWith('plan-link:'))
  return button === undefined ? undefined : (button.key?.slice('plan-link:'.length).split(/[\/]/).at(-1) ?? '')
}

const SPAWN = {
  tool_use_id: 'toolu_spawn',
  prompt: 'write the guard tests',
  description: '[3.2] guard tests',
  subagentType: 'general-purpose',
  provider: { plugin: 'engine', tier: 'core' },
  parentModel: 'claude-opus-5-5',
  background: true,
  fork: false,
} as const

// A call made in the subagent's loop: the engine's tool.call input carries its agentId.
const IN_AGENT = { agentId: 'a1' }

/** One row of `$.agent.list()` as build 2.1.332 answers it. */
function agentInfo(id: string, status: AgentStatus): AgentInfo {
  return {
    id,
    description: '[3.2] guard tests',
    type: 'general-purpose',
    status,
    kind: 'local_agent',
    taskStatus: status === 'completed' || status === 'failed' || status === 'killed' ? status : 'running',
    label: 'writing the guard tests',
    startTime: 0,
    cwd: '/proj',
    model: 'claude-sonnet-5-5',
    tokenCount: 0,
    tokenSamples: [],
    hasRow: true,
  }
}

/** The engine beneath the mod: one project with the plan file, one subagent. */
function engine(on: On) {
  const world = { text: PLAN, mtimeMs: 1, listed: [agentInfo('a1', 'running')] }
  on('session.root', () => ({ value: '/proj' }))
  on('fs.stat', () => ({ value: { kind: 'file', size: world.text.length, mtimeMs: world.mtimeMs, isLink: false } }))
  on('fs.read', () => ({ value: world.text }))
  on('command.register', () => ({ value: { command: 'task-hound' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('agent.spawn', () => ({ model: 'claude-sonnet-5-5', agentId: 'a1' }))
  on('tool.call', () => ({ result: {} }))
  on('agent.list', () => ({ value: world.listed }))

  return world
}

test('the parser reads the plan file of the brief', async () => {
  const plan = parsePlan(PLAN)
  expect(plan.title).toBe('Checkout payment integration')
  expect(plan.phases.map(p => p.title)).toEqual(['Phase 3: Gateway build', 'Phase 4: Full verify and deploy'])

  const [build, deploy] = plan.phases
  expect(build?.steps.map(s => [s.id, s.status, s.isGate])).toEqual([
    ['3.1', 'done', false],
    ['3.2', 'doing', false],
    ['3.G', 'todo', true],
    ['3.3', 'blocked', false],
  ])
  expect(build?.steps[1]?.notes).toEqual(['note lines (indented) are drawn dim under their step'])
  expect(build?.steps[2]?.text).toBe('Opus review passes')
  expect(build && phaseStatus(build)).toBe('blocked')
  expect(deploy && phaseStatus(deploy)).toBe('todo')
  expect(currentPhase(plan)?.title).toBe('Phase 3: Gateway build')
  expect(progress(plan.phases.flatMap(p => p.steps))).toEqual({ done: 1, total: 6 })
  expect(stepIdIn('[3.2] guard tests')).toBe('3.2')
  expect(stepIdIn('guard tests')).toBe(null)
})

test('an agent spawned with [3.2] shows its tool calls under step 3.2, on every surface', async ($, on) => {
  mock.clock(on)
  engine(on)

  await $.session.start({ cwd: '/proj', surface: 'desktop', isInteractive: true })
  await $.agent.spawn(SPAWN)
  await $.tool.call({ tool: 'Bash', command: 'ls', ...IN_AGENT })
  await $.tool.call({ tool: 'Read', file_path: '/proj/src/guard.php', ...IN_AGENT })

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await shows(ui, 'Phase 3: Gateway build')).toBe(true)
    expect(await projectName(ui, 'proj')).toBe(true)
    // Mobile opens no file: no link there.
    expect(await planLinkFile(ui)).toBe(surface === 'mobile' ? undefined : 'task-hound-plan.md')
    expect((await ui.find({ type: 'Text', text: /1\/6 · 17%/ }))?.text).toMatch(/^█*░+ 1\/6 · 17%$/)

    const run = await ui.find({ key: 'agents-3.2' })
    expect(run?.text).toContain('2 tools')
    expect(run?.text).toContain('Read')
    // No agents box under the plan (redundant with the Agents tab, the user, 2026-12-01).
    expect(await ui.find({ key: 'agents' })).toBeUndefined()
    await ui.unmount()
  }
})

test('the pane follows an edit of the plan file, and a finished agent', async ($, on) => {
  const clock = mock.clock(on)
  const world = engine(on)

  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })
  await $.agent.spawn(SPAWN)
  const ui = await $.ui.mount({ ...PANE, surface: 'vscode' })
  expect((await ui.find({ key: 'step:3.2' }))?.text).toBe('› ▶ 3.2')
  expect((await ui.find({ key: 'row:3.2' }))?.text).toMatch(/^› ▶ 3\.2 ?Route guard/)

  // Someone flips 3.2 to done; the next stat sees a new mtime.
  world.text = PLAN.replace('- [~] 3.2', '- [x] 3.2')
  world.mtimeMs = 2
  await clock.advance(3000)
  expect((await ui.find({ key: 'step:3.2' }))?.text).toBe('› ✓ 3.2')
  expect((await ui.find({ key: 'row:3.2' }))?.text).toMatch(/^› ✓ 3\.2 ?Route guard/)
  expect((await ui.find({ type: 'Text', text: /2\/6 · 33%/ }))).toBeDefined()

  // The agent drops off the engine's list: it has finished.
  world.listed = []
  await clock.advance(5000)
  expect((await ui.find({ key: 'agents-3.2' }))?.text).toMatch(/^✓/)
  await ui.unmount()
})

test('with no plan file the pane says where to write one', async ($, on) => {
  mock.clock(on)
  on('session.root', () => ({ value: '/proj' }))
  on('command.register', () => ({ value: { command: 'task-hound' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /task-hound-plan\.md/ }))?.text).toBe('/proj/.claude/task-hound-plan.md')
  await ui.unmount()
})

// The person typing the command in the composer.
const TYPED = { origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } } as const

test('/task-hound <path> shows another plan file for this session, and reset goes back', async ($, on) => {
  mock.clock(on)
  const files: Record<string, string> = {
    '/proj/.claude/task-hound-plan.md': PLAN,
    '/other/.claude/task-hound-plan.md': '# Other project\n\n## Phase 1: Elsewhere\n- [~] 1.1 First step\n',
  }
  // The engine hands $.fs its paths resolved (C:\other\... on Windows): compare without the drive.
  const at = (path: string) => files[path.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '')]
  on('session.root', () => ({ value: '/proj' }))
  on('fs.stat', (_, e) => {
    const text = at(e.path)
    if (text === undefined) throw new Error('ENOENT')
    return { value: { kind: 'file', size: text.length, mtimeMs: 1, isLink: false } }
  })
  on('fs.read', (_, e) => ({ value: at(e.path) ?? '' }))
  on('command.register', () => ({ value: { command: 'task-hound' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })
  const ran = await $.command.run({ command: 'task-hound', args: '/other/.claude/task-hound-plan.md', ...TYPED })
  expect(ran.text).toBe('Task-Hound opened on /other/.claude/task-hound-plan.md.')

  const ui = await $.ui.mount({ ...PANE, surface: 'vscode' })
  expect(await shows(ui, 'Phase 1: Elsewhere')).toBe(true)
  expect(await shows(ui, 'Phase 3: Gateway build')).toBe(false)
  expect(await projectName(ui, 'other')).toBe(true)

  await $.command.run({ command: 'task-hound', args: 'reset', ...TYPED })
  expect(await shows(ui, 'Phase 3: Gateway build')).toBe(true)
  expect(await shows(ui, 'Phase 1: Elsewhere')).toBe(false)
  expect(await projectName(ui, 'proj')).toBe(true)
  await ui.unmount()
})

/** An engine whose project holds the given files; files can come and go while the test runs. */
function project(on: On, files: Record<string, string>) {
  // Each file's mtime is its length, unless `mtimeMs` pins one for every file.
  const world = {
    files,
    stats: [] as string[],
    registered: [] as CommandSpec[],
    opened: [] as { id: string; title?: string }[],
    mtimeMs: undefined as number | undefined,
    // Reads that fail before reads succeed again (a file locked mid-save), and the names another command holds.
    failedReads: 0,
    held: [] as string[],
  }
  // The engine hands $.fs its paths resolved (C:\proj\... on Windows): compare without the drive.
  const key = (path: string) => path.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '')
  on('session.root', () => ({ value: '/proj' }))
  on('fs.stat', (_, e) => {
    world.stats.push(key(e.path))
    const text = world.files[key(e.path)]
    if (text === undefined) throw new Error('ENOENT')
    return { value: { kind: 'file', size: text.length, mtimeMs: world.mtimeMs ?? text.length, isLink: false } }
  })
  on('fs.read', (_, e) => {
    if (world.failedReads > 0) {
      world.failedReads--
      throw new Error('EBUSY')
    }
    return { value: world.files[key(e.path)] ?? '' }
  })
  on('command.register', (_, e) => {
    world.registered.push(e)
    if ([e.name, ...(e.aliases ?? [])].some(name => world.held.includes(name))) throw new Error('name held')
    return { value: { command: e.name } }
  })
  on('ui.open', (_, e) => {
    world.opened.push(e)
    return { value: { isPlaced: true } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.compose', () => ({ sections: [] }))

  return world
}

const V1_PLAN = '# Old v1 plan\n\n## Phase 1: Legacy start\n- [~] 1.1 First step\n'

test('a v1 project with only .claude/tracker.md still shows its plan', async ($, on) => {
  mock.clock(on)
  project(on, { '/proj/.claude/tracker.md': V1_PLAN })

  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })
  const ran = await $.command.run({ command: 'task-hound', args: '', ...TYPED })
  expect(ran.text).toBe('Task-Hound opened on /proj/.claude/tracker.md.')

  const ui = await $.ui.mount({ ...PANE, surface: 'vscode' })
  expect(await shows(ui, 'Phase 1: Legacy start')).toBe(true)
  expect(await planLinkFile(ui)).toBe('tracker.md')
  await ui.unmount()

  // The prompt section names the file Claude should edit: the one found.
  const composed = await $.prompt.compose({
    model: 'claude-opus-5-5',
    promptModel: 'claude-opus-5-5',
    surfaces: ['vscode'],
    tools: ['Edit'],
    outputStyle: null,
    traits: [],
  })
  const section = composed.sections.find(one => one.id === 'task-hound:plan')
  expect(section?.text.split('\n')[0]).toBe('# Task-Hound work plan')
  expect(section?.text).toContain('/proj/.claude/tracker.md')
  expect(section?.text.replace('/proj/.claude/tracker.md', '')).not.toMatch(/tracker/i)
})

test('.claude/task-hound-plan.md wins over tracker.md, and is picked up once it appears', async ($, on) => {
  const clock = mock.clock(on)
  const world = project(on, { '/proj/.claude/tracker.md': V1_PLAN })

  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await shows(ui, 'Phase 1: Legacy start')).toBe(true)
  expect(await planLinkFile(ui)).toBe('tracker.md')

  world.files['/proj/.claude/task-hound-plan.md'] = PLAN
  await clock.advance(3000)
  expect(await shows(ui, 'Phase 3: Gateway build')).toBe(true)
  expect(await planLinkFile(ui)).toBe('task-hound-plan.md')
  expect(await shows(ui, 'Phase 1: Legacy start')).toBe(false)
  await ui.unmount()
})

test('a task-hound-plan.md with the same mtime as tracker.md still replaces it', async ($, on) => {
  const clock = mock.clock(on)
  const world = project(on, { '/proj/.claude/tracker.md': V1_PLAN })
  world.mtimeMs = 1000

  await $.session.start({ cwd: '/proj', surface: 'mobile', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'mobile' })
  expect(await shows(ui, 'Phase 1: Legacy start')).toBe(true)

  // Copied over in the same second: a stat alone can't tell the files apart.
  world.files['/proj/.claude/task-hound-plan.md'] = PLAN
  await clock.advance(3000)
  expect(await shows(ui, 'Phase 3: Gateway build')).toBe(true)
  expect(await shows(ui, 'Phase 1: Legacy start')).toBe(false)
  await ui.unmount()
})

test('task-hound-plan.md wins over taskdog.md and tracker.md when all three exist', async ($, on) => {
  const clock = mock.clock(on)
  const world = project(on, { '/proj/.claude/tracker.md': V1_PLAN, '/proj/.claude/taskdog.md': PLAN, '/proj/.claude/task-hound-plan.md': V2_PLAN })

  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await shows(ui, 'Phase 6: Plan format')).toBe(true)
  expect(await planLinkFile(ui)).toBe('task-hound-plan.md')
  expect(await shows(ui, 'Phase 3: Gateway build')).toBe(false)
  expect(await shows(ui, 'Phase 1: Legacy start')).toBe(false)

  // Without taskdog.md and tracker.md nothing changes; the first default stays the plan.
  delete world.files['/proj/.claude/taskdog.md']
  delete world.files['/proj/.claude/tracker.md']
  await clock.advance(3000)
  expect(await shows(ui, 'Phase 6: Plan format')).toBe(true)
  expect(await planLinkFile(ui)).toBe('task-hound-plan.md')
  await ui.unmount()
})

test('taskdog.md (the earlier name) wins over tracker.md, and is where a pane opens when task-hound-plan.md is absent', async ($, on) => {
  const clock = mock.clock(on)
  const world = project(on, { '/proj/.claude/tracker.md': V1_PLAN, '/proj/.claude/taskdog.md': PLAN })

  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await shows(ui, 'Phase 3: Gateway build')).toBe(true)
  expect(await planLinkFile(ui)).toBe('taskdog.md')
  expect(await shows(ui, 'Phase 1: Legacy start')).toBe(false)
  const ran = await $.command.run({ command: 'task-hound', args: '', ...TYPED })
  expect(ran.text).toBe('Task-Hound opened on /proj/.claude/taskdog.md.')

  // With only tracker.md left, it is the last resort.
  delete world.files['/proj/.claude/taskdog.md']
  await clock.advance(3000)
  expect(await shows(ui, 'Phase 1: Legacy start')).toBe(true)
  expect(await planLinkFile(ui)).toBe('tracker.md')

  // A new task-hound-plan.md takes over from both.
  world.files['/proj/.claude/taskdog.md'] = PLAN
  world.files['/proj/.claude/task-hound-plan.md'] = V2_PLAN
  await clock.advance(3000)
  expect(await shows(ui, 'Phase 6: Plan format')).toBe(true)
  expect(await planLinkFile(ui)).toBe('task-hound-plan.md')
  await ui.unmount()
})

test('planPath names the one plan file, with no fallback', { options: { planPath: 'docs/plan.md' } }, async ($, on) => {
  mock.clock(on)
  const world = project(on, { '/proj/.claude/tracker.md': V1_PLAN, '/proj/docs/plan.md': PLAN })

  await $.session.start({ cwd: '/proj', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await shows(ui, 'Phase 3: Gateway build')).toBe(true)
  expect(await planLinkFile(ui)).toBe('plan.md')
  expect(await shows(ui, 'Phase 1: Legacy start')).toBe(false)
  // No `.claude` folder: the project is the plan's own folder.
  expect(await projectName(ui, 'docs')).toBe(true)
  await ui.unmount()

  delete world.files['/proj/docs/plan.md']
  const ran = await $.command.run({ command: 'task-hound', args: '', ...TYPED })
  expect(ran.text).toBe('Task-Hound opened. No plan file yet at /proj/docs/plan.md.')
  expect(world.stats.some(path => path.endsWith('.claude/tracker.md'))).toBe(false)
})

test('/task-hound is registered with /th as its alias, on every surface', async ($, on) => {
  mock.clock(on)
  const world = project(on, { '/proj/.claude/task-hound-plan.md': PLAN })
  const roster = attached(on, [])

  for (const surface of SURFACES) {
    roster.surfaces = [surface]
    world.registered.length = 0
    await $.session.start({ cwd: '/proj', surface, isInteractive: true })
    expect(world.registered).toEqual([
      {
        name: 'task-hound',
        description: 'Show the Task-Hound pane; init a plan from a template; report on the plan',
        argumentHint: '[plan file | reset | init [template] [title] | report [day|phase|all] | check | adopt [file] [numbered] | ids | sweep | claude-md | settings | set <setting> <value> | prices [...]]',
        aliases: ['th'],
      },
    ])
    expect(world.opened.at(-1)).toEqual({ id: 'task-hound', title: 'Task-Hound' })
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /1\/6 · 17%/ }))?.text).toMatch(/^█*░+ 1\/6 · 17%$/)
    await ui.unmount()
  }
})

test('when another command holds th, /task-hound registers alone and the pane still works', async ($, on) => {
  mock.clock(on)
  const world = project(on, { '/proj/.claude/task-hound-plan.md': PLAN })
  world.held = ['th']
  attached(on, ['vscode'])

  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })
  expect(world.registered.map(one => [one.name, one.aliases])).toEqual([
    ['task-hound', ['th']],
    ['task-hound', undefined],
  ])
  expect(world.opened).toEqual([{ id: 'task-hound', title: 'Task-Hound' }])
  const ui = await $.ui.mount({ ...PANE, surface: 'vscode' })
  expect((await ui.find({ type: 'Text', text: /1\/6 · 17%/ }))?.text).toMatch(/^█*░+ 1\/6 · 17%$/)
  await ui.unmount()
})

test('with no surface attached at session start, the pane opens when the first one attaches, once', async ($, on) => {
  mock.clock(on)
  const world = project(on, { '/proj/.claude/task-hound-plan.md': PLAN })
  // VS Code at a window reload: the session starts before the editor attaches.
  const roster = attached(on, [])
  on('session.attach', (_, e) => ({ clientId: e.clientId }))

  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })
  expect(world.opened).toEqual([])

  roster.surfaces = ['vscode']
  await $.session.attach({ surface: 'vscode', clientId: 'vscode:default' })
  expect(world.opened).toEqual([{ id: 'task-hound', title: 'Task-Hound' }])
  // A second client attaching later doesn't open it again.
  await $.session.attach({ surface: 'mobile', clientId: 'mobile:default' })
  expect(world.opened).toHaveLength(1)
})

test('a plan file that cannot be read at session start is read on the next tick', async ($, on) => {
  const clock = mock.clock(on)
  const world = project(on, { '/proj/.claude/task-hound-plan.md': PLAN })
  world.failedReads = 1

  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await shows(ui, 'Phase 3: Gateway build')).toBe(false)
  expect(await planLinkFile(ui)).toBeUndefined()

  await clock.advance(3000)
  expect(await shows(ui, 'Phase 3: Gateway build')).toBe(true)
  expect(await planLinkFile(ui)).toBe('task-hound-plan.md')
  await ui.unmount()
})

test('a failed read while switching to task-hound-plan.md is retried, even at the same mtime', async ($, on) => {
  const clock = mock.clock(on)
  const world = project(on, { '/proj/.claude/tracker.md': V1_PLAN })
  world.mtimeMs = 1000

  await $.session.start({ cwd: '/proj', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  world.files['/proj/.claude/task-hound-plan.md'] = PLAN
  world.failedReads = 1
  await clock.advance(3000)
  // Still the old plan, and still named as the plan, until the new one is read.
  expect(await shows(ui, 'Phase 1: Legacy start')).toBe(true)
  expect(await planLinkFile(ui)).toBe('tracker.md')

  await clock.advance(3000)
  expect(await shows(ui, 'Phase 3: Gateway build')).toBe(true)
  expect(await planLinkFile(ui)).toBe('task-hound-plan.md')
  const ran = await $.command.run({ command: 'task-hound', args: '', ...TYPED })
  expect(ran.text).toBe('Task-Hound opened on /proj/.claude/task-hound-plan.md.')
  await ui.unmount()
})

// ── Plan format v2 ──

const V2_PLAN = `---
view: plan
budget: 20
---
# Task-Hound v2

Shared context for every phase.

## Phase 6: Plan format
  - why this phase: cards need the detail
- [x] 6.1 Step bodies @claude #parser est:2h gh:42
  - what: Split the keyed bullets under a step
    into card fields.
  - why: A card must explain the step.
  - done:
    - [x] parseStep returns the fields
    - [ ] Old notes still render
  - files: \`src/parse.ts\`, test/parse.test.ts
  - run: \`npm test -- parse\`
  - link: https://example.com/issue/42
  - note: keep the old format for one release
  - a plain note line
- [/] 6.2 Tokens dep:6.1
- [?] 6.3 Review me
- [ ] 6.4 Waits on two dep:6.2,6.3
- [ ] 6.5 Free step
- [ ] 6.6 GATE The person checks it

\`\`\`
- [ ] 9.9 inside a fence, not a step
\`\`\`

## Phase 7: Views
- [ ] 7.1 Cards
  - what: bordered phase cards
- [!] 7.2 Blocked one
  - note: waiting on the API
- [ ] GATE 7.G The user opens a card
`

test('the v2 parser reads front matter, tokens, step bodies, new marks and phase notes', async () => {
  const plan = parsePlan(V2_PLAN)
  expect(plan.meta).toEqual({ view: 'plan', budget: '20' })
  expect(plan.title).toBe('Task-Hound v2')
  expect(plan.notes).toEqual(['Shared context for every phase.'])

  const [format, views] = plan.phases
  expect(format?.notes).toEqual(['why this phase: cards need the detail'])
  const first = format?.steps[0]
  expect(first).toMatchObject({
    id: '6.1',
    text: 'Step bodies',
    status: 'done',
    owner: 'claude',
    tags: ['parser'],
    est: '2h',
    issue: '42',
    line: 11,
  })
  expect(first?.detail).toEqual({
    what: ['Split the keyed bullets under a step into card fields.'],
    why: ['A card must explain the step.'],
    done: [
      { text: 'parseStep returns the fields', isDone: true },
      { text: 'Old notes still render', isDone: false },
    ],
    files: ['src/parse.ts', 'test/parse.test.ts'],
    run: ['npm test -- parse'],
    links: ['https://example.com/issue/42'],
    ask: [],
  })
  expect(first?.notes).toEqual(['keep the old format for one release', 'a plain note line'])

  expect(format?.steps.map(one => [one.id, one.status, one.deps, one.isGate])).toEqual([
    ['6.1', 'done', [], false],
    ['6.2', 'doing', ['6.1'], false],
    ['6.3', 'review', [], false],
    ['6.4', 'todo', ['6.2', '6.3'], false],
    ['6.5', 'todo', [], false],
    ['6.6', 'todo', [], true],
  ])
  // The fenced line is not a step.
  expect(format?.steps).toHaveLength(6)
  expect(views?.steps[1]?.notes).toEqual(['waiting on the API'])

  const four = format?.steps[3]
  expect(four && waitingOn(plan, four)).toEqual(['6.2', '6.3'])
  expect(nextReady(plan)?.id).toBe('6.5')
  expect(needsYou(plan).map(one => one.id)).toEqual(['6.3', '7.2'])
  expect(format && phaseStatus(format)).toBe('doing')
  expect(views && phaseStatus(views)).toBe('blocked')
})

test("a gate is the person's once everything else in its phase is done", async () => {
  const plan = parsePlan('# P\n\n## Phase 1: A\n- [x] 1.1 One\n- [-] 1.2 Two\n- [ ] 1.G GATE Approve\n')
  expect(plan.phases[0]?.steps[2]).toMatchObject({ id: '1.G', isGate: true, text: 'Approve' })
  expect(needsYou(plan).map(one => one.id)).toEqual(['1.G'])
})

// ── Views ──

/** A project whose plan is V2_PLAN. */
function v2(on: On) {
  return project(on, { '/proj/.claude/task-hound-plan.md': V2_PLAN })
}

test('the header card says what is going on now, on every surface', async ($, on) => {
  mock.clock(on)
  v2(on)
  await $.session.start({ cwd: '/proj', surface: 'desktop', isInteractive: true })

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await projectName(ui, 'proj')).toBe(true)
    expect(await ui.find({ type: 'Text', text: /^Task-Hound v2/ })).toBeUndefined()
    expect(await planLinkFile(ui)).toBe(surface === 'mobile' ? undefined : 'task-hound-plan.md')
    expect((await ui.find({ type: 'Text', text: /^WORKING / }))?.text).toBe('WORKING 6.2 Tokens')
    // The label, Sweep, then the list (the user, 2026-12-01).
    expect((await ui.find({ key: 'needs' }))?.text).toMatch(/^❗ NEEDS YOU(Sweep \d+)?6\.3 in review · 7\.2 blocked$/)
    expect((await ui.find({ type: 'Text', text: /^UP NEXT / }))?.text).toBe('UP NEXT 6.5 Free step')
    await ui.unmount()
  }
})

test('the current phase is open; a click opens a future phase and closes it again', async ($, on) => {
  mock.clock(on)
  v2(on)
  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })

  for (const surface of ['terminal', 'vscode'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ key: 'step:6.2' })).toBeDefined()
    expect(await ui.find({ key: 'step:7.1' })).toBeUndefined()
    // The Button holds the marker and glyph; the title and counts are the Text beside it, in the phase's row.
    expect((await ui.find({ key: 'phase:1' }))?.text).toBe('› ✗')
    expect((await ui.find({ key: 'phase-line:1' }))?.text).toMatch(/^› ✗ ?Phase 7: Views 0\/3 ✗1/)

    await ui.press({ key: 'phase:1' })
    expect((await ui.find({ key: 'step:7.1' }))?.text).toBe('› ○ 7.1')
    expect((await ui.find({ key: 'row:7.1' }))?.text).toMatch(/^› ○ 7\.1 ?Cards/)
    // A closed step shows the first line of its detail under it.
    expect(await ui.find({ type: 'Text', text: 'bordered phase cards' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: 'waiting on the API' })).toBeDefined()

    await ui.press({ key: 'phase:1' })
    expect(await ui.find({ key: 'step:7.1' })).toBeUndefined()
    // The current phase closes too, and stays closed until "current only".
    await ui.press({ key: 'phase:0' })
    expect(await ui.find({ key: 'step:6.2' })).toBeUndefined()
    await ui.press({ key: 'open-now' })
    expect(await ui.find({ key: 'step:6.2' })).toBeDefined()
    await ui.unmount()
  }
})

test('a click on a step opens its card with every detail; close shuts it', async ($, on) => {
  mock.clock(on)
  v2(on)
  await $.session.start({ cwd: '/proj', surface: 'desktop', isInteractive: true })

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ key: 'card:6.1' })).toBeUndefined()
    await ui.press({ key: 'step:6.1' })

    const card = await ui.find({ key: 'card:6.1' })
    expect(card?.text).toContain('done · @claude · est 2h · #parser · gh:42 · line 11')
    expect(card?.text).toContain('Split the keyed bullets under a step into card fields.')
    expect(card?.text).toContain('A card must explain the step.')
    expect(card?.text).toContain('☑ parseStep returns the fields')
    expect(card?.text).toContain('☐ Old notes still render')
    expect(card?.text).toContain('src/parse.ts')
    expect(card?.text).toContain('npm test -- parse')
    expect(card?.text).toContain('keep the old format for one release')
    // 6.1 unblocks 6.2.
    expect(card?.text).toMatch(/unblocks\s*6\.2/)

    await ui.press({ key: 'step:6.4' })
    expect((await ui.find({ key: 'row:6.4' }))?.text).toContain('⧗6.2,6.3')
    expect((await ui.find({ key: 'card:6.4' }))?.text).toMatch(/needs[\s\S]*6\.2[\s\S]*Tokens/)

    await ui.press({ key: 'close:6.1' })
    expect(await ui.find({ key: 'card:6.1' })).toBeUndefined()
    expect(await ui.find({ key: 'card:6.4' })).toBeDefined()
    await ui.press({ key: 'open-now' })
    await ui.unmount()
  }
})

test('open all shows every phase; the agents view lists the agents', async ($, on) => {
  mock.clock(on)
  v2(on)
  on('agent.spawn', () => ({ model: 'claude-sonnet-5-5', agentId: 'a1' }))
  on('agent.list', () => ({ value: [agentInfo('a1', 'running')] }))
  on('tool.call', () => ({ result: {} }))
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await $.agent.spawn({ ...SPAWN, description: '[7.1] draw cards' })

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  // 7.1's phase is closed: its agent is counted in the header (the plan has no agents box).
  expect(await ui.find({ key: 'agents-7.1' })).toBeUndefined()
  await ui.press({ key: 'open-all' })
  expect(await ui.find({ key: 'step:7.1' })).toBeDefined()
  expect((await ui.find({ key: 'agents-7.1' }))?.text).toContain('draw cards')

  await ui.press({ key: 'view:agents' })
  expect(await ui.find({ key: 'step:7.1' })).toBeUndefined()
  expect((await ui.find({ key: 'agents-view' }))?.text).toContain('draw cards [7.1] · Phase 7: Views')
  await ui.press({ key: 'view:plan' })
  expect(await ui.find({ key: 'step:7.1' })).toBeDefined()
  await ui.unmount()
})

test('the prompt section asks for step detail, permanent ids and [id] in commits', async ($, on) => {
  mock.clock(on)
  v2(on)
  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })
  const composed = await $.prompt.compose({
    model: 'claude-opus-5-5',
    promptModel: 'claude-opus-5-5',
    surfaces: ['vscode'],
    tools: ['Edit'],
    outputStyle: null,
    traits: [],
  })
  const text = composed.sections.find(one => one.id === 'task-hound:plan')?.text ?? ''
  expect(text).toContain('`[?]` ready for the person to review')
  expect(text).toContain('`what:`, `why:`, `done:`')
  expect(text).toContain('never renumber')
  expect(text).toContain('in commit subjects')
})

test('a plan an earlier version stored is read as none, not drawn', async ($, on) => {
  // v1 stored its plan with no shape tag and no detail fields; with no session start it stays unparsed.
  on('state.get', (_, e, next) =>
    e.key === 'plan'
      ? { value: { value: { title: 'old', phases: [{ title: 'P', steps: [{ id: '1', text: 'x', status: 'todo', isGate: false, notes: [] }] }] }, version: 1 } }
      : next(e),
  )
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: 'No plan yet' })).toBeDefined()
  await ui.unmount()
})

// ── Agents (phase 8) ──

test('flags, sparkline and run updates', async () => {
  const run = newRun({ id: 'a', description: '[6.2] x', type: 't', model: 'm', now: 0, stepId: '6.2' })
  expect(flagsOf(run, 0)).toEqual([])
  expect(flagsOf(run, STALL_MS).map(flag => flag.text)).toEqual(['stalled 3m'])

  const busy = withTool(withTool(run, 'Edit', '/p/a.ts', 1000), 'Edit', '/p/a.ts', 2000)
  expect(busy.files).toEqual(['/p/a.ts'])
  expect(busy.tools).toBe(2)
  expect(flagsOf(busy, STALL_MS).map(flag => flag.kind)).toEqual([])

  const full = { ...busy, tokens: 170_000, contextWindow: 200_000, costUsd: 1.7 }
  expect(flagsOf(full, 2000).map(flag => flag.text)).toEqual(['context 85%', '80% of $2 budget'])
  expect(flagsOf({ ...full, costUsd: 2.5 }, 2000).map(flag => flag.kind)).toEqual(['context', 'over-budget'])

  const failed = withReport(busy, 'failed', 'boom', 3000)
  expect(failed).toMatchObject({ status: 'failed', outcome: 'failed', report: 'boom', endedAt: 3000 })
  expect(flagsOf(failed, 9_999_999).map(flag => flag.kind)).toEqual(['failed'])

  expect(sparkline([0, 10, 30, 30, 70])).toBe('▃▅▁█')
  expect(sparkline([5])).toBe('')
})

/** The engine's list row for an agent deep in its work. */
function busyInfo(id: string, extra: Partial<AgentInfo> = {}): AgentInfo {
  return {
    ...agentInfo(id, 'running'),
    description: '[6.2] wire tokens',
    label: 'checking the token parser',
    tokenCount: 170_000,
    contextWindowSize: 200_000,
    tokenSamples: [100_000, 120_000, 170_000],
    cost: { usd: 1.7 },
    effort: 'high',
    ...extra,
  }
}

test('the agents view shows live tokens, context, cost, flags, files and children', async ($, on) => {
  const clock = mock.clock(on)
  v2(on)
  const listed = [busyInfo('a1')]
  const viewed: (string | undefined)[] = []
  on('agent.spawn', (_, e) => ({ model: 'claude-sonnet-5-5', agentId: e.parentAgentId === undefined ? 'a1' : 'a2' }))
  on('agent.list', () => ({ value: listed }))
  on('tool.call', () => ({ result: {} }))
  on('ui.view', (_, e) => {
    viewed.push(e.agentId)
    return { value: {} }
  })
  await $.session.start({ cwd: '/proj', surface: 'desktop', isInteractive: true })
  await $.agent.spawn({ ...SPAWN, description: '[6.2] wire tokens' })
  await $.agent.spawn({ ...SPAWN, description: 'child check', parentAgentId: 'a1' })
  await $.tool.call({ tool: 'Edit', file_path: '/proj/hooks/plan.ts', old_string: 'a', new_string: 'b', agentId: 'a1' })
  listed.push({ ...agentInfo('a2', 'running'), description: 'child check', parentId: 'a1' })
  await clock.advance(5000)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    // The step row's line and the header.
    const row = (await ui.find({ key: 'agents-6.2' }))?.text ?? ''
    expect(row).toContain('85% ctx · $1.70 · Edit')
    expect(row).toContain('⚑ context 85%, 80% of $2 budget')
    expect((await ui.find({ type: 'Text', text: /agents running/ }))?.text).toBe('● 2 agents running · 0 workflows running · $1.70 so far · ⚑ 1 to look at')

    await ui.press({ key: 'view:agents' })
    const block = (await ui.find({ key: 'agent:a1' }))?.text ?? ''
    expect(block).toContain('wire tokens [6.2]')
    expect(block).toContain('general-purpose · sonnet-5-5 · effort high · 1 tools · now Edit')
    expect(block).toMatch(/ctx █+░* 85% 170k\/200k ▄█ \$1\.70/)
    expect(block).toContain('⚑ context 85%')
    expect(block).toContain('checking the token parser')
    expect(block).toContain('edited hooks/plan.ts')
    // The child sits inside its parent's block.
    expect(block).toContain('child check')

    await ui.press({ key: 'transcript:a1' })
    expect(viewed.at(-1)).toBe('a1')
    await ui.press({ key: 'view:plan' })
    await ui.unmount()
  }
})

test('an agent with no tool calls and no token movement for 3 minutes is flagged stalled', async ($, on) => {
  const clock = mock.clock(on)
  v2(on)
  on('agent.spawn', () => ({ model: 'claude-sonnet-5-5', agentId: 'a1' }))
  on('agent.list', () => ({ value: [{ ...agentInfo('a1', 'running'), tokenCount: 500 }] }))
  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })
  await $.agent.spawn(SPAWN)
  await clock.advance(5000)

  const ui = await $.ui.mount({ ...PANE, surface: 'vscode' })
  await ui.press({ key: 'view:agents' })
  expect((await ui.find({ key: 'agents-view' }))?.text).not.toContain('stalled')
  await clock.advance(STALL_MS)
  expect((await ui.find({ key: 'agents-view' }))?.text).toContain('⚑ stalled 3m')
  await ui.unmount()
})

test("an agent's report shows as the step card's handoff, with the files it edited", async ($, on) => {
  mock.clock(on)
  v2(on)
  on('agent.spawn', () => ({ model: 'claude-sonnet-5-5', agentId: 'a1' }))
  on('agent.list', () => ({ value: [] }))
  on('tool.call', () => ({ result: {} }))
  on('agent.report', (_, e) => ({ text: e.text }))
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await $.agent.spawn({ ...SPAWN, description: '[6.2] wire tokens' })
  await $.tool.call({ tool: 'Write', file_path: '/proj/hooks/agents.ts', content: 'x', agentId: 'a1' })
  const delivered = await $.agent.report({
    agentId: 'a1',
    subagentType: 'general-purpose',
    provider: { plugin: 'engine', tier: 'core' },
    status: 'completed',
    text: 'Tokens parse; 4 tests added.',
  })
  // Task-Hound only watches: the report goes on as the chain answered it.
  expect(delivered).toEqual({ text: 'Tokens parse; 4 tests added.' })

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'step:6.2' })
  const card = (await ui.find({ key: 'card:6.2' }))?.text ?? ''
  expect(card).toContain('handoffcompleted: Tokens parse; 4 tests added.')
  expect(card).toContain('editedhooks/agents.ts')
  expect((await ui.find({ key: 'agents-6.2' }))?.text).toMatch(/^✓ wire tokens/)
  await ui.unmount()
})

// ── Git (phase 9) ──

const STATUS = [
  '# branch.oid abc',
  '# branch.head th/6.2-tokens',
  '# branch.upstream origin/th/6.2-tokens',
  '# branch.ab +2 -1',
  '1 .M N... 100644 100644 100644 aaa bbb hooks/plan.ts',
  '1 A. N... 000000 100644 100644 000 ccc hooks/git file.ts',
  '2 R. N... 100644 100644 100644 ddd eee R100 hooks/new.ts\thooks/old.ts',
  '? notes.txt',
  '',
].join('\n')

const WORKTREES = 'worktree /proj\nHEAD abc\nbranch refs/heads/th/6.2-tokens\n\nworktree /proj-wt\nHEAD def\nbranch refs/heads/td/7.1-cards\n'

/** git log output in GIT_LOG's format; `at` in seconds. */
function logOf(commits: { hash: string; at: number; subject: string; trailer?: string; stat?: string }[]) {
  return commits
    .map(one => `\x1e${one.hash}\x1f${one.hash.slice(0, 7)}\x1f${one.at}\x1fAda\x1f${one.subject}\x1f${one.trailer ?? ''}\n\n${one.stat ?? ' 1 file changed, 2 insertions(+)'}\n`)
    .join('')
}

const PATCH = 'diff --git a/hooks/plan.ts b/hooks/plan.ts\n--- a/hooks/plan.ts\n+++ b/hooks/plan.ts\n@@ -1,2 +1,2 @@\n-old line\n+new line\n context\n'

test('the git parsers read status, log, worktrees, step ids and branch names', async () => {
  const status = parseStatus(STATUS)
  expect(status).toEqual({
    branch: 'th/6.2-tokens',
    upstream: 'origin/th/6.2-tokens',
    ahead: 2,
    behind: 1,
    changed: [
      { path: 'hooks/plan.ts', code: 'M' },
      { path: 'hooks/git file.ts', code: 'A' },
      { path: 'hooks/new.ts', code: 'R' },
      { path: 'notes.txt', code: '?' },
    ],
  })
  const log = parseLog(
    logOf([
      { hash: 'a'.repeat(40), at: 100, subject: 'parse bodies [6.1, 6.2]', stat: ' 3 files changed, 40 insertions(+), 5 deletions(-)' },
      { hash: 'b'.repeat(40), at: 50, subject: 'tidy', trailer: '7.1' },
    ]),
  )
  expect(log.map(one => [one.short, one.at, one.stepIds, one.files, one.added, one.removed])).toEqual([
    ['aaaaaaa', 100_000, ['6.1', '6.2'], 3, 40, 5],
    ['bbbbbbb', 50_000, ['7.1'], 1, 2, 0],
  ])
  expect(parseWorktrees(WORKTREES)).toEqual([
    { path: '/proj', branch: 'th/6.2-tokens' },
    { path: '/proj-wt', branch: 'td/7.1-cards' },
  ])
  expect(stepIdsOf('bump to 3.2 [wip] fix [3.2a]')).toEqual(['3.2a'])
  // Both prefixes name a step: `th/` (Task-Hound) and `td/` (the earlier name).
  expect(branchStep('th/3.2-guard')).toBe('3.2')
  expect(branchStep('td/3.2-guard')).toBe('3.2')
  expect(branchStep('th/3.G')).toBe('3.G')
  expect(branchStep('tx/3.2-guard')).toBe(null)
  expect(branchStep('main')).toBe(null)
  const long = Array.from({ length: 500 }, (_, i) => (i % 50 === 0 ? '@@ -1 +1 @@' : `+line ${i}`)).join('\n')
  const cut = trimDiff(long)
  expect(cut.isCut).toBe(true)
  expect(cut.text.split('\n')).toHaveLength(400)
})

/** A project in a git repository; `world.commands` records each git call. */
function repo(on: On, nowSeconds: () => number) {
  const world = v2(on)
  const git = { commands: [] as string[], isRepo: true, isTimingOut: false }
  on('process.run', (_, e) => {
    const argv = e.argv.join(' ')
    git.commands.push(git.isTimingOut ? 'timeout' : argv)
    if (git.isTimingOut) throw new Error('timed out')
    if (!git.isRepo) return { value: { exitCode: 128, stdout: '', stderr: 'fatal: not a git repository', isStdoutTruncated: false, isStderrTruncated: false } }
    const now = nowSeconds()
    const stdout = argv.includes(' status ')
      ? STATUS
      : argv.startsWith('git log')
        ? logOf([
            { hash: '1'.repeat(40), at: now - 600, subject: 'feat: parse step bodies [6.1]', stat: ' 2 files changed, 12 insertions(+), 4 deletions(-)' },
            { hash: '2'.repeat(40), at: now - 7200, subject: 'wire tokens', trailer: '6.2' },
            { hash: '3'.repeat(40), at: now - 9000, subject: 'readme typo' },
            { hash: '4'.repeat(40), at: now - 9900, subject: 'old work [9.9]' },
          ])
        : argv.startsWith('git worktree')
          ? WORKTREES
          : argv.startsWith('git show')
            ? PATCH
            : ''
    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })

  return { world, git }
}

test('git shows in the header, on step rows and cards, and in the Git view, on every surface', async ($, on) => {
  const clock = mock.clock(on)
  const t0 = Math.floor(clock.now() / 1000)
  repo(on, () => t0)
  await $.session.start({ cwd: '/proj', surface: 'desktop', isInteractive: true })

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /^⎇/ }))?.text).toBe('⎇ th/6.2-tokens [6.2] ↑2 ↓1 · 4 changed · last 10m ago')
    expect((await ui.find({ key: 'row:6.1' }))?.text).toContain('◈1')
    expect((await ui.find({ key: 'row:6.2' }))?.text).toContain('◈1')

    await ui.press({ key: 'step:6.1' })
    expect((await ui.find({ key: 'card:6.1' }))?.text).toMatch(/commits1111111 feat: parse step bodies · 10m \+12 −4/)
    await ui.press({ key: 'step:6.1' })

    await ui.press({ key: 'view:git' })
    const view = (await ui.find({ key: 'git-view' }))?.text ?? ''
    expect(view).toContain('⎇ th/6.2-tokens → origin/th/6.2-tokens ↑2 to push ↓1 to pull')
    expect(view).toContain('this branch is for step 6.2: Tokens')
    expect(view).toContain('Changed (4)')
    // A changed file is a row: the code in its own box, the path a separate Text that loses its start when long.
    const row = (await ui.findAll({ type: 'Box', text: 'Ahooks/git file.ts' })).find(one => one.props.flexDirection === 'row')
    expect(row?.children).toHaveLength(2)
    expect((row?.children[0] as { children: { children: string[] }[] }).children[0]?.children).toEqual(['A'])
    expect((row?.children[1] as { type: string; props: Record<string, unknown>; children: string[] }).type).toBe('Text')
    expect((row?.children[1] as { props: Record<string, unknown> }).props.wrap).toBe('truncate-start')
    expect((row?.children[1] as { children: string[] }).children).toEqual(['hooks/git file.ts'])
    expect(view).toContain('Worktrees (2)')
    // A worktree is its branch line, then its path on a line of its own.
    expect(view).toContain('td/7.1-cards [7.1]')
    const tree = (await ui.findAll({ type: 'Text', text: '/proj-wt' })).find(one => one.text === '/proj-wt')
    expect(tree?.props.wrap).toBe('truncate-start')
    expect(view).toContain('› 1111111 feat: parse step bodies [6.1] 10m')
    // Drift: 6.1 is the plan's only done step and has its commit; one commit names no step, one a step not in the plan.
    expect(view).toContain('✓ every done step has a commit')
    expect(view).toContain('⚑ 1 of the last 4 commits name no step')
    expect(view).toContain("⚑ commits name steps the plan doesn't have: 9.9")

    await ui.press({ key: 'commit:1111111' })
    expect((await ui.find({ type: 'Code' }))?.text).toContain('+new line')
    await ui.press({ key: 'jump:1111111:6.1' })
    expect(await ui.find({ key: 'git-view' })).toBeUndefined()
    expect(await ui.find({ key: 'card:6.1' })).toBeDefined()
    await ui.press({ key: 'open-now' })
    await ui.press({ key: 'view:git' })
    await ui.press({ key: 'commit:1111111' })
    expect(await ui.find({ type: 'Code' })).toBeUndefined()
    await ui.press({ key: 'view:plan' })
    await ui.unmount()
  }
})

test('outside git the Git view says so, and nothing else breaks', async ($, on) => {
  mock.clock(on)
  const { git } = repo(on, () => 0)
  git.isRepo = false
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /^⎇/ })).toBeUndefined()
  await ui.press({ key: 'view:git' })
  expect((await ui.find({ key: 'git-view' }))?.text).toContain('Not a git repository.')
  await ui.unmount()
})

test('a git command in Bash makes Task-Hound look at git again at once', async ($, on) => {
  mock.clock(on)
  const { git } = repo(on, () => 0)
  on('tool.call', () => ({ result: {} }))
  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })
  const before = git.commands.filter(one => one.includes(' status ')).length

  await $.tool.call({ tool: 'Bash', command: 'ls -la' })
  expect(git.commands.filter(one => one.includes(' status ')).length).toBe(before)
  await $.tool.call({ tool: 'Bash', command: 'git commit -m "wire tokens [6.2]"' })
  expect(git.commands.filter(one => one.includes(' status ')).length).toBe(before + 1)
  // Every command Task-Hound runs only reads.
  expect(git.commands.every(one => /^git (--no-optional-locks -c core.quotepath=off status|log|worktree list|show) /.test(one))).toBe(true)
})

// ── Regressions from the 0.4 review ──

test('parser: a BOM, mid-sentence token look-alikes, and files with commas in brackets', async () => {
  const plan = parsePlan(
    '﻿# Titled\n\n## Phase 1: A\n' +
      '- [ ] 1.1 tokens @who #tag est:2h parsed out of the text @claude #parser est:1h\n' +
      '  - files: hooks/agents.ts (pure: withInfo, withTool), `a, b.ts`, c.ts\n',
  )
  expect(plan.title).toBe('Titled')
  const step = plan.phases[0]?.steps[0]
  expect(step?.text).toBe('tokens @who #tag est:2h parsed out of the text')
  expect([step?.owner, step?.tags, step?.est]).toEqual(['claude', ['parser'], '1h'])
  expect(step?.detail.files).toEqual(['hooks/agents.ts (pure: withInfo, withTool)', 'a, b.ts', 'c.ts'])
})

test('an agent past its context window still draws, with the bar full', async ($, on) => {
  const clock = mock.clock(on)
  v2(on)
  on('agent.spawn', () => ({ model: 'claude-sonnet-5-5', agentId: 'a1' }))
  on('agent.list', () => ({ value: [{ ...agentInfo('a1', 'running'), tokenCount: 260_000, contextWindowSize: 200_000 }] }))
  await $.session.start({ cwd: '/proj', surface: 'desktop', isInteractive: true })
  await $.agent.spawn(SPAWN)
  await clock.advance(5000)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'view:agents' })
  expect((await ui.find({ key: 'agent:a1' }))?.text).toContain('ctx ██████████ 100% 260k/200k')
  await ui.press({ key: 'view:plan' })
  await ui.unmount()
})

test('two steps with one id open their cards apart', async ($, on) => {
  mock.clock(on)
  project(on, { '/proj/.claude/task-hound-plan.md': '# P\n\n## Phase 1: A\n- [ ] 1.1 First\n- [ ] 1.1 Copy-pasted\n' })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'step:1.1@4' })
  expect(await ui.find({ key: 'card:1.1@4' })).toBeDefined()
  expect(await ui.find({ key: 'card:1.1@5' })).toBeUndefined()
  await ui.unmount()
})

test('a git status that times out keeps what the pane showed', async ($, on) => {
  const clock = mock.clock(on)
  const t0 = Math.floor(clock.now() / 1000)
  const { git } = repo(on, () => t0)
  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'vscode' })
  expect((await ui.find({ type: 'Text', text: /^⎇/ }))?.text).toContain('th/6.2-tokens')

  // git is slow or locked now: the call rejects.
  git.isTimingOut = true
  await clock.advance(10_000)
  expect(git.commands.at(-1)).toBe('timeout')
  expect((await ui.find({ type: 'Text', text: /^⎇/ }))?.text).toContain('th/6.2-tokens')
  await ui.unmount()
})

test('an idle teammate keeps the agent poll going', async ($, on) => {
  const clock = mock.clock(on)
  v2(on)
  const listed = [{ ...agentInfo('a1', 'idle'), tokenCount: 10 }]
  on('agent.spawn', () => ({ model: 'claude-sonnet-5-5', agentId: 'a1' }))
  on('agent.list', () => ({ value: listed }))
  await $.session.start({ cwd: '/proj', surface: 'desktop', isInteractive: true })
  await $.agent.spawn(SPAWN)
  await clock.advance(5000)
  await clock.advance(5000)

  // It wakes and works again with no tool call of its own seen: the poll still reads it.
  listed[0] = { ...agentInfo('a1', 'running'), tokenCount: 5000 }
  await clock.advance(5000)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'view:agents' })
  expect((await ui.find({ key: 'agent:a1' }))?.text).toContain('5k tokens')
  await ui.press({ key: 'view:plan' })
  await ui.unmount()
})

// ── Budgets, signals and the tool (phase 10) ──

test('budgets: defaults, the plan front matter, the person, and the lower of the two', async () => {
  expect(budgetsOf(undefined, {})).toEqual({ unit: 'usd' as const, agent: 2, session: 20, phase: null })
  const flow = parsePlan('---\nbudget: { agent: 3, session: 50, phase: 8 }\nnotify: [gate, budget]\n---\n# P\n').meta
  expect(budgetsOf(flow, {})).toEqual({ unit: 'usd' as const, agent: 3, session: 50, phase: 8 })
  expect(budgetsOf(flow, { budgetAgent: 1.5, budgetSession: 0, budgetPhase: 10 })).toEqual({ unit: 'usd' as const, agent: 1.5, session: 50, phase: 8 })
  const nested = parsePlan('---\nbudget:\n  session: 5\n  agent: off\n---\n# P\n').meta
  expect(budgetsOf(nested, {})).toEqual({ unit: 'usd' as const, agent: null, session: 5, phase: null })
  expect([...notifyKindsOf(flow)]).toEqual(['gate', 'budget'])
  expect([...notifyKindsOf(undefined)]).toEqual(['gate', 'failed', 'phase-done', 'budget'])
  expect([...notifyKindsOf({ notify: 'none' })]).toEqual([])
})

test('conditions name each gate, failure, finished phase and budget level once; the glance sums it up', async () => {
  const plan = parsePlan('# P\n\n## Phase 1: A\n- [x] 1.1 One\n- [ ] 1.G GATE Approve\n\n## Phase 2: B\n- [x] 2.1 Done\n')
  const run = { ...newRun({ id: 'a', description: '[1.1] x', type: 't', model: 'm', now: 0, stepId: '1.1' }), costUsd: 1.7 }
  const failed = { ...newRun({ id: 'b', description: 'y', type: 't', model: 'm', now: 0, stepId: null }), status: 'failed' as const }
  const found = conditions(plan, [run, failed], 21, { unit: 'usd' as const, agent: 2, session: 20, phase: 2 }, notifyKindsOf(undefined))
  expect([...found.keys()]).toEqual([
    'failed:b',
    'budget:agent:a:80',
    'budget:session:100',
    'gate:1.G',
    'phase:Phase 2: B',
    'budget:phase:Phase 1: A:80',
  ])
  expect(found.get('budget:session:100')).toBe('Session cost $21.00 is over its $20 budget')
  expect(glanceText(plan, [{ ...run, status: 'running' }], 1.84, { unit: 'usd' as const, agent: 2, session: 20, phase: null })).toBe('○ idle · 2/3 · 1 agent · $1.84 of $20')
})

test('the update tool changes one checkbox, adds a note after the body, keeps CRLF, and never passes a gate', async () => {
  const text = '# P\r\n\r\n## Phase 1: A\r\n- [ ] 1.1 One\r\n  - what: x\r\n  - done:\r\n    - [ ] y\r\n- [ ] 1.G GATE Approve\r\n'
  const doing = applyUpdate(text, { step: '1.1', status: 'blocked', note: 'waiting on the API' })
  expect(doing).toEqual({
    text: '# P\r\n\r\n## Phase 1: A\r\n- [!] 1.1 One\r\n  - what: x\r\n  - done:\r\n    - [ ] y\r\n  - note: waiting on the API\r\n- [ ] 1.G GATE Approve\r\n',
    line: 4,
    was: 'todo',
  })
  expect(applyUpdate(text, { step: '1.G', status: 'done' })).toEqual({ error: '1.G is a gate: the person passes it. Ask them, or set it to review.' })
  expect(applyUpdate(text, { step: '1.G', status: 'review' })).toMatchObject({ line: 8 })
  expect(applyUpdate(text, { step: '9.9', status: 'done' })).toEqual({ error: 'No step 9.9 in the plan.' })
  expect(applyUpdate(text, { step: '1.1', status: 'finished' as never })).toMatchObject({ error: expect.stringContaining('Unknown status') })
})

/** A v2 project whose files can be written, with notifications, status line and tool registration recorded. */
function signalled(on: On, usd: { value: number }) {
  const world = v2(on)
  const told = { notes: [] as string[], titles: [] as (string | undefined)[], status: [] as string[], tools: [] as { name: string; isDeferred?: boolean }[] }
  on('fs.write', (_, e) => {
    world.files[e.path.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '')] = e.text
    return { value: undefined }
  })
  on('ui.notify', (_, e) => {
    told.notes.push(e.text)
    told.titles.push(e.title)
    return { value: { isSent: true, channel: 'client' } }
  })
  on('ui.status', (_, e) => {
    told.status.push(e.text ?? '')
    return { value: undefined }
  })
  on('tool.register', (_, e) => {
    told.tools.push({ name: e.name, isDeferred: e.isDeferred })
    return { value: { tool: `mcp__task-hound__${e.name}` } }
  })
  on('session.usage', () => ({ value: { startedAt: 0, context: { used: 0, total: 0 }, rateLimits: [], cost: { usd: usd.value } } as never }))

  return { world, told }
}

test('what stands at start is not notified; what comes after is, once', async ($, on) => {
  const clock = mock.clock(on)
  const usd = { value: 3 }
  const { world, told } = signalled(on, usd)
  await $.session.start({ cwd: '/proj', surface: 'desktop', isInteractive: true })
  expect(told.notes).toEqual([])

  // 6.2 and 6.3 finish; with 6.4 and 6.5 done too, gate 6.6 is all that is left in phase 6.
  world.files['/proj/.claude/task-hound-plan.md'] = V2_PLAN.replace('- [/] 6.2', '- [x] 6.2').replace('- [?] 6.3', '- [x] 6.3').replace('- [ ] 6.4', '- [x] 6.4').replace('- [ ] 6.5', '- [x] 6.5')
  world.mtimeMs = 2
  await clock.advance(3000)
  expect(told.notes).toEqual(['Gate 6.6 waits on you: The person checks it'])
  expect(told.titles).toEqual(['Task-Hound'])

  usd.value = 17
  await clock.advance(15_000)
  expect(told.notes.at(-1)).toBe('Session cost $17.00 is 80% of its $20 budget')
  await clock.advance(15_000)
  expect(told.notes).toHaveLength(2)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /session/ }))?.text).toBe('$ ███░ $17.00 of $20 session (estimates)')
  await ui.unmount()
})

test('the update tool is registered deferred and writes the plan; the widget draws the glance', async ($, on) => {
  mock.clock(on)
  const { world, told } = signalled(on, { value: 0 })
  await $.session.start({ cwd: '/proj', surface: 'desktop', isInteractive: true })
  expect(told.tools).toEqual([{ name: 'update', isDeferred: true }])

  const ran = await $.tool.run({ tool: 'mcp__task-hound__update', step: '6.5', status: 'doing', note: 'started by the tool' } as never)
  expect(ran).toMatchObject({ result: '6.5 is now doing (was todo), line 26 of /proj/.claude/task-hound-plan.md. Note added.' })
  expect(world.files['/proj/.claude/task-hound-plan.md']).toContain('- [~] 6.5 Free step\n  - note: started by the tool\n- [ ] 6.6')
  const refused = await $.tool.run({ tool: 'mcp__task-hound__update', step: '6.6', status: 'done' } as never)
  expect(refused).toMatchObject({ result: '6.6 is a gate: the person passes it. Ask them, or set it to review.' })

  const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, placement: 'widget' }, surface: 'desktop' })
  expect((await ui.find({ type: 'Text' }))?.text).toBe('▶ 6.2,6.5 · 1/9')
  await ui.unmount()
})

test('with updateVia tool the prompt points Claude at the tool; statusLine keeps the glance there', { options: { updateVia: 'tool', statusLine: true } }, async ($, on) => {
  mock.clock(on)
  const { told } = signalled(on, { value: 0 })
  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })
  const composed = await $.prompt.compose({
    model: 'claude-opus-5-5',
    promptModel: 'claude-opus-5-5',
    surfaces: ['vscode'],
    tools: ['Edit'],
    outputStyle: null,
    traits: [],
  })
  expect(composed.sections.find(one => one.id === 'task-hound:plan')?.text).toContain('call mcp__task-hound__update (load it with ToolSearch)')
  expect(told.status.at(-1)).toBe('▶ 6.2 · 1/9')
})

// ── Templates, report, history (phase 12) ──

test('every template parses, with its gates and dependencies pointing at steps that exist', async () => {
  for (const name of TEMPLATE_NAMES) {
    const plan = parsePlan(template(name, 'Demo'))
    expect(plan.title).toBe('Demo')
    expect(plan.meta['budget.session']).toBe('20')
    const steps = plan.phases.flatMap(phase => phase.steps)
    expect(steps.length).toBeGreaterThan(4)
    expect(steps.some(step => step.isGate)).toBe(true)
    const ids = new Set(steps.map(step => step.id))
    for (const step of steps) for (const dep of step.deps) expect(ids.has(dep)).toBe(true)
  }
})

test('history: moves between parses, runs kept by id, timings and costs', async () => {
  const before = parsePlan('# P\n## A\n- [ ] 1.1 One est:30m\n- [ ] 1.2 Two\n')
  const doing = parsePlan('# P\n## A\n- [~] 1.1 One est:30m\n- [ ] 1.2 Two\n')
  const done = parsePlan('# P\n## A\n- [x] 1.1 One est:30m\n- [ ] 1.2 Two\n')
  expect(movesBetween(null, before, 0)).toEqual([])
  let kept = withMoves(EMPTY_HISTORY, movesBetween(before, doing, 1000))
  kept = withMoves(kept, movesBetween(doing, done, 1000 + 45 * 60_000))
  expect(kept.moves).toEqual([
    { id: '1.1', from: 'todo', to: 'doing', at: 1000 },
    { id: '1.1', from: 'doing', to: 'done', at: 1000 + 45 * 60_000 },
  ])
  const step = done.phases[0]?.steps[0]
  expect(step && timingOf(kept, step)).toEqual({ since: 1000 + 45 * 60_000, cycleMs: 45 * 60_000, estimateMs: 30 * 60_000 })

  const run = { ...newRun({ id: 'a', description: '[1.1] x', type: 't', model: 'm', now: 5, stepId: '1.1' }), costUsd: 0.4 }
  kept = withRuns(withRuns(kept, [run]), [{ ...run, costUsd: 0.6 }])
  expect(kept.runs).toHaveLength(1)
  expect(costOf(kept, new Set(['1.1']))).toEqual({ usd: 0.6, runs: 1 })
  expect([estimateMs('2h'), estimateMs('1d'), estimateMs('soon')]).toEqual([7_200_000, 28_800_000, null])
  expect([duration(30_000), duration(12 * 60_000), duration(190 * 60_000), duration(52 * 3_600_000)]).toEqual(['<1m', '12m', '3h10m', '2d4h'])
})

test('/task-hound init writes a template where the plan belongs, and never over one', async ($, on) => {
  mock.clock(on)
  const world = project(on, {})
  on('fs.write', (_, e) => {
    world.files[e.path.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '')] = e.text
    return { value: undefined }
  })
  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })

  const bad = await $.command.run({ command: 'task-hound', args: 'init kanban', ...TYPED })
  expect(bad.text).toBe('No template "kanban". Templates: feature, bugfix, release, refactor, research, coordinator-workers.')
  const made = await $.command.run({ command: 'task-hound', args: 'init bugfix Login loop', ...TYPED })
  // Then the CLAUDE.md offer (22.1): no one answers it here, so CLAUDE.md is left as it is.
  expect(made.text?.split('\n')[0]).toBe("Wrote a bugfix plan to /proj/.claude/task-hound-plan.md. Fill in each step's what:, files: and run: bullets, or ask Claude to.")
  expect(world.files['/proj/.claude/task-hound-plan.md']).toContain('# Login loop')
  const ui = await $.ui.mount({ ...PANE, surface: 'vscode' })
  expect(await shows(ui, 'Phase 1: Reproduce')).toBe(true)
  expect(await planLinkFile(ui)).toBe('task-hound-plan.md')
  await ui.unmount()

  const again = await $.command.run({ command: 'task-hound', args: 'init feature', ...TYPED })
  expect(again.text).toContain('A plan already exists at /proj/.claude/task-hound-plan.md; init never overwrites one.')
  expect(world.files['/proj/.claude/task-hound-plan.md']).toContain('# Login loop')
})

/** A v2 project with a $.store that outlives "sessions" the test runs one after another. */
function remembering(on: On, store: Map<string, unknown>) {
  const world = v2(on)
  on('store.get', (_, e) => ({ value: store.get(e.key) }))
  on('store.set', (_, e) => {
    store.set(e.key, JSON.parse(JSON.stringify(e.value)))
    return { value: undefined }
  })
  on('fs.write', (_, e) => {
    world.files[e.path.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '')] = e.text
    return { value: undefined }
  })
  on('agent.spawn', () => ({ model: 'claude-sonnet-5-5', agentId: 'a1' }))
  on('agent.list', () => ({ value: [{ ...agentInfo('a1', 'running'), description: '[6.5] free step', cost: { usd: 0.75 } }] }))
  on('agent.report', (_, e) => ({ text: e.text }))

  return world
}

test('a step remembers when it moved and what its agents cost, and the store keeps it for the next session', async ($, on) => {
  const clock = mock.clock(on)
  const store = new Map<string, unknown>()
  const world = remembering(on, store)
  await $.session.start({ cwd: '/proj', surface: 'desktop', isInteractive: true })

  // 6.5 starts, an agent works on it, then it is done 50 minutes later.
  world.files['/proj/.claude/task-hound-plan.md'] = V2_PLAN.replace('- [ ] 6.5', '- [~] 6.5')
  world.mtimeMs = 2
  await clock.advance(3000)
  await $.agent.spawn({ ...SPAWN, description: '[6.5] free step' })
  await clock.advance(5000)
  await $.agent.report({ agentId: 'a1', subagentType: 'general-purpose', provider: { plugin: 'engine', tier: 'core' }, status: 'completed', text: 'done' })
  await clock.advance(50 * 60_000)
  world.files['/proj/.claude/task-hound-plan.md'] = V2_PLAN.replace('- [ ] 6.5', '- [x] 6.5')
  world.mtimeMs = 3
  await clock.advance(3000)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'step:6.5' })
  const card = (await ui.find({ key: 'card:6.5' }))?.text ?? ''
  expect(card).toMatch(/timedone for <1m · cycle 50m/)
  expect(card).toContain('cost$0.75 over 1 agent run (all sessions)')
  await ui.unmount()

  const kept = store.get('history:/proj/.claude/task-hound-plan.md') as { moves: unknown[]; runs: { costUsd: number }[] }
  expect(kept.moves).toHaveLength(2)
  expect(kept.runs.map(run => run.costUsd)).toEqual([0.75])

  const day = await $.command.run({ command: 'task-hound', args: 'report day', ...TYPED })
  expect(day.text).toContain('## Done today\n- [x] 6.5 Free step (cycle 50m, $0.75 over 1 run)')
  const phase = await $.command.run({ command: 'task-hound', args: 'report phase', ...TYPED })
  expect(phase.text).toContain('## Phase 6: Plan format: 2/6, doing, $0.75 over 1 agent runs')
  const unknown = await $.command.run({ command: 'task-hound', args: 'report week', ...TYPED })
  expect(unknown.text).toBe('Reports: day, phase, all.')
})

test('cost per step survives a restart: a new session reads it back from the store', async ($, on) => {
  mock.clock(on)
  const store = new Map<string, unknown>([
    [
      'history:/proj/.claude/task-hound-plan.md',
      {
        moves: [{ id: '6.1', from: 'doing', to: 'done', at: 1 }],
        runs: [
          { id: 'old1', stepId: '6.1', description: '[6.1] earlier', startedAt: 0, endedAt: 1, costUsd: 1.25, tokens: 9, outcome: 'completed' },
          { id: 'old2', stepId: '6.1', description: '[6.1] again', startedAt: 0, endedAt: 1, costUsd: 0.5, tokens: 9, outcome: 'completed' },
        ],
      },
    ],
  ])
  remembering(on, store)
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'step:6.1' })
  expect((await ui.find({ key: 'card:6.1' }))?.text).toContain('cost$1.75 over 2 agent runs (all sessions)')
  await ui.unmount()
})

// ── Adopting existing plans (phase 15) ──

const MESSY = [
  '﻿# Legacy plan',
  '',
  'Intro paragraph.',
  '',
  '## Milestone A',
  '### Backend',
  '- [x] Set up the repo',
  '\t- note with a tab',
  '- [>] Odd mark step',
  '- [ ] GATE Sign off',
  '1. Numbered thing',
  '2. [x] Numbered done',
  '| col | col |',
  '  - [ ] indented checkbox outside',
  '```',
  '- [ ] 9.9 not a step, in a fence',
  '```',
  '## Phase 2: B',
  '- [ ] 2.1 Has id dep:9.9',
  '- [ ] 2.1 Dup id',
  '- [ ] Needs id',
  '',
].join('\r\n')

test('check accounts for every line of a messy plan and lists its problems, changing nothing', async () => {
  const check = checkPlan(MESSY)
  expect(check.lines).toBe(22)
  expect(Object.values(check.counts).reduce((a, b) => a + b, 0)).toBe(22)
  expect([check.steps, check.stepsWithoutId]).toEqual([6, 4])
  expect(check.problems.map(p => `${p.line}: ${p.text.split(/[:;(]/)[0]}`)).toEqual([
    '7: step has no id',
    '9: step has no id',
    '9: mark [>] is not a Task-Hound status',
    '10: step has no id',
    '11: a numbered item, shown as a note, not a step ',
    '12: a numbered item, shown as a note, not a step ',
    '13: a table row, shown as a note',
    '14: a checkbox Task-Hound does not read as a step ',
    '15: lines 15-17',
    '19: dep',
    '20: id 2.1 is used again ',
    '21: step has no id',
  ])
  const text = checkReport('/p/PLAN.md', check)
  expect(text).toContain('Every line is accounted for. Task-Hound only read the file; nothing was changed.')
  // The subheading is now a note the pane shows.
  expect(parsePlan(MESSY).phases[0]?.notes).toContain('Backend')
})

test('ids go in front of step text only; CRLF, BOM, tabs and every other line stay byte for byte', async () => {
  const made = addIds(MESSY)
  expect(made.added).toEqual([
    { line: 7, id: '1.1' },
    { line: 9, id: '1.2' },
    { line: 10, id: '1.G' },
    { line: 21, id: '2.2' },
  ])
  const expected = MESSY.replace('- [x] Set up', '- [x] 1.1 Set up')
    .replace('- [>] Odd', '- [>] 1.2 Odd')
    .replace('- [ ] GATE Sign', '- [ ] GATE 1.G Sign')
    .replace('- [ ] Needs id', '- [ ] 2.2 Needs id')
  expect(made.text).toBe(expected)
  // Each id reads back as the step's id, and the gate stays a gate.
  const steps = parsePlan(made.text).phases.flatMap(phase => phase.steps)
  expect(steps.map(step => [step.id, step.isGate])).toEqual([
    ['1.1', false],
    ['1.2', false],
    ['1.G', true],
    ['2.1', false],
    ['2.1', false],
    ['2.2', false],
  ])
  // A second run finds nothing to do.
  expect(addIds(made.text).added).toEqual([])

  const numbered = addIds(MESSY, true)
  expect(numbered.converted.map(one => one.line)).toEqual([11, 12])
  expect(numbered.text).toContain('\r\n- [ ] 1.3 Numbered thing\r\n- [x] 1.4 Numbered done\r\n')
  // A tampered result is caught.
  expect(() => proveIds(MESSY, { ...made, text: made.text.replace('Intro paragraph.', 'Intro.') })).toThrow()
})

/** A project with an existing plan at docs/PLAN.md and a store for history. */
function legacy(on: On) {
  const world = project(on, { '/proj/docs/PLAN.md': MESSY })
  on('fs.write', (_, e) => {
    world.files[e.path.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '')] = e.text
    return { value: undefined }
  })
  return world
}

test('/task-hound adopt writes a new task-hound-plan.md, leaves the source alone, and never overwrites', async ($, on) => {
  mock.clock(on)
  const world = legacy(on)
  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })

  await $.command.run({ command: 'task-hound', args: 'docs/PLAN.md', ...TYPED })
  const checked = await $.command.run({ command: 'task-hound', args: 'check', ...TYPED })
  expect(checked.text).toContain('# Plan check: /proj/docs/PLAN.md')

  const adopted = await $.command.run({ command: 'task-hound', args: 'adopt docs/PLAN.md', ...TYPED })
  expect(adopted.text).toContain('Adopted /proj/docs/PLAN.md as /proj/.claude/task-hound-plan.md. The source is untouched.')
  expect(adopted.text).toContain('All 22 source lines are kept, in order. Changes: 4 ids added, 3 lines of front matter and title put on top.')
  expect(world.files['/proj/docs/PLAN.md']).toBe(MESSY)
  const made = world.files['/proj/.claude/task-hound-plan.md'] ?? ''
  expect(made.startsWith('﻿---\r\nadopted-from: /proj/docs/PLAN.md\r\n---\r\n# Legacy plan')).toBe(true)
  // The pane followed the plan to its new home.
  const ui = await $.ui.mount({ ...PANE, surface: 'vscode' })
  expect(await shows(ui, 'Milestone A')).toBe(true)
  expect(await planLinkFile(ui)).toBe('task-hound-plan.md')
  await ui.unmount()

  const again = await $.command.run({ command: 'task-hound', args: 'adopt docs/PLAN.md', ...TYPED })
  expect(again.text).toContain('already exists; adopt never overwrites')
  const self = await $.command.run({ command: 'task-hound', args: 'adopt .claude/task-hound-plan.md', ...TYPED })
  expect(self.text).toContain("is already Task-Hound's plan file")
})

test('/task-hound ids adds ids in place after a backup, and only once', async ($, on) => {
  const clock = mock.clock(on)
  await clock.set(Date.UTC(2026, 11, 1, 9, 30))
  const world = legacy(on)
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'task-hound', args: 'docs/PLAN.md', ...TYPED })

  const ran = await $.command.run({ command: 'task-hound', args: 'ids', ...TYPED })
  expect(ran.text).toContain('Added 4 ids to /proj/docs/PLAN.md; no other line changed. The file as it was is at /proj/docs/task-hound-backups/PLAN-2026-12-01T09-30-00.md.')
  expect(world.files['/proj/docs/task-hound-backups/PLAN-2026-12-01T09-30-00.md']).toBe(MESSY)
  expect(world.files['/proj/docs/PLAN.md']).toBe(addIds(MESSY).text)
  const twice = await $.command.run({ command: 'task-hound', args: 'ids', ...TYPED })
  expect(twice.text).toBe('Every step already has an id. Nothing written.')
})

test('the prompt section tells Claude the plan is the person\'s document', async ($, on) => {
  mock.clock(on)
  v2(on)
  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })
  const composed = await $.prompt.compose({
    model: 'claude-opus-5-5',
    promptModel: 'claude-opus-5-5',
    surfaces: ['vscode'],
    tools: ['Edit'],
    outputStyle: null,
    traits: [],
  })
  expect(composed.sections.find(one => one.id === 'task-hound:plan')?.text).toContain('never reword, reorder, renumber or delete existing lines')
})

// ── The header: project name and plan link, labels, sizes, phase bar, pinning ──

test('projectOf names the folder that holds .claude, else the plan\'s folder; fileUrl encodes each segment', () => {
  expect(projectOf('C:\\Users\\a\\!!!My Code\\demo\\.claude\\tracker.md')).toBe('demo')
  expect(projectOf('/proj/.claude/task-hound-plan.md')).toBe('proj')
  expect(projectOf('/home/a/work/app/.claude/task-hound-plan.md')).toBe('app')
  // No .claude folder: the plan's own folder; a plan at a drive root or a bare name has none, so it is "Plan".
  expect(projectOf('/proj/docs/plan.md')).toBe('docs')
  expect(projectOf('plan.md')).toBe('Plan')
  expect(projectOf('')).toBe('Plan')
  expect(projectOf('C:\\plan.md')).toBe('Plan')
  expect(projectOf('/.claude/task-hound-plan.md')).toBe('Plan')

  // The space and `!` are encoded (a `!` or `(` would end a Markdown link early); the drive letter keeps its colon.
  expect(fileUrl('C:\\Users\\a\\!!!My Code\\demo\\.claude\\tracker.md')).toBe(
    'file:///C:/Users/a/%21%21%21My%20Code/demo/.claude/tracker.md',
  )
  expect(fileUrl('/proj/.claude/task-hound-plan.md')).toBe('file:///proj/.claude/task-hound-plan.md')
  expect(fileUrl("/a/(b) it's*/x.md")).toBe('file:///a/%28b%29%20it%27s%2A/x.md')
  expect(fileUrl('\\\\srv\\share\\my plan.md')).toBe('file://srv/share/my%20plan.md')
  expect(fileUrl('/my plans/#1/a&b.md')).toBe('file:///my%20plans/%231/a%26b.md')
})

test('SEE PLAN beside the title opens the plan in the editor; nothing on mobile', async ($, on) => {
  mock.clock(on)
  v2(on)
  const ran: string[][] = []
  on('process.run', (_, e) => {
    ran.push([...e.argv])
    // Bare `code` cannot start here (as on Windows); through cmd it can.
    if (e.argv[0] === 'code') throw new Error('ENOENT')
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })

  for (const surface of ['vscode', 'desktop', 'terminal'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    const button = await ui.find({ key: 'plan-link:/proj/.claude/task-hound-plan.md' })
    expect(button?.type).toBe('Button')
    expect(button?.text).toBe('SEE PLAN')
    expect(await ui.find({ type: 'Markdown', text: /↗/ })).toBeUndefined()
    expect(await projectName(ui, 'proj')).toBe(true)
    // The file's name is not shown, nor the plan's `# title`.
    expect(await ui.find({ type: 'Text', text: /task-hound-plan\.md/ })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /Task-Hound v2/ })).toBeUndefined()
    await ui.unmount()
  }

  const ui = await $.ui.mount({ ...PANE, surface: 'vscode' })
  ran.length = 0
  await ui.press({ key: 'plan-link:/proj/.claude/task-hound-plan.md' })
  const opened = ran.filter(argv => argv.includes('-r'))
  expect(opened).toEqual([
    ['code', '-r', '/proj/.claude/task-hound-plan.md'],
    ['cmd', '/c', 'code', '-r', '/proj/.claude/task-hound-plan.md'],
  ])
  await ui.unmount()

  // Mobile opens no file: the project name alone.
  const mobile = await $.ui.mount({ ...PANE, surface: 'mobile' })
  expect(await planLinkFile(mobile)).toBeUndefined()
  expect(await projectName(mobile, 'proj')).toBe(true)
  await mobile.unmount()
})

test('the main progress bar sits in the title row, beside the project name', async ($, on) => {
  mock.clock(on)
  v2(on)
  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })

  for (const surface of SURFACES) {
    const ui = await $.ui.mount(dock(surface, 40))
    const header = (await treeOf(ui)).children[0] as Drawn
    expect(header.props?.key).toBe('header')
    const titleRow = header.children?.[0] as Drawn
    expect(titleRow.type).toBe('Box')
    expect(titleRow.props?.flexDirection).toBe('row')
    const parts = (titleRow.children ?? []).map(plainOf)
    expect(parts).toHaveLength(2)
    expect(parts[0]).toContain('proj')
    // 11 cells at most.
    expect(parts[1]).toMatch(/^[█░]{1,11} 1\/9 · 11%$/)
    await ui.unmount()
  }
})

test('the header labels say WORKING, ❗ NEEDS YOU and UP NEXT; a step row says ← next, and ❗ where it needs the person', async ($, on) => {
  mock.clock(on)
  v2(on)
  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })

  for (const surface of ['terminal', 'vscode'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: 'WORKING ' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: '❗ NEEDS YOU' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: 'UP NEXT ' })).toBeDefined()
    // The old glyph labels are gone.
    for (const old of [/▶ now/, /◆ you/, /○ next/, /← needs you/]) expect(await ui.find({ type: 'Text', text: old })).toBeUndefined()
    // A step in review is the person's: its row ends in a red ❗; a step in progress has none.
    const review = await ui.find({ key: 'row:6.3' })
    expect(review?.text).toMatch(/Review me ?❗$/)
    expect(review?.text).not.toContain('needs you')
    const mark = (await ui.findAll({ type: 'Text', text: '❗' })).find(one => one.text === ' ❗' && one.props.color === TINT.needsMark)
    expect(mark).toBeDefined()
    expect((await ui.find({ key: 'row:6.2' }))?.text).not.toContain('❗')
    // The next step to take says so.
    expect((await ui.find({ key: 'row:6.5' }))?.text).toContain('← next')
    await ui.unmount()
  }
})

test('the WORKING entry is TINT.workingText and several steps in progress join with " · "; NEEDS YOU is TINT.needsMark, its entries TINT.needsText', async ($, on) => {
  mock.clock(on)
  v2(on)
  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })

  const textsOf = async (ui: Probe, text: string) => (await ui.findAll({ type: 'Text', text })).filter(one => one.text === text)

  // One step in progress: its id and text.
  const single = await $.ui.mount({ ...PANE, surface: 'vscode' })
  expect((await textsOf(single, '6.2 Tokens')).map(one => one.props.color)).toEqual([TINT.workingText])
  expect((await textsOf(single, '6.3 in review · 7.2 blocked')).map(one => one.props.color)).toEqual([TINT.needsText])
  const label = await textsOf(single, '❗ NEEDS YOU')
  expect(label.map(one => one.props.color)).toEqual([TINT.needsMark])
  expect(label[0]?.props.weight).toBe('bold')
  await single.unmount()
})

test('several steps in progress read "1.1 · 1.2", not a comma list', async ($, on) => {
  mock.clock(on)
  project(on, {
    '/proj/.claude/task-hound-plan.md': '# P\n\n## Phase 1: A\n- [~] 1.1 First\n- [~] 1.2 Second\n- [?] 1.3 Look\n- [!] 1.4 Stuck\n',
  })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const working = (await ui.findAll({ type: 'Text', text: '1.1 · 1.2' })).filter(one => one.text === '1.1 · 1.2')
  expect(working.map(one => one.props.color)).toEqual([TINT.workingText])
  expect(await ui.find({ type: 'Text', text: '1.1, 1.2' })).toBeUndefined()
  const needs = (await ui.findAll({ type: 'Text', text: '1.3 in review · 1.4 blocked' })).filter(one => one.text === '1.3 in review · 1.4 blocked')
  expect(needs.map(one => one.props.color)).toEqual([TINT.needsText])
  const label = (await ui.findAll({ type: 'Text', text: '❗ NEEDS YOU' })).filter(one => one.text === '❗ NEEDS YOU')
  expect(label.map(one => one.props.color)).toEqual([TINT.needsMark])
  await ui.unmount()
})

test('a phase whose gate is ready says ❗ in its count (TINT.needsMark), open or closed', async ($, on) => {
  mock.clock(on)
  project(on, { '/proj/.claude/task-hound-plan.md': '# P\n\n## Phase 1: A\n- [x] 1.1 One\n- [ ] 1.G GATE Approve\n\n## Phase 2: B\n- [ ] 2.1 Later\n' })
  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'vscode' })
  expect((await ui.find({ type: 'Text', text: /1\/2 · ❗/ }))?.text).toMatch(/^█+░+ 1\/2 · ❗$/)
  expect(await ui.find({ type: 'Text', text: /needs you/ })).toBeUndefined()
  expect((await ui.find({ key: 'row:1.G' }))?.text).toMatch(/Approve ?❗$/)
  await ui.press({ key: 'phase:0' })
  expect((await ui.find({ key: 'phase:0' }))?.text).toBe('› ▶')
  expect((await ui.find({ key: 'phase-line:0' }))?.text).toMatch(/^› ▶ ?Phase 1: A 1\/2 ❗$/)
  const mark = (await ui.findAll({ type: 'Text', text: '❗' })).find(one => one.text === ' ❗')
  expect(mark?.props.color).toBe(TINT.needsMark)
  // Phase 2 has no gate waiting.
  expect((await ui.find({ key: 'phase-line:1' }))?.text).not.toContain('❗')
  await ui.unmount()
})

// ── The restyle: step rows, phase colors, tabs, spacing, the agents tint ──

const LONG_STEP =
  'Wire the retry guard through the sweep exception and the monitor check so a failed poll never marks the gateway healthy while the vendor plugin is still forking'

const ROWS_PLAN = `# P

## Phase 1: Rows
- [x] 1.1 Done thing @claude est:2h
  - done:
    - [x] one
    - [ ] two
- [~] 1.2 ${LONG_STEP} @claude est:2h
  - done:
    - [x] first
    - [ ] second
- [?] 1.3 Review me
- [ ] 1.4 Waits dep:1.2
- [ ] 1.5 Next one
- [ ] 1.G GATE Approve
`

test('a step row: the Button holds only the marker, glyph, gate and id; the text and chips wrap beside it in the row', async ($, on) => {
  const clock = mock.clock(on)
  const t0 = Math.floor(clock.now() / 1000)
  const world = project(on, { '/proj/.claude/task-hound-plan.md': ROWS_PLAN.replace('- [~] 1.2', '- [ ] 1.2') })
  on('process.run', (_, e) => {
    const argv = e.argv.join(' ')
    const stdout = argv.includes(' status ')
      ? '# branch.head main\n'
      : argv.startsWith('git log')
        ? logOf([{ hash: '1'.repeat(40), at: t0 - 60, subject: 'guard [1.2]' }])
        : ''
    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })
  // 1.2 goes in progress: the pane learns when.
  world.files['/proj/.claude/task-hound-plan.md'] = ROWS_PLAN
  world.mtimeMs = 9
  await clock.advance(3000)

  for (const surface of ['terminal', 'vscode'] as const) {
    const ui = await $.ui.mount(dock(surface, 60))
    // The Button: marker, glyph, id (a gate adds its ◆). Never the step's text.
    expect((await ui.find({ key: 'step:1.2' }))?.text).toBe('› ▶ 1.2')
    expect((await ui.find({ key: 'step:1.1' }))?.text).toBe('› ✓ 1.1')
    expect((await ui.find({ key: 'step:1.G' }))?.text).toBe('› ○ ◆ 1.G')
    for (const key of ['step:1.1', 'step:1.2', 'step:1.3', 'step:1.4', 'step:1.5', 'step:1.G']) {
      const button = await ui.find({ key })
      expect(button?.type).toBe('Button')
      expect(button?.text.length).toBeLessThan(12)
    }

    // The row: [Box [Button], Box [Text: the step's text and its chips]].
    const row = await ui.find({ key: 'row:1.2' })
    const line = row?.children[0] as { type: string; props: Record<string, unknown>; children: Drawn[] }
    expect(line.type).toBe('Box')
    expect(line.props.flexDirection).toBe('row')
    expect(line.children).toHaveLength(2)
    expect(line.children[0]?.props?.flexShrink).toBe(0)
    expect((line.children[0]?.children?.[0] as Drawn).type).toBe('Button')
    expect((line.children[0]?.children?.[0] as Drawn).props?.key).toBe('step:1.2')
    const beside = line.children[1] as Drawn
    expect(beside.props?.flexShrink).toBe(1)
    const text = beside.children?.[0] as Drawn
    expect(text.type).toBe('Text')
    const sideText = plainOf(text)
    // The long text sits outside the Button, whole.
    expect(sideText).toContain(LONG_STEP)
    expect(plainOf(line.children[0] as Drawn)).not.toContain('Wire the retry')
    // The chips follow it: owner, estimate, checks, since, commits.
    expect(sideText).toContain('@claude')
    expect(sideText).toContain('2h')
    expect(sideText).toContain('☑1/2')
    expect(sideText).toContain('<1m')
    expect(sideText).toContain('◈1')

    expect((await ui.find({ key: 'row:1.4' }))?.text).toContain('⧗1.2')
    expect((await ui.find({ key: 'row:1.5' }))?.text).toContain('← next')
    expect((await ui.find({ key: 'row:1.3' }))?.text).toMatch(/Review me ?❗$/)
    // A press on the Button still opens the card.
    await ui.press({ key: 'step:1.2' })
    expect((await ui.find({ key: 'step:1.2' }))?.text).toBe('▾ ▶ 1.2')
    expect(await ui.find({ key: 'card:1.2' })).toBeDefined()
    await ui.press({ key: 'step:1.2' })
    await ui.unmount()
  }
})

test('the phase colors: a green title when done; the card border orange while a step is doing, green when done, else blue', async ($, on) => {
  mock.clock(on)
  project(on, {
    '/proj/.claude/task-hound-plan.md': '# P\n\n## Phase 1: Shipped\n- [x] 1.1 A\n\n## Phase 2: Working\n- [~] 2.1 B\n\n## Phase 3: Later\n- [ ] 3.1 C\n',
  })
  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })

  const ui = await $.ui.mount(dock('vscode', 60))
  const titleOf = async (title: string) => (await ui.findAll({ type: 'Text', text: title })).find(one => one.text === title)
  // Phase 2 is current and has a step doing: an orange card. Phase 1, done and closed: a green title in its row.
  expect((await ui.find({ key: 'phase-card:1' }))?.props.borderColor).toBe(TINT.phaseWorking)
  expect((await titleOf('Phase 1: Shipped'))?.props.color).toBe(TINT.phaseDoneTitle)
  expect((await titleOf('Phase 3: Later'))?.props.color).toBeUndefined()
  expect(TINT.phaseDoneTitle).not.toBe(TINT.phaseWorking)

  // A phase with nothing doing is a blue card.
  await ui.press({ key: 'phase:2' })
  expect((await ui.find({ key: 'phase-card:2' }))?.props.borderColor).toBe(TINT.phaseOpen)
  expect((await titleOf('Phase 3: Later'))?.props.color).toBeUndefined()
  // A done phase opened: a green card ('success'), the title still the done green, and bold.
  await ui.press({ key: 'phase:0' })
  expect((await ui.find({ key: 'phase-card:0' }))?.props.borderColor).toBe('success')
  const open = await titleOf('Phase 1: Shipped')
  expect(open?.props.color).toBe(TINT.phaseDoneTitle)
  expect(open?.props.weight).toBe('bold')
  // The Button holds "▾ ✓" alone; the title is its sibling.
  expect((await ui.find({ key: 'phase:0' }))?.text).toBe('▾ ✓')
  await ui.unmount()
})

test('an open phase with nothing doing and not done is blue, whatever its place in the plan', async ($, on) => {
  mock.clock(on)
  project(on, { '/proj/.claude/task-hound-plan.md': '# P\n\n## Phase 1: A\n- [x] 1.1 A\n- [ ] 1.2 B\n' })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })

  const ui = await $.ui.mount(dock('terminal', 60))
  expect((await ui.find({ key: 'phase-card:0' }))?.props.borderColor).toBe(TINT.phaseOpen)
  await ui.unmount()
})

test('the tabs: a row below the header on the terminal; half a row above and below elsewhere', async ($, on) => {
  mock.clock(on)
  v2(on)
  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })

  for (const surface of SURFACES) {
    const ui = await $.ui.mount(dock(surface, 40))
    const header = (await treeOf(ui)).children[0] as Drawn
    expect(header.props?.key).toBe('header')
    const tabs = (header.children ?? []).find(
      (child): child is Drawn => typeof child !== 'string' && (child.children ?? []).some(one => typeof one !== 'string' && one.props?.key === 'view:plan'),
    )
    expect(tabs?.type).toBe('Box')
    expect(tabs?.props?.flexDirection).toBe('row')
    if (surface === 'terminal') {
      expect(tabs?.props?.marginTop).toBe(1)
      expect(tabs?.props?.marginBottom).toBeUndefined()
    } else {
      expect(tabs?.props?.marginTop).toBe(0.5)
      expect(tabs?.props?.marginBottom).toBe(0.5)
    }
    await ui.unmount()
  }
})

test('the phases Box has a row above it, whatever the surface', async ($, on) => {
  mock.clock(on)
  v2(on)
  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })

  for (const surface of SURFACES) {
    const ui = await $.ui.mount(dock(surface, 40))
    const phases = await ui.find({ key: 'phases' })
    expect(phases?.type).toBe('Box')
    expect(phases?.props.marginTop).toBe(1)
    expect(phases?.props.flexDirection).toBe('column')
    await ui.unmount()
  }
})

// ── Pinning: the header and the agents stay, the plan scrolls between them ──

/** The pane as mounted in a dock of this size. */
const dock = (surface: (typeof SURFACES)[number], bodyRows: number, bodyColumns = 80) =>
  ({ ...PANE, surface, props: { ...PANE.props, bodyColumns, scroll: { offset: 0, bodyRows } } }) as const

/** What the person's wheel raises on the pane: `by` rows from `offset`. */
const wheel = (by: number, bodyRows = 30, offset = 0) =>
  ({
    component: 'Pane',
    requestId: 'task-hound',
    offset,
    by,
    bodyRows,
    contentRows: 120,
    origin: { kind: 'person' },
  }) as const

/** The drawn tree as plain data (`drawn()` types an engine-owned node too, which these trees never hold). */
type Tree = { type: string; props: Record<string, unknown>; children: (Tree | string)[] }
const treeOf = async (ui: { drawn: () => Promise<unknown> }) => (await ui.drawn()) as Tree
const keysOf = (tree: Tree) => tree.children.map(child => (typeof child === 'string' ? child : child.props.key))

/**
 * The engine answers `$.session.surfaces()`: the surfaces whose scrolls the pane hears. `world.surfaces` can change
 * mid-test; `world.passed` holds the `by` of each scroll the module handed on to the engine (next).
 */
function attached(on: On, surfaces: readonly string[]) {
  const world = { surfaces: [...surfaces], passed: [] as number[] }
  on('session.surfaces', () => ({ value: world.surfaces as never }))
  // Where the module hands a scroll on, the engine moves the window itself: nothing to do in a test but note it.
  on('ui.scroll', (_, e) => {
    world.passed.push(e.by)
    return {}
  })

  return world
}

/** Agents spawned for step 3.2, each its own id; `listed` is what `$.agent.list()` answers. */
function manyAgents(on: On) {
  const listed: AgentInfo[] = []
  on('agent.spawn', () => {
    const id = `a${listed.length + 1}`
    listed.push(agentInfo(id, 'running'))
    return { model: 'claude-sonnet-5-5', agentId: id }
  })
  on('agent.list', () => ({ value: listed }))
  on('tool.call', () => ({ result: {} }))
  on('agent.report', (_, e) => ({ text: e.text }))

  return listed
}

test('the first scroll pins the header; further scrolls move the plan under it, within its length', async ($, on) => {
  mock.clock(on)
  v2(on)
  attached(on, ['terminal'])
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })

  const rows = 24
  const ui = await $.ui.mount(dock('terminal', rows))
  await ui.press({ key: 'open-all' })
  // Before any scroll the engine owns the window: one tall tree, no fixed height.
  expect(await ui.find({ key: 'scroller' })).toBeUndefined()
  expect((await treeOf(ui)).props.height).toBeUndefined()

  // The first scroll switches pinning on and moves the plan by its `by`; the engine moves nothing.
  expect(await $.ui.scroll(wheel(1, rows))).toEqual({})
  const pinned = await treeOf(ui)
  expect(pinned.props.height).toBe(rows)
  // The header and the scroller: the plan has no agents footer.
  expect(keysOf(pinned)).toEqual(['header', 'scroller'])
  expect((await ui.find({ key: 'scrolled' }))?.props.marginTop).toBe(-1)
  expect(await ui.find({ key: 'window' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /↑ 1 row above/ })).toBeDefined()

  // Each later scroll moves the module's own offset by `by`.
  await $.ui.scroll(wheel(3, rows))
  expect((await ui.find({ key: 'scrolled' }))?.props.marginTop).toBe(-4)
  expect(await ui.find({ type: 'Text', text: /↑ 4 rows above/ })).toBeDefined()
  // Back up past the top stops at 0.
  await $.ui.scroll(wheel(-5, rows))
  expect((await ui.find({ key: 'scrolled' }))?.props.marginTop).toBe(-0)
  expect(await ui.find({ type: 'Text', text: /rows? above/ })).toBeUndefined()
  // Far down (moves short of a page) stops at the end of the plan, as the drawing estimated it: the body's rows
  // plus a tenth and two, less the room between the header and the footer.
  const body = (await ui.find({ key: 'scrolled' }))?.children[0] as never
  const room = rows - estimateRows(pinned.children[0] as never, 80) - (pinned.children[2] ? estimateRows(pinned.children[2] as never, 80) : 0)
  const lastOffset = Math.ceil(estimateRows(body, 80) * 1.1) + 2 - room
  expect(lastOffset).toBeGreaterThan(room)
  const moves = Math.ceil(lastOffset / (rows - 1)) + 1
  for (let move = 0; move < moves; move++) await $.ui.scroll(wheel(rows - 1, rows))
  const end = (await ui.find({ key: 'scrolled' }))?.props.marginTop as number
  expect(end).toBe(-lastOffset)
  expect(await ui.find({ type: 'Text', text: `↑ ${lastOffset} rows above` })).toBeDefined()
  await $.ui.scroll(wheel(rows - 1, rows))
  expect((await ui.find({ key: 'scrolled' }))?.props.marginTop).toBe(end)
  // A page key from the end goes back up by a window, not past the top.
  await $.ui.scroll(wheel(-10_000, rows))
  expect((await ui.find({ key: 'scrolled' }))?.props.marginTop).toBe(-(lastOffset - (room - 2)))

  // Another view starts at the top again.
  await ui.press({ key: 'view:agents' })
  expect((await ui.find({ key: 'scrolled' }))?.props.marginTop).toBe(-0)
  await ui.unmount()
})

test('pinned, the Git view\'s agents footer shows four at most', async ($, on) => {
  mock.clock(on)
  project(on, { '/proj/.claude/task-hound-plan.md': PLAN })
  attached(on, ['terminal'])
  // Six agents, each spawned for step 3.2 and each its own id.
  const listed: AgentInfo[] = []
  on('agent.spawn', () => {
    const id = `a${listed.length + 1}`
    listed.push(agentInfo(id, 'running'))
    return { model: 'claude-sonnet-5-5', agentId: id }
  })
  on('agent.list', () => ({ value: listed }))
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  for (let one = 0; one < 6; one++) await $.agent.spawn({ ...SPAWN, tool_use_id: `toolu_${one}` })

  const ui = await $.ui.mount(dock('terminal', 30))
  // The plan has no agents box; the Git view keeps the footer.
  expect(await ui.find({ key: 'agents' })).toBeUndefined()
  await ui.press({ key: 'view:git' })
  await $.ui.scroll(wheel(1, 30))
  const drawn = await treeOf(ui)
  expect(drawn.props.height).toBe(30)
  // header, scroller, agents: the footer is the last child of the pinned box.
  expect(keysOf(drawn)).toEqual(['header', 'scroller', 'agents'])
  const footer = await ui.find({ key: 'agents' })
  expect(footer?.text).toContain('▾ Agents · 6 running · 2 more in the Agents view')
  // The folding title, then four agent lines.
  expect(footer?.children).toHaveLength(5)
  await ui.unmount()
})

test('with pinHeader false, a scroll does not pin', { options: { pinHeader: false } }, async ($, on) => {
  mock.clock(on)
  v2(on)
  attached(on, ['terminal'])
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })

  const ui = await $.ui.mount(dock('terminal', 30))
  await $.ui.scroll(wheel(1, 30))
  await $.ui.scroll(wheel(3, 30))
  expect(await ui.find({ key: 'scroller' })).toBeUndefined()
  expect((await treeOf(ui)).props.height).toBeUndefined()
  await ui.unmount()
})

test('a pane under 16 rows, or not docked, is not pinned', async ($, on) => {
  mock.clock(on)
  v2(on)
  attached(on, ['terminal'])
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })

  const short = await $.ui.mount(dock('terminal', 12))
  await $.ui.scroll(wheel(1, 12))
  await $.ui.scroll(wheel(1, 12))
  expect(await short.find({ key: 'scroller' })).toBeUndefined()
  await short.unmount()

  // A tall pane's scroll switches pinning on for the surface; an inline pane there still draws the one tall tree.
  const tall = await $.ui.mount(dock('terminal', 30))
  await $.ui.scroll(wheel(1, 30))
  expect(await tall.find({ key: 'scroller' })).toBeDefined()
  await tall.unmount()
  const inline = await $.ui.mount({ ...dock('terminal', 30), props: { ...PANE.props, placement: 'inline', scroll: { offset: 0, bodyRows: 30 } } })
  expect(await inline.find({ key: 'scroller' })).toBeUndefined()
  expect((await treeOf(inline)).props.height).toBeUndefined()
  await inline.unmount()
})

test('pinning is per surface: a scroll pins the terminal only, and each surface keeps its own offset', async ($, on) => {
  mock.clock(on)
  v2(on)
  const engineWorld = attached(on, ['terminal', 'vscode'])
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })

  const terminal = await $.ui.mount(dock('terminal', 30))
  const vscode = await $.ui.mount(dock('vscode', 30))
  await terminal.press({ key: 'open-all' })
  const offsetOf = async (ui: Probe) => (await ui.find({ key: 'scrolled' }))?.props.marginTop

  // Among several surfaces the terminal sends the scroll: it pins, the webview keeps its tall tree.
  expect(await $.ui.scroll(wheel(2, 30))).toEqual({})
  expect(await offsetOf(terminal)).toBe(-2)
  expect((await treeOf(terminal)).props.height).toBe(30)
  expect(await vscode.find({ key: 'scroller' })).toBeUndefined()
  expect((await treeOf(vscode)).props.height).toBeUndefined()
  expect(engineWorld.passed).toEqual([])

  // Only the webview attached: its first scroll pins it, from the top; the terminal keeps its offset.
  engineWorld.surfaces = ['vscode']
  await $.ui.scroll(wheel(3, 30))
  expect(await offsetOf(vscode)).toBe(-3)
  expect((await treeOf(vscode)).props.height).toBe(30)
  expect(await offsetOf(terminal)).toBe(-2)

  // Both again: the terminal moves, the webview stays where it was.
  engineWorld.surfaces = ['terminal', 'vscode']
  await $.ui.scroll(wheel(4, 30))
  expect(await offsetOf(terminal)).toBe(-6)
  expect(await offsetOf(vscode)).toBe(-3)
  expect(engineWorld.passed).toEqual([])

  await terminal.unmount()
  await vscode.unmount()
})

test('several surfaces and none the terminal: the scroll goes to the engine and nothing pins', async ($, on) => {
  mock.clock(on)
  v2(on)
  const engineWorld = attached(on, ['vscode', 'desktop'])
  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })

  const vscode = await $.ui.mount(dock('vscode', 30))
  const desktop = await $.ui.mount(dock('desktop', 30))
  await $.ui.scroll(wheel(2, 30))
  await $.ui.scroll(wheel(5, 30))
  expect(engineWorld.passed).toEqual([2, 5])
  for (const ui of [vscode, desktop]) {
    expect(await ui.find({ key: 'scroller' })).toBeUndefined()
    expect((await treeOf(ui)).props.height).toBeUndefined()
  }
  await vscode.unmount()
  await desktop.unmount()
})

test('a page-size scroll moves the plan by a window less one, not by the body rows', async ($, on) => {
  mock.clock(on)
  v2(on)
  const engineWorld = attached(on, ['terminal'])
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })

  const rows = 24
  const ui = await $.ui.mount(dock('terminal', rows))
  await ui.press({ key: 'open-all' })
  for (const key of ['step:6.1', 'step:6.2', 'step:6.3']) await ui.press({ key })
  const offsetOf = async () => -((await ui.find({ key: 'scrolled' }))?.props.marginTop as number)

  await $.ui.scroll(wheel(1, rows))
  expect(await offsetOf()).toBe(1)
  // The window: the rows between the header and the footer, less the "rows above" line; a page is that less one.
  const pinned = await treeOf(ui)
  const room = rows - estimateRows(pinned.children[0] as never, 80) - (pinned.children[2] ? estimateRows(pinned.children[2] as never, 80) : 0)
  const page = room - 2
  expect(page).toBeGreaterThan(1)
  expect(page).toBeLessThan(rows)

  // Page down by exactly the body's rows, and by far more (End): both go down one page.
  await $.ui.scroll(wheel(rows, rows))
  expect(await offsetOf()).toBe(1 + page)
  await $.ui.scroll(wheel(60, rows))
  expect(await offsetOf()).toBe(1 + 2 * page)
  // Page up too; a move short of a page is taken as asked.
  await $.ui.scroll(wheel(-rows, rows))
  expect(await offsetOf()).toBe(1 + page)
  await $.ui.scroll(wheel(-(rows - 1), rows))
  expect(await offsetOf()).toBe(Math.max(0, 1 + page - (rows - 1)))
  expect(engineWorld.passed).toEqual([])
  await ui.unmount()
})

test('too little room under a pinned header: the pane draws whole, and the next scroll goes to the engine', async ($, on) => {
  mock.clock(on)
  project(on, { '/proj/.claude/task-hound-plan.md': PLAN })
  const engineWorld = attached(on, ['terminal'])
  manyAgents(on)
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  for (let one = 0; one < 4; one++) await $.agent.spawn({ ...SPAWN, tool_use_id: `toolu_${one}` })

  // 16 rows is tall enough to pin, but the header and a four-agent footer leave under 6 rows for the plan.
  const ui = await $.ui.mount(dock('terminal', 16))
  expect(await $.ui.scroll(wheel(1, 16))).toEqual({})
  expect(engineWorld.passed).toEqual([])
  expect(await ui.find({ key: 'scroller' })).toBeUndefined()
  expect((await treeOf(ui)).props.height).toBeUndefined()

  // The surface is in the pinned set, but its drawing is the unpinned one: the engine scrolls it.
  await $.ui.scroll(wheel(3, 16))
  await $.ui.scroll(wheel(-1, 16))
  expect(engineWorld.passed).toEqual([3, -1])
  expect(await ui.find({ key: 'scroller' })).toBeUndefined()
  await ui.unmount()

  // The same room with no agents leaves enough: the plan pins.
  const calm = await $.ui.mount(dock('terminal', 40))
  await $.ui.scroll(wheel(1, 40))
  expect(await calm.find({ key: 'scroller' })).toBeDefined()
  await calm.unmount()
})

test('pinned, a failed agent spawned first is still in the footer, and the more-count is right', async ($, on) => {
  mock.clock(on)
  project(on, { '/proj/.claude/task-hound-plan.md': PLAN })
  attached(on, ['terminal'])
  const listed = manyAgents(on)
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  for (let one = 0; one < 6; one++) await $.agent.spawn({ ...SPAWN, tool_use_id: `toolu_${one}` })
  // The first one fails; the five after it run on.
  listed[0] = agentInfo('a1', 'failed')
  await $.agent.report({ agentId: 'a1', subagentType: 'general-purpose', provider: { plugin: 'engine', tier: 'core' }, status: 'failed', text: 'boom' })

  const ui = await $.ui.mount(dock('terminal', 40))
  await ui.press({ key: 'view:git' })
  await $.ui.scroll(wheel(1, 40))
  const footer = await ui.find({ key: 'agents' })
  expect(keysOf(await treeOf(ui))).toEqual(['header', 'scroller', 'agents'])
  // Six agents, four shown: the failed one first, then the newest three.
  expect(footer?.children).toHaveLength(5)
  expect(footer?.text).toContain('▾ Agents · 5 running · ⚑ 1 · 2 more in the Agents view')
  expect(footer?.text).toContain('✗')
  expect((footer?.text.match(/⚑ failed/g) ?? []).length).toBe(1)
  expect((footer?.text.match(/●/g) ?? []).length).toBe(3)
  await ui.unmount()
})

test('pinned, a stalled agent spawned first is still in the footer, and the more-count is right', async ($, on) => {
  const clock = mock.clock(on)
  project(on, { '/proj/.claude/task-hound-plan.md': PLAN })
  attached(on, ['terminal'])
  manyAgents(on)
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await $.agent.spawn({ ...SPAWN, tool_use_id: 'toolu_first' })
  // Three quiet minutes make it stalled; the five that follow are new.
  await clock.advance(STALL_MS + 5000)
  for (let one = 0; one < 5; one++) await $.agent.spawn({ ...SPAWN, tool_use_id: `toolu_${one}` })
  await clock.advance(5000)

  const ui = await $.ui.mount(dock('terminal', 40))
  await ui.press({ key: 'view:git' })
  await $.ui.scroll(wheel(1, 40))
  const footer = await ui.find({ key: 'agents' })
  expect(footer?.children).toHaveLength(5)
  expect(footer?.text).toContain('▾ Agents · 6 running · ⚑ 1 · 2 more in the Agents view')
  expect((footer?.text.match(/⚑ stalled 3m/g) ?? []).length).toBe(1)
  await ui.unmount()
})

test('pinned, the Git view ends in the agents footer and the Agents view has none', async ($, on) => {
  mock.clock(on)
  project(on, { '/proj/.claude/task-hound-plan.md': PLAN })
  attached(on, ['terminal'])
  manyAgents(on)
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  for (let one = 0; one < 2; one++) await $.agent.spawn({ ...SPAWN, tool_use_id: `toolu_${one}` })

  const ui = await $.ui.mount(dock('terminal', 40))
  await $.ui.scroll(wheel(1, 40))
  // The plan: no agents footer.
  expect(keysOf(await treeOf(ui))).toEqual(['header', 'scroller'])

  // A view switch goes back to the top, and stays pinned.
  await ui.press({ key: 'view:git' })
  const git = await treeOf(ui)
  expect(git.props.height).toBe(40)
  expect(keysOf(git)).toEqual(['header', 'scroller', 'agents'])
  expect(keysOf(git).at(-1)).toBe('agents')
  expect(await ui.find({ key: 'git-view' })).toBeDefined()

  await ui.press({ key: 'view:agents' })
  const agents = await treeOf(ui)
  expect(agents.props.height).toBe(40)
  expect(keysOf(agents)).toEqual(['header', 'scroller'])
  expect(await ui.find({ key: 'agents' })).toBeUndefined()
  expect(await ui.find({ key: 'agents-view' })).toBeDefined()
  await ui.unmount()
})

// ── Wrap: text wraps by default; only a one-line glance and a file path are cut ──

type Drawn = { type: string; props?: Record<string, unknown>; children?: (Drawn | string)[] }
const plainOf = (node: Drawn | string): string =>
  typeof node === 'string' ? node : typeof node === 'object' && node !== null ? (node.children ?? []).map(plainOf).join('') : String(node ?? '')
/** Every element of the tree that sets `wrap`, with its text. */
const wrapsIn = (node: Drawn | string): { type: string; wrap: unknown; text: string }[] =>
  typeof node !== 'object' || node === null
    ? []
    : [
        ...(node.props?.wrap === undefined ? [] : [{ type: node.type, wrap: node.props.wrap, text: plainOf(node) }]),
        ...(node.children ?? []).flatMap(wrapsIn),
      ]

test('text wraps: step rows, notes, agent lines and commit lines never truncate; the step preview is capped at three lines', async ($, on) => {
  const clock = mock.clock(on)
  const t0 = Math.floor(clock.now() / 1000)
  repo(on, () => t0)
  const listed = manyAgents(on)
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await $.agent.spawn({ ...SPAWN, description: '[6.1] parse bodies' })
  await $.agent.spawn({ ...SPAWN, description: '[6.2] wire tokens' })
  await $.agent.report({ agentId: 'a1', subagentType: 'general-purpose', provider: { plugin: 'engine', tier: 'core' }, status: 'completed', text: 'Parsed it.' })
  await clock.advance(5000)
  expect(listed).toHaveLength(2)

  const ui = await $.ui.mount(dock('terminal', 40))
  await ui.press({ key: 'open-all' })
  // Cards for a step with commits, notes and an agent, and one with only an agent.
  await ui.press({ key: 'step:6.1' })
  await ui.press({ key: 'step:6.2' })
  // The plan view: step rows, preview lines, notes, agent lines, commit lines, card fields: none carries `wrap`.
  expect(await ui.find({ key: 'card:6.1' })).toBeDefined()
  expect((await ui.find({ key: 'card:6.1' }))?.text).toContain('keep the old format for one release')
  expect((await ui.find({ key: 'card:6.1' }))?.text).toContain('feat: parse step bodies')
  expect(await ui.find({ key: 'agents-6.2' })).toBeDefined()
  // (The header's light rules clip: they are a line of dashes, not text. Here: above WORKING, NEEDS YOU, UP NEXT
  // the agents line and the tabs.)
  const plan = wrapsIn(await treeOf(ui))
  expect(plan.filter(one => one.wrap !== 'clip')).toEqual([])
  expect(plan.filter(one => one.wrap === 'clip').map(one => /^─+$/.test(one.text))).toEqual([true, true, true, true, true])

  // The preview under a closed step: three lines at most.
  const previews = await ui.findAll({ type: 'Text', text: 'bordered phase cards' })
  expect(previews).toHaveLength(1)
  expect(previews[0]?.props.maxLines).toBe(3)

  // The Git view: only paths are cut, from their start; commit lines wrap, and the patch keeps its own setting.
  await ui.press({ key: 'view:git' })
  await ui.press({ key: 'commit:1111111' })
  const cut = wrapsIn(await treeOf(ui)).filter(one => one.wrap !== 'clip')
  expect(cut.filter(one => one.type === 'Text').map(one => [one.wrap, one.text])).toEqual([
    ['truncate-start', 'hooks/plan.ts'],
    ['truncate-start', 'hooks/git file.ts'],
    ['truncate-start', 'hooks/new.ts'],
    ['truncate-start', 'notes.txt'],
    ['truncate-start', '/proj'],
    ['truncate-start', '/proj-wt'],
  ])
  expect(cut.filter(one => one.type !== 'Text').map(one => one.type)).toEqual(['Code'])
  await ui.unmount()

  // The widget's glance is the one line that truncates.
  const widget = await $.ui.mount({ ...PANE, surface: 'desktop', props: { ...PANE.props, placement: 'widget' } })
  expect(wrapsIn(await treeOf(widget)).map(one => [one.type, one.wrap])).toEqual([['Text', 'truncate']])
  await widget.unmount()
})

// ── The header's tab row, and a plan path with brackets ──

test('a plan path with brackets and a space: fileUrl encodes it, and SEE PLAN carries it whole', { options: { planPath: 'docs/[a] b.md' } }, async ($, on) => {
  mock.clock(on)
  project(on, { '/proj/docs/[a] b.md': PLAN })
  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })

  expect(fileUrl('/proj/docs/[a] b.md')).toBe('file:///proj/docs/%5Ba%5D%20b.md')
  const ui = await $.ui.mount({ ...PANE, surface: 'vscode' })
  expect(await shows(ui, 'Phase 3: Gateway build')).toBe(true)
  expect(await planLinkFile(ui)).toBe('[a] b.md')
  await ui.unmount()
})

// ── The agents line and box, the header's rules, the gaps between phases ──

test('with no agents the header still says 0 agents running; the plan has no agents box, the Git footer its title alone', async ($, on) => {
  mock.clock(on)
  v2(on)
  attached(on, ['terminal'])
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })

  const ui = await $.ui.mount(dock('terminal', 30))
  // The line is not dim; its text is the agents purple, 0 running included.
  const lines = await ui.findAll({ type: 'Text', text: /agents? running/ })
  expect(lines.every(one => one.text === '● 0 agents running' || one.text === '● 0 agents running · 0 workflows running')).toBe(true)
  expect(lines.some(one => one.props.color === TINT.agentsBox)).toBe(true)
  expect(lines.some(one => one.props.dimColor === true)).toBe(false)
  // Workflows sit beside the agents, 0 included, in the same purple.
  const flows = await ui.find({ type: 'Text', text: /^ · \d+ workflows? running$/ })
  expect(flows?.text).toBe(' · 0 workflows running')
  expect(flows?.props.color).toBe(TINT.agentsBox)
  // The plan has no agents box.
  expect(await ui.find({ key: 'agents' })).toBeUndefined()

  // Pinned, the Git view's footer is there with no agents too, its title alone.
  await $.ui.scroll(wheel(1, 30))
  expect(keysOf(await treeOf(ui))).toEqual(['header', 'scroller'])
  await ui.press({ key: 'view:git' })
  expect(keysOf(await treeOf(ui))).toEqual(['header', 'scroller', 'agents'])
  const box = await ui.find({ key: 'agents' })
  expect(box?.text).toBe('▾ Agents · 0 running')
  expect(box?.children).toHaveLength(1)
  expect((box?.children[0] as { props: Record<string, unknown> }).props.key).toBe('agents:toggle')
  await ui.unmount()
})

test('the agents line and the pinned footer wear TINT.agentsBox', async ($, on) => {
  mock.clock(on)
  v2(on)
  attached(on, ['terminal'])
  manyAgents(on)
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await $.agent.spawn({ ...SPAWN, description: '[7.1] draw cards' })
  await $.agent.spawn({ ...SPAWN, description: '[7.1] more cards', tool_use_id: 'toolu_2' })

  const ui = await $.ui.mount(dock('terminal', 40))
  const lines = await ui.findAll({ type: 'Text', text: '● 2 agents running' })
  expect(lines.length).toBeGreaterThan(0)
  expect(lines.some(one => one.props.color === TINT.agentsBox)).toBe(true)
  expect(lines.some(one => one.props.dimColor === true)).toBe(false)
  // Pinned, the Git view's footer is a rounded box in the same purple.
  await ui.press({ key: 'view:git' })
  await $.ui.scroll(wheel(1, 40))
  const footer = await ui.find({ key: 'agents' })
  expect(footer?.props.borderStyle).toBe('round')
  expect(footer?.props.borderColor).toBe(TINT.agentsBox)
  expect(TINT.agentsBox).toMatch(/^#[0-9A-F]{6}$/i)
  await ui.unmount()
})

test('the agents footer folds to its title and opens again; the fold outlives a view change', async ($, on) => {
  mock.clock(on)
  v2(on)
  attached(on, ['terminal'])
  const listed = manyAgents(on)
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  for (let one = 0; one < 6; one++) await $.agent.spawn({ ...SPAWN, description: '[7.1] draw cards', tool_use_id: `toolu_${one}` })
  expect(listed).toHaveLength(6)

  const ui = await $.ui.mount(dock('terminal', 40))
  // Pinned, in the Git view: four lines and the count; folded, the title alone, and the count goes with the lines.
  await ui.press({ key: 'view:git' })
  await $.ui.scroll(wheel(1, 40))
  let box = await ui.find({ key: 'agents' })
  expect(box?.text).toMatch(/^▾ Agents · 6 running · 2 more in the Agents view/)
  expect(box?.children).toHaveLength(5)
  await ui.press({ key: 'agents:toggle' })
  box = await ui.find({ key: 'agents' })
  expect(box?.text).toBe('› Agents · 6 running')
  expect(box?.children).toHaveLength(1)
  // Another view with the footer keeps it folded.
  await ui.press({ key: 'view:workflows' })
  expect((await ui.find({ key: 'agents' }))?.text).toBe('› Agents · 6 running')
  await ui.press({ key: 'agents:toggle' })
  expect((await ui.find({ key: 'agents' }))?.children).toHaveLength(5)
  await ui.unmount()
})

test('a thin rule sits above each status line (WORKING, NEEDS YOU, UP NEXT) and above the agents line', async ($, on) => {
  mock.clock(on)
  project(on, { '/proj/.claude/task-hound-plan.md': V2_PLAN })
  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })

  const ui = await $.ui.mount(dock('vscode', 40))
  const header = (await treeOf(ui)).children[0] as Drawn
  const kids = (header.children ?? []).filter((child): child is Drawn => typeof child === 'object')
  const at = (match: (child: Drawn) => boolean) => kids.findIndex(match)
  const progress = at(child => /\d+\/\d+ · \d+%/.test(plainOf(child)))
  const ruleWorking = at(child => child.props?.key === 'rule:working')
  const working = at(child => plainOf(child).startsWith('WORKING '))
  const ruleNeeds = at(child => child.props?.key === 'rule:needs')
  const needs = at(child => child.props?.key === 'needs')
  const ruleNext = at(child => child.props?.key === 'rule:next')
  const upNext = at(child => plainOf(child).startsWith('UP NEXT '))
  const agents = at(child => child.props?.key === 'rule:agents')
  const agentsLine = at(child => /agents? running/.test(plainOf(child)))
  expect(progress).toBeGreaterThan(-1)
  expect([ruleWorking, working, ruleNeeds, needs, ruleNext, upNext, agents, agentsLine]).toEqual(
    Array.from({ length: 8 }, (_, i) => progress + 1 + i),
  )

  // Each rule is a box holding one line of dashes, in the subtle colour, caption size (thin), clipped.
  for (const name of ['rule:working', 'rule:needs', 'rule:next', 'rule:agents']) {
    const rule = await ui.find({ key: name })
    expect(rule?.type).toBe('Box')
    expect(rule?.children).toHaveLength(1)
    const dashes = rule?.children[0] as { type: string; props: Record<string, unknown>; children: string[] }
    expect(dashes.type).toBe('Text')
    expect(dashes.props.color).toBe('subtle')
    expect(dashes.props.size).toBe('caption')
    expect(dashes.props.wrap).toBe('clip')
    expect(dashes.children.join('')).toMatch(/^─{4,}$/)
  }
  await ui.unmount()
})

test('a plan with nothing working, waiting or next has no status rule; the agents rule stays', async ($, on) => {
  mock.clock(on)
  project(on, { '/proj/.claude/task-hound-plan.md': '# P\n\n## Phase 1: A\n- [x] 1.1 One\n- [x] 1.2 Two\n' })
  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })

  const ui = await $.ui.mount(dock('vscode', 40))
  expect(await ui.find({ type: 'Text', text: /^(WORKING|NEEDS YOU|UP NEXT) / })).toBeUndefined()
  for (const name of ['rule:working', 'rule:needs', 'rule:next']) expect(await ui.find({ key: name })).toBeUndefined()
  expect(await ui.find({ key: 'rule:agents' })).toBeDefined()
  await ui.unmount()
})

test('an open phase card has a row above it unless it is first; a closed phase right after one has a row above it', async ($, on) => {
  mock.clock(on)
  project(on, {
    '/proj/.claude/task-hound-plan.md': '# P\n\n## Phase 1: A\n- [~] 1.1 One\n\n## Phase 2: B\n- [ ] 2.1 Two\n\n## Phase 3: C\n- [ ] 3.1 Three\n\n## Phase 4: D\n- [ ] 4.1 Four\n',
  })
  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })

  const ui = await $.ui.mount(dock('vscode', 60))
  // Phase 1 is open (the current one), the rest closed: only the row right after the card is spaced.
  expect((await ui.find({ key: 'phase-card:0' }))?.props.marginTop).toBe(0)
  const after = await ui.find({ key: 'phase-row:1' })
  expect(after?.type).toBe('Box')
  expect(after?.props.marginTop).toBe(1)
  expect((after?.children[0] as { props: Record<string, unknown> }).props.key).toBe('phase-line:1')
  for (const index of [2, 3]) {
    expect(await ui.find({ key: `phase-row:${index}` })).toBeUndefined()
    // A closed phase is a row Box (phase-line); its Button holds the marker and glyph alone.
    expect((await ui.find({ key: `phase-line:${index}` }))?.type).toBe('Box')
    expect((await ui.find({ key: `phase:${index}` }))?.type).toBe('Button')
    expect((await ui.find({ key: `phase:${index}` }))?.text).toBe('› ○')
  }

  // Open phase 3 as well: its card is spaced above, and phase 4 closed under it gets a row above it.
  await ui.press({ key: 'phase:2' })
  expect((await ui.find({ key: 'phase-card:2' }))?.props.marginTop).toBe(1)
  expect(await ui.find({ key: 'phase-row:2' })).toBeUndefined()
  expect((await ui.find({ key: 'phase-row:3' }))?.props.marginTop).toBe(1)
  // Phase 2 sits between two cards.
  expect((await ui.find({ key: 'phase-row:1' }))?.props.marginTop).toBe(1)

  // Close the first: it is a bare row, and the closed row after it is not spaced.
  await ui.press({ key: 'phase:0' })
  expect(await ui.find({ key: 'phase-card:0' })).toBeUndefined()
  expect((await ui.find({ key: 'phase-line:0' }))?.type).toBe('Box')
  expect((await ui.find({ key: 'phase:0' }))?.type).toBe('Button')
  expect(await ui.find({ key: 'phase-row:1' })).toBeUndefined()
  await ui.unmount()
})

// ── Phase cards, text sizes ──

test('an open phase card puts the bar beside its title from 56 columns, under it below', async ($, on) => {
  mock.clock(on)
  v2(on)
  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })

  for (const [columns, direction] of [[80, 'row'], [56, 'row'], [55, 'column'], [40, 'column']] as const) {
    const ui = await $.ui.mount(dock('vscode', 40, columns))
    const title = await ui.find({ key: 'phase:0' })
    const bar = await ui.find({ type: 'Text', text: /\d+\/\d+/, key: undefined })
    expect(title?.type).toBe('Button')
    expect(bar).toBeDefined()
    // The Box holding the title Button is the row (or column) that carries the bar too.
    const card = await ui.find({ key: 'phase-card:0' })
    // (The title row is a row Box of [Box [Button], Box [bold title Text]]; the bar is its sibling.)
    const hasButton = (node: unknown): boolean =>
      typeof node === 'object' && node !== null && ((node as Drawn).props?.key === 'phase:0' || ((node as Drawn).children ?? []).some(hasButton))
    const holder = (card?.children as Drawn[]).find(child => (child.children ?? []).some(hasButton))
    expect(holder?.props?.flexDirection).toBe(direction)
    expect(holder?.children).toHaveLength(2)
    expect(plainOf((holder?.children?.[0] as Drawn).children?.[1] as Drawn)).toBe('Phase 6: Plan format')
    await ui.unmount()
  }
})

test('the text-size options reach the Text size prop: heading for the project name by default, body for steps', async ($, on) => {
  mock.clock(on)
  v2(on)
  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })

  const ui = await $.ui.mount(dock('vscode', 40))
  const sizeOf = async (text: RegExp | string) => (await ui.findAll({ type: 'Text', text })).map(one => one.props.size)
  expect((await ui.findAll({ type: 'Text', text: 'proj' })).find(one => one.text === 'proj')?.props.size).toBe('heading')
  expect((await ui.find({ key: 'step:6.2' }))?.children).toBeDefined()
  const stepText = (await ui.find({ key: 'step:6.2' }))?.children[0] as { props: Record<string, unknown> }
  expect(stepText.props.size).toBe('body')
  // A closed step's detail line, under its row, is a footnote.
  expect(await sizeOf('bordered phase cards')).toEqual([])
  await ui.press({ key: 'phase:1' })
  expect(await sizeOf('bordered phase cards')).toEqual(['footnote'])
  await ui.unmount()
})

test('stepSize and the other size options change the Text size', { options: { titleSize: 'title', phaseSize: 'heading', stepSize: 'heading', detailSize: 'caption' } }, async ($, on) => {
  mock.clock(on)
  v2(on)
  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })

  const ui = await $.ui.mount(dock('vscode', 40))
  expect((await ui.findAll({ type: 'Text', text: 'proj' })).find(one => one.text === 'proj')?.props.size).toBe('title')
  expect(((await ui.find({ key: 'step:6.2' }))?.children[0] as { props: Record<string, unknown> }).props.size).toBe('heading')
  expect(((await ui.find({ key: 'phase:0' }))?.children[0] as { props: Record<string, unknown> }).props.size).toBe('heading')
  await ui.press({ key: 'phase:1' })
  expect((await ui.findAll({ type: 'Text', text: 'bordered phase cards' })).map(one => one.props.size)).toEqual(['caption'])
  await ui.unmount()
})

test('a size option that is not a size is ignored', { options: { stepSize: 'huge' } }, async ($, on) => {
  mock.clock(on)
  v2(on)
  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })

  const ui = await $.ui.mount(dock('vscode', 40))
  expect(((await ui.find({ key: 'step:6.2' }))?.children[0] as { props: Record<string, unknown> }).props.size).toBe('body')
  await ui.unmount()
})

// ── Phase 21: the hound sweep ──

const SWEEP_PLAN = `# Sweep project

## Phase 1: Build
- [x] 1.1 Parser
- [?] 1.2 Header restyle
  - done:
    - [x] title bold
    - [x] bar green
- [?] 1.3 Footer restyle
  - done:
    - [x] one
    - [ ] two
- [!] 1.4 Deploy script
  - note: waiting on the server password
- [ ] 1.5 Pick a font
  - ask: Inter or the system font?
- [ ] 1.6 Uses the font dep:1.5

## Phase 2: Ship
- [ ] 2.1 Publish
`

test('the sweep finds what needs the person and ranks it cheapest first', () => {
  const plan = parsePlan(SWEEP_PLAN)
  expect(plan.phases[0]?.steps.find(one => one.id === '1.5')?.detail.ask).toEqual(['Inter or the system font?'])
  const items = sweepItems(plan, [], { unit: 'usd' as const, agent: null, session: null, phase: null }, EMPTY_HISTORY, 0)
  expect(items.map(one => `${one.kind} ${one.id}`)).toEqual(['confirm 1.2', 'ask 1.5', 'review 1.3', 'blocked 1.4'])
  expect(items[0]?.reason).toBe('all 2 done checks ticked: confirm it works')
  expect(items[3]?.reason).toBe('waiting on the server password')
  // A step with an open question needs the person too.
  expect(needsYou(plan).map(one => one.id)).toEqual(['1.2', '1.3', '1.4', '1.5'])

  const text = sweepPrompt(items, '/proj/.claude/task-hound-plan.md', '2026-12-01')
  expect(text).toContain('4 items in /proj/.claude/task-hound-plan.md')
  expect(text).toContain('1. [confirm] 1.2 Header restyle (plan line 5)')
  expect(text).toContain('up to 4 questions per call')
  expect(text).toContain('`note: 2026-12-01: <the answer')
  expect(text).toContain('Never mark a GATE done')
  expect(sweepPrompt([], 'plan.md', '2026-12-01')).toContain('nothing in plan.md needs the person')
})

test('within a kind, what unblocks most comes first; a ready gate and a failed agent are swept', () => {
  const plan = parsePlan(`# P

## Phase 1: A
- [?] 1.1 Lonely review
- [?] 1.2 Review many wait on
- [ ] 1.3 Needs it dep:1.2
- [ ] 1.4 Needs it too dep:1.2

## Phase 2: B
- [x] 2.1 Done
- [ ] GATE 2.G Approve B
`)
  const failed = { ...newRun({ id: 'a9', description: '[1.3] write it', type: 'general-purpose', model: 'claude-sonnet-5-5', now: 0, stepId: '1.3', parentId: null }), status: 'failed' as const }
  const items = sweepItems(plan, [failed], { unit: 'usd' as const, agent: null, session: null, phase: null }, EMPTY_HISTORY, 1000)
  expect(items.map(one => `${one.kind} ${one.id}`)).toEqual(['gate 2.G', 'review 1.2', 'review 1.1', 'agent 1.3'])
  expect(items[3]?.agentId).toBe('a9')
})

test('the Sweep button sits in the header, opens the list, and Settle hands the sweep to Claude', async ($, on) => {
  mock.clock(on)
  project(on, { '/proj/.claude/task-hound-plan.md': SWEEP_PLAN })
  const submitted: string[] = []
  on('prompt.submit', (_, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })
  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })
  await $.command.run({ command: 'task-hound', args: '', ...TYPED })

  const ui = await $.ui.mount({ ...PANE, surface: 'vscode' })
  expect((await ui.find({ key: 'sweep' }))?.text).toBe('Sweep 4')
  await ui.press({ key: 'sweep' })
  expect(await ui.find({ key: 'sweep-view' })).toBeDefined()
  const listed = (await ui.find({ key: 'sweep-view' }))?.text ?? ''
  // Titled first, above Settle.
  expect(listed.startsWith('SWEEPSettle with Claude')).toBe(true)
  expect(listed).toContain('• confirm 1.2Header restyle')
  // Settle and back to plan sit above the items; Settle is orange.
  expect(listed.indexOf('Settle with Claude')).toBeLessThan(listed.indexOf('• confirm'))
  expect(listed.indexOf('back to plan')).toBeLessThan(listed.indexOf('• confirm'))
  expect((await ui.find({ type: 'Text', text: 'Settle with Claude' }))?.props.color).toBe(TINT.phaseWorking)
  // The Button holds the kind and id alone, so the title can wrap beside it.
  expect((await ui.find({ key: 'sweep-item:1.2' }))?.text).toBe('• confirm 1.2')
  // Read-only: a bullet opens the step's card in the plan, it settles nothing.
  await ui.press({ key: 'sweep-item:1.5' })
  expect(await ui.find({ key: 'card:1.5' })).toBeDefined()
  expect((await ui.find({ key: 'card:1.5' }))?.text).toContain('Inter or the system font?')

  await ui.press({ key: 'sweep' })
  await ui.press({ key: 'settle' })
  expect(submitted.length).toBe(1)
  expect(submitted[0]).toContain('Task-Hound sweep: 4 items')
  expect(await ui.find({ key: 'sweep-view' })).toBeUndefined()
  await ui.unmount()
})

test('no Sweep button while nothing needs the person', async ($, on) => {
  mock.clock(on)
  project(on, { '/proj/.claude/task-hound-plan.md': '# Calm\n\n## Phase 1: A\n- [x] 1.1 Done\n- [ ] 1.2 Next\n' })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'task-hound', args: '', ...TYPED })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ key: 'sweep' })).toBeUndefined()
  await ui.unmount()
})

test('/task-hound sweep shows one line and gives Claude the batch', async ($, on) => {
  mock.clock(on)
  project(on, { '/proj/.claude/task-hound-plan.md': SWEEP_PLAN })
  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })
  const ran = await $.command.run({ command: 'task-hound', args: 'sweep', ...TYPED })
  expect(ran.text).toBe('Task-Hound sweep: 4 items to settle.')
  expect(ran.context?.[0]).toContain('[blocked] 1.4 Deploy script')
})

test('open all becomes close all, which closes every phase', async ($, on) => {
  mock.clock(on)
  project(on, { '/proj/.claude/task-hound-plan.md': SWEEP_PLAN })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'task-hound', args: '', ...TYPED })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ key: 'open-all' }))?.text).toBe('open all')
  expect(await ui.find({ key: 'step:2.1' })).toBeUndefined()
  await ui.press({ key: 'open-all' })
  expect(await ui.find({ key: 'step:2.1' })).toBeDefined()
  expect((await ui.find({ key: 'open-all' }))?.text).toBe('close all')
  await ui.press({ key: 'open-all' })
  expect(await ui.find({ key: 'step:2.1' })).toBeUndefined()
  expect(await ui.find({ key: 'step:1.2' })).toBeUndefined()
  expect((await ui.find({ key: 'open-all' }))?.text).toBe('open all')
  await ui.unmount()
})

test('task-hound.md (the name before task-hound-plan.md) is still read, and gives way to task-hound-plan.md', async ($, on) => {
  const clock = mock.clock(on)
  const world = project(on, { '/proj/.claude/tracker.md': V1_PLAN, '/proj/.claude/task-hound.md': PLAN })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await planLinkFile(ui)).toBe('task-hound.md')
  expect(await shows(ui, 'Phase 3: Gateway build')).toBe(true)
  world.files['/proj/.claude/task-hound-plan.md'] = V2_PLAN
  await clock.advance(3000)
  expect(await planLinkFile(ui)).toBe('task-hound-plan.md')
  await ui.unmount()
})

test('tabs read Plan, Agents, Workflows, Git (hotkeys 1-4) and wrap a tenth of a row apart; Sweep follows NEEDS YOU, before the list, red', async ($, on) => {
  mock.clock(on)
  project(on, { '/proj/.claude/task-hound-plan.md': SWEEP_PLAN })
  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })
  for (const surface of ['vscode', 'terminal'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    const header = (await treeOf(ui)).children[0] as Drawn
    const tabs = (header.children ?? []).find(
      (child): child is Drawn => typeof child !== 'string' && (child.children ?? []).some(one => typeof one !== 'string' && one.props?.key === 'view:plan'),
    )
    expect(tabs?.props?.rowGap).toBe(surface === 'terminal' ? 0 : 0.1)
    expect(tabs?.props?.flexWrap).toBe('wrap')
    const buttons = (tabs?.children ?? []).filter((one): one is Drawn => typeof one !== 'string')
    expect(buttons.slice(0, 5).map(one => [one.props?.key, one.props?.hotkey])).toEqual([
      ['view:plan', '1'],
      ['view:agents', '2'],
      ['view:workflows', '3'],
      ['view:background', '4'],
      ['view:git', '5'],
    ])
    expect(buttons.some(one => one.props?.key === 'sweep')).toBe(false)
    // The phase controls are not tabs: they head the phases, in the plan's body.
    expect(buttons.some(one => one.props?.key === 'open-all' || one.props?.key === 'open-now')).toBe(false)
    const tools = await ui.find({ key: 'phase-tools' })
    expect(tools?.text).toMatch(/^PHASES\s*open all\s*current only$/)

    // The NEEDS YOU line: the label, Sweep, then the list.
    const needs = (header.children ?? []).find((child): child is Drawn => typeof child !== 'string' && child.props?.key === 'needs')
    const parts = (needs?.children ?? []).filter((one): one is Drawn => typeof one !== 'string').map(plainOf)
    expect(parts[0]).toBe('❗ NEEDS YOU')
    expect(parts[1]).toBe('Sweep 4')
    expect(parts[2]).toMatch(/^1\.2 in review/)
    expect((await ui.find({ key: 'sweep' }))?.text).toBe('Sweep 4')
    expect((await ui.find({ type: 'Text', text: 'Sweep 4' }))?.props.color).toBe(TINT.needsMark)
    await ui.unmount()
  }
})

// ── Phase 23: workflows ──

test('metaOf reads a workflow script meta: name, description and phase titles', () => {
  const meta = metaOf(`export const meta = {
  name: 'review-changes',
  description: 'Review changed files, verify each finding',
  phases: [{ title: 'Review' }, { title: "Verify", detail: 'x' }],
}
const x = 1`)
  expect(meta).toEqual({ name: 'review-changes', description: 'Review changed files, verify each finding', phases: ['Review', 'Verify'] })
})

test('a workflow run: launch, agents start and work, end, and its notification, all in the Workflows view', async ($, on) => {
  mock.clock(on)
  project(on, { '/proj/.claude/task-hound-plan.md': SWEEP_PLAN })
  let next = 0
  on('agent.spawn', () => ({ model: 'claude-sonnet-5-5', agentId: `wfa${++next}` }))
  // The engine's agent list never names a workflow's agents.
  on('agent.list', () => ({ value: [] }))
  on('tool.call', (_, e) =>
    e.tool === 'Workflow'
      ? { result: { status: 'async_launched', taskId: 'task_9', runId: 'wf_abc123', workflowName: 'review-changes' } }
      : { result: {} },
  )
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })

  await $.tool.call({
    tool: 'Workflow',
    script: "export const meta = {\n  name: 'review-changes',\n  description: 'Review and verify',\n  phases: [{ title: 'Review' }, { title: 'Verify' }],\n}\n",
  } as never)
  const spawn = { ...SPAWN, tool_use_id: 'toolu_wf' }
  await $.agent.spawn({ ...spawn, description: 'review:bugs [1.2]', workflow: { runId: 'wf_abc123', agentIndex: 1 } } as never)
  await $.agent.spawn({ ...spawn, description: 'review:perf', workflow: { runId: 'wf_abc123', agentIndex: 2 } } as never)
  await $.tool.call({ tool: 'Edit', file_path: '/proj/a.ts', old_string: 'a', new_string: 'b', agentId: 'wfa1' })

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  // Counted in the header, never in the Agents list (where the poll would close them at once).
  expect(await ui.find({ type: 'Text', text: '● 2 agents running' })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /^ · \d+ workflows? running$/ }))?.text).toBe(' · 1 workflow running')
  expect((await ui.find({ key: 'view:workflows' }))?.text).toBe('Workflows 2')
  await ui.press({ key: 'view:workflows' })
  const view = async () => (await ui.find({ key: 'workflows-view' }))?.text ?? ''
  expect(await view()).toContain('review-changes running')
  expect(await view()).toContain('phases: Review → Verify')
  expect(await view()).toContain('review:bugs [1.2]')
  expect(await view()).not.toContain('[1.2] [1.2]')
  expect(await view()).toContain('▸ Edit · 1 tool')

  await $.turn.complete({
    answer: 'found 2 bugs',
    durationMs: 1000,
    isAborted: false,
    turnId: 't1',
    agentId: 'wfa1',
    reason: 'answer',
    usage: { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, model: 'claude-sonnet-5-5' },
  } as never)
  await $.turn.complete({ answer: 'API error', durationMs: 10, isAborted: false, turnId: 't2', agentId: 'wfa2', reason: 'error' } as never)
  expect(await view()).toContain('2/2 agents done')
  expect(await view()).toContain('1 failed')
  expect(await view()).toContain('API error')

  await $.prompt.submit({ text: '<task-notification><task-id>task_9</task-id><status>completed</status></task-notification>', origin: { kind: 'task-notification' } } as never)
  expect(await view()).toContain('review-changes completed')
  // Finished, the run folds to its title line; a click opens it again.
  expect(await view()).not.toContain('review:bugs')
  await ui.press({ key: 'run-toggle:wf_abc123' })
  expect(await view()).toContain('review:bugs')
  expect((await ui.find({ key: 'view:workflows' }))?.text).toBe('Workflows 1')
  await ui.unmount()
})

test('a workflow agent whose launch Task-Hound missed still gets a run, by its runId', () => {
  const runs = withAgentStarted([], { runId: 'wf_x', toolUseId: '', agentId: 'z', index: 3, description: 'late', model: 'm', stepId: null, now: 5 })
  expect(runs.map(run => [run.runId, run.status, run.agents.length])).toEqual([['wf_x', 'running', 1]])
  expect(endedBy(runs, 'run wf_x failed')).toEqual({ runId: 'wf_x', status: 'failed' })
  expect(endedBy(runs, 'some other task')).toBeNull()
})

test('narrowed, a step row keeps its glyph beside its text: the row never wraps, the text side shrinks to nothing', async ($, on) => {
  mock.clock(on)
  v2(on)
  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })
  const ui = await $.ui.mount(dock('vscode', 40))
  const tree = await treeOf(ui)
  const rows: Drawn[] = []
  const walk = (node: Drawn) => {
    const kids = (node.children ?? []).filter((one): one is Drawn => typeof one !== 'string')
    // A glyph-beside-text row: a fixed Box holding a step's Button, then the text Box.
    if (kids.length === 2 && kids[0]?.props?.flexShrink === 0 && kids.some(kid => (kid.children ?? []).some(one => typeof one !== 'string' && String(one.props?.key ?? '').startsWith('step:')))) rows.push(node)
    kids.forEach(walk)
  }
  walk(tree)
  expect(rows.length).toBeGreaterThan(0)
  for (const row of rows) {
    expect(row.props?.flexWrap).toBe('nowrap')
    const text = (row.children ?? []).filter((one): one is Drawn => typeof one !== 'string')[1]
    expect(text?.props?.flexShrink).toBe(1)
    expect(text?.props?.minWidth).toBe(0)
  }
  await ui.unmount()
})

test('the tab labels are bold, at body size', async ($, on) => {
  mock.clock(on)
  v2(on)
  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'vscode' })
  for (const key of ['view:plan', 'view:agents', 'view:workflows', 'view:background', 'view:git']) {
    const tab = await ui.find({ key })
    const label = (tab?.children ?? []).find((one): one is Found => typeof one !== 'string' && (one as Found).type === 'Text')
    expect(label?.props.size).toBe('body')
    expect(label?.props.weight).toBe('bold')
  }
  await ui.unmount()
})

test('the Agents tab points to workflow runs in an IN WORKFLOWS section; a click opens the Workflows tab', async ($, on) => {
  mock.clock(on)
  project(on, { '/proj/.claude/task-hound-plan.md': SWEEP_PLAN })
  let next = 0
  on('agent.spawn', () => ({ model: 'claude-sonnet-5-5', agentId: `wfa${++next}` }))
  on('agent.list', () => ({ value: [] }))
  on('tool.call', (_, e) =>
    e.tool === 'Workflow' ? { result: { status: 'async_launched', taskId: 'task_9', runId: 'wf_abc123', workflowName: 'review-changes' } } : { result: {} },
  )
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'view:agents' })
  expect(await ui.find({ key: 'in-workflows' })).toBeUndefined()
  expect((await ui.find({ key: 'agents-view' }))?.text).toBe('No agents this session yet.')

  await $.tool.call({ tool: 'Workflow', script: "export const meta = { name: 'review-changes', description: 'x' }" } as never)
  await $.agent.spawn({ ...SPAWN, tool_use_id: 'toolu_wf', description: 'review:bugs', workflow: { runId: 'wf_abc123', agentIndex: 1 } } as never)
  await $.agent.spawn({ ...SPAWN, tool_use_id: 'toolu_wf', description: 'review:perf', workflow: { runId: 'wf_abc123', agentIndex: 2 } } as never)
  const section = (await ui.find({ key: 'in-workflows' }))?.text ?? ''
  expect(section).toContain('IN WORKFLOWS')
  expect(section).toContain('review-changes · 2 of 2 agents running → Workflows (3)')
  // The agents themselves stay in the Workflows tab, not listed twice.
  expect((await ui.find({ key: 'agents-view' }))?.text).not.toContain('review:bugs')
  expect((await ui.find({ key: 'agents-view' }))?.text).toContain('No agents outside workflows this session.')
  await ui.press({ key: 'in-run-open:wf_abc123' })
  expect(await ui.find({ key: 'workflows-view' })).toBeDefined()
  await ui.unmount()
})

test('workflow runs are kept in the store; after a reload a finished run is there and a running one reads interrupted', async ($, on) => {
  mock.clock(on)
  const store = new Map<string, unknown>()
  remembering(on, store)
  on('tool.call', (_, e) =>
    e.tool === 'Workflow' ? { result: { status: 'async_launched', taskId: 'task_9', runId: 'wf_live', workflowName: 'still-going' } } : { result: {} },
  )
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Workflow', script: "export const meta = { name: 'still-going', description: 'x' }" } as never)
  await $.agent.spawn({ ...SPAWN, description: 'slow agent', workflow: { runId: 'wf_live', agentIndex: 1 } } as never)
  const kept = store.get('workflows:/proj') as { runId: string; status: string; agents: unknown[] }[]
  expect(kept.map(run => [run.runId, run.status, run.agents.length])).toEqual([['wf_live', 'running', 1]])

  // As a reload finds the store: one run finished before, this one still running.
  store.set('workflows:/proj', [
    { ...kept[0], runId: 'wf_done', name: 'finished-one', status: 'completed', endedAt: 5, agents: [] },
    kept[0],
  ])
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'view:agents' })
  const section = (await ui.find({ key: 'in-workflows' }))?.text ?? ''
  expect(section).toContain('still-going · interrupted · 1 agent')
  expect(section).toContain('finished-one · completed · 0 agents')
  await ui.press({ key: 'view:workflows' })
  expect((await ui.find({ key: 'workflows-view' }))?.text).toContain('still-going interrupted')
  // A reload is not a workflow running: the header counts none.
  expect((await ui.find({ type: 'Text', text: /^ · \d+ workflows? running$/ }))?.text).toBe(' · 0 workflows running')
  await ui.unmount()
})

test('afterReload drops what is not a run and keeps the last eight', () => {
  const run = (id: string) => ({ runId: id, taskId: null, toolUseId: null, name: id, description: null, phases: [], status: 'completed', startedAt: 0, endedAt: 1, agents: [] })
  expect(afterReload(undefined, 9)).toEqual([])
  expect(afterReload([{ nope: 1 }, run('a')], 9).map(one => one.runId)).toEqual(['a'])
  expect(afterReload(Array.from({ length: 10 }, (_, i) => run(`r${i}`)), 9).map(one => one.runId)).toEqual(['r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9'])
})

test('every view starts a row below the header, as the plan does', async ($, on) => {
  mock.clock(on)
  project(on, { '/proj/.claude/task-hound-plan.md': SWEEP_PLAN })
  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'vscode' })
  expect((await ui.find({ key: 'phases' }))?.props.marginTop).toBe(1)
  for (const [tab, body] of [['view:agents', 'agents-view'], ['view:workflows', 'workflows-view'], ['view:git', 'git-view'], ['sweep', 'sweep-view']] as const) {
    await ui.press({ key: tab })
    expect((await ui.find({ key: body }))?.props.marginTop).toBe(1)
  }
  await ui.unmount()
})

// ── Phase 22: make it stick ──

test('the CLAUDE.md section: added after a blank line, replaced in place, every other line kept, CRLF kept', () => {
  const mine = '# My project\n\nMy own rule.\n'
  const added = withBlock(mine, '.claude/task-hound-plan.md')
  expect(added.startsWith(mine + '\n' + BLOCK_START)).toBe(true)
  expect(added).toContain('`.claude/task-hound-plan.md`')
  expect(added).toContain('Work that matches no step gets a step first')
  expect(added.trimEnd().endsWith(BLOCK_END)).toBe(true)
  // Again, with another plan path: the old section is replaced, not doubled; the person's lines stay.
  const again = withBlock(added + 'A line after.\n', 'docs/plan.md')
  expect(again.split(BLOCK_START)).toHaveLength(2)
  expect(again).toContain('`docs/plan.md`')
  expect(again.startsWith(mine)).toBe(true)
  expect(again.endsWith('A line after.\n')).toBe(true)
  expect(withBlock('', 'p.md').startsWith(BLOCK_START)).toBe(true)
  const crlf = withBlock('# Win\r\n', 'p.md')
  expect(crlf.includes('\n') && crlf.split('\n').slice(0, -1).every(line => line.endsWith('\r'))).toBe(true)
  expect(planPathFor('C:\\proj', 'C:\\proj\\.claude\\task-hound-plan.md')).toBe('.claude/task-hound-plan.md')
  expect(planPathFor('/proj', '/elsewhere/plan.md')).toBe('/elsewhere/plan.md')
})

test('/task-hound claude-md writes the section into the project CLAUDE.md, keeping what is there', async ($, on) => {
  mock.clock(on)
  const store = new Map<string, unknown>()
  const world = remembering(on, store)
  world.files['/proj/CLAUDE.md'] = '# Mine\n'
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ran = await $.command.run({ command: 'task-hound', args: 'claude-md', ...TYPED })
  expect(ran.text).toContain('Added a Task-Hound section to')
  expect(world.files['/proj/CLAUDE.md']?.startsWith('# Mine\n')).toBe(true)
  expect(world.files['/proj/CLAUDE.md']).toContain('`.claude/task-hound-plan.md`')
  const again = await $.command.run({ command: 'task-hound', args: 'claude-md', ...TYPED })
  expect(again.text).toContain('Refreshed the Task-Hound section')
  expect(world.files['/proj/CLAUDE.md']?.split(BLOCK_START)).toHaveLength(2)
})

test('the prompt section carries the scope guard: unplanned work gets a step first', async ($, on) => {
  mock.clock(on)
  v2(on)
  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })
  const composed = await $.prompt.compose({ model: 'claude-opus-5-5', promptModel: 'claude-opus-5-5', surfaces: ['vscode'], tools: ['Edit'], outputStyle: null, traits: [] })
  const text = composed.sections.find(one => one.id === 'task-hound:plan')?.text ?? ''
  expect(text).toContain('Work that matches no step gets a step first')
  expect(text).toContain('so work is never done twice')
})

test('drift in the sweep: a done step with unticked checks, a stale step in progress, unplanned edits', () => {
  const plan = parsePlan(`# P

## Phase 1: A
- [x] 1.1 Claimed done
  - done:
    - [x] one
    - [ ] two
- [~] 1.2 Long running
`)
  const day = 24 * 3_600_000
  const history = { moves: [{ id: '1.2', from: 'todo' as const, to: 'doing' as const, at: 1000 }], runs: [] }
  const items = sweepItems(plan, [], { unit: 'usd' as const, agent: null, session: null, phase: null }, history, 1000 + day + 5, undefined, ['/proj/src/a.ts', 'C:\\proj\\b.ts'])
  // Within drift, oldest first: the plan's own drift and the unplanned edits carry no age, the stale step its own.
  expect(items.map(one => `${one.kind} ${one.id}`)).toEqual(['drift 1.1', 'drift null', 'drift 1.2'])
  expect(items[0]?.reason).toBe('done, but 1 of 2 done checks are unticked')
  expect(items[2]?.reason).toBe('in progress for 24h with no agent on it: still going?')
  expect(items[1]?.title).toBe('2 files edited with no step in progress')
  expect(items[1]?.reason).toBe('src/a.ts, proj/b.ts')
  // Not stale yet, or an agent is on it: no drift for 1.2.
  expect(sweepItems(plan, [], { unit: 'usd' as const, agent: null, session: null, phase: null }, history, 1000 + day - 1).some(one => one.id === '1.2')).toBe(false)
})

test('edits while no step is in progress land in the sweep; a step moving clears them', async ($, on) => {
  const clock = mock.clock(on)
  const world = project(on, { '/proj/.claude/task-hound-plan.md': SWEEP_PLAN })
  on('tool.call', () => ({ result: {} }))
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Edit', file_path: '/proj/src/x.ts', old_string: 'a', new_string: 'b' })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ key: 'sweep' }))?.text).toBe('Sweep 5')
  await ui.press({ key: 'sweep' })
  expect((await ui.find({ key: 'sweep-view' }))?.text).toContain('1 file edited with no step in progress')
  // A step moves: the work is accounted for.
  world.files['/proj/.claude/task-hound-plan.md'] = SWEEP_PLAN.replace('- [ ] 1.5 Pick a font', '- [~] 1.5 Pick a font, started')
  await clock.advance(3000)
  expect((await ui.find({ key: 'sweep-view' }))?.text).not.toContain('edited with no step in progress')
  await ui.unmount()
})

test('a turn that edited files and moved no step leaves Claude a note on the next prompt, once', async ($, on) => {
  mock.clock(on)
  v2(on)
  on('tool.call', () => ({ result: {} }))
  const contexts: (readonly string[] | undefined)[] = []
  on('prompt.submit', (_, e) => {
    contexts.push(e.context)
    return { text: e.text }
  })
  on('turn.complete', (_, e) => ({ text: e.answer }))
  await $.session.start({ cwd: '/proj', surface: 'vscode', isInteractive: true })
  await $.tool.call({ tool: 'Edit', file_path: '/proj/src/guard.ts', old_string: 'a', new_string: 'b' })
  await $.turn.complete({ answer: 'done', durationMs: 5, isAborted: false, turnId: 't1', reason: 'answer' } as never)
  await $.prompt.submit({ text: 'next thing' } as never)
  await $.prompt.submit({ text: 'and another' } as never)
  expect(contexts[0]?.at(-1)).toBe(nudgeText('/proj/.claude/task-hound-plan.md', ['src/guard.ts']))
  expect(contexts[1]?.some(one => one.startsWith('Task-Hound:')) ?? false).toBe(false)

  // A turn that moved a step, or edited nothing, leaves no note.
  await $.turn.complete({ answer: 'chat', durationMs: 5, isAborted: false, turnId: 't2', reason: 'answer' } as never)
  await $.prompt.submit({ text: 'third' } as never)
  expect(contexts[2]?.some(one => one.startsWith('Task-Hound:')) ?? false).toBe(false)
})

// ── Phase 24: cost and tokens ──

test('prices: the defaults by model, the person\'s own over them, and what a use costs', () => {
  expect(priceFor('claude-opus-5-5')).toEqual({ input: 4, output: 20, cacheWrite5m: 5, cacheWrite1h: 8, cacheRead: 0.2 })
  expect(priceFor('claude-sonnet-5-5')?.cacheRead).toBe(0.1)
  expect(priceFor('claude-fable-5')?.cacheRead).toBe(1)
  expect(Math.round((priceFor('claude-fable-5-2')?.cacheRead ?? 0) * 1000)).toBe(200)
  expect(priceFor('some-other-model')).toBeNull()
  const own = parsePrices('opus-5-5 = 1/2; sonnet: 3/6/9/12/0.5\njunk; haiku = x/y')
  expect(own['opus-5-5']).toEqual({ input: 1, output: 2, cacheWrite5m: 1.25, cacheWrite1h: 2, cacheRead: 0.1 })
  expect(own.sonnet).toEqual({ input: 3, output: 6, cacheWrite5m: 9, cacheWrite1h: 12, cacheRead: 0.5 })
  expect(own.haiku).toBeUndefined()
  // The person's key wins, and a short key matches any id containing it.
  expect(priceFor('claude-sonnet-5-5', own)?.input).toBe(3)
  const use = useOf({ input_tokens: 1_000_000, output_tokens: 100_000, cache_read_input_tokens: 2_000_000, cache_creation_input_tokens: 500_000, ephemeral_1h_input_tokens: 100_000 })
  expect(use).toEqual({ input: 1_000_000, output: 100_000, cacheRead: 2_000_000, cacheWrite5m: 400_000, cacheWrite1h: 100_000 })
  // 4 + 2 + 0.4 + 2 + 0.8 at Opus 5.5's rates.
  expect(Math.round(costOfUse(use, priceFor('claude-opus-5-5') as never) * 100)).toBe(920)
  expect(totalOf(use)).toBe(3_600_000)
  expect(Math.round((cacheShare(use) ?? 0) * 1000)).toBe(571)
  expect([tokenAmount('2M'), tokenAmount('500k'), tokenAmount('1.5m tokens'), tokenAmount('off'), tokenAmount('')]).toEqual([2_000_000, 500_000, 1_500_000, null, null])
  expect([amountText(1.84, 'usd'), amountText(3_400_000, 'tokens'), limitText(2_000_000, 'tokens'), limitText(2, 'usd')]).toEqual(['$1.84', '3.4M tok', '2.0M tok', '$2'])
})

test('budgets in tokens: from options and front matter, the lower wins, off by default', () => {
  expect(budgetsOf(undefined, {}, 'tokens')).toEqual({ unit: 'tokens', agent: null, session: null, phase: null })
  const meta = { 'budget.sessionTokens': '4M', 'budget.agentTokens': '300k' }
  expect(budgetsOf(meta, { budgetSessionTokens: '5M', budgetAgentTokens: '200k' }, 'tokens')).toEqual({ unit: 'tokens', agent: 200_000, session: 4_000_000, phase: null })
  // The dollar budgets are untouched by the token ones.
  expect(budgetsOf(meta, {}, 'usd')).toEqual({ unit: 'usd', agent: 2, session: 20, phase: null })
})

test('tokens are logged per turn: the session line shows cost and tokens, the step in progress counts the main loop, the switch changes the unit and is kept', async ($, on) => {
  mock.clock(on)
  const store = new Map<string, unknown>()
  remembering(on, store)
  on('session.usage', () => ({ value: { startedAt: 42, context: {}, rateLimits: [], cost: { usd: 1.5 } } as never }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  // A main-loop turn while 6.2 is in progress (the v2 plan has it [~]).
  await $.turn.complete({
    answer: 'ok', durationMs: 5, isAborted: false, turnId: 't1', reason: 'answer',
    usage: { input_tokens: 2000, output_tokens: 1000, cache_read_input_tokens: 7000, cache_creation_input_tokens: 0, model: 'claude-opus-5-5' },
  } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'open-all' })
  const session = async () => (await ui.find({ key: 'session' }))?.text ?? ''
  expect(await session()).toContain('$1.50 of $20')
  expect(await session()).toContain('· 10k tok')
  expect(await session()).toContain('(78% cached)')
  expect(await session()).toContain('budget in $ ⇄')
  // The step in progress carries the turn's tokens, and so does its phase.
  expect((await ui.find({ key: 'row:6.2' }))?.text).toContain('◇10k')
  expect((await ui.find({ type: 'Text', text: /10k tok$/ })) !== undefined).toBe(true)
  // Switched to tokens: the budget goes with tokens, and the choice is kept for the project.
  await ui.press({ key: 'unit' })
  expect(await session()).toContain('budget in tokens ⇄')
  expect(store.get('unit:/proj')).toBe('tokens')
  expect((store.get('session-use:/proj') as { startedAt: number }).startedAt).toBe(42)
  await ui.unmount()
})

test('a workflow agent is priced at the person\'s prices and kept with the plan history for its step', async ($, on) => {
  mock.clock(on)
  const store = new Map<string, unknown>()
  v2(on)
  on('store.get', (_, e) => ({ value: store.get(e.key) }))
  on('store.set', (_, e) => {
    store.set(e.key, JSON.parse(JSON.stringify(e.value)))
    return { value: undefined }
  })
  on('agent.spawn', () => ({ model: 'claude-sonnet-5-5', agentId: 'wfx' }))
  on('tool.call', (_, e) => (e.tool === 'Workflow' ? { result: { status: 'async_launched', taskId: 't', runId: 'wf_p', workflowName: 'priced' } } : { result: {} }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Workflow', script: "export const meta = { name: 'priced', description: 'x' }" } as never)
  await $.agent.spawn({ ...SPAWN, tool_use_id: 'toolu_wf', description: '[6.5] priced agent', workflow: { runId: 'wf_p', agentIndex: 1 } } as never)
  await $.turn.complete({
    answer: 'done', durationMs: 5, isAborted: false, turnId: 'tw', agentId: 'wfx', reason: 'answer',
    usage: { input_tokens: 1_000_000, output_tokens: 100_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, model: 'claude-sonnet-5-5' },
  } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'view:workflows' })
  await ui.press({ key: 'run-toggle:wf_p' })
  // Sonnet 5.5 at $2 in, $10 out: $2 + $1.
  expect((await ui.find({ key: 'workflows-view' }))?.text).toContain('$3.00')
  const kept = [...store.entries()].find(([key]) => key.startsWith('history:'))?.[1] as { runs: { id: string; stepId: string; costUsd: number }[] }
  expect(kept.runs.find(run => run.id === 'wfx')).toMatchObject({ stepId: '6.5', costUsd: 3 })
  await ui.unmount()
})

test('a lone word that names no file is an unknown command, not a plan path; a real file still is', async ($, on) => {
  mock.clock(on)
  const world = v2(on)
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const typo = await $.command.run({ command: 'task-hound', args: 'claud-md', ...TYPED })
  expect(typo.text).toContain('Unknown command "claud-md"')
  expect(typo.text).toContain('claude-md')
  // The plan shown is unchanged.
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await planLinkFile(ui)).toBe('task-hound-plan.md')
  await ui.unmount()
  // A file without an extension that exists is still a plan path.
  world.files['/proj/NOTES'] = '# Notes\n\n## Phase 1: N\n- [ ] 1.1 One\n'
  const real = await $.command.run({ command: 'task-hound', args: 'NOTES', ...TYPED })
  expect(real.text).toContain('Task-Hound opened on')
})

test('/task-hound settings, set and prices change Task-Hound\'s settings through the settings call', async ($, on) => {
  mock.clock(on)
  v2(on)
  const rows = [
    { key: 'task-hound.prices', label: 'Your prices ($ per million tokens)', kind: 'text', value: '', provider: { plugin: 'task-hound', tier: 'inline' }, isLocked: false },
    { key: 'task-hound.budgetSessionTokens', label: 'Token budget per session', kind: 'text', value: '', provider: { plugin: 'task-hound', tier: 'inline' }, isLocked: false },
    { key: 'task-hound.statusLine', label: 'Status line', kind: 'boolean', value: false, provider: { plugin: 'task-hound', tier: 'inline' }, isLocked: false },
    { key: 'theme', label: 'Theme', kind: 'choice', value: 'auto', provider: { plugin: 'engine', tier: 'core' }, isLocked: false },
  ]
  const sets: { key: string; value: unknown }[] = []
  on('config.list', () => ({ value: rows as never }))
  on('config.set', (_, e) => {
    sets.push({ key: e.key, value: e.value })
    return { value: e.value }
  })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const run = (args: string) => $.command.run({ command: 'task-hound', args, ...TYPED })

  const listed = (await run('settings')).text ?? ''
  expect(listed).toContain('- prices: (empty)  (Your prices ($ per million tokens))')
  expect(listed).not.toContain('theme')
  expect((await run('prices')).text).toContain('Your prices: (empty)')
  expect((await run('prices opus-5-5 = 4/20; sonnet = 2/10')).text).toBe('prices is now opus-5-5 = 4/20; sonnet = 2/10.')
  expect((await run('set budgetSessionTokens 5M')).text).toBe('budgetSessionTokens is now 5M.')
  expect((await run('set statusLine on')).text).toBe('statusLine is now true.')
  expect((await run('set statusLine maybe')).text).toBe('statusLine is on or off.')
  expect((await run('set nope 1')).text).toContain('No setting "nope"')
  expect((await run('prices off')).text).toBe('prices is now (empty).')
  expect(sets).toEqual([
    { key: 'task-hound.prices', value: 'opus-5-5 = 4/20; sonnet = 2/10' },
    { key: 'task-hound.budgetSessionTokens', value: '5M' },
    { key: 'task-hound.statusLine', value: true },
    { key: 'task-hound.prices', value: '' },
  ])
})

// ── 22.7: the history beside the plan ──

test('the history file: one move or run per line, read back whole; junk reads as none', () => {
  const kept = {
    moves: [{ id: '1.1', from: 'todo' as const, to: 'doing' as const, at: 1 }, { id: '1.1', from: 'doing' as const, to: 'done' as const, at: 2 }],
    runs: [{ id: 'a1', stepId: '1.1', description: 'x', startedAt: 1, endedAt: 2, costUsd: 0.5, tokens: 10, outcome: 'completed' as const, files: ['/p/a.ts'], report: 'done it' }],
    stepUse: { '1.1': { input: 1, output: 2, cacheRead: 3, cacheWrite5m: 0, cacheWrite1h: 0 } },
  }
  const text = historyText(kept)
  expect(text.split('\n').filter(line => line.startsWith('    {"id"'))).toHaveLength(3)
  expect(parseHistory(text)).toEqual(kept)
  expect(parseHistory(historyText({ moves: [], runs: [] }))).toEqual({ moves: [], runs: [], stepUse: {} })
  expect(parseHistory('not json')).toBeNull()
  expect(parseHistory('{"moves": []}')).toBeNull()
  expect(historyFileFor('/p/.claude/task-hound-plan.md')).toBe('/p/.claude/task-hound-plan.history.json')
  expect(historyFileFor('/p/docs/PLAN')).toBe('/p/docs/PLAN.history.json')
})

test('the history is written beside the plan, and a new session reads it there: the card keeps a past agent\'s files and report', async ($, on) => {
  const clock = mock.clock(on)
  const store = new Map<string, unknown>()
  const world = remembering(on, store)
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  // A step moves: the move lands in the file beside the plan.
  world.files['/proj/.claude/task-hound-plan.md'] = V2_PLAN.replace('- [ ] 6.5 Free step', '- [~] 6.5 Free step, started')
  await clock.advance(3000)
  const file = '/proj/.claude/task-hound-plan.history.json'
  expect(parseHistory(world.files[file])?.moves.some(move => move.id === '6.5' && move.to === 'doing')).toBe(true)

  // As another session finds it: a run from the past, with its files and report, only in the file.
  const past = parseHistory(world.files[file]) ?? { moves: [], runs: [] }
  world.files[file] = historyText({
    ...past,
    runs: [{ id: 'old', stepId: '6.5', description: '[6.5] earlier', startedAt: 1, endedAt: 2, costUsd: 0.25, tokens: 5, outcome: 'completed', files: ['/proj/hooks/plan.ts'], report: 'Parsed the free step.' }],
  })
  store.clear()
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'step:6.5' })
  const card = (await ui.find({ key: 'card:6.5' }))?.text ?? ''
  expect(card).toContain('Parsed the free step.')
  expect(card).toContain('hooks/plan.ts')
  await ui.unmount()
})

test('history only in the old store is brought over into the file once; a renamed plan keeps its history', async ($, on) => {
  const clock = mock.clock(on)
  const store = new Map<string, unknown>()
  const world = remembering(on, store)
  const old = { moves: [{ id: '6.1', from: 'todo', to: 'done', at: 5 }], runs: [] }
  store.set('history:/proj/.claude/task-hound-plan.md', old)
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  expect(parseHistory(world.files['/proj/.claude/task-hound-plan.history.json'])?.moves).toEqual(old.moves)

  // The plan is renamed (a planPath that falls back: task-hound-plan.md gone, task-hound.md in its place).
  world.files['/proj/.claude/task-hound.md'] = world.files['/proj/.claude/task-hound-plan.md'] ?? ''
  delete world.files['/proj/.claude/task-hound-plan.md']
  await clock.advance(3000)
  expect(parseHistory(world.files['/proj/.claude/task-hound.history.json'])?.moves).toEqual(old.moves)
})

// ── Phase 26: background tasks ──

const NOW = 1_000
const ctx = { now: NOW, stepIds: ['6.2'] }

test('a background task starts by the flag, by Ctrl+B, as a PowerShell command and as a Monitor; a foreground call starts none', () => {
  const flagged = bg.startedBy(
    'Bash',
    { command: 'npm test', description: 'Run the tests', run_in_background: true },
    { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b1', backgroundOutputPath: '/tmp/b1.output' },
    { ...ctx, agentId: 'a1' },
  )
  expect(flagged).toEqual({
    id: 'b1', kind: 'shell', description: 'Run the tests', command: 'npm test', startedAt: NOW, endedAt: null, status: 'running', agentId: 'a1', stepIds: ['6.2'], outputPath: '/tmp/b1.output',
  })
  // Ctrl+B: the command ran in the foreground, then the person moved it; the answer carries both flags.
  const moved = bg.startedBy('Bash', { command: 'sleep 90 && echo hi' }, { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b2', backgroundedByUser: true }, ctx)
  expect(moved).toMatchObject({ id: 'b2', kind: 'shell', description: 'sleep 90 && echo hi', agentId: null })
  expect(bg.startedBy('PowerShell', { command: 'Start-Sleep 5', description: 'nap' }, { backgroundTaskId: 'p1' }, ctx)).toMatchObject({ id: 'p1', kind: 'shell', description: 'nap' })
  expect(bg.startedBy('Monitor', { description: 'Watch the log', command: 'tail -f x.log', timeout_ms: 300000 }, { taskId: 'm1', timeoutMs: 300000 }, ctx)).toMatchObject({
    id: 'm1', kind: 'monitor', description: 'Watch the log', command: 'tail -f x.log',
  })
  expect(bg.startedBy('Bash', { command: 'ls' }, { stdout: 'a', stderr: '', interrupted: false }, ctx)).toBeNull()
  expect(bg.startedBy('Bash', { command: 'ls' }, 'text', ctx)).toBeNull()
  expect(bg.startedBy('Read', { command: 'ls' }, { backgroundTaskId: 'x' }, ctx)).toBeNull()
})

test('a task ends by its notification: the status word, an exit code, a Monitor line is no end; TaskStop kills', () => {
  const list = [
    bg.startedBy('Bash', { command: 'a' }, { backgroundTaskId: 'b1' }, ctx),
    bg.startedBy('Bash', { command: 'b' }, { backgroundTaskId: 'b2' }, ctx),
    bg.startedBy('Monitor', { description: 'w', command: 'c' }, { taskId: 'm1' }, ctx),
  ].filter((one): one is NonNullable<typeof one> => one !== null)
  const note = (id: string, status: string, summary = '') => `<task-notification><task-id>${id}</task-id><status>${status}</status><summary>${summary}</summary></task-notification>`
  expect(bg.notifiedBy(list, note('b1', 'completed', 'Background command "a" completed (exit code 0)'))).toEqual({ id: 'b1', status: 'completed', exitCode: 0, line: null })
  expect(bg.notifiedBy(list, note('b2', 'failed', 'Background command "b" failed (exit code 2)'))).toMatchObject({ id: 'b2', status: 'failed', exitCode: 2 })
  expect(bg.notifiedBy(list, note('b1', 'completed', 'exit code 3'))?.status).toBe('failed')
  expect(bg.notifiedBy(list, note('b1', 'killed'))?.status).toBe('killed')
  // A Monitor's event reports a line; it is not the watch ending.
  expect(bg.notifiedBy(list, '<task-notification><task-id>m1</task-id><summary>Monitor event</summary><event>ERROR: disk full</event></task-notification>')).toEqual({
    id: 'm1', status: null, exitCode: null, line: 'ERROR: disk full',
  })
  expect(bg.notifiedBy(list, note('m1', 'completed'))?.status).toBe('completed')
  // Not ours: another id, or no status at all.
  expect(bg.notifiedBy(list, note('zzz', 'completed'))).toBeNull()
  expect(bg.notifiedBy(list, '<task-notification><task-id>b1</task-id></task-notification>')).toBeNull()
  // Already finished: a second notification changes nothing.
  expect(bg.notifiedBy(bg.withEnded(list, 'b1', 'completed', 5), note('b1', 'failed'))).toBeNull()

  expect(bg.stoppedBy(list, { task_id: 'b2' })).toBe('b2')
  expect(bg.stoppedBy(list, { shell_id: 'b1' })).toBe('b1')
  expect(bg.stoppedBy(list, { task_id: 'nope' })).toBeNull()
  const killed = bg.withEnded(list, 'b2', 'killed', 50)
  expect(killed.find(one => one.id === 'b2')).toMatchObject({ status: 'killed', endedAt: 50 })
  expect(bg.stoppedBy(killed, { task_id: 'b2' })).toBeNull()
})

test('reconcile adds in-flight shells and monitors never seen, skips subagents and workflows, and closes what is gone', () => {
  const tracked = [
    bg.startedBy('Bash', { command: 'a', description: 'tracked and still going' }, { backgroundTaskId: 'b1' }, { ...ctx, agentId: 'a1' }),
    bg.startedBy('Bash', { command: 'b', description: 'tracked and gone' }, { backgroundTaskId: 'b2' }, ctx),
    bg.startedBy('Bash', { command: 'c', description: 'was lost at a reload' }, { backgroundTaskId: 'b3' }, ctx),
  ].filter((one): one is NonNullable<typeof one> => one !== null)
  const lost = bg.afterReload(JSON.parse(JSON.stringify(tracked)), 77)
  expect(lost.map(one => [one.id, one.status, one.endedAt])).toEqual([['b1', 'interrupted', 77], ['b2', 'interrupted', 77], ['b3', 'interrupted', 77]])

  const listed = [
    { id: 'b1', type: 'shell', status: 'running', description: 'x', command: 'a' },
    { id: 'b3', type: 'shell', status: 'running', description: 'x', command: 'c' },
    { id: 'n1', type: 'shell', status: 'running', description: 'dev server', command: 'npm run dev' },
    { id: 'n2', type: 'monitor', status: 'running', description: 'watch deploys' },
    { id: 's1', type: 'subagent', status: 'running', description: 'an agent' },
    { id: 'w1', type: 'workflow', status: 'running', description: 'a workflow' },
  ]
  const after = bg.reconcile(lost, listed, 99, { stepIds: ['6.5'] })
  expect(after.map(one => [one.id, one.status])).toEqual([['b1', 'running'], ['b2', 'ended'], ['b3', 'running'], ['n1', 'running'], ['n2', 'running']])
  expect(after.find(one => one.id === 'b2')).toMatchObject({ endedAt: 99 })
  expect(after.find(one => one.id === 'b1')?.endedAt).toBeNull()
  expect(after.find(one => one.id === 'n1')).toMatchObject({ kind: 'shell', description: 'dev server', command: 'npm run dev', stepIds: ['6.5'], agentId: null })
  expect(after.find(one => one.id === 'n2')).toMatchObject({ kind: 'monitor', command: null })

  // A SubagentStop closes only that agent's own tasks.
  const running = tracked.map(one => ({ ...one }))
  const scoped = bg.reconcile(running, [], 5, { agentId: 'a1' })
  expect(scoped.map(one => [one.id, one.status])).toEqual([['b1', 'ended'], ['b2', 'running'], ['b3', 'running']])
})

test('the last line of output drops ANSI and blanks; crons are read as far as they look like crons; the tab lists running, failed, finished', () => {
  expect(bg.lastLineOf('one\n\x1b[32mtwo ok\x1b[0m\n\n  \n')).toBe('two ok')
  expect(bg.lastLineOf('')).toBeNull()
  expect(bg.lastLineOf('tick 4\nall good\n[exited with code 0]\n')).toBe('all good')
  expect(bg.lastLineOf('[exited with code 3]\n')).toBeNull()
  expect(bg.cronsOf([{ id: 'c1', schedule: '0 9 * * 1-5', recurring: true, prompt: 'standup' }, { nope: 1 }])).toEqual([{ id: 'c1', schedule: '0 9 * * 1-5', recurring: true, prompt: 'standup' }])
  expect(bg.cronsOf(undefined)).toEqual([])
  const task = (id: string, status: BackgroundStatus, startedAt: number) => ({ ...(bg.startedBy('Bash', { command: id }, { backgroundTaskId: id }, { now: startedAt, stepIds: [] }) as NonNullable<ReturnType<typeof bg.startedBy>>), status })
  expect(bg.ordered([task('old', 'completed', 1), task('bad', 'failed', 2), task('live', 'running', 3), task('new', 'ended', 4)]).map(one => one.id)).toEqual(['live', 'bad', 'new', 'old'])
  // Past thirty, finished ones go first and a running one stays.
  let list: ReturnType<typeof bg.ordered> = [task('first', 'running', 0)]
  for (let i = 0; i < 35; i++) list = bg.withTask(list, task(`t${i}`, 'completed', i + 1))
  expect(list).toHaveLength(bg.KEEP_TASKS)
  expect(list[0]?.id).toBe('first')
  expect(list.at(-1)?.id).toBe('t34')
})

/** The engine beneath a background run: Bash, PowerShell and Monitor answer as they do for a call run in the background. */
function backgrounding(on: On, reached = { stops: 0 }) {
  let next = 0
  on('tool.call', (_, e) => {
    const input = e as unknown as { tool: string; command?: string; run_in_background?: boolean; moved?: boolean }
    if ((input.tool === 'Bash' || input.tool === 'PowerShell') && (input.run_in_background === true || input.moved === true)) {
      return { result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: `bg${++next}`, ...(input.moved ? { backgroundedByUser: true } : { backgroundOutputPath: '/tmp/out.txt' }) } }
    }
    if (input.tool === 'Monitor') return { result: { taskId: `mon${++next}`, timeoutMs: 300000, persistent: false } }
    return { result: { stdout: 'ok', stderr: '', interrupted: false } }
  })
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('classic.Stop', () => {
    reached.stops++
    return {}
  })
  on('classic.SubagentStop', () => ({}))
}

const NOTE = (id: string, status: string, summary = '') => `<task-notification><task-id>${id}</task-id><status>${status}</status><summary>${summary}</summary></task-notification>`

test('a background run, event by event: started by the flag, by Ctrl+B and as a Monitor, ended by notification and by TaskStop, shown in the Background tab', async ($, on) => {
  mock.clock(on)
  const world = project(on, { '/proj/.claude/task-hound-plan.md': SWEEP_PLAN, '/tmp/out.txt': 'compiling\nPASS 12 tests\n' })
  void world
  backgrounding(on)
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ key: 'view:background' }))?.text).toBe('Background')

  await $.tool.call({ tool: 'Bash', command: 'npm test', description: 'Run the test suite', run_in_background: true } as never)
  await $.tool.call({ tool: 'Bash', command: 'sleep 600', description: 'A slow build', moved: true } as never)
  await $.tool.call({ tool: 'Monitor', command: 'tail -f deploy.log', description: 'Watch the deploy', timeout_ms: 300000 } as never)
  await $.tool.call({ tool: 'Bash', command: 'ls' } as never)
  expect((await ui.find({ key: 'view:background' }))?.text).toBe('Background 3')
  await ui.press({ key: 'view:background' })
  const view = async () => (await ui.find({ key: 'background-view' }))?.text ?? ''
  expect(await view()).toContain('RUNNING')
  for (const text of ['Run the test suite', 'A slow build', 'Watch the deploy', '$ npm test', 'main']) expect(await view()).toContain(text)
  // Linked to the step in progress at its start (SWEEP_PLAN has none: no link shown).
  expect(await view()).not.toContain('[1.')

  // The first finishes: a notification says so. The second is stopped by a TaskStop call. The Monitor speaks, then ends.
  await $.prompt.submit({ text: NOTE('bg1', 'completed', 'Background command "npm test" completed (exit code 0)'), origin: { kind: 'task-notification' } } as never)
  await $.tool.call({ tool: 'TaskStop', task_id: 'bg2' } as never)
  expect((await ui.find({ key: 'view:background' }))?.text).toBe('Background 1')
  await $.prompt.submit({ text: '<task-notification><task-id>mon3</task-id><event>deploy started</event></task-notification>', origin: { kind: 'task-notification' } } as never)
  expect(await view()).toContain('▸ deploy started')
  expect((await ui.find({ key: 'view:background' }))?.text).toBe('Background 1')
  await $.prompt.submit({ text: NOTE('mon3', 'completed'), origin: { kind: 'task-notification' } } as never)
  expect((await ui.find({ key: 'view:background' }))?.text).toBe('Background 3')
  const text = await view()
  expect(text).toContain('FINISHED')
  expect(text).not.toContain('RUNNING')
  expect(text).toContain('completed')
  expect(text).toContain('stopped')
  // The last line of the first one's output file (the engine's internal path), read once it ended.
  expect(text).toContain('▸ PASS 12 tests')
  await ui.unmount()
})

test('a background command run by an agent links to its step; one run by main links to the steps in progress', async ($, on) => {
  mock.clock(on)
  project(on, { '/proj/.claude/task-hound-plan.md': PLAN })
  backgrounding(on)
  on('agent.spawn', () => ({ model: 'claude-sonnet-5-5', agentId: 'a1' }))
  on('agent.list', () => ({ value: [agentInfo('a1', 'running')] }))
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await $.agent.spawn({ ...SPAWN, description: '[3.1] fork the plugin' } as never)
  await $.tool.call({ tool: 'Bash', command: 'make a', description: 'by the agent', run_in_background: true, ...IN_AGENT } as never)
  await $.tool.call({ tool: 'Bash', command: 'make b', description: 'by main', run_in_background: true } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'view:background' })
  const row = async (id: string) => (await ui.find({ key: `bg-task:${id}` }))?.text ?? ''
  expect(await row('bg1')).toContain('agent [3.1] fork the plugin')
  expect(await row('bg1')).toContain('[3.1]')
  // PLAN's step in progress is 3.2.
  expect(await row('bg2')).toContain('main')
  expect(await row('bg2')).toContain('[3.2]')
  await ui.unmount()
})

test('classic.Stop reconciles: it adds what it never saw (not subagents or workflows) and closes what is gone; crons are listed; the event passes through', async ($, on) => {
  mock.clock(on)
  project(on, { '/proj/.claude/task-hound-plan.md': SWEEP_PLAN })
  const reached = { stops: 0 }
  backgrounding(on, reached)
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'npm run watch', description: 'The watcher', run_in_background: true } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'view:background' })

  await $.classic.Stop({
    stop_hook_active: false,
    background_tasks: [
      { id: 'srv1', type: 'shell', status: 'running', description: 'Dev server', command: 'npm run dev' },
      { id: 'sub1', type: 'subagent', status: 'running', description: 'Some agent' },
      { id: 'wf1', type: 'workflow', status: 'running', description: 'Some workflow' },
    ],
    session_crons: [{ id: 'cron1', schedule: '*/30 * * * *', recurring: true, prompt: 'check the build and tell me if it broke' }],
  })
  expect(reached.stops).toBe(1)
  const view = async () => (await ui.find({ key: 'background-view' }))?.text ?? ''
  expect(await view()).toContain('Dev server')
  expect(await view()).not.toContain('Some agent')
  expect(await view()).not.toContain('Some workflow')
  // bg1 was not in the list: it ended unheard.
  expect(await view()).toContain('The watcher')
  expect(await view()).toContain('ended, outcome unknown')
  expect(await view()).toContain('SCHEDULED')
  expect(await view()).toContain('*/30 * * * *')
  expect(await view()).toContain('recurring')
  expect(await view()).toContain('check the build and tell me if it broke')
  expect((await ui.find({ key: 'view:background' }))?.text).toBe('Background 1')

  // A SubagentStop passes through too, and an empty list with no crons clears the crons.
  await $.classic.SubagentStop({ agent_id: 'a9', agent_type: 'general-purpose', stop_hook_active: false, background_tasks: [], session_crons: [] } as never)
  expect(await view()).not.toContain('SCHEDULED')
  await ui.unmount()
})

test('background tasks are kept in the store; after a reload a running one reads lost, and the next turn end settles it', async ($, on) => {
  mock.clock(on)
  const store = new Map<string, unknown>()
  remembering(on, store)
  backgrounding(on)
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', description: 'Dev server', run_in_background: true } as never)
  await $.tool.call({ tool: 'Bash', command: 'npm test', description: 'The tests', run_in_background: true } as never)
  const kept = store.get('background:/proj') as { id: string; status: string }[]
  expect(kept.map(one => [one.id, one.status])).toEqual([['bg1', 'running'], ['bg2', 'running']])

  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'view:background' })
  const view = async () => (await ui.find({ key: 'background-view' }))?.text ?? ''
  expect(await view()).toContain('lost at reload')
  expect((await ui.find({ key: 'view:background' }))?.text).toBe('Background 2')

  // The turn ends: only the dev server is still in flight.
  await $.classic.Stop({ stop_hook_active: false, background_tasks: [{ id: 'bg1', type: 'shell', status: 'running', description: 'Dev server', command: 'npm run dev' }] })
  expect((await ui.find({ key: 'view:background' }))?.text).toBe('Background 1')
  expect(await view()).toContain('RUNNING')
  expect(await view()).toContain('ended, outcome unknown')
  expect((store.get('background:/proj') as { id: string; status: string }[]).map(one => [one.id, one.status])).toEqual([['bg1', 'running'], ['bg2', 'ended']])
  await ui.unmount()
})

test('a failed background task is a sweep item and raises one notification', async ($, on) => {
  const clock = mock.clock(on)
  const { told } = signalled(on, { value: 0 })
  backgrounding(on)
  await $.session.start({ cwd: '/proj', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'npm test', description: 'Run the test suite', run_in_background: true } as never)
  expect(told.notes).toEqual([])
  const before = (await $.ui.mount({ ...PANE, surface: 'desktop' }))
  const sweepBefore = Number(/Sweep (\d+)/.exec((await before.find({ key: 'sweep' }))?.text ?? '')?.[1] ?? 0)
  await before.unmount()

  await $.prompt.submit({ text: NOTE('bg1', 'failed', 'Background command "npm test" failed (exit code 1)'), origin: { kind: 'task-notification' } } as never)
  expect(told.notes).toEqual(['Background task failed: Run the test suite'])
  await clock.advance(15_000)
  await clock.advance(15_000)
  expect(told.notes).toHaveLength(1)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ key: 'sweep' }))?.text).toBe(`Sweep ${sweepBefore + 1}`)
  await ui.press({ key: 'sweep' })
  expect((await ui.find({ key: 'sweep-view' }))?.text).toContain('Run the test suite')
  expect((await ui.find({ key: 'sweep-view' }))?.text).toContain('failed (exit 1)')
  await ui.press({ key: 'view:background' })
  expect((await ui.find({ key: 'background-view' }))?.text).toContain('FAILED')
  expect((await ui.find({ key: 'background-view' }))?.text).toContain('failed (exit 1)')
  await ui.unmount()
})

test('sweepItems lists a recently failed background task, not a completed or an old one', () => {
  const task = (id: string, status: BackgroundStatus, endedAt: number) => ({
    ...(bg.startedBy('Bash', { command: id, description: `job ${id}` }, { backgroundTaskId: id }, { now: 0, stepIds: ['1.2'] }) as NonNullable<ReturnType<typeof bg.startedBy>>),
    status,
    endedAt,
    exitCode: status === 'failed' ? 1 : 0,
  })
  const now = 3 * 24 * 3_600_000
  const items = sweepItems(null, [], budgetsOf(undefined, {}, 'usd'), EMPTY_HISTORY, now, undefined, [], [task('fresh', 'failed', now - 60_000), task('old', 'failed', 1000), task('fine', 'completed', now - 60_000)])
  expect(items.map(one => [one.kind, one.title])).toEqual([['background', 'job fresh']])
  expect(items[0]?.reason).toBe('failed (exit 1) · fresh · for 1.2')
  expect(sweepPrompt(items, 'plan.md', '2026-12-02')).toContain('[background] job fresh')
  expect([...conditions(null, [], 0, budgetsOf(undefined, {}, 'usd'), notifyKindsOf(undefined), [task('fresh', 'failed', 5), task('fine', 'completed', 5)])]).toEqual([
    ['failed:bg:fresh', 'Background task failed: job fresh'],
  ])
})
