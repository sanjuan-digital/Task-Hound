import type { LineRole } from './plan'
import { parseWithRoles } from './plan'

/**
 * Bringing an existing plan in without wrecking it. Three rules hold everywhere here:
 * - Reading changes nothing (`checkPlan`).
 * - The only change made to existing lines is an id put in front of a step's text; every other byte stays.
 * - Every change is proven before it is written: take the ids back out and the source must come back exactly.
 */

const STATUS_MARKS = new Set([' ', '~', '/', '?', 'x', 'X', '!', '-'])
const STEP_LINE = /^([-*] \[(.)\]\s+)(GATE\s+)?(.*)$/
const HAS_ID = /^(\d\w*(?:\.\w+)*)\s/
const NUMBERED = /^(\s*)(\d+)[.)]\s+(?:\[(.)\]\s+)?(.*\S)\s*$/

export type Problem = { line: number; text: string }

export type Check = {
  lines: number
  counts: Record<LineRole, number>
  steps: number
  stepsWithoutId: number
  problems: Problem[]
}

const splitLines = (text: string) => {
  const bom = text.startsWith('﻿') ? '﻿' : ''
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  return { bom, eol, lines: text.slice(bom.length).split(/\r?\n/) }
}

/** What Task-Hound makes of every line of a plan, and what it gets wrong or leaves out. Reads only. */
export function checkPlan(text: string): Check {
  const { plan, roles } = parseWithRoles(text)
  const { lines } = splitLines(text)
  const counts = Object.fromEntries(
    (['blank', 'front-matter', 'fence', 'title', 'phase', 'step', 'step-body', 'subheading', 'phase-note', 'plan-note'] as LineRole[]).map(role => [role, 0]),
  ) as Record<LineRole, number>
  for (const role of roles) counts[role]++

  const problems: Problem[] = []
  const steps = plan.phases.flatMap(phase => phase.steps)
  const seen = new Map<string, number>()
  for (const step of steps) {
    if (step.id === null) problems.push({ line: step.line, text: 'step has no id: agents and commits cannot link to it (/task-hound ids adds them)' })
    else if (seen.has(step.id)) problems.push({ line: step.line, text: `id ${step.id} is used again (first on line ${seen.get(step.id)}): links go to one of them` })
    else seen.set(step.id, step.line)
  }
  for (const step of steps) {
    for (const dep of step.deps) if (!seen.has(dep)) problems.push({ line: step.line, text: `dep:${dep} names no step in the plan` })
  }

  let fenceStart = -1
  lines.forEach((line, i) => {
    const role = roles[i]
    const at = i + 1
    if (role === 'fence') {
      if (fenceStart < 0) fenceStart = at
      if (i + 1 >= lines.length || roles[i + 1] !== 'fence') {
        problems.push({ line: fenceStart, text: `lines ${fenceStart}-${at}: a fenced block, kept in the file but not shown in the pane` })
        fenceStart = -1
      }
      return
    }
    const step = STEP_LINE.exec(line)
    if (role === 'step' && step && !STATUS_MARKS.has(step[2] ?? ' ')) {
      problems.push({ line: at, text: `mark [${step[2]}] is not a Task-Hound status; it reads as to do` })
    }
    if (role !== 'phase-note' && role !== 'plan-note') return
    if (NUMBERED.test(line)) problems.push({ line: at, text: 'a numbered item, shown as a note, not a step (/task-hound adopt numbered makes these steps)' })
    else if (/^\s*\|/.test(line)) problems.push({ line: at, text: 'a table row, shown as a note' })
    else if (/^\s*[-*+]\s+\[.\]/.test(line)) problems.push({ line: at, text: 'a checkbox Task-Hound does not read as a step (indented outside a step, or a + bullet); shown as a note' })
  })
  problems.sort((a, b) => a.line - b.line)

  return { lines: lines.length, counts, steps: steps.length, stepsWithoutId: steps.filter(step => step.id === null).length, problems }
}

/** The check as markdown, for `/task-hound check`. */
export function checkReport(file: string, check: Check): string {
  const c = check.counts
  const shown = c.title + c.phase + c.step + c['step-body'] + c.subheading + c['phase-note'] + c['plan-note']
  const accounted = shown + c.blank + c.fence + c['front-matter']
  const lines = [
    `# Plan check: ${file}`,
    '',
    `${check.lines} lines: ${c.phase} phases, ${check.steps} steps (${check.stepsWithoutId} without an id), ${c['step-body']} step detail lines, ${c['phase-note'] + c['plan-note'] + c.subheading} notes and subheadings, ${c.blank} blank.`,
    `Not drawn but kept in the file: ${c.fence} fenced lines, ${c['front-matter']} front matter lines.`,
    accounted === check.lines ? 'Every line is accounted for. Task-Hound only read the file; nothing was changed.' : `${check.lines - accounted} lines are unaccounted for.`,
    '',
    `## Problems (${check.problems.length})`,
    ...(check.problems.length === 0 ? ['None.'] : check.problems.slice(0, 40).map(p => `- line ${p.line}: ${p.text}`)),
    ...(check.problems.length > 40 ? [`- and ${check.problems.length - 40} more`] : []),
  ]

  return lines.join('\n')
}

export type IdsResult = {
  text: string
  /** The ids put in, by line (1-based). */
  added: { line: number; id: string }[]
  /** Numbered items made steps, by line, with what the line was. */
  converted: { line: number; was: string }[]
}

/** A phase's number: `Phase 3: …` is 3, `3. Build` is 3, else its place in the plan. */
const phaseNumber = (title: string, ordinal: number) => Number(/phase\s+(\d+)/i.exec(title)?.[1] ?? /^(\d+)[.:)\s]/.exec(title)?.[1] ?? ordinal)

/**
 * Gives every step without an id one: `p.k` with p its phase's number and k the next free number there; a gate
 * takes `p.G`. With `isNumbered`, numbered items in a phase (`1. Do X`, `2. [x] Done`) become steps too.
 * Then proves it: stripping what was added gives the source back, byte for byte, or it throws.
 */
export function addIds(text: string, isNumbered = false): IdsResult {
  const { bom, eol, lines } = splitLines(text)
  const { plan, roles } = parseWithRoles(text)
  const used = new Set(plan.phases.flatMap(phase => phase.steps.map(step => step.id).filter(id => id !== null)))
  const out = [...lines]
  const added: IdsResult['added'] = []
  const converted: IdsResult['converted'] = []
  let phaseNo = 0
  let ordinal = 0

  const nextId = (isGate: boolean) => {
    if (isGate) {
      for (let n = 1; ; n++) {
        const id = `${phaseNo}.G${n === 1 ? '' : n}`
        if (!used.has(id)) return id
      }
    }
    for (let k = 1; ; k++) {
      const id = `${phaseNo}.${k}`
      if (!used.has(id)) return id
    }
  }

  lines.forEach((line, i) => {
    const role = roles[i]
    if (role === 'phase') {
      ordinal++
      phaseNo = phaseNumber(line.slice(3).trim(), ordinal)
      return
    }
    if (role === 'step') {
      const m = STEP_LINE.exec(line)
      if (!m) return
      const isGate = m[3] !== undefined || /^GATE\b/.test(m[4] ?? '')
      if (HAS_ID.test(m[4] ?? '') || HAS_ID.test((m[4] ?? '').replace(/^GATE\s+/, ''))) return
      if (phaseNo === 0) phaseNo = 1
      const id = nextId(isGate)
      used.add(id)
      out[i] = `${m[1]}${m[3] ?? ''}${id} ${m[4]}`
      added.push({ line: i + 1, id })
      return
    }
    if (isNumbered && role === 'phase-note') {
      const m = NUMBERED.exec(line)
      if (!m || (m[1] ?? '') !== '') return
      const id = nextId(false)
      used.add(id)
      const mark = m[3] !== undefined && STATUS_MARKS.has(m[3]) ? m[3] : ' '
      out[i] = `- [${mark}] ${id} ${m[4]}`
      converted.push({ line: i + 1, was: line })
    }
  })

  const result = { text: bom + out.join(eol), added, converted }
  proveIds(text, result)

  return result
}

/** Throws unless taking out exactly the ids added (and putting back the converted lines) gives `source` again. */
export function proveIds(source: string, result: IdsResult) {
  const { bom, eol, lines } = splitLines(result.text)
  const back = [...lines]
  for (const { line, id } of result.added) {
    const at = line - 1
    const before = back[at] ?? ''
    const undone = before.replace(new RegExp(`^([-*] \\[.\\]\\s+(?:GATE\\s+)?)${id.replace(/\./g, '\\.')} `), '$1')
    if (undone === before) throw new Error(`line ${line}: the id ${id} is not where it was put`)
    back[at] = undone
  }
  for (const { line, was } of result.converted) back[line - 1] = was
  if (bom + back.join(eol) !== source) throw new Error('the change touched more than the ids it added; nothing was written')
}

/** The new plan `adopt` writes: front matter naming the source (unless it has its own), a title, the ids. */
export function adoptText(source: string, sourcePath: string, title: string, isNumbered: boolean): IdsResult & { prefixLines: number } {
  const ided = addIds(source, isNumbered)
  const { bom, eol, lines } = splitLines(ided.text)
  const hasFrontMatter = lines[0]?.trim() === '---'
  const hasTitle = parseWithRoles(source).plan.title !== ''
  const prefix = [
    ...(hasFrontMatter ? [] : ['---', `adopted-from: ${sourcePath.replace(/\\/g, '/')}`, '---']),
    ...(hasTitle ? [] : [`# ${title}`, '']),
  ]

  return { ...ided, text: bom + [...prefix, ...lines].join(eol), prefixLines: prefix.length }
}
