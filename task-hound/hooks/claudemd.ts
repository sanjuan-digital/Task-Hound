/**
 * "Task-houndification" (phase 22.1): a short Task-Hound section in the project's CLAUDE.md, so Claude keeps the plan
 * true even where the mod is not loaded (another machine, a headless run). Written only with the person's yes (or by
 * /task-hound claude-md, which is the asking), between markers, never touching the person's own lines.
 */

export const BLOCK_START = '<!-- task-hound:start -->'
export const BLOCK_END = '<!-- task-hound:end -->'

/** The section, for a plan at `planPath` (relative to the project root, forward slashes). */
export function claudeBlock(planPath: string): string {
  return [
    BLOCK_START,
    '## Task-Hound plan',
    '',
    `This project's work plan is \`${planPath}\`. Task-Hound shows it in its pane and keeps its history; keep it true.`,
    '',
    "- Flip a step's checkbox as its work moves: `[ ]` to do, `[~]` in progress, `[?]` ready for the person to review, `[x]` done, `[!]` blocked (with a `note:` saying why), `[-]` skipped. A GATE is done only when the person approves it.",
    '- Work that matches no step gets a step first (or a question to the person), then the work. Nothing happens off the plan.',
    '- A question only the person can answer goes under its step as an `ask:` bullet; the sweep puts it to them.',
    '- Name the step in brackets in Agent descriptions and commit subjects: `[3.2] guard tests`.',
    "- Never renumber, reword, reorder or delete the plan's lines unless the person asks: add, don't rewrite.",
    BLOCK_END,
  ].join('\n')
}

/** Whether a CLAUDE.md already has the section (any version of it). */
export const hasBlock = (text: string) => text.includes(BLOCK_START)

/**
 * The CLAUDE.md with the section: replaced in place where an earlier version is there, else added at the end after a
 * blank line. Every line outside the markers is kept as it was, line endings included.
 */
export function withBlock(text: string, planPath: string): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const block = claudeBlock(planPath).split('\n').join(eol)
  const start = text.indexOf(BLOCK_START)
  const end = text.indexOf(BLOCK_END)
  if (start !== -1 && end > start) return text.slice(0, start) + block + text.slice(end + BLOCK_END.length)
  if (text.trim() === '') return block + eol
  const gap = text.endsWith(eol + eol) ? '' : text.endsWith(eol) ? eol : eol + eol
  return text + gap + block + eol
}

/** The plan's path as the block names it: relative to the project root where it is inside it, forward slashes. */
export function planPathFor(root: string, file: string): string {
  const slash = (path: string) => path.replace(/\\/g, '/')
  const base = slash(root).replace(/\/+$/, '')
  const full = slash(file)
  return full.toLowerCase().startsWith(base.toLowerCase() + '/') ? full.slice(base.length + 1) : full
}
