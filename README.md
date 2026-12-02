<p align="center"><img src="task-hound/docs/images/logo.jpg" alt="Task-Hound logo: a hound baying beside a green check mark" width="180"></p>

# Task-Hound

**See your plan, your progress, and where your input is needed at a glance. Know what your agents are doing, why they are doing it, and what they'll do next, all in one place.**

Task-Hound is a productivity plugin for programmers, designed for use with Claude Code within VS Code. It adds a dashboard beside the chat that tracks a project's status across its phases, along with its agents, workflows, background tasks, git activity and spend. A **Sweep** button has Claude batch up every open item that needs your input and settle them with you in one pass. New phases and steps appear in the dashboard as you discuss them, so your brainstorms always stay in line with the plan.

You made a plan - now *use* it.

<p align="center"><img src="task-hound/docs/images/pane.png" alt="The Task-Hound pane in VS Code: the header with progress, WORKING, NEEDS YOU with a Sweep button, UP NEXT, agents and session cost, then the plan's phases" width="480"></p>

## Why

Because of the lack of a native "plan summary and progress" feature, opening a Claude Code session and trying to remember where you left off, let alone project specifics, can easily become a side mission through old chat logs, markdown and random files. Finally, you give up and ask Claude instead, burning tokens and clogging context. The promise of LLM-assisted coding can quickly get bogged down in the detritus of data left behind and the mental cost of sorting through it all.

Task-Hound puts your projects on a leash and helps you get situated in a single glance instead of a side mission. We think that a tool like Task-Hound should be de rigueur in any IDE harness using LLMs to do work, not an afterthought or a gimmick - so we shipped one. Maybe you can make it better!

- **What the project is doing, why, and what it does next.** Every step carries its working detail: what, why, the checks that say it's done, files, commands and notes. Claude writes these as it goes, so the many assumptions about how things will be done get spelled out where you can see them, not buried in a reply or requiring a new prompt.
- **Your agents never get ahead of you.** Claude puts all phases and goals into the plan, and flips each step's status as the work moves. You see future phases and goals, which Claude may not have elaborated in much detail initially - and is likely buried 4 miles deep in a 3 day old chat, anyway. New phases and steps appear in real-time as they come up.
- **What needs you, without scanning.** You don't have to read the whole plan to find what's waiting on you. Press **Sweep** and Claude puts every open item to you as a short batch of questions: reviews, gates, open questions, blocked steps. It then records your answers in the plan.
- **A top-down view of time, tokens and cost** across phases, steps and agents.

Start a new project with Task-Hound, or add it to an existing one to give it structure right away. In your project it creates only two files: the plan, and a history file beside it. If you say yes, it also adds a short section to your `CLAUDE.md`. The dashboard is drawn from these files and updates in real time as the work moves.

Task-Hound was built for programming projects, but nothing stops you from using it as a smart to-do list for any conversation with Claude that needs planning.

Task-Hound says: *"Prior Planning Prevents Poor Performance!"*

## Contents

- [What it shows](#what-it-shows)
- [Install](#install)
- [Quick start](#quick-start)
- [The pane](#the-pane)
- [The plan file](#the-plan-file)
- [Commands](#commands)
- [Keeping the plan true](#keeping-the-plan-true)
- [Cost, tokens and budgets](#cost-tokens-and-budgets)
- [Bringing in an existing plan](#bringing-in-an-existing-plan)
- [Where the data lives](#where-the-data-lives)
- [Where it runs](#where-it-runs)

## What it shows

- **The plan as cards.** Phases you can open and close, and steps with their status, owner, estimate and checks. A click opens a step's card with everything about it.
- **❗ NEEDS YOU and the Sweep.** One line in the header lists what waits on you, and **Sweep** settles it with Claude in batches.
- **Live agents and workflows.** What each subagent and workflow agent is doing now: its current tool, context, tokens and cost. Flags show when one stalls, fails or runs over budget.
- **Background tasks.** The tests, scripts, dev servers and monitors Claude leaves running, with how each one ended. A failed one shows in the sweep.
- **Git linked to steps.** Commits that name a step (`[3.2]` in the subject) show on that step. The header shows the branch, commits to push and pull, and uncommitted files.
- **Cost and tokens.** Session, phase and step totals in dollars or tokens, with budgets that warn but never stop anything.

Task-Hound is a good dog and makes no model calls. Everything in the pane comes from the plan file, Claude Code's own events and agent list, git and the history file, so watching it costs no tokens. The only cost is a short note in Claude's prompt (about 350 tokens, cached) and the plan edits it asks for.

## Install

In Claude Code (2.1.275 or later):

```
/plugin install task-hound --marketplace sanjuan-digital/Task-Hound
```

**From a clone**, to run it from its folder or work on it: the install script adds the plugin folder to `CLAUDE_CODE_PLUGIN_DIRS` in `~/.claude/settings.json`, keeps any other plugin folders there, and backs the file up first:

```
git clone https://github.com/sanjuan-digital/Task-Hound
powershell -ExecutionPolicy Bypass -File Task-Hound\task-hound\scripts\install.ps1    # Windows
bash Task-Hound/task-hound/scripts/install.sh                                         # Mac and Linux (needs node or python3)
```

Then reload the window, or start a new session. `-Undo` (`--undo`) puts the last backup back. `-Watch` (`--watch`) also reloads Task-Hound whenever its code changes.

## Quick start

1. In a project, run `/task-hound init` (or `/th init`). It writes a starter plan at `.claude/task-hound-plan.md`, and offers to add a short section to the project's `CLAUDE.md` so Claude keeps the plan even where Task-Hound isn't loaded. Already have a plan? See [Bringing in an existing plan](#bringing-in-an-existing-plan).
2. The pane opens. Press `1` Plan, `2` Agents, `3` Workflows, `4` Background, `5` Git. Click a phase to open it, and a step to see its card.
3. Work as usual. Claude adds steps, flips their status, and tags agents and commits with step ids (`[3.2] guard tests`), so agents show under their step and commits on its card.
4. When ❗ NEEDS YOU shows a count, press **Sweep** (`s`) and then **Settle with Claude**.

## The pane

`/task-hound` (or `/th`) opens the pane. It also opens by itself at session start when the project has a plan file.

### Header

- the project's name, with **SEE PLAN** beside it (opens the plan file in VS Code, or copies its path where VS Code's `code` command can't run), and the plan's progress bar
- the git branch, with ↑ commits to push, ↓ commits to pull, changed files, and the last commit's age
- **WORKING:** the steps in progress
- **❗ NEEDS YOU:** steps in review, blocked steps, open questions, and gates whose phase has nothing else left, with **Sweep N** (`s`) right after the label
- **UP NEXT:** the next step that is ready to start
- the agents line, always shown: `● 3 agents running · 1 workflow running`, with how many are flagged
- the session's cost and tokens against its budget, with the **budget in $ ⇄** switch (`u`)

Then the tabs: `1` Plan, `2` Agents, `3` Workflows, `4` Background, `5` Git.

### The sweep (`s`)

A read-only list of everything that needs you, cheapest to settle first:
1. steps in review whose done checks are all ticked (confirm only)
2. gates that are ready
3. questions (`ask:` bullets in the plan)
4. other steps in review
5. blocked steps, with their reason
6. failed or over-budget agents, and background tasks that failed in the last day
7. drift: a done step with unticked checks, a step in progress for a day with no agent on it, files edited while no step was in progress

Within each kind, what unblocks the most steps comes first, then what has waited longest. A click on an item opens its step card.

**Settle with Claude** hands the batch to Claude. Claude asks you up to 4 questions at a time, follows up where an answer implies more, and records each answer in the plan as a checkbox and a dated note. The pane never settles anything itself, so a stray click can't approve a gate. `/task-hound sweep` does the same from the prompt.

### Phases and steps

A **PHASES** row heads the plan, with `a` open all (it reads close all once every phase is open) and `n` current only. The phase at work is open as a card. Every other phase is one line, and a click opens it. A done phase's title turns green.

Each step in an open phase shows a row with its status, id and text, and these chips:

| Chip | Meaning |
|---|---|
| `@owner` | who owns it |
| `est` | its estimate |
| ☑ | done checks ticked |
| ⧗ | steps it waits on |
| ← next | the next ready step |
| ❗ | it needs you |
| ◈n | commits that name it |
| ◇ | tokens spent on it |

Under the row, a step that is still to do shows the first line of its detail. A step whose dependencies aren't done is dimmed.

### Step cards

A click on a step opens its card:
- the handoff: the latest report from an agent on this step
- what, why, its done checklist, files, commands to run, links and notes
- the files its agents edited, and the commits that name it
- the steps it needs and the steps it unblocks
- time in its status, cycle time, and estimate against actual
- every agent run linked to it, with cost and tokens, across sessions
- buttons: transcript, copy id, copy location (`file:line`), close

<p align="center"><img src="task-hound/docs/images/step-card.png" alt="An open phase with its step cards: each shows status, time in status, cost, what, why, done checks and notes" width="480"></p>

### Agents (`2`)

Every agent of the session as a tree, with children under the agent that spawned them, and what needs a look on top. For each agent:
- type, model, effort, tool count, and the tool it is running now
- a context bar, a token sparkline, and its cost
- its progress summary while it runs, and its report once it ends
- the files it edited
- buttons: transcript, copy report

Health flags: failed, stalled (3 minutes with no tool call and no token movement), context above 80%, and 80% or 100% of its budget.

Claude Code's agent list leaves out a workflow's agents, so an **IN WORKFLOWS** section at the top has one line per run. A click opens the Workflows view.

### Workflows (`3`)

Each workflow run of the session, newest first: its name, description and phases, how many of its agents are done, running or failed, tokens and time. Under it, one line per agent: its current tool and tool count, its model, and what it edited. A failed agent shows the start of its error.

<p align="center"><img src="task-hound/docs/images/workflows.png" alt="A finished workflow run: its name, 2 of 2 agents done, tokens, and one line per agent with its step, model, tools and tokens" width="480"></p>

A run that is still going stays open, and a finished one folds to its title line. The last 8 runs are kept per project and outlive a reload. A run still going when the window reloaded reads interrupted, because its end can no longer be heard.

### Background (`4`)

The shells and monitors Claude leaves running in the background: a test run, a build, a dev server, a script. A task starts when Claude runs a command with `run_in_background`, moves one there with Ctrl+B (terminal only: VS Code keeps Ctrl+B for its sidebar), or starts a Monitor. It ends when Claude Code reports it finished, or when Claude stops it.

Tasks are grouped **RUNNING**, **FAILED** and **FINISHED**. Each row shows:
- what the task is, how it ended (`completed`, `failed (exit 3)`, `stopped`), and how long it ran
- its command, cut to the pane's width
- who started it (`main`, or the agent) and the step it belongs to: the agent's step, or else the steps in progress when it started
- `▸` its last line of output, when Claude Code's output file can be read

A **SCHEDULED** section below lists the session's scheduled wakeups and `/loop` jobs: when each fires, whether it repeats, and its prompt.

A failed task raises one notification, and stays in the sweep for a day. The last 30 tasks are kept per project and outlive a reload. A task running when the window reloaded reads `lost at reload` until the next turn ends, when Claude Code's own list of what is still running settles it. A task that disappears from that list without an end report reads `ended, outcome unknown`.

Only what a Claude session starts shows here. Commands you run yourself in a terminal don't.

### Git (`5`)

The plan folder's repository:
- the branch and its upstream, and the step a `th/<id>-…` branch is for
- changed files and worktrees
- the last 15 commits. A click opens one's patch, with copy hash and → step buttons
- plan and git drift: done steps with no commit, commits that name no step, and ids the plan doesn't have

Task-Hound runs only read-only git commands (`status`, `log`, `worktree list`, `show`). It looks again every 10 seconds while the pane is open, and right after a Bash command that runs git.

### Glance and layout

On the desktop app, a minimized pane (a widget) shows one line: `▶ 3.2 · 4/12 · 2 agents · $1.84 of $20`. The `statusLine` setting keeps that line in the status line too.

| Setting | What it does |
|---|---|
| `titleSize`, `phaseSize`, `stepSize`, `detailSize` | text sizes: caption, footnote, body, heading or title |
| `pinHeader` | keeps the header at the top while the plan scrolls, where the surface reports scrolling (the terminal's dock). Elsewhere the pane scrolls whole. |

## The plan file

One markdown file per project, at `.claude/task-hound-plan.md` under the project root. If that file is missing, `.claude/task-hound.md`, `.claude/taskdog.md` and `.claude/tracker.md` are tried in that order. The `planPath` setting names one file instead, with no fallback.

Phases are `##` headings. Steps are checkbox lines with an id. Everything indented under a step is its detail.

```markdown
---
budget: { agent: 3, session: 25 }
---
# Checkout payment integration

## Phase 3: Gateway build
  - lines under a heading, before its first step, are the phase's notes
- [x] 3.1 Fork the vendor plugin into git
- [~] 3.2 Route guard, sweep exception, monitor check @claude #gateway est:3h dep:3.1 gh:42
  - what: Block card payments outside the approved checkout route.
  - why: The vendor plugin lets them through.
  - done:
    - [x] guard returns 403 on a direct POST
    - [ ] sweep job skips guarded orders
  - files: src/Guard.php, tests/GuardTest.php
  - run: vendor/bin/phpunit --filter Guard
  - link: https://github.com/org/repo/issues/42
  - note: any other indented line is a note too
  - ask: Should guarded orders email the customer?
- [?] 3.3 Ready for the person to review
- [!] 3.4 Blocked step
  - note: the reason it is blocked
- [ ] GATE 3.G Review passes
```

### Statuses

| Mark | Status |
|---|---|
| `[ ]` | to do |
| `[~]` or `[/]` | in progress |
| `[?]` | in review |
| `[x]` | done |
| `[!]` | blocked |
| `[-]` | skipped |

A step that starts with `GATE`, before or after its id, is a gate. Only a person approves a gate: Claude asks, and the update tool refuses to pass one.

### Step detail

| Key | Holds |
|---|---|
| `what:` | what the step does |
| `why:` | why it matters |
| `done:` | a nested checklist that says when it's done |
| `files:` | the files it touches |
| `run:` | commands to run |
| `link:` | a URL |
| `note:` | anything else (any indented line without a key is a note too) |
| `ask:` | a question only you can answer. The sweep puts it to you. |

A line that continues the one above it joins that key. Fenced code blocks are skipped. `###` subheadings show as phase notes.

### Tokens on the step line

| Token | Meaning |
|---|---|
| `@owner` | who owns the step |
| `#tag` | a tag |
| `est:2h` | estimate (`m`, `h`, `d` = 8 hours, `w` = 5 days) |
| `dep:3.1,3.2` | steps this one waits on |
| `gh:42` | GitHub issue |

Tokens are read only at the end of the line. A step is dimmed until the steps it waits on are done.

### Ids

Step ids are permanent. Don't renumber steps. A new step takes the next free number, or a letter (`3.2a`). History, commits and agent runs all find a step by its id.

### Linking agents and commits to steps

An Agent call whose description holds a step id in brackets (`[3.2] guard tests`) is drawn under that step, and its cost and tokens count toward it. Every agent, tagged or not, is in the Agents view, and the header counts them all.

A commit links to a step in any of these ways, and shows on the step's card and as `◈n` on its row:
- `[3.2]` in its subject, or `[3.2, 3.3]` for more than one step
- a `Task: 3.2` trailer
- a branch named `th/3.2-…` (or `td/3.2-…`), which also shows in the header

## Commands

`/th` is short for `/task-hound` throughout.

| Command | What it does |
|---|---|
| `/task-hound` | opens the pane |
| `/task-hound <plan file>` | shows another project's plan in this session |
| `/task-hound reset` | goes back to this project's own plan |
| `/task-hound init [template] [title]` | writes a starter plan where the project's plan belongs, and never overwrites one. Templates: `feature` (the default), `bugfix`, `release`, `refactor`, `research`, `coordinator-workers` |
| `/task-hound report [day\|phase\|all]` | prints a markdown report, which Claude reads too |
| `/task-hound sweep` | runs the sweep: you see one line, and Claude gets the batch to ask you |
| `/task-hound claude-md` | adds or refreshes Task-Hound's section in the project's `CLAUDE.md` |
| `/task-hound check` | a read-only report on how Task-Hound reads every line of the plan |
| `/task-hound adopt [file] [numbered]` | brings in an existing plan as a new file |
| `/task-hound ids` | numbers steps that have no id, in place, after a backup |
| `/task-hound settings` | lists Task-Hound's settings and their values |
| `/task-hound set <setting> <value>` | changes one setting |
| `/task-hound prices [...]` | shows or sets your prices |

A mistyped command that names no file answers "Unknown command" with this list.

Reports:
- `day`: steps done and started today, agents and their cost, commits
- `phase` (the default): every step in the current phase, with time in status, cycle time, estimate against actual, cost and commits
- `all`: the same for every phase, plus how the measured cycles compared with the estimates overall

## Keeping the plan true

While a plan exists, Task-Hound adds a short section to Claude's prompt. It tells Claude to:
- flip checkboxes as work moves (`[?]` when a step is ready for you to review), and mark a gate done only once you approve it
- write step detail as keyed bullets under each step
- keep the plan's wording, order and ids: add rather than rewrite, and never reword, reorder, renumber or delete lines unless you ask
- tag Agent descriptions and commit subjects with step ids
- give work that matches no step a step first (or ask you), and check for an existing step before starting, so nothing happens off the plan and nothing is done twice

Three more things hold it to that:
- **The CLAUDE.md section.** After `/task-hound init` or `/task-hound adopt`, Task-Hound offers to add a short section to the project's `CLAUDE.md`. It is written only if you say yes, between `<!-- task-hound:start -->` and `<!-- task-hound:end -->` markers, and your own lines are never touched. Claude then keeps the plan even where Task-Hound isn't loaded, such as on another machine or in a headless run.
- **Drift in the sweep.** The sweep lists, last, what looks out of step: a step marked done whose done checks are unticked, a step in progress for a day with no agent on it, and files edited while no step was in progress.
- **The turn-end nudge.** When a turn edited files but moved no step, Task-Hound leaves Claude one short note on your next prompt asking it to update the plan. You don't see it, and it costs a few dozen tokens only when it fires.

**The update tool.** Task-Hound also registers `mcp__task-hound__update` (`{ step, status, note? }`). It's deferred, so it costs no context until it's loaded. It re-reads the plan, finds the step by its id, changes only that step's checkbox (adding a `- note:` bullet when given one) and keeps the file's line endings. It refuses to mark a gate done or skipped. Edit stays the recommended way for Claude to change the plan. Set `updateVia` to `tool` to recommend the tool instead.

## Cost, tokens and budgets

Every turn's end reports its tokens split four ways: input, output, cache reads and cache writes. Task-Hound adds them up for:
- **the session:** the header shows its cost and tokens side by side, with the share that came from the cache: `$1.84 of $20 · 3.4M tok (82% cached)`. A reload keeps the session's total.
- **each step:** agents tagged with a step count toward it, and so does the main session's work while the step is in progress. Step rows show `◇1.2M`, phase rows their total, and step cards the split.
- **each workflow agent:** Claude Code gives these no dollar figure, so Task-Hound prices them at your prices.

Costs are estimates, not the bill.

**$ or tokens.** Budgets and warnings work in dollars or in tokens, chosen per project. The **budget in $ ⇄** button on the header's session line (or `u`) switches it, and Task-Hound remembers the choice for that project. On a Pro or Max plan, tokens are the more honest measure.

**Budgets** only warn. Task-Hound never stops an agent.

| Budget | Dollar default | Setting | Token setting |
|---|---|---|---|
| per agent | $2 | `budgetAgent` | `budgetAgentTokens` |
| per session | $20 | `budgetSession` | `budgetSessionTokens` |
| per phase | off | `budgetPhase` | `budgetPhaseTokens` |

Token budgets are off until you set them (`5M`, `500k`). A plan can set its own in front matter, and where both a plan and your settings set one, the lower wins:

```yaml
---
budget: { agent: 3, session: 25, phase: 8, sessionTokens: 5M }
notify: [gate, failed, phase-done, budget]
---
```

**Notifications** come once for each of these: a gate is waiting on you, an agent or a background task failed, a phase finished, or an agent, the session or a phase passes 80% or 100% of its budget. What already stands when the session starts isn't notified. Front matter `notify:` picks which ones you get, and `notify: none` turns them off.

**Prices.** Where Claude Code gives a dollar figure (the session, or an Agent call's subagent), Task-Hound uses it. Elsewhere it uses Anthropic's API rates as of November 2026, or yours. The `prices` setting takes `model = input/output[/5-minute cache write/1-hour cache write/cache read]` in dollars per million tokens, with entries separated by `;`, as in `opus-5-5 = 4/20; sonnet = 2/10`. A key matches any model id that contains it. A plan's front matter `prices:` overrides yours for that project, and `/task-hound prices off` goes back to Anthropic's rates.

**Changing settings.** Task-Hound's settings are its rows in `/config`. Where that menu doesn't edit them (as in VS Code), use the prompt: `/task-hound settings` lists them, `/task-hound set budgetSessionTokens 5M` changes one, and `/task-hound prices ...` sets your prices.

## Bringing in an existing plan

Task-Hound reads any markdown and changes nothing by reading. To take on a project that already has a plan:

1. `/task-hound path/to/PLAN.md` shows the plan as it is, read-only.
2. `/task-hound check` reports what Task-Hound makes of every line, and lists problems by line number:
   - steps without ids, and ids used twice
   - dependencies on steps that don't exist
   - status marks it doesn't know
   - numbered items, tables, and checkboxes it doesn't read as steps
   - fenced blocks the pane doesn't show
3. `/task-hound adopt path/to/PLAN.md` writes a new `.claude/task-hound-plan.md`. Your source file is never touched. The new file is the source with ids put in front of steps that had none, and front matter naming the source (plus a title if it had none) on top. Add `numbered` to also turn numbered items (`1. Do X`) into steps. Adopt never overwrites a file, and the reply ends with the `git diff --no-index` command to compare the two.
4. `/task-hound ids` is the one change Task-Hound makes in place. It numbers the steps that have no id, after copying the file to `task-hound-backups/` beside it.

Every change is proven before it's written: Task-Hound takes the added ids back out and checks that the original comes back byte for byte, line endings and byte-order mark included. If it doesn't, nothing is written.

## Where the data lives

- **The plan** (`.claude/task-hound-plan.md`) holds the words: phases, steps, their status and detail. You and Claude edit it.
- **The history** (`.claude/task-hound-plan.history.json`, named after the plan) holds the numbers. Task-Hound writes it, and Claude doesn't read it. It has one entry per line, so git diffs stay small:
  - **moves:** a step's id, its status before and after, and when (up to 2000)
  - **runs:** each agent run's step, cost, tokens and outcome, the files it edited and the start of its report (up to 500)
  - **step totals:** tokens spent per step id

  Entries point to steps by id, and times are milliseconds since 1970. From these, a step card shows how long the step has been in its status, its cycle time, how that compares with its `est:`, and what every agent run on it cost, even after the session that ran it has ended. Commit the file with the plan to keep the history with the project, or add it to `.gitignore` to keep it private. If you rename the plan, its history follows it.
- **Task-Hound's store** (in `~/.claude/plugins/store/`) keeps a backup copy of the history, your $ / tokens choice per project, the session's token total, the last 8 workflow runs and the last 30 background tasks. It never leaves your machine.

None of this is Claude's memory. Claude's own memory and chat history live elsewhere, and Task-Hound neither reads nor writes them.

A status that changes and changes back within 3 seconds, between two reads of the plan, is missed.

## Where it runs

Task-Hound draws in the VS Code extension, the desktop app and the terminal. Text sizes apply in VS Code and the desktop app, and the terminal uses one size. In VS Code every button is drawn in the editor's link color.

## License

Free to use, under the [PolyForm Shield License 1.0.0](LICENSE).

Anyone, companies included, may use, copy, change and share Task-Hound, at home or at work. You may not sell it, charge for it, or repackage it into a product or service that competes with it, paid or free. To do any of those, ask San Juan Digital.

By San Juan Digital and Claude Code.
