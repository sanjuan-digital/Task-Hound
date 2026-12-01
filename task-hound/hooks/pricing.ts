import type { TokenUse, Unit } from '../types'

/**
 * Phase 24: prices, token use, and measuring in the project's unit (dollars or tokens).
 *
 * Where Claude Code gives a dollar figure (the session, an Agent call's subagent), that figure is used. These prices
 * price only what it doesn't (a workflow's agents), so they can be the person's own: API rates, a negotiated rate,
 * or zero on a plan where tokens matter and dollars don't.
 */

/** Dollars per million tokens. */
export type Price = { input: number; output: number; cacheWrite5m: number; cacheWrite1h: number; cacheRead: number }

export const NO_USE: TokenUse = { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 }

/** A price from input and output; cache writes at 1.25x (5 minutes) and 2x (1 hour) of input, reads at `readShare`. */
const priced = (input: number, output: number, readShare = 0.1): Price => ({
  input,
  output,
  cacheWrite5m: input * 1.25,
  cacheWrite1h: input * 2,
  cacheRead: input * readShare,
})

/**
 * Anthropic's first-party API rates as of 2026-11-03, by model id (a key matches an id that contains it; the longest
 * match wins). Cache reads are 0.1x of input except where noted. The person's `prices` override any of them.
 */
export const DEFAULT_PRICES: Readonly<Record<string, Price>> = {
  'fable-5-2': priced(8, 40, 0.025),
  'mythos-5-2': priced(8, 40, 0.025),
  'fable-5-1': priced(10, 50, 0.025),
  'mythos-5-1': priced(10, 50, 0.025),
  'fable-5': { ...priced(10, 50), cacheRead: 1 },
  'mythos-5': { ...priced(10, 50), cacheRead: 1 },
  'opus-5-5': priced(4, 20, 0.05),
  'opus-5': priced(5, 25),
  'opus-4-8': priced(5, 25),
  'opus-4-7': priced(5, 25),
  'opus-4-6': priced(5, 25),
  'sonnet-5-5': priced(2, 10, 0.05),
  'sonnet-5': priced(2, 10),
  'sonnet-4-6': priced(3, 15),
  // Haiku 5.5 is priced for prompts up to 100K tokens; longer ones cost more.
  'haiku-5-5': priced(0.1, 0.5),
  'haiku-4-5': priced(1, 5),
}

const FIELDS: readonly (keyof Price)[] = ['input', 'output', 'cacheWrite5m', 'cacheWrite1h', 'cacheRead']

/**
 * The person's prices: `opus-5-5 = 4/20; sonnet = 2/10/2.5/4/0.2` (dollars per million tokens: input / output, then
 * optionally 5-minute cache write / 1-hour cache write / cache read; left out, those follow input as the API's do).
 * Entries are separated by `;` or new lines; a key matches a model id that contains it. Junk entries are skipped.
 */
export function parsePrices(text: string | undefined): Record<string, Price> {
  const found: Record<string, Price> = {}
  for (const entry of (text ?? '').split(/[;\n]/)) {
    const m = /^\s*([\w.-]+)\s*[=:]\s*([\d.\s/]+?)\s*$/.exec(entry)
    if (!m) continue
    const numbers = (m[2] ?? '').split('/').map(one => Number(one.trim()))
    if (numbers.length < 2 || numbers.some(one => !Number.isFinite(one) || one < 0)) continue
    const base = priced(numbers[0] ?? 0, numbers[1] ?? 0)
    FIELDS.slice(2).forEach((field, at) => {
      const value = numbers[at + 2]
      if (value !== undefined) base[field] = value
    })
    found[(m[1] ?? '').toLowerCase()] = base
  }
  return found
}

/** The price of a model: the person's, then the defaults; the longest key the id contains wins. Null when none fits. */
export function priceFor(model: string | null | undefined, own: Readonly<Record<string, Price>> = {}): Price | null {
  const id = (model ?? '').toLowerCase()
  if (id === '') return null
  const best = (table: Readonly<Record<string, Price>>) =>
    Object.keys(table)
      .filter(key => id.includes(key))
      .sort((a, b) => b.length - a.length)[0]
  const mine = best(own)
  if (mine !== undefined) return own[mine] ?? null
  const fallback = best(DEFAULT_PRICES)
  return fallback === undefined ? null : (DEFAULT_PRICES[fallback] ?? null)
}

/** What a use costs at a price, in dollars. */
export function costOfUse(use: TokenUse, price: Price): number {
  return (
    (use.input * price.input +
      use.output * price.output +
      use.cacheRead * price.cacheRead +
      use.cacheWrite5m * price.cacheWrite5m +
      use.cacheWrite1h * price.cacheWrite1h) /
    1_000_000
  )
}

/** A turn's usage as the engine reports it, split; the cache writes by their lifetime where it says, else as 5 minutes. */
export function useOf(
  usage:
    | {
        input_tokens: number
        output_tokens: number
        cache_read_input_tokens: number
        cache_creation_input_tokens: number
        ephemeral_5m_input_tokens?: number
        ephemeral_1h_input_tokens?: number
      }
    | undefined,
): TokenUse {
  if (usage === undefined) return NO_USE
  const oneHour = usage.ephemeral_1h_input_tokens ?? 0
  return {
    input: usage.input_tokens,
    output: usage.output_tokens,
    cacheRead: usage.cache_read_input_tokens,
    cacheWrite1h: oneHour,
    cacheWrite5m: usage.ephemeral_5m_input_tokens ?? Math.max(0, usage.cache_creation_input_tokens - oneHour),
  }
}

export const addUse = (a: TokenUse | undefined, b: TokenUse): TokenUse => ({
  input: (a?.input ?? 0) + b.input,
  output: (a?.output ?? 0) + b.output,
  cacheRead: (a?.cacheRead ?? 0) + b.cacheRead,
  cacheWrite5m: (a?.cacheWrite5m ?? 0) + b.cacheWrite5m,
  cacheWrite1h: (a?.cacheWrite1h ?? 0) + b.cacheWrite1h,
})

/** All the tokens of a use: input, output, and the cache's reads and writes. */
export const totalOf = (use: TokenUse | undefined) =>
  use === undefined ? 0 : use.input + use.output + use.cacheRead + use.cacheWrite5m + use.cacheWrite1h

/** The share of the input side that came from the cache: high means cheap, efficient turns. Null with no input. */
export function cacheShare(use: TokenUse | undefined): number | null {
  if (use === undefined) return null
  const inputSide = use.input + use.cacheRead + use.cacheWrite5m + use.cacheWrite1h
  return inputSide === 0 ? null : use.cacheRead / inputSide
}

/** Something measured in either unit: a dollar figure, and its tokens (split where known, else a total). */
export type Measured = { costUsd: number | null; use?: TokenUse; tokens?: number }

/** Its amount in the unit: dollars, or all its tokens; null where that unit has nothing yet. */
export function measure(thing: Measured, unit: Unit): number | null {
  if (unit === 'usd') return thing.costUsd
  const total = thing.use !== undefined ? totalOf(thing.use) : (thing.tokens ?? 0)
  return total > 0 ? total : null
}

/** A count of tokens, short: `950`, `12k`, `3.4M`. */
export function tokenText(count: number): string {
  return count >= 1_000_000 ? `${(count / 1_000_000).toFixed(1)}M` : count >= 1000 ? `${Math.round(count / 1000)}k` : String(count)
}

/** An amount in the unit, for a line of text: `$1.84` or `3.4M tok`. Empty for null. */
export function amountText(value: number | null, unit: Unit): string {
  if (value === null) return ''
  if (unit === 'tokens') return `${tokenText(value)} tok`
  return value > 0 && value < 0.01 ? '<$0.01' : `$${value.toFixed(2)}`
}

/** A budget as people write it: `$2`, `$1.50`, `2M tok`. */
export function limitText(value: number, unit: Unit): string {
  if (unit === 'tokens') return `${tokenText(value)} tok`
  return Number.isInteger(value) ? `$${value}` : `$${value.toFixed(2)}`
}

/** A token amount as people write it: `2M`, `500k`, `1.5m`, `250000`; null for '', `off`, 0 or junk. */
export function tokenAmount(value: unknown): number | null {
  if (value === undefined || value === null) return null
  const m = /^\s*(\d+(?:\.\d+)?)\s*([km]?)\s*(?:tok(?:ens)?)?\s*$/i.exec(String(value))
  if (!m) return null
  const scale = { '': 1, k: 1000, m: 1_000_000 }[(m[2] ?? '').toLowerCase() as '' | 'k' | 'm']
  const amount = Number(m[1]) * scale
  return amount > 0 ? Math.round(amount) : null
}
