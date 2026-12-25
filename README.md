<p align="center">
  <img src="assets/icon.png" width="88" alt="Crew icon: a list of status dots, one leading two others">
</p>

<h1 align="center">Crew</h1>

<p align="center">
  <b>Every agent you dispatched, on one board.</b><br>
  An <a href="https://github.com/stablyai/orca">Orca</a> sidebar panel that shows who is working, who is stuck and who is waiting for you.
</p>

<p align="center">
  <a href="https://github.com/akitokunnn/crew-board/tags"><img src="https://img.shields.io/github/v/tag/akitokunnn/crew-board?sort=semver&label=version&color=5a5fdc" alt="Latest version"></a>
  <img src="https://img.shields.io/badge/Orca-1.4.290%2B-5a5fdc" alt="Requires Orca 1.4.290 or newer">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-2ea44f" alt="MIT license"></a>
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#reading-the-board">Reading the board</a> ·
  <a href="#what-it-can-read">What it can read</a> ·
  <a href="docs/how-it-works.md">How it works</a> ·
  <a href="README.zh-CN.md">中文</a>
</p>

<p align="center">
  <picture>
    <source media="(max-width: 640px) and (prefers-color-scheme: dark)" srcset="assets/hero-narrow-en-dark.webp">
    <source media="(max-width: 640px)" srcset="assets/hero-narrow-en-light.webp">
    <source media="(prefers-color-scheme: dark)" srcset="assets/hero-en-dark.webp">
    <img src="assets/hero-en-light.webp" width="820" alt="The Crew panel. All hosts view: a War Room with one agent waiting for you, and a stuck agent on a build server. Current host view: running agents with their subagents, and a finished task with its report open.">
  </picture>
</p>

- **Everyone on one screen.** Orca bot workers, Claude Code and Codex subagents, and the Codex, Claude Code and Gemini CLI runs started with [Crew-Workflow](https://github.com/akitokunnn/Crew-Workflow). CLI runs you start by hand in a plain terminal are not recognised.
- **Trouble comes first.** Agents that are stuck or waiting for you are highlighted and listed first.
- **All your machines.** See this computer and every paired Orca server together by default.
- **The details that matter.** Status, running time, model, reasoning effort and latest progress on each row, plus tokens once it is done. Click a title to open the agent's terminal or workspace. A dispatched run opens only when its folder is an Orca workspace. Subagent lines are not clickable. **Report** shows what it delivered.
- **Read-only and private.** No telemetry, no uploads, no connections of its own.

## Install

```sh
orca plugin install akitokunnn/crew-board
```

Turn plugins on in **Settings → Plugins** first, and run the command in a terminal inside Orca. Orca lists the access Crew asks for and prints the command that approves it. Then open **Crew** in the right sidebar. The panel follows Orca's language, English or Chinese.

Crew is developed and tested on Windows. It has not been tried on Linux yet, and this version has not been tried on macOS. If something does not work there, please [report it](https://github.com/akitokunnn/crew-board/issues).

## Reading the board

| Mark | Status | Meaning |
| --- | --- | --- |
| 🟢 | **Working** | Running now. After 5 quiet minutes the row also says how long since the last update. |
| 🟡 | **Waiting for you** | The agent asked something and needs your answer. |
| ○ | **Idle** | Orca reports the turn has stopped while the task is still open. Idle and waiting agents are excluded from Working. |
| ⚪ | **Waiting for AI** | The worker needs an answer or approval from its coordinator. |
| 🔴 | **Stuck** | Has an activity record but nothing new for 15 minutes, or 3 hours for dispatched Claude Code and Gemini runs and long Codex commands. With no record, Crew does not guess. |
| ✓&nbsp;×&nbsp;■ | **Completed** | Finished, failed or stopped. Expand for Today or switch to This week for a daily breakdown. |

Each bot has its own box, with its chats inside and the agents under the chat that dispatched them. Any group folds. The status bar keeps the count in view: `4 + 10 Working` means 4 main sessions running and 10 dispatched agents working.

### War Rooms

A [crew war](https://github.com/akitokunnn/Crew-Workflow#four-ways-of-working) splits one big job across several agents. Crew gathers them, Codex and Claude Code alike, into one **War Room** with its lead and a progress bar.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/war-room-en-dark.webp">
    <img src="assets/war-room-en-light.webp" width="400" alt="A War Room over time: an agent waiting for you gets its answer and carries on, others finish, and the progress bar moves from 1 of 4 to 3 of 4.">
  </picture>
</p>

### Several machines

By default the panel shows **All hosts**, each machine under its own heading; a slow or offline one never holds up the rest. **Follow current host** shows only the machine of the workspace or bot you select.

> [!NOTE]
> Paired servers need no Crew installation. Alongside main sessions and bot workers, Crew shows subagents Orca lists and dispatched runs it can identify from commands. Truncated commands, detached runs and older servers can leave gaps. Full logs stay on the execution host.

## What it can read

Crew is a `trusted-worker` plugin: Orca does not sandbox it, because a sandboxed panel cannot read local session logs. This is everything it touches:

| It reads | To show |
| --- | --- |
| Orca's own data, through the local `orca` CLI | Workers, main sessions, subagents, dispatch commands, task briefs (only to find the War Room line), reports and machine names |
| Claude Code and Codex session logs in `~/.claude` and `~/.codex` | Dispatched runs, subagents, chat titles and token counts |
| The brief and log files of dispatched runs | Progress, result and War Room |
| The list of running processes, only when a dispatched run has gone silent | Whether that run has ended |

- **Nothing is uploaded.** Crew makes no network requests. For paired servers it asks the `orca` CLI, which uses the pairing you already set up.
- **Nothing is changed.** It never starts or stops agents and never edits your files. It opens a workspace, terminal, report or link only when you click.
- **History stays local.** Crew keeps summaries of results it sees for up to 7 calendar days, 200 entries or 192 KiB, whichever comes first. Summaries include titles, durations, tokens and report locations. Report bodies and full conversations stay out of history. For older tasks, see Orca items.
- **The current board is stored too.** So that it can show at once after a restart, Crew also stores the current board, including rows from paired servers: titles, folders, log paths and each agent's latest progress line. It stays in Orca's plugin data on this computer.

The source is plain TypeScript with no build step and no runtime dependencies, so you can check. The [full list of commands, files and Orca permissions](docs/how-it-works.md#access-in-detail) is in the docs.

## Works with Crew-Workflow

[Crew-Workflow](https://github.com/akitokunnn/Crew-Workflow) is a set of skills for getting work done with several AI agents, in four ways: solo, duo, crew mission and crew war. Crew is the board that goes with it: it recognises the runs its `dispatch` skill starts and groups each crew war into a War Room.

You don't need it to use Crew. Orca bot workers and Claude Code and Codex subagents show up without it.

## More

- [How it works](docs/how-it-works.md): grouping, refresh, following hosts, access in detail
- [Development](docs/how-it-works.md#development)
- [Report a problem](https://github.com/akitokunnn/crew-board/issues)

[MIT](LICENSE)
