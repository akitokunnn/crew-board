# Crew 工作原理

[English](how-it-works.md) · [回到 README](../README.zh-CN.md)

- [agent 从哪来](#agent-从哪来)
- [分组和顺序](#分组和顺序)
- [一行里有什么](#一行里有什么)
- [刷新](#刷新)
- [跟随主机](#跟随主机)
- [权限明细](#权限明细)
- [开发](#开发)

## agent 从哪来

- **Orca bot worker**：你的 Orca bot 通过 Orca orchestration 派出去的 agent。
- **外派**：[Crew-Workflow](https://github.com/akitokunnn/Crew-Workflow) 的 `dispatch` 技能起的 Codex、Claude Code、Gemini CLI。Crew 在 Claude Code 和 Codex 的会话记录里认它的启动器（`run_codex.py`、`run_claude.py`、`run_gemini.py`）。
- **子代理**：Claude Code 用 Agent 工具开的，和 Codex 开出来的。列在开它的任务下（包括外派的 Claude Code 和 Codex）；那个聊天不是派活时，列在聊天下。在跑的计入「在干」。被停掉的 Claude Code 子代理，不管是你停的还是主会话停的，显示「已停止」，算结束。
- **主会话**：bot 的聊天（Home 或主题聊天），或你自己开的 agent 会话。从 Orca 的 agent 状态读（`orca agent list`，由 `agent.status.changed` 保持最新），不含 Orca worker（`orca orchestration worker-list`）。

会话文件仍只扫描最近 24 小时。Crew 把看到的已完成、失败和停止的任务记在本机，最多保留 7 个自然日、200 条、192 KiB，先到哪个上限就按哪个裁剪。空闲和等待不算结束，同一台机器的同一任务只记一次。关机期间错过的记录不会从更早的日志回填。

展开「已完成」默认看今天，切到「本周」按查看电脑的本地时间从周一算起，也可以直接选过去六天中的某一天。跨日后回到今天。历史保留报告链接、文件位置和标题，文件移走会提示。更早的任务和未保留的报告正文请到 Orca 事项查看。

每个 bot 只检查最新 100 条完成任务和 100 条事项。24 小时内的记录因此没列全时，展开「已完成」后底部有一行灰字，不影响「进行中」，也不当警告。

## 分组和顺序

「进行中」分四级：

1. 机器，在「全部主机」且有配对服务器时才有，本机在前。
2. bot，每个 bot 一个框，它的聊天都收在里面。你自己直接开的会话排在各个 bot 后面，不加框。
3. War Room 和主会话，同一级。
4. worker、外派和子代理，缩进列在下面。

每个标题都有简短计数。前面是 `▾` 就是展开着，`▸` 是收起了：收起的标题会变淡，并写明里面有几个聊天或几条活。下面没有内容的聊天不画箭头。收起后刷新也保持。找不到主会话的派活排在它的 bot 最后，连 bot 也认不出的排在该机器最后。bot 收起后，有聊天在等你回复仍会写在标题上。

顺序稳定：组和行按开始时间排，只有新增或完成才变。卡住和等你回复的排在前面。

### War Room

任务书里有这场 war 的标记行，就归进它的 War Room。Crew-Workflow 会把这行放在 crew war 每份任务书的开头：

```text
War: <YYYYMMDD>-<HHMM>-<slug> <名字>
```

Orca worker 和外派都认，Claude Code 和 Codex 都算。续派的任务书没写这行时，归它续的首发任务书的 war。没有这行的，不靠猜测归组。

派出成员的会话，或宣布开 war 的会话，就是领头。它写在框里，不再另列标题。成员有两个以上才显示进度条，数的是已结束的成员，不含领头。成员全部结束后，整个 War Room 移到「已完成」。

## 一行里有什么

- agent、用时、状态、模型、思考档和 `fast`。模型和思考档有实际证据时才显示。
- tokens、最新进度，以及它开的子代理。
- 完成的行有「报告」：报告文件在某个 Orca 工作区里，就用 Orca 编辑器打开；是 PR 链接就用浏览器打开；否则在面板里展开正文。
- 点标题跳到它的终端或工作区。

状态栏写「4 + 10 在干」：在跑的主会话 + 派出去在干的，悬停看细分。只有一类时只写总数，有卡住的才多出「· N 卡住」。

任务未结算时，Crew 按 `bot work list` 的空闲标记或会话本轮结束（`done`）显示「空闲」。需要真人回复、等待协调 AI 答复时优先显示等待。多久没动不决定空闲。只有确认 worker 没有工具在跑且长时间无活动，才会判卡住。父任务空闲时，仍在跑的子代理照常单独计数。

## 刷新

- Crew 盯着 Orca 的数据文件，有变化才重读 Orca，不一直轮询命令行。两次读取至少隔 10 秒；看**全部主机**时，每台配对电脑大约最多 25 秒读一次。最多隔 3 分钟完整读一次。这些文件在 `%APPDATA%/orca`（Windows）或 `~/Library/Application Support/orca`（macOS）下找；找不到时（如 Linux）改为每 30 秒读一次 Orca。
- Windows 和 macOS 上还会监听 Claude Code 和 Codex 的会话目录，新子代理马上出现。漏掉事件或系统不支持时，靠每 30 秒一次的扫描补上。
- 右上角的刷新按钮把当前视图全部重读一遍：所有主机、bot 列表、worker 状态和会话。读取失败后点它就是重试。
- `orca bot list` 报有 bot 主机不可达时，警告会写出是哪台，并且每轮都重读 bot 列表，主机恢复后下一次刷新警告就消失。这台主机已经按下面「连不上的机器」单独提示时，不再重复警告，也不为它反复重读。

### 连不上的机器

- 配对机器的命令报 `remote_runtime_unavailable`，再用 `orca host name` 探测一次也是这样，才算整台连不上。一轮里一条命令都没等到回应，也按连不上显示。只有部分命令超时，见下面「响应很慢的机器」。
- 面板只写一条提示：哪台连不上、显示的是多久前的数据。之前读到的行和主会话留着，状态写成「上次看到：在干」，不走计时，也不计入在干和状态栏总数；状态栏带 `*`，悬停写明没计入哪台。
- 之后每轮只跑这一条探测，间隔从 10 秒退到 30 秒。机器恢复后大约一分钟内自动读全。点刷新按钮立即重试。
- 离线满 3 小时，撤下它没结束的行和主会话：这时「上次在干」已说明不了现在的情况，看板里最长的无动静判定也是 3 小时。已完成的行照常保留。提示降为一行灰字，状态栏不再带 `*`，探测放慢到一分钟一次。
- 日志只在连不上和恢复时各写一行。
- 重启后还没读到某台机器时，也先这样显示上次快照里它的行。

### 响应很慢的机器

- 配对机器一轮里只有部分命令没等到回应时，合成一行灰字：「X 响应很慢，部分数据是 N 分钟前的」，不逐条警告。读到的照常更新；没读到的沿用上次的，没结束的写成「上次看到：在干」，不计入在干，满 3 小时撤下。状态栏带 `*`。
- 这时对它的命令改成一条一条发，重读间隔拉长到 1 分钟，连续两轮起 2 分钟。一条都没回应的，等空 4 条就不再发这一轮剩下的。
- 有一轮全部有回应，就回到原来的节奏。点刷新按钮立即读。
- 对方明确报错的（例如某个 bot 不存在）仍单独警告。

## 跟随主机

- 「全部主机」（默认）显示本机和每台配对服务器，worker 和主会话一起计数，状态栏也算在内。「跟随当前主机」只显示你选中的工作区或 bot 所在的主机，标题写着它的名字。Orca 重启后回到「全部主机」。
- 机器名用各台 Orca 报的设备名（`orca host name`），不用配对时的地址；读不到才用保存的环境名。
- 「全部主机」时各台并行读取，先显示上次的快照；慢的主机先用它上次的数据，读到后再补上；离线的见[连不上的机器](#连不上的机器)。
- 插件的面板和 worker 总在你操作的那台电脑上运行，不会在配对的服务器上运行。客户端连着服务器时，跑的是客户端自己的 Crew，不是服务器上装的那份。
- 选中 bot 就是打开它的 home 文件夹工作区，所以选 bot 和选工作区都会触发 `workspace.changed`。worker 在 `workspace.list` 里查这个工作区：`hostId` 是 `runtime:<环境 ID>` 就是配对服务器；`local`、`ssh:…` 和空值都算本机（SSH 工作区仍由本机 Orca 运行）。
- 插件实际拿到的列表只有本机工作区。查不到时，Crew 用 `orca worktree show --worktree id:<id> --environment <环境 ID>` 逐台问配对服务器，跟随有它的那台，并记住结果。每次切换都会在 `orca plugin logs akitokunnn.crew-board` 里写一行 `[crew] workspace.changed …`。
- 每台主机和「全部主机」的最近一次快照都存在插件自己的存储里。切换时先显示快照，再在后台刷新，不等上一台读完。
- Crew 通过已有配对通道只读查询 `orca worktree ps --environment <环境 ID> --json`。面板显示 Orca 列出的子代理，并从命令描述和正在执行的 shell 输入里识别外派启动器。远程任务可能只在 Orca 列出它时可见。命令被截断、脱离启动进程或旧版服务器缺少数据时，可能漏掉部分任务。对端无需安装 Crew，插件不读取远程文件或另一份 Crew 的缓存。

## 权限明细

Crew 以 `trusted-worker` 运行，因为它要读沙箱面板读不到的本机数据。

### 命令

| 命令 | 用途 |
| --- | --- |
| `orca bot list`、`bot chats`、`bot work list`、`bot item list` | bot、它们的聊天、派出去的活和报告 |
| `orca worktree ps` | 主代理状态和子任务。命令预览只在内存中解析，只保留展示字段 |
| `orca agent list`、`agent read` | 哪些会话在跑。`agent read` 只查没了动静的 worker 的最近几条记录，只留类型和状态 |
| `orca orchestration worker-list`、`worker-show`、`brief`、`inbox` | worker 状态、模型、任务书里的 War Room 标记、报告路径。读收件箱不会改已读状态 |
| `orca environment list`、`host name`、`worktree show`、`plugin list` | 配对服务器、机器名、工作区在哪台服务器上、Crew 自己的插件 ID |
| `orca terminal switch`、`plugin open` | 跳转，只在你点击时用 |
| 进程列表（Windows 用 `Get-CimInstance Win32_Process`，其他系统用 `ps`） | 只在某个外派没了动静、又没有结束记录时查：启动器还在不在 |

### 文件

| 文件 | 用途 |
| --- | --- |
| `~/.claude/projects`、`~/.codex/sessions` | 识别最近 24 小时的外派和子代理，统计 tokens。按文件位置增量读取 |
| `~/.codex/session_index.jsonl` | Codex 聊天标题。这里没有标题的，用首条消息的第一个标题行作短标题，没有就取第一行 |
| `~/.claude/sessions` | 没了动静的子代理，它背后的 Claude Code 进程还在不在 |
| 外派的任务书和日志文件 | War Room 标记、进度、结果、tokens。要认出启动器起的是哪个会话，就拿任务书的摘要和会话首条消息比对 |
| Orca 的 `orchestration`、`bot-work`、`bot-items` 数据库文件 | 只看修改时间和大小（`stat`），用来判断该不该刷新 |

### Orca 权限

| 权限 | 用途 |
| --- | --- |
| `workspace:read`、`agent:read` | 列出工作区和 agent 活动 |
| `workspace:write` | 打开工作区、聚焦终端、打开报告文件，只在你点击时用 |
| `storage:own` | 存自己的快照、历史摘要和读取位置。历史在展开时单独读 |

Crew 不做统计，自己不发网络请求。它不运行派活命令，不改你的文件，也不改 Crew-Workflow 的技能。

## 开发

```sh
npm ci
orca plugin types .
npx tsc -p .
orca plugin test .
orca plugin check .
orca plugin validate . --json
```

`assets/` 里的图是真实面板，由 Orca 自己的组件渲染，内容全是编的。
