# Crew

An [Orca](https://github.com/stablyai/orca) sidebar panel that shows every agent you have dispatched, in one place:

- **Orca bot workers** started through Orca orchestration.
- **Codex / Claude Code / Gemini CLI runs** started by the dispatch skill of [Crew-War](https://github.com/akitokunnn/Crew-War).
- **Claude Code and Codex subagents** (Claude Code's Agent tool, Codex's spawned agents), listed under the task that started them, including Claude Code and Codex runs started by the Crew-War dispatch launcher, or under their chat when that chat is not a dispatched task. Running ones count as working.
- **War Room groups** for [Crew-War](https://github.com/akitokunnn/Crew-War) war rooms: every agent whose brief starts with the war's `War: <id> <name>` line (Orca workers and dispatch launches, Claude Code and Codex alike), plus the lead session that announced it, is listed under one "War Room · <name>" group instead of the normal list. Agents without that line are never grouped by guesswork.

For each agent it shows the status (in progress, waiting for you, waiting for the coordinating AI, stuck, done, failed), how long it has been idle, the latest progress note, model and reasoning effort when there is real evidence for them, token usage, and the final report. Click a title to jump to its terminal or workspace; click **Report** to open the report file in Orca's editor or read it inline. A status bar item shows "N Working · N Stuck".

The interface follows Orca's language (Chinese or English).

**Hosts.** The panel follows the host of the workspace (or bot) you have selected: the title shows that host's name, and when you work on a paired Orca server from another computer it shows that server's Orca bot workers. A selector at the top switches between **Follow current host** (the default) and **All hosts** (this machine plus every paired server). Dispatch launches and subagents come from session logs on the machine running Orca, so they are shown for this machine only.

## Install

```sh
orca plugin install akitokunnn/crew-board
```

Requires Orca 1.4.290 or newer.

## Permissions and why

Crew runs as a `trusted-worker` plugin, because it needs to read local data that sandboxed panels cannot reach. Everything it does stays on your machine: **no network access, no telemetry, nothing is uploaded.**

| Access | Why |
| --- | --- |
| Runs the local `orca` CLI | Read-only queries (`bot list`, `agent list`, `orchestration inbox`) to list workers, their status and reports. The only other calls are navigation you trigger by clicking (`terminal switch`, `plugin open`). |
| Reads local Claude Code and Codex session logs (`~/.claude/projects`, `~/.codex/sessions`, and Codex's chat titles in `~/.codex/session_index.jsonl`) | Read-only, to recognise dispatch launches and subagents from the last 24 hours and count tokens per worker. To tell which session a dispatch launcher started, it compares a digest of the brief with the session's first message. A Codex chat with no title in `session_index.jsonl` is shown under a short title taken from its first message (the first heading, or the first line). It reads incrementally by file offset and stores no conversation text beyond that title. |
| Watches the Claude Code and Codex session folders on Windows and macOS | New subagent logs trigger a local refresh. The 30-second scan remains available when notifications are missed or unsupported. |
| Watches Orca's orchestration database file for changes (`stat` only) | To refresh quickly when something changes instead of polling the CLI all the time. |
| `workspace:read`, `agent:read` | List workspaces and agent activity. |
| `workspace:write` | Only to open a workspace, focus a terminal or open a report file when you click. |
| `storage:own` | Keep its own snapshot and read cursors so the panel shows up instantly on the next start. |

It never runs dispatch commands, never edits your files and never changes Crew-War's skills.

## Relationship to Crew-War

[Crew-War](https://github.com/akitokunnn/Crew-War) is a set of skills for running work across several AI agents (dispatch, crew missions, war rooms). Crew is its read-only dashboard inside Orca: it recognises the runs Crew-War's dispatch skill starts and shows them next to Orca's own bot workers. Crew also works on its own for Orca bot workers.

## Development

```sh
npm ci
orca plugin types .
npx tsc -p .
orca plugin test .
orca plugin validate . --json
```

### How host following works

- A plugin's panel and worker always run on the desktop computer whose Orca window you use, never on the server you are paired with: on a client computer paired with a server, the client's own Crew runs, not the one installed on the server.
- Selecting a bot opens its home folder workspace, so selecting a bot or a workspace both fire `workspace.changed`. The worker looks the workspace up in `workspace.list`: a `hostId` of `runtime:<environment id>` is a paired Orca server; `local`, `ssh:…` and null are this machine (SSH workspaces are still run by this Orca). In practice the list a plugin gets holds only this machine's workspaces, so when the id is not there Crew asks each paired server with `orca worktree show --worktree id:<id> --environment <environment id>` and follows the one that has it (remembered per workspace). Each switch writes one `[crew] workspace.changed …` line to `orca plugin logs akitokunnn.crew-board`.
- Crew keeps the last snapshot of each host (and of **All hosts**) in its own storage: switching shows that host's last rows at once and refreshes them in the background, without waiting for a read of the previous host to finish.
- For a paired server Crew runs the same read-only queries with `orca … --environment <environment id>`. There is no official way to read the server's own Crew snapshot (`plugin dev request` only reaches development plugins, and neither the CLI nor the host API reads files on another host), so session-log based rows stay local.

## License

MIT

---

## 中文说明

Crew（派活看板）是 Orca 侧边栏插件，一眼看清所有派出去的 agent：Orca bot worker，以及 [Crew-War](https://github.com/akitokunnn/Crew-War) 的 dispatch 技能起的 Codex / Claude Code / Gemini；Claude Code 用 Agent 工具、Codex 开出的子代理列在开它的任务下（含 dispatch 启动器起的 Claude Code / Codex；不是派活的聊天则单独成一行），在跑的计入「在干」。Crew-War 的 war room 里任务书第一行带 `War: <id> <名字>` 的 agent（Orca 起的、dispatch 起的，Claude Code 和 Codex 都算）连同宣布开 war 的领头会话，归到「War Room · <名字>」分组，不再出现在普通列表；没有这行的不靠猜测归组。显示状态（进行中、等你回复、等协调 AI、卡住、完成、失败）、多久没动、最新进度、模型与思考档（有实际证据时才显示）、tokens 和报告；点标题跳到终端或工作区，点「报告」打开报告。

Windows 和 macOS 会监听 Claude Code 和 Codex 的会话目录，发现新子代理就刷新。漏掉事件时仍会每 30 秒补查。

安装：`orca plugin install akitokunnn/crew-board`（需要 Orca 1.4.290 及以上）。

权限：插件以 `trusted-worker` 运行，用于调用本机 `orca` CLI 做只读查询，以及只读本机 Claude Code / Codex 会话记录来识别 dispatch、子代理并统计 tokens；Codex 会话在 `session_index.jsonl` 里没有标题时，用首条消息的第一个标题行（没有就取第一行）作短标题，除此之外不保存会话内容。所有数据只在本机处理：**不联网、不上传、不做统计**。`workspace:write` 只用于你点击时打开工作区、聚焦终端或打开报告文件。

主机：面板跟随当前选中的工作区或 bot 所在主机，标题显示主机名；从另一台电脑连到配对的 Orca 服务器时，显示那台服务器上的 Orca bot worker（客户端的 Crew 用 `orca … --environment <服务器>` 只读查询）。顶部可在「跟随当前主机」（默认）和「全部主机」之间切换。dispatch 外派和子代理来自本机会话记录，只在本机显示。插件面板和 worker 总在你操作的那台电脑上运行，不会用服务器上装的那份。
