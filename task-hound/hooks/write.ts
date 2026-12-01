import type { StepStatus } from '../types'
import { parsePlan } from './plan'

const MARK: Record<StepStatus, string> = { todo: ' ', doing: '~', review: '?', done: 'x', blocked: '!', skipped: '-' }
export const STATUSES = Object.keys(MARK) as StepStatus[]

export type Update = { step: string; status: StepStatus; note?: string }
export type Applied = { text: string; line: number; was: StepStatus } | { error: string }

/**
 * The write protocol (BRIEF-v2 section 6): find the step by its id in the file as it is now, change the one
 * checkbox character, and put a note bullet after the step's body. Every other line, and the file's line endings,
 * stay byte for byte. A gate is a person's to pass: the tool never marks one done or skipped.
 */
export function applyUpdate(text: string, update: Update): Applied {
  if (!STATUSES.includes(update.status)) return { error: `Unknown status "${update.status}"; use one of ${STATUSES.join(', ')}.` }
  const plan = parsePlan(text)
  const matches = plan.phases.flatMap(phase => phase.steps).filter(step => step.id === update.step)
  if (matches.length === 0) return { error: `No step ${update.step} in the plan.` }
  if (matches.length > 1) return { error: `Step ${update.step} appears ${matches.length} times; give each its own id first.` }
  const step = matches[0]
  if (step === undefined) return { error: `No step ${update.step} in the plan.` }
  if (step.isGate && (update.status === 'done' || update.status === 'skipped')) {
    return { error: `${update.step} is a gate: the person passes it. Ask them, or set it to review.` }
  }

  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/)
  const index = step.line - 1
  const current = lines[index] ?? ''
  // The line must still be the step the parse found (it is the same text, read once); anything else writes nothing.
  const box = /^([-*] \[)(.)(\])/.exec(current.replace(/^﻿/, ''))
  if (!box) return { error: `Line ${step.line} is no longer step ${update.step}; nothing was written.` }
  const at = current.indexOf('[') + 1
  lines[index] = current.slice(0, at) + MARK[update.status] + current.slice(at + 1)

  const note = update.note?.replace(/\s*\r?\n\s*/g, ' ').trim()
  if (note) {
    // After the step's body: every following line that is indented (or blank between indented lines).
    let end = index + 1
    while (end < lines.length && (/^\s+\S/.test(lines[end] ?? '') || ((lines[end] ?? '') === '' && /^\s+\S/.test(lines[end + 1] ?? '')))) end++
    lines.splice(end, 0, `  - note: ${note}`)
  }

  return { text: lines.join(eol), line: step.line, was: step.status }
}
