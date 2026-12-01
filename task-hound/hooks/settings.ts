import type { Budgets, NotifyKind, Plan, Unit } from '../types'
import { parsePrices, tokenAmount } from './pricing'
import type { Price } from './pricing'

/** Dollar budgets by default; token budgets are off until set (phase 24). */
export const DEFAULT_BUDGETS: Omit<Budgets, 'unit'> = { agent: 2, session: 20, phase: null }
const DEFAULT_TOKEN_BUDGETS: Omit<Budgets, 'unit'> = { agent: null, session: null, phase: null }
export const NOTIFY_KINDS: readonly NotifyKind[] = ['gate', 'failed', 'phase-done', 'budget']

/** A dollar amount from the plan or an option; '', `off`, 0 or junk is unset. */
function dollars(value: unknown): number | null {
  if (value === undefined || value === null) return null
  const text = String(value).trim().replace(/^\$/, '')
  if (text === '' || /^(off|none|no)$/i.test(text)) return null
  const amount = Number(text)
  return Number.isFinite(amount) && amount > 0 ? amount : null
}

/**
 * Budgets: the lower of the project's (front matter `budget:`) and the person's (userConfig) where both are set,
 * else whichever is set, else the default. Warnings only: nothing is ever stopped.
 */
export function budgetsOf(meta: Plan['meta'] | undefined, options: Readonly<Record<string, unknown>>, unit: Unit = 'usd'): Budgets {
  // In tokens: front matter `budget: { sessionTokens: 2M }`, options budgetSessionTokens (and agent, phase alike).
  const suffix = unit === 'tokens' ? 'Tokens' : ''
  const read = unit === 'tokens' ? tokenAmount : dollars
  const defaults = unit === 'tokens' ? DEFAULT_TOKEN_BUDGETS : DEFAULT_BUDGETS
  const pick = (field: 'agent' | 'session' | 'phase', option: string): number | null => {
    const key = `budget.${field}${suffix}`
    const project = read(meta?.[key])
    const person = read(options[`${option}${suffix}`])
    // `budget.phase: off` in the plan turns a budget off even where a default exists.
    const isOff = /^(off|none|no)$/i.test(String(meta?.[key] ?? '').trim())
    if (project !== null && person !== null) return Math.min(project, person)
    if (project !== null || person !== null) return project ?? person
    return isOff ? null : defaults[field]
  }

  return { unit, agent: pick('agent', 'budgetAgent'), session: pick('session', 'budgetSession'), phase: pick('phase', 'budgetPhase') }
}

/** The person's prices (option `prices`), with the plan's front matter `prices:` over them for this project. */
export function pricesOf(meta: Plan['meta'] | undefined, options: Readonly<Record<string, unknown>>): Record<string, Price> {
  return { ...parsePrices(typeof options.prices === 'string' ? options.prices : undefined), ...parsePrices(meta?.prices) }
}

/** Which notifications the plan asks for: `notify: [gate, failed]`; `none` or `[]` for none; all when unsaid. */
export function notifyKindsOf(meta: Plan['meta'] | undefined): ReadonlySet<NotifyKind> {
  const raw = meta?.notify
  if (raw === undefined || raw.trim() === '') return new Set(NOTIFY_KINDS)
  const asked = raw
    .replace(/^\[|\]$/g, '')
    .split(/[,\s]+/)
    .map(one => one.trim().toLowerCase())
  return new Set(NOTIFY_KINDS.filter(kind => asked.includes(kind)))
}
