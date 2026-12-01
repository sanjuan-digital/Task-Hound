import type { Commit, GitFile, GitState, Worktree } from '../types'

const ID = /^\d\w*(?:\.\w+)*$/
const RECORD = '\x1e'
const FIELD = '\x1f'

/**
 * The commands Task-Hound runs; each is read-only. Status takes no index lock (so it never fails a commit
 * running at the same moment), and paths come unquoted, so `é.txt` stays `é.txt`.
 */
export const GIT_STATUS = [
  'git',
  '--no-optional-locks',
  '-c',
  'core.quotepath=off',
  'status',
  '--porcelain=v2',
  '--branch',
  '--untracked-files=normal',
] as const
export const GIT_LOG = [
  'git',
  'log',
  '-n',
  '100',
  '--no-color',
  `--format=${RECORD}%H${FIELD}%h${FIELD}%ct${FIELD}%an${FIELD}%s${FIELD}%(trailers:key=Task,valueonly,separator=%x2C)`,
  '--shortstat',
] as const
export const GIT_WORKTREES = ['git', 'worktree', 'list', '--porcelain'] as const
export const gitShow = (hash: string) => ['git', 'show', '--no-color', '--format=', '--patch', hash] as const

export const NO_REPO: GitState = {
  isRepo: false,
  branch: null,
  upstream: null,
  ahead: 0,
  behind: 0,
  changed: [],
  commits: [],
  worktrees: [],
}

/** Step ids a commit names: `[3.2]`, `[3.2, 3.3]` in its subject, or a `Task: 3.2` trailer. */
export function stepIdsOf(subject: string, trailer = ''): string[] {
  const ids: string[] = []
  for (const group of subject.matchAll(/\[([^\]]+)\]/g)) {
    for (const one of (group[1] ?? '').split(/,\s*/)) if (ID.test(one.trim())) ids.push(one.trim())
  }
  for (const one of trailer.split(/[,\s]+/)) if (ID.test(one.trim())) ids.push(one.trim())

  return [...new Set(ids)]
}

/** The step a branch is named for: `th/3.2-guard` is 3.2 (`td/`, the name before the rename, too). */
export function branchStep(branch: string | null): string | null {
  return /^t[hd]\/(\d\w*(?:\.\w+)*?)(?:-|$)/.exec(branch ?? '')?.[1] ?? null
}

/** `git status --porcelain=v2 --branch`. */
export function parseStatus(text: string): Pick<GitState, 'branch' | 'upstream' | 'ahead' | 'behind' | 'changed'> {
  const state = { branch: null as string | null, upstream: null as string | null, ahead: 0, behind: 0, changed: [] as GitFile[] }
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('# branch.head ')) {
      const head = line.slice(14).trim()
      state.branch = head === '(detached)' ? null : head
    } else if (line.startsWith('# branch.upstream ')) state.upstream = line.slice(18).trim()
    else if (line.startsWith('# branch.ab ')) {
      const ab = /\+(\d+) -(\d+)/.exec(line)
      state.ahead = Number(ab?.[1] ?? 0)
      state.behind = Number(ab?.[2] ?? 0)
    } else if (line.startsWith('? ')) state.changed.push({ path: line.slice(2), code: '?' })
    else if (/^[12u] /.test(line)) {
      const parts = line.split(' ')
      const xy = parts[1] ?? '..'
      // Ordinary (1) has 8 fields before the path, renamed (2) 9, unmerged (u) 10; a path may hold spaces.
      const before = line.startsWith('1 ') ? 8 : line.startsWith('2 ') ? 9 : 10
      const path = parts.slice(before).join(' ').split('\t')[0] ?? ''
      const code = line.startsWith('u ') ? 'U' : xy.replace(/\./g, '')[0] ?? 'M'
      state.changed.push({ path, code })
    }
  }

  return state
}

/** `git log` in GIT_LOG's format, each record followed by its shortstat line. */
export function parseLog(text: string): Commit[] {
  const commits: Commit[] = []
  for (const record of text.split(RECORD)) {
    if (record.trim() === '') continue
    const [head = '', ...rest] = record.split(/\r?\n/)
    const [hash = '', short = '', at = '0', author = '', subject = '', trailer = ''] = head.split(FIELD)
    const stat = rest.join(' ')
    commits.push({
      hash,
      short,
      at: Number(at) * 1000,
      author,
      subject,
      stepIds: stepIdsOf(subject, trailer),
      files: Number(/(\d+) files? changed/.exec(stat)?.[1] ?? 0),
      added: Number(/(\d+) insertions?/.exec(stat)?.[1] ?? 0),
      removed: Number(/(\d+) deletions?/.exec(stat)?.[1] ?? 0),
    })
  }

  return commits
}

/** `git worktree list --porcelain`. */
export function parseWorktrees(text: string): Worktree[] {
  const trees: Worktree[] = []
  for (const block of text.split(/\r?\n\r?\n/)) {
    const path = /^worktree (.*)$/m.exec(block)?.[1]
    if (path === undefined) continue
    const branch = /^branch refs\/heads\/(.*)$/m.exec(block)?.[1] ?? null
    trees.push({ path: path.trim(), branch: branch?.trim() ?? null })
  }

  return trees
}

/** The commits that name a step, newest first. */
export function commitsFor(git: GitState | null, id: string | null): Commit[] {
  return git === null || id === null ? [] : git.commits.filter(commit => commit.stepIds.includes(id))
}

const MAX_DIFF_LINES = 400

/** A diff cut to what a pane can hold, ending on a whole hunk where it can. */
export function trimDiff(text: string): { text: string; isCut: boolean } {
  const lines = text.split(/\r?\n/)
  if (lines.length <= MAX_DIFF_LINES) return { text, isCut: false }
  let end = MAX_DIFF_LINES
  // Back up to the line before a hunk or file header, so the last hunk is whole.
  for (let i = MAX_DIFF_LINES; i > MAX_DIFF_LINES / 2; i--) {
    if (/^(@@|diff --git)/.test(lines[i] ?? '')) {
      end = i
      break
    }
  }

  return { text: lines.slice(0, end).join('\n'), isCut: true }
}
