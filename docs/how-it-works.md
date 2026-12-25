# How Crew works

[中文](how-it-works.zh-CN.md) · [Back to the README](../README.md)

- [Where agents come from](#where-agents-come-from)
- [Grouping and order](#grouping-and-order)
- [What a row shows](#what-a-row-shows)
- [Refresh](#refresh)
- [Following hosts](#following-hosts)
- [Access in detail](#access-in-detail)
- [Development](#development)

## Where agents come from

- **Orca bot workers**: agents your Orca bots started through Orca orchestration.
- **Dispatched runs**: Codex, Claude Code and Gemini CLI runs started by the `dispatch` skill of [Crew-Workflow](https://github.com/akitokunnn/Crew-Workflow). Crew finds its launchers (`run_codex.py`, `run_claude.py`, `run_gemini.py`) in your Claude Code and Codex session logs.
- **Subagents**: Claude Code's Agent tool and Codex's spawned agents. They are listed under the task that started them, including dispatched Claude Code and Codex runs, or under their chat when that chat is not a dispatched task. Running ones count as working. A Claude Code subagent that was stopped, by you or by its main session, shows as **Stopped** and counts as finished.
- **Main sessions**: a bot chat (Home or a topic chat) or an agent session you opened yourself. They come from Orca's agent status (`orca agent list`, kept current by `agent.status.changed`); Orca workers that have a task row are left out (`orca orchestration worker-list`). A worker that no bot started has no row, so it is listed here while it runs.

Session logs are read only from `~/.claude` and `~/.codex` on this computer. Subagents and tokens of sessions inside WSL, on SSH hosts, or under an extra Codex account added in Orca can be missing.

The session scan still covers the latest 24 hours. Crew saves a local summary of each finished, failed or stopped task it sees, once per host and task. Idle and waiting tasks stay open. History keeps up to 7 calendar days, 200 entries or 192 KiB, whichever comes first. Crew does not rescan older logs to fill gaps after time offline.

Expand **Completed** for today. **This week** groups results by day starting Monday in the viewer’s local time. You can also select any of the previous six dates. At midnight the view returns to today. History keeps report links, paths and titles and flags missing files. For older tasks and full inline reports, see Orca items.

For each bot, only the latest 100 finished tasks and 100 items are checked, plus one more read when items that need your answer fall outside those 100. When that leaves out something from the last 24 hours, a muted line at the bottom of the expanded **Completed** says so. It does not affect **In progress** and is not shown as a warning.

## Grouping and order

**In progress** has four levels:

1. The machine, only in **All hosts** with a paired server, this machine first.
2. The bot. Each bot gets one box with all its chats. Sessions you started yourself come after the bots, without a box.
3. War Rooms and main sessions, side by side.
4. The workers, dispatched runs and subagents, indented below them.

Every heading shows a short count: a total for machines and bots, while a chat reads `1 + 2 Working` when it is running itself and 2 of the agents it dispatched are working. `▾` in front means open, `▸` folded: a folded heading is dimmed and says how many chats or tasks it hides. A chat with nothing below it has no arrow. Folded groups stay folded. Work with no known main session comes last under its bot, or under its machine when the bot is unknown too. When something is waiting for you or stuck, the counts appear to the right of In progress, and nowhere when there is none. A folded machine, bot, chat or War Room says so on its heading too, in place of how many it hides. The last known state on an offline machine does not count. When a bot item is at Needs you with its question unanswered, its chat is marked Waiting for you too if it is already on the board, and still counts as working if it is.

The order is stable: groups and rows go by start time, and only new or finished work changes it. Rows that are stuck or waiting for you go first.

### War Rooms

An agent belongs to a War Room when its brief contains the war's marker line, which Crew-Workflow puts first in every brief of a crew war:

```text
War: <YYYYMMDD>-<HHMM>-<slug> <name>
```

This works for Orca workers and dispatched runs, Claude Code and Codex alike. A follow-up whose brief has no such line belongs to the war of the first brief it follows up. Agents without the line are never grouped by guesswork.

The session that dispatched the members, or that announced the war, is its lead. It is named inside the frame instead of getting a heading of its own. The progress bar appears from two members on and counts those that have ended, without the lead. When every member has ended, the War Room moves to **Completed**.

## What a row shows

- Status, running time, agent, model, reasoning effort and `fast`. Model and effort appear only when there is real evidence for them, and the agent is left out when the model name already says Claude.
- The latest progress note and the row's subagents. Finished rows show tokens; on unfinished rows they are in the tooltip.
- **Report** on finished rows. It opens a linked pull request in your browser, or the report file in Orca's editor when the file is inside an Orca workspace. For a file elsewhere it shows the path. With no file, it shows the text in the panel.
- An idle row shows only how long it has been idle, its latest progress and its subagents. Hover for the rest.
- Click a title to open the agent's terminal or workspace. A dispatched run opens only when its folder is an Orca workspace. Subagent lines are not clickable.

The status bar item reads `4 + 10 Working`: main sessions running plus dispatched agents working. Hover for the split. When one side is zero only the total is shown, and `· N Stuck` is added only when something is stuck.

Orca reports an open worker as idle through `bot work list` or a finished turn (`done`). An idle worker whose item is done or canceled is no longer listed in In progress. A request for human input or a pending coordinator question takes precedence. Elapsed time alone never makes a worker idle. A quiet worker needs evidence of inactivity and no running tool to be marked stuck. Crew counts working children separately even when their parent is idle.

## Refresh

- Crew watches Orca's data files for changes and re-reads Orca shortly after one, instead of polling the CLI all the time. These reads are at least 10 seconds apart, and in **All hosts** each paired computer is read at most about every 25 seconds, and the list of paired computers every 10 minutes or when you press refresh. A full read runs at least every 3 minutes. At most six Orca commands run at once on this computer, lists before details; opening a task does not wait in that queue. The panel updates as soon as the lists are read. Reasoning effort, `fast`, War Room membership and reports are filled in afterwards, so a new task first appears under its bot. The files are looked up under `%APPDATA%/orca` on Windows and `~/Library/Application Support/orca` on macOS; where they are not found, as on Linux, Crew reads Orca every 30 seconds instead.
- On Windows and macOS it also watches the Claude Code and Codex session folders, so new subagents appear at once. A 30-second scan covers missed or unsupported notifications.
- The refresh button at the top right re-reads everything in the current view: every host, the bot list, worker states and sessions. After a failed read it retries.
- While `orca bot list` reports an unreachable bot host, the warning names it and the bot list is re-read every round, so the warning clears on the next refresh once the host is back. In **All hosts**, paired hosts have their own notice (see below), so Crew neither repeats the warning nor re-reads for them.

### Machines that are offline

- A paired machine counts as offline only when a command reports `remote_runtime_unavailable` and a follow-up `orca host name` probe does too. A round in which no command gets a reply, followed by a probe without one, is shown the same way. If the probe does get a reply, see [Machines that respond slowly](#machines-that-respond-slowly).
- The panel shows a single notice: which machine is offline and when its data was last updated. The rows and main sessions read earlier stay, marked **Last seen: Working**. Their clocks stop and they are left out of the working counts and the status bar total. The status bar shows `*`, and its tooltip names the machine left out.
- From then on each round runs only that probe, 10 and later 30 seconds apart. Everything is read again within about a minute of the machine coming back; the notice and the old rows stay until new data has actually been read. The refresh button retries at once, or right after a probe that is already running.
- Once its data is 3 hours old, its unfinished rows and main sessions are withdrawn: "last seen working" no longer says anything about now, and 3 hours is also the longest inactivity limit on the board. Finished rows stay as usual. A War Room that loses members this way does not count as completed until they are seen to end. The notice becomes one muted line, the status bar drops the `*`, and the probe slows down to once a minute.
- The log gets one line when a machine goes offline and one when it is back.
- The time each machine was last read is saved on its own. After a restart or a host switch, a machine that has not been read yet shows its saved rows in the same way. One that was offline when Orca closed is probed first and read only if it answers.
- Old data is only for display and never changes the record of finished work. A task leaves **Completed** only when a new read shows it working again.
- In follow mode, if the workspace you selected may be on a machine that did not answer, Crew looks for it again every minute, or at once when you press refresh, and switches when it is found.
- If the machine you follow is unpaired, Crew checks the paired list again when you press refresh, or when the machine rejects a whole round, and returns to this computer.

### Machines that respond slowly

- When any command to a paired machine gets no reply in a round, that round is not used at all. The last complete read stays, and one muted line says so: "X is responding slowly; its data is from N ago". There is no warning per command.
- `bot chats`, which only gives titles, and `bot item list`, which only gives reports and grouping, are exceptions. Without a reply, Crew uses the titles it has and the last item list, and statuses update as usual.
- Data from a complete read less than 5 minutes ago still shows and counts as current. After that, or when the machine has not been read in full since a restart or an outage, unfinished rows read **Last seen: Working**, are left out of the working counts, and the status bar shows `*`. After 3 hours they are withdrawn.
- A machine that has never been read in full shows the part that was read, none of it counted as working.
- Crew then sends that machine one command at a time and waits up to 60 seconds for each (normally 20 seconds, in parallel). The round stops at the first one without a reply. The next round starts 1 minute after the previous one started, or 2 minutes from the second such round on, and never before the previous one has ended. The normal pace returns once a full read succeeds with every command under 10 seconds. The refresh button reads at once, or right after a round that is already running.
- An error the machine actually reports, such as a bot that does not exist, gets its own warning, and the rest of the round is used.

## Following hosts

- **All hosts** (the default) shows this machine plus every paired server, and counts their workers and main sessions together, in the status bar too. **Follow current host** shows only the host of the workspace or bot you selected, and the title carries its name. It returns to **All hosts** when Orca restarts.
- Machines are named by the device name each Orca reports (`orca host name`), not by the address a server was paired under. Only when that cannot be read does Crew use the saved environment name.
- In **All hosts** every host is read in parallel. The last snapshot shows at once; a slow host keeps its previous data and fills in when it answers. For one that is offline, see [Machines that are offline](#machines-that-are-offline).
- A plugin's panel and worker always run on the desktop computer whose Orca window you use, never on the server it is paired with. On a client paired with a server, the client's own Crew runs, not the one installed on the server.
- Selecting a bot opens its home folder workspace, so selecting a bot and selecting a workspace both fire `workspace.changed`. The worker looks the workspace up in `workspace.list`: a `hostId` of `runtime:<environment id>` is a paired Orca server; `local`, `ssh:…` and null are this machine (SSH workspaces are still run by this Orca).
- In practice the list a plugin gets holds only this machine's workspaces. When the id is not there, Crew asks each paired server with `orca worktree show --worktree id:<id> --environment <environment id>`, follows the one that has it and remembers the answer. Each switch writes one `[crew] workspace.changed …` line to `orca plugin logs akitokunnn.crew-board`.
- Crew keeps the last snapshot of each host, and of **All hosts**, in its own storage. Switching shows that snapshot at once and refreshes in the background, without waiting for a read of the previous host.
- Crew reads `orca worktree ps --environment <id> --json` over the existing pairing. It uses the subagents Orca reports and recognizes dispatch launchers in command descriptions and current shell input. A child command may appear only while Orca lists it. Truncated or detached commands and older servers can leave gaps. Crew reads neither remote files nor the other plugin’s cache. The remote host needs no plugin.

## Access in detail

Crew runs as a `trusted-worker` plugin because it reads local data that sandboxed panels cannot reach.

### Commands

| Command | Why |
| --- | --- |
| `orca bot list`, `bot chats`, `bot work list`, `bot item list` | Bots, their chats, the work they dispatched and its reports |
| `orca worktree ps` | Main agent state and child tasks. Crew parses command previews in memory and keeps only display fields. |
| `orca agent list`, `agent read` | Which sessions are running. `agent read` checks the latest entries of a worker that has gone quiet, and keeps only their type and state |
| `orca orchestration worker-list`, `worker-show`, `brief`, `inbox` | Worker state, model, the War Room line in a brief, and report paths. Reading the inbox does not mark anything as read |
| `orca environment list`, `host name`, `worktree show`, `plugin list` | Paired servers, machine names, which server has a workspace, and Crew's own plugin id |
| `orca terminal switch`, `plugin open` | Navigation, only when you click |
| Process list (`Get-CimInstance Win32_Process` on Windows, `ps` elsewhere) | Only when a dispatched run has gone silent without a recorded end: is its launcher still running? |

### Files

| File | Why |
| --- | --- |
| `~/.claude/projects`, `~/.codex/sessions` | Recognise dispatched runs and subagents from the last 24 hours and count tokens. Read incrementally by file offset |
| `~/.codex/session_index.jsonl` | Codex chat titles. A chat with no title there gets a short one from its first message: the first heading, or the first line |
| `~/.claude/sessions` | Whether the Claude Code process behind a quiet subagent is still alive |
| Brief, log and error log files of dispatched runs; for the final reply file (`_last.md`), only whether it exists and when it was written | War Room line, progress, result and tokens. To tell which session a launcher started, Crew compares a digest of the brief with the session's first message |
| Orca's `orchestration`, `bot-work` and `bot-items` database files | Change time and size only (`stat`), to know when to refresh |

### Orca permissions

| Permission | Why |
| --- | --- |
| `workspace:read`, `agent:read` | List workspaces and agent activity |
| `workspace:write` | Open a workspace, focus a terminal or open a report file, only when you click |
| `storage:own` | Keep snapshots, history summaries, the panel's language, read positions and Orca details. The last two can be read again, so together they are kept to roughly 3 MiB by estimate. When the store is full they are dropped first, then snapshots of paired hosts you are not viewing, to make room for the current snapshot and history. A failed save is retried automatically, after 10 seconds at first and up to 5 minutes apart. The panel loads history separately when expanded |

Crew has no telemetry and makes no network requests of its own. It never runs dispatch commands, never edits your files and never changes Crew-Workflow's skills.

## Development

```sh
npm ci
orca plugin types .
npx tsc -p .
orca plugin test .
orca plugin check .
orca plugin validate . --json
```

The images in `assets/` are the real panel, drawn by Orca's own components from made-up data.
