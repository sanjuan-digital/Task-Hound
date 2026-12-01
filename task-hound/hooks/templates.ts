/** Starter plans for `/task-hound init <template>`: the v2 format, each step carrying the detail it needs. */
export const TEMPLATE_NAMES = ['feature', 'bugfix', 'release', 'refactor', 'research', 'coordinator-workers'] as const
export type TemplateName = (typeof TEMPLATE_NAMES)[number]

const HEAD = (title: string) => `---
budget: { agent: 2, session: 20 }
notify: [gate, failed, phase-done, budget]
---
# ${title}

What this plan is for, in a line or two.
`

const BODIES: Record<TemplateName, string> = {
  feature: `
## Phase 1: Shape it
- [ ] 1.1 Write down what the feature does and for whom
  - what: The behaviour, the inputs and outputs, what is out of scope.
  - done:
    - [ ] one paragraph a newcomer understands
    - [ ] the edge cases listed
- [ ] 1.2 Find where it lives in the code
  - what: The files and modules it touches; the pattern it should follow.
  - files:
- [ ] GATE 1.G The person agrees with the shape

## Phase 2: Build it
- [ ] 2.1 The core change dep:1.G
  - what:
  - files:
  - run:
- [ ] 2.2 Tests for the behaviour and the edge cases dep:2.1
  - done:
    - [ ] each edge case from 1.1 has a test
- [ ] 2.3 Docs and examples dep:2.1

## Phase 3: Ship it
- [ ] 3.1 Full test run and a self-review of the diff
  - run:
- [ ] GATE 3.G The person reviews and approves
- [ ] 3.2 Merge and release dep:3.G
`,
  bugfix: `
## Phase 1: Reproduce
- [ ] 1.1 A reliable reproduction
  - what: The exact steps, input and environment that show the bug.
  - done:
    - [ ] it fails every time on these steps
- [ ] 1.2 A failing test that captures it dep:1.1
  - files:
  - run:

## Phase 2: Fix
- [ ] 2.1 Find the cause
  - what: Why it happens, not just where.
  - note:
- [ ] 2.2 The fix dep:2.1
  - files:
- [ ] 2.3 The failing test passes; nothing else broke dep:2.2
  - run:
- [ ] GATE 2.G The person checks the fix
`,
  release: `
## Phase 1: Prepare
- [ ] 1.1 Freeze the scope: what is in this release
- [ ] 1.2 Changelog and version bump
  - files: CHANGELOG.md
- [ ] 1.3 Full test run on a clean checkout
  - run:

## Phase 2: Release
- [ ] GATE 2.G The person approves the release
- [ ] 2.1 Tag and publish dep:2.G
  - run:
- [ ] 2.2 Check the published artifact installs and runs dep:2.1

## Phase 3: After
- [ ] 3.1 Announce, and watch for reports for a day
- [ ] 3.2 Note what to do differently next time
`,
  refactor: `
## Phase 1: Pin the behaviour
- [ ] 1.1 Name what must not change
  - what: The public behaviour the refactor keeps exactly.
- [ ] 1.2 Tests that pin it, passing before any change dep:1.1
  - run:

## Phase 2: Refactor in small steps
- [ ] 2.1 First small step, tests green after it dep:1.2
  - files:
- [ ] 2.2 Next small step, tests green after it dep:2.1
- [ ] 2.3 Remove what is now dead dep:2.2

## Phase 3: Check
- [ ] 3.1 Diff review: no behaviour change slipped in
- [ ] GATE 3.G The person approves
`,
  research: `
## Phase 1: Frame
- [ ] 1.1 The question, and what a useful answer looks like
  - done:
    - [ ] the decision this research feeds is named
- [ ] 1.2 Where to look, and what is already known

## Phase 2: Investigate
- [ ] 2.1 Gather sources and evidence dep:1.1
  - link:
- [ ] 2.2 Try it: a spike or a measurement, if the question needs one

## Phase 3: Conclude
- [ ] 3.1 Write it up: findings, confidence, what is still unknown dep:2.1
- [ ] GATE 3.G The person reads it and decides
`,
  'coordinator-workers': `
## Phase 1: Split the work
- [ ] 1.1 Break the job into independent pieces, one step each
  - what: Each piece small enough for one agent, with its files named so two agents never edit one file.
- [ ] 1.2 Write each worker's brief into its step (what, files, done)
- [ ] GATE 1.G The person approves the split

## Phase 2: Workers (one agent per step; put "[2.n]" in each Agent description)
- [ ] 2.1 Worker one @agent dep:1.G
  - what:
  - files:
  - done:
    - [ ] its tests pass
- [ ] 2.2 Worker two @agent dep:1.G
  - what:
  - files:

## Phase 3: Integrate
- [ ] 3.1 Merge the workers' results; resolve overlaps dep:2.1,2.2
- [ ] 3.2 Full test run
  - run:
- [ ] GATE 3.G The person reviews the whole
`,
}

export function template(name: TemplateName, title: string): string {
  return HEAD(title) + BODIES[name]
}

export const isTemplate = (name: string): name is TemplateName => (TEMPLATE_NAMES as readonly string[]).includes(name)
