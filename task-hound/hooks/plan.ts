import type { Phase, Plan, Step, StepDetail, StepStatus } from '../types'

const MARKS: Record<string, StepStatus> = {
  ' ': 'todo',
  '~': 'doing',
  // Obsidian's in-progress mark.
  '/': 'doing',
  '?': 'review',
  x: 'done',
  X: 'done',
  '!': 'blocked',
  '-': 'skipped',
}

const STEP = /^[-*] \[(.)\]\s+(.*)$/
const STEP_ID = /^(\d\w*(?:\.\w+)*)\s+(.*)$/
const INDENTED = /^([ \t]+)(\S.*?)\s*$/
const BULLET = /^[-*+]\s+(.*)$/
const CHECK = /^\[(.)\]\s+(.*)$/
const KEYED = /^(what|why|done|files|run|link|links|note|notes|ask):\s*(.*)$/i
const LINKED_STEP = /\[(\d\w*(?:\.\w+)*)\]/

type Key = 'what' | 'why' | 'done' | 'files' | 'run' | 'links' | 'notes' | 'ask'

const emptyDetail = (): StepDetail => ({ what: [], why: [], done: [], files: [], run: [], links: [], ask: [] })

const unquote = (text: string) => text.trim().replace(/^`(.*)`$/, '$1')

/** Takes `@who #tag est:2h dep:3.1,3.2 gh:42` out of a step's text. */
const TOKEN = /^(@[\w.-]+|#[A-Za-z][\w-]*|est:\S+|dep:[\w.,]+|gh:#?\d+)$/i

/**
 * Takes `@who #tag est:2h dep:3.1,3.2 gh:42` off the end of a step's text. Only the trailing run of
 * tokens counts, so prose that mentions `@name` or `#word` mid-sentence keeps its words.
 */
function takeTokens(text: string) {
  const found = { owner: null as string | null, tags: [] as string[], est: null as string | null, deps: [] as string[], issue: null as string | null }
  const words = text.trim().split(/(\s+)/)
  // words alternates word, space, word…; walk back over trailing tokens.
  let end = words.length
  while (end > 0 && TOKEN.test(words[end - 1] ?? '')) end -= end >= 2 ? 2 : 1
  const tokens = words.slice(end).filter(word => word.trim() !== '')
  for (const word of tokens) {
    let m: RegExpExecArray | null
    if ((m = /^@([\w.-]+)$/.exec(word))) found.owner ??= m[1] ?? null
    else if ((m = /^#([A-Za-z][\w-]*)$/.exec(word))) found.tags.push(m[1] ?? '')
    else if ((m = /^est:(\S+)$/i.exec(word))) found.est = m[1] ?? null
    else if ((m = /^dep:([\w.,]+)$/i.exec(word))) found.deps.push(...(m[1] ?? '').split(',').filter(Boolean))
    else if ((m = /^gh:#?(\d+)$/i.exec(word))) found.issue = m[1] ?? null
  }

  return { ...found, text: words.slice(0, end).join('').trim() }
}

/** Splits `a.ts, b.ts (x, y)` on the commas outside brackets and backticks: `a.ts` and `b.ts (x, y)`. */
function splitList(value: string): string[] {
  const parts: string[] = []
  let depth = 0
  let isCode = false
  let part = ''
  for (const char of value) {
    if (char === '`') isCode = !isCode
    else if (!isCode && (char === '(' || char === '[')) depth++
    else if (!isCode && (char === ')' || char === ']')) depth = Math.max(0, depth - 1)
    if (char === ',' && depth === 0 && !isCode) {
      parts.push(part)
      part = ''
    } else part += char
  }
  parts.push(part)

  return parts.map(one => one.trim()).filter(Boolean)
}

function makeStep(mark: string, rest: string, line: number): Step {
  let body = rest.trim()
  let isGate = /^GATE\b/.test(body)
  if (isGate) body = body.slice(4).trim()
  const id = STEP_ID.exec(body)
  if (id) body = (id[2] ?? '').trim()
  // `3.3 GATE Approve`: the id first, then the word.
  if (/^GATE\b/.test(body)) {
    isGate = true
    body = body.slice(4).trim()
  }
  const tokens = takeTokens(body)

  return {
    id: id?.[1] ?? null,
    text: tokens.text,
    status: MARKS[mark] ?? 'todo',
    isGate,
    notes: [],
    owner: tokens.owner,
    tags: tokens.tags,
    est: tokens.est,
    deps: tokens.deps,
    issue: tokens.issue,
    detail: emptyDetail(),
    line,
  }
}

/** Where an indented line under a step goes: a key of its detail, or its notes. */
class BodyReader {
  private key: Key | null = null
  private keyIndent = 0

  constructor(private readonly step: Step) {}

  read(indent: number, content: string) {
    const bullet = BULLET.exec(content)
    const text = bullet ? (bullet[1] ?? '') : content
    const check = bullet ? CHECK.exec(text) : null
    // A nested checkbox is a "done when" line, wherever it sits.
    if (check) {
      this.step.detail.done.push({ text: (check[2] ?? '').trim(), isDone: /[xX]/.test(check[1] ?? '') })
      return
    }
    const keyed = KEYED.exec(text)
    if (keyed) {
      const raw = (keyed[1] ?? '').toLowerCase()
      const key: Key = raw === 'link' ? 'links' : raw === 'note' ? 'notes' : (raw as Key)
      this.key = key
      this.keyIndent = indent
      this.add(key, (keyed[2] ?? '').trim(), false)
      return
    }
    // Deeper than the key above it: that key's next item, or the rest of its last line.
    if (this.key !== null && indent > this.keyIndent) {
      this.add(this.key, text.trim(), !bullet)
      return
    }
    this.key = null
    this.step.notes.push(text.trim())
  }

  private add(key: Key, value: string, isContinued: boolean) {
    if (value === '') return
    if (key === 'notes') return this.push(this.step.notes, value, isContinued)
    const detail = this.step.detail
    if (key === 'done') {
      const last = detail.done.at(-1)
      if (isContinued && last) last.text += ' ' + value
      else detail.done.push({ text: value, isDone: false })
      return
    }
    if (key === 'files') {
      for (const file of splitList(value)) if (unquote(file) !== '') detail.files.push(unquote(file))
      return
    }
    if (key === 'run') return this.push(detail.run, unquote(value), isContinued)
    this.push(detail[key], value, isContinued)
  }

  private push(list: string[], value: string, isContinued: boolean) {
    if (isContinued && list.length > 0) list[list.length - 1] += ' ' + value
    else list.push(value)
  }
}

/**
 * What the parser made of one line of the file: the plan check counts these, so no line goes unaccounted for.
 * `fence` and `front-matter` lines are kept in the file but not drawn; `blank` lines carry nothing.
 */
export type LineRole =
  | 'blank'
  | 'front-matter'
  | 'fence'
  | 'title'
  | 'phase'
  | 'step'
  | 'step-body'
  | 'subheading'
  | 'phase-note'
  | 'plan-note'

export function parsePlan(text: string): Plan {
  return parseWithRoles(text).plan
}

/** The plan, and each line's role (index 0 is line 1). */
export function parseWithRoles(text: string): { plan: Plan; roles: LineRole[] } {
  const plan: Plan = { title: '', phases: [], notes: [], meta: {} }
  // Windows editors may start the file with a byte-order mark.
  const lines = text.replace(/^﻿/, '').split(/\r?\n/)
  const roles: LineRole[] = lines.map(line => (line.trim() === '' ? 'blank' : 'plan-note'))
  let phase: Phase | undefined
  let step: Step | undefined
  let body: BodyReader | undefined
  let inFence = false
  let start = 0

  if (lines[0]?.trim() === '---') {
    const end = lines.findIndex((line, i) => i > 0 && line.trim() === '---')
    if (end > 0) {
      // `key: value`; an indented `sub: value` under a key is `key.sub`; `key: { a: 1, b: 2 }` is `key.a`, `key.b`.
      let parent = ''
      for (const line of lines.slice(1, end)) {
        const nested = /^\s+([\w-]+):\s*(.*)$/.exec(line)
        if (nested && parent !== '') {
          plan.meta[`${parent}.${nested[1] ?? ''}`] = (nested[2] ?? '').trim()
          continue
        }
        const pair = /^([\w-]+):\s*(.*)$/.exec(line)
        if (!pair) continue
        parent = pair[1] ?? ''
        const value = (pair[2] ?? '').trim()
        plan.meta[parent] = value
        const flow = /^\{(.*)\}$/.exec(value)
        for (const item of flow ? (flow[1] ?? '').split(',') : []) {
          const kv = /^\s*([\w-]+)\s*:\s*(.*?)\s*$/.exec(item)
          if (kv) plan.meta[`${parent}.${kv[1] ?? ''}`] = kv[2] ?? ''
        }
      }
      for (let i = 0; i <= end; i++) roles[i] = 'front-matter'
      start = end + 1
    }
  }

  const noteOutsideSteps = (note: string) => (phase ? phase.notes : plan.notes).push(note)

  for (let i = start; i < lines.length; i++) {
    const line = lines[i] ?? ''
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence
      roles[i] = 'fence'
      continue
    }
    if (inFence) {
      roles[i] = 'fence'
      continue
    }
    if (line.trim() === '') continue
    if (/^# /.test(line)) {
      plan.title = line.slice(2).trim()
      roles[i] = 'title'
      continue
    }
    if (/^## /.test(line)) {
      roles[i] = 'phase'
      phase = { title: line.slice(3).trim(), steps: [], notes: [] }
      plan.phases.push(phase)
      step = undefined
      continue
    }
    const found = STEP.exec(line)
    if (found) {
      roles[i] = 'step'
      step = makeStep(found[1] ?? ' ', found[2] ?? '', i + 1)
      body = new BodyReader(step)
      if (!phase) {
        phase = { title: 'Steps', steps: [], notes: [] }
        plan.phases.push(phase)
      }
      phase.steps.push(step)
      continue
    }
    const indented = INDENTED.exec(line)
    if (indented && step && body) {
      roles[i] = 'step-body'
      body.read((indented[1] ?? '').replace(/\t/g, '    ').length, indented[2] ?? '')
      continue
    }
    // Any other line ends the step: it belongs to the phase (or the plan, before the first phase).
    step = undefined
    // A subheading inside a phase is one of its notes, so the pane shows it rather than dropping it.
    const isSubheading = /^#{3,} /.test(line)
    roles[i] = isSubheading ? 'subheading' : phase ? 'phase-note' : 'plan-note'
    const text = isSubheading ? line.replace(/^#+\s*/, '').trim() : line.trim().replace(/^[-*+]\s+/, '')
    if (text !== '') noteOutsideSteps(text)
  }

  return { plan, roles }
}

export const isFinished = (step: Step) => step.status === 'done' || step.status === 'skipped'

export function phaseStatus(phase: Phase): StepStatus {
  const steps = phase.steps
  if (steps.length === 0) return 'todo'
  if (steps.every(isFinished)) return 'done'
  if (steps.some(s => s.status === 'blocked')) return 'blocked'
  if (steps.some(s => s.status === 'doing')) return 'doing'
  if (steps.some(s => s.status === 'review')) return 'review'
  if (steps.some(s => s.status === 'done')) return 'doing'
  return 'todo'
}

/** Steps done, and steps counted (skipped ones are not). */
export function progress(steps: readonly Step[]): { done: number; total: number } {
  const counted = steps.filter(s => s.status !== 'skipped')
  return { done: counted.filter(s => s.status === 'done').length, total: counted.length }
}

/** The first phase not yet done: the one the pane opens. */
export function currentPhase(plan: Plan): Phase | undefined {
  return plan.phases.find(p => phaseStatus(p) !== 'done')
}

/** The step id an Agent description or a commit subject names in brackets: `[3.2] guard tests`. */
export function stepIdIn(description: string): string | null {
  return LINKED_STEP.exec(description)?.[1] ?? null
}

export const allSteps = (plan: Plan) => plan.phases.flatMap(phase => phase.steps)

/** The ids among a step's deps that are not finished yet; an id the plan doesn't hold is not waited on. */
export function waitingOn(plan: Plan, step: Step): string[] {
  const byId = new Map(allSteps(plan).flatMap(one => (one.id === null ? [] : [[one.id, one] as const])))
  return step.deps.filter(id => {
    const dep = byId.get(id)
    return dep !== undefined && !isFinished(dep)
  })
}

/** The steps that name this one in their deps. */
export function dependentsOf(plan: Plan, id: string | null): Step[] {
  return id === null ? [] : allSteps(plan).filter(one => one.deps.includes(id))
}

/** The first step to do, in plan order, whose deps are all done; gates wait for a person, so they are not it. */
export function nextReady(plan: Plan): Step | undefined {
  return allSteps(plan).find(one => one.status === 'todo' && !one.isGate && waitingOn(plan, one).length === 0)
}

/** A gate whose phase has nothing else left: it waits on the person. */
export function isGateReady(phase: Phase, gate: Step): boolean {
  return gate.isGate && !isFinished(gate) && phase.steps.every(one => one === gate || one.isGate || isFinished(one))
}

/** Steps that need a person now: review, blocked, gates that are ready, and open steps with a question (`ask:`). */
export function needsYou(plan: Plan): Step[] {
  return plan.phases.flatMap(phase =>
    phase.steps.filter(
      one =>
        one.status === 'review' ||
        one.status === 'blocked' ||
        isGateReady(phase, one) ||
        (one.detail.ask.length > 0 && !isFinished(one)),
    ),
  )
}
