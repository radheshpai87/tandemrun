# Changelog

All notable changes are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [semantic versioning](https://semver.org/) (pre-1.0: minor versions may change behaviour).

## [0.9.1] - 2026-12-19

### Fixed
- **Default head agent now falls back to an installed read-capable agent** instead of showing Claude Code as `HEAD` when Claude Code is not installed.

## [0.9.0] - 2026-12-15

### Added
- **Interfaces that look designed, not generated.** Apps built by Tandemrun looked generic because interface work often went to the agent that is weakest at design, and every builder was told to "make the smallest correct change". Now: (1) steps that build an interface, and their review, are given to Claude (the strongest at design) whatever the head planned; (2) those steps get a design brief instead of "smallest change": decide a look first, a deliberate font pairing, colour and spacing as tokens, real copy, empty/loading/error states, focus and hover states, responsive and accessible, no purple gradients, identical-card grids or emoji icons; (3) the head is asked to put the look and feel in the step's goal; (4) the reviewer also checks how it looks and answers REQUEST_CHANGES for a generic result, which starts a fix round.
- `tandemrun config design off` turns this off (`designRouting`). Your own `.tandemrun.json` rules and the project's existing design system still win: builders are told to extend an existing look, not add a second one.

## [0.8.1] - 2026-12-15

### Fixed
- **What you type now wraps onto the next row** inside the input box when it reaches the edge, instead of scrolling sideways. The box grows (up to 8 rows) and shrinks again as you delete.
- **Resizing the window no longer leaves broken copies of the input box.** A terminal re-flows what is already on screen when its width changes, so the box could not be redrawn in place. Tandemrun now clears the screen and redraws the box (your earlier output stays in the terminal's scrollback). The same goes for open menus.

## [0.8.0] - 2026-12-15

### Added
- **See everything the agents do and say.** A new setting, *how much to show*, with four levels: **Quiet** (the plan, who is working, the result), **Normal** (plus every action: reading, editing, running), **Detailed** (plus what each agent says in full, the head's reasoning, and every step's whole answer; the new default) and **Everything** (plus command output, the changes each edit makes, and the agents' thoughts). Switch it any time: `/verbosity` in the terminal, `tandemrun verbosity <level>`, the switch above the plan on a run page, or the first-run setup, which now asks. The terminal and the browser share the choice.
- Tandemrun now keeps what agents send back (whole messages, tool and command output, edits, thoughts), trimmed to a sensible size, so a finished run can be read back at any level.
- The browser run page shows a step-by-step transcript per agent (actions, messages, output, edits), with long output cut to a few lines and a "Show more" button.

### Fixed
- **The input box no longer falls apart** when the window is resized, or when the line above it holds wide characters (curly quotes). The box is drawn with line wrap off, so a resize cannot re-flow it and leave stray pieces behind.
- A step's final answer is not printed a second time when it was already shown as a message.
- Markdown links in an agent's message show as their label in the browser.

## [0.7.1] - 2026-12-15

### Fixed
- **A merged run still shows what it changed.** The run page showed "—" for files changed (and no diff) once a run had been merged, because the run's branch is deleted after merging. It now reads the merge itself: the merge commit, the commit recorded when Tandemrun merged it, or (for older runs merged into brand-new projects) the newest commit made before the run finished. The section is titled "What Was Merged".
- Merges done with `tandemrun merge` or the Merge button now record the merge commit too.

## [0.7.0] - 2026-12-15

### Added
- **Your own colours.** Themes for the terminal and the browser, chosen at first launch and changeable any time (`/theme`, the header's Theme menu, `tandemrun theme <name>`): Tandem teal (the new default, no longer orange), Ember, Ocean, Violet, Forest, Mono, a custom `#rrggbb`, **Terminal colours** (uses your terminal's own palette, so it follows its theme), **System** (the browser follows your computer's light or dark setting; there is a full light mode), and **Omarchy** (matches your Omarchy theme). The choice is shared between the terminal and the browser.
- **A first-run setup**, in both interfaces, once Tandemrun has detected your agents: theme, default interface, which agent plans, run style, and folder trust. `/welcome` runs it again.
- **Trust this folder.** Agents only work in folders you have trusted (and the folders inside them), in the terminal, the browser and the API (`POST /api/trust`). Switch it off with `requireTrust`.
- **A welcome panel in the style of neofetch**: the two rings, your machine, the project, trust and tests, every agent with its version and number of accounts, and the theme's colours.
- **A new input.** It takes the whole terminal; ↑ brings back only what you typed in the box (menu answers never go in); typing `/` shows a live, filterable list of commands (↑↓, Enter, Tab); `!` turns the box amber for a shell command; Tab on an empty line opens a main menu; every choice is an arrow-key menu (`/cd` lists your projects, `/settings`, `/preset`, `/theme`); `cd` completes folder names.
- **A reassuring answer to "no agents installed"** in the browser welcome card too, and `tandemrun trust`.

### Fixed
- Two regular expressions that could be slow on very long, hostile input (found by CodeQL) are now linear.

## [0.6.0] - 2026-12-15

### Added
- **A new look for the terminal session.** A gradient ASCII logo, a project panel, a bordered input box (context on the top edge), and live "lanes" while a run is going: one track per agent that fills as its steps finish, with a glow running along it while it works. Results arrive in a coloured box. Each agent keeps its own colour everywhere. Everything falls back to plain text when output is not a terminal or `NO_COLOR` is set.
- **Run real commands from the session.** `git status`, `npm test`, `ls`, `docker ps` and similar typed as-is run in your project folder (so does anything starting with `!`). Words that are also plain English (make, test, find, code…) are still treated as requests. `cd`, `exit` and `quit` work without a slash.
- **Change folders and projects.** `cd <path>` / `/cd` (with `~`, `..`, `-`, Tab completion), `/projects` lists git projects nearby so `/cd 3` opens one, and `/setup` makes a plain folder a git project (and refuses a folder that contains other projects).
- **Menus for settings.** `/settings`, `/preset` and `/ui` with no arguments show numbered menus instead of usage text.
- A friendly explanation, with install commands, when no coding agent is found (terminal and `doctor`); the browser interface now notices agents installed while it is running, without a restart.
- Contributor documentation: a rewritten `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, code owners, Dependabot, CodeQL and dependency-review workflows, and tests for the terminal interface (including the no-agents case).

### Fixed
- Commands run inside the session (`/ui`, `/config`…) no longer tell you to "run tandemrun …": hints say `/ui …`.

## [0.5.0] - 2026-12-15

### Added
- **An interactive terminal session.** `tandemrun shell` (and plain `tandemrun` when your interface is `cli`) opens a Claude Code style session in your project: type what you want and see every agent's steps live; the next message continues the same work (`/new` starts fresh). Slash commands reach everything else (`/diff`, `/merge`, `/runs`, `/show`, `/agents`, `/pool`, `/doctor`, `/config`, `/preset`, `/scores`, `/ping`, `/calibrate`, `/agent`, `/init`, `/cd`, `/test`, `/web`, `/help`), `!cmd` runs a shell command, Tab completes, history is remembered between sessions, Ctrl-C stops the current run without leaving, and plan approval is asked inline when autonomy is "approve".

### Fixed
- **The run page scrolls as one page.** The activity log, per-step activity lists and test output were boxes with their own scrollbars, so the mouse wheel scrolled the box instead of the page whenever the pointer was over one. They now simply grow with their content; only wide code scrolls sideways.
- `tandemrun runs` showed merged runs with a red cross. Step summaries in the terminal no longer print raw markdown links.

## [0.4.0] - 2026-12-15

### Added
- **Keep the conversation going.** A finished run now has a box at the bottom: ask for a change or the next step and press Continue. It starts a new run in the same project that builds on the earlier run's unmerged work (or on the project as it is, if you already merged), and the agents are told what it continues. Over the API: `POST /api/runs` accepts `after: <run id>`.

### Fixed
- **The request is no longer shown in huge type.** The run title is a calm 22px, clamped to three lines with a "Show Full Request" toggle for long prompts.
- **Scrolling.** The activity log, per-step activity and test output no longer trap the mouse wheel when you reach their end, and the page no longer has scroll-chaining disabled, so the whole page always scrolls.

## [0.3.0] - 2026-12-14

### Changed
- **A new look.** The whole interface is redesigned: quiet near-black surfaces, one warm accent that only ever means "something is alive right now", a serif display face with Geist for text (self-hosted, no network needed), and a run page built around a vertical rail of steps with a strip showing what each agent is doing. Step summaries are cleaned up (no raw markdown or internal paths), long text clamps instead of stretching the page, and every screen passes an automated accessibility audit (axe, WCAG A/AA) with no violations. Fixed: wide content no longer makes the page scroll sideways on phones; form fields on Advanced are now properly labelled.

### Added
- **Finished work lands in your project folder.** A brand-new (empty) project now gets the finished files in its root automatically, so there is nothing to dig for in hidden folders. Existing projects still wait for your review. New setting `autoMerge` (`never` | `new` | `always`, default `new`; Advanced page or `tandemrun config automerge always`) and a new `tandemrun merge <run-id>` command. If your project has uncommitted changes the automatic merge is skipped with a reason, and the run is kept for you.

## [0.2.0] - 2026-12-14

### Added
- **See what each agent is doing.** Every step now shows a live "now" line ("Reading src/app.ts", "Running npm test", "Editing math.js") plus a timeline that stays after the step finishes, and the top status line says what each agent is doing. Works for Claude Code, Codex and AGY; `tandemrun run` prints the same lines. Repeats are dropped and each attempt is capped, so a chatty agent cannot flood the run history.

## [0.1.0] - 2026-12-13

First public release.

### Added
- **Head-supervised runs.** A head agent plans a task as steps for a team; read-only steps run in parallel, editing steps one at a time with a commit per step; the kernel runs your tests; the head adds fix rounds or gives up. Every run lives on its own git worktree and branch, and nothing touches your checkout until you merge.
- **Built-in agents:** Claude Code, Codex and AGY, driven through their own sandbox/permission modes (Tandemrun never passes a bypass flag). Several accounts of one agent are treated as slots of a single agent with LRU spreading, exponential quota cooldowns, login detection and failover.
- **Browser and terminal interfaces** on one engine, switchable at any time: live run view with a lane per agent, plan approval, stop, diff viewer, merge/discard; `tandemrun run` in the terminal.
- **Custom agents** as plain JSON files (text or streaming-JSON output, per-mode flags, model/effort templates, multi-account slots), with load-time safety rules.
- **Per-project `.tandemrun.json`** for test/setup commands, house rules and limits.
- **Customisation:** per-agent model and effort, house rules, editable strengths, presets (Fast & light / Balanced / Thorough).
- **Calibration:** small coding, bug-fixing, research and review benchmarks scored by hidden tests and known answers (no AI judge); results steer planning and the fallback plan.
- **Onboarding and diagnostics:** `tandemrun doctor`, a first-run checklist with a live "test my agents" button.
- **Background service** files for systemd (Linux) and launchd (macOS): `tandemrun service`.
- Documentation, security model, MIT license.

### Known limitations
- Developed and tested on Linux; macOS is untested; Windows: use WSL2.
- Runs are not resumable after Tandemrun exits.
- A slot runs one job at a time.
- Calibration is a small sample, not a verdict; UI-design quality is not scored.

[0.3.0]: https://github.com/radheshpai87/tandemrun/releases/tag/v0.3.0
[0.2.0]: https://github.com/radheshpai87/tandemrun/releases/tag/v0.2.0
[0.1.0]: https://github.com/radheshpai87/tandemrun/releases/tag/v0.1.0
