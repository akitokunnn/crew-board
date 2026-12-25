<p align="center">
  <img src="assets/icon.png" width="88" alt="Crew 图标：一列状态点，一个带着两个">
</p>

<h1 align="center">Crew</h1>

<p align="center">
  <b>派出去的 agent，一屏看全。</b><br>
  <a href="https://github.com/stablyai/orca">Orca</a> 侧边栏面板：谁在干、谁卡住了、谁在等你，一眼就知道。
</p>

<p align="center">
  <a href="https://github.com/akitokunnn/crew-board/tags"><img src="https://img.shields.io/github/v/tag/akitokunnn/crew-board?sort=semver&label=version&color=5a5fdc" alt="最新版本"></a>
  <img src="https://img.shields.io/badge/Orca-1.4.290%2B-5a5fdc" alt="需要 Orca 1.4.290 或更新版本">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-2ea44f" alt="MIT 许可证"></a>
</p>

<p align="center">
  <a href="#安装">安装</a> ·
  <a href="#怎么看">怎么看</a> ·
  <a href="#它能读什么">它能读什么</a> ·
  <a href="docs/how-it-works.zh-CN.md">工作原理</a> ·
  <a href="README.md">English</a>
</p>

<p align="center">
  <picture>
    <source media="(max-width: 640px) and (prefers-color-scheme: dark)" srcset="assets/hero-narrow-zh-dark.webp">
    <source media="(max-width: 640px)" srcset="assets/hero-narrow-zh-light.webp">
    <source media="(prefers-color-scheme: dark)" srcset="assets/hero-zh-dark.webp">
    <img src="assets/hero-zh-light.webp" width="820" alt="Crew 面板。全部主机：一个 War Room 里有 agent 在等你回复，构建服务器上有一个卡住。当前主机：在跑的 agent 和它们的子代理，以及一份展开的完成报告。">
  </picture>
</p>

- **一屏看全。** Orca bot worker，Claude Code 和 Codex 的子代理，还有用 [Crew-Workflow](https://github.com/akitokunnn/Crew-Workflow/blob/main/README.zh-CN.md) 派出的 Codex、Claude Code、Gemini CLI。自己在普通终端里手动跑的命令认不出来。
- **有事的排前面。** 卡住的、等你回复的会高亮，并排在前面。
- **跨电脑。** 默认把本机和每台配对的 Orca 服务器放在一起看。
- **该有的都在行里。** 状态、用时、模型、思考档、最新进度，完成后还有 tokens。点标题打开它的终端或工作区。外派只有在工作目录是 Orca 工作区时才能打开；子代理那几行不能点。点「报告」看它交了什么。
- **只读，不外传。** 不做统计，不上传，自己不连任何网络。

## 安装

```sh
orca plugin install akitokunnn/crew-board
```

先在 **设置 → 插件** 里打开插件，再在 Orca 自己的终端里运行这条命令。Orca 会列出 Crew 要的权限，并给出批准用的命令。装好后在右侧边栏打开 **Crew**。界面跟随 Orca 的语言，中文或英文。

Crew 在 Windows 上开发和测试。Linux 还没有实机试过，这一版也还没在 macOS 上试过。用着有问题请[反馈](https://github.com/akitokunnn/crew-board/issues)。

## 怎么看

| 标记 | 状态 | 意思 |
| --- | --- | --- |
| 🟢 | **在干** | 正在跑。安静超过 5 分钟，会写出多久没动。 |
| 🟡 | **等你回复** | 它问了问题，要你回答。 |
| ○ | **空闲** | Orca 显示本轮已停，任务仍未结算。空闲和等待都不计入「在干」。 |
| ⚪ | **等派活的 AI** | worker 已提问或请求批准，等协调 AI 处理。 |
| 🔴 | **卡住** | 有活动记录但 15 分钟没动静。外派的 Claude Code、Gemini 和 Codex 长命令按 3 小时判断。 |
| ✓&nbsp;×&nbsp;■ | **已完成** | 完成、失败或已停止。展开默认看今天，可切到本周按天查看。 |

每个 bot 一个框，里面是它的聊天，agent 列在派它的聊天下面，每个组都能收起。状态栏一直显示数量：「4 + 10 在干」就是 4 个主会话在跑，派出去的有 10 个在干。

### War Room

[crew war](https://github.com/akitokunnn/Crew-Workflow/blob/main/README.zh-CN.md#四种做法) 是把一件大活拆给好几个 agent 一起做。Crew 把它们收进同一个 **War Room**，Codex 和 Claude Code 都算，写明领头是谁，并用进度条显示结束了几个。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/war-room-zh-dark.webp">
    <img src="assets/war-room-zh-light.webp" width="400" alt="一个 War Room 的推进过程：等你回复的 agent 得到答复后继续干，其他的陆续完成，进度从 1/4 走到 3/4。">
  </picture>
</p>

### 多台电脑

面板默认显示全部主机，每台机器一个标题；慢的或离线的不会拖住其他机器。切到「跟随当前主机」，只看你选中的工作区或 bot 所在的那台。

> [!NOTE]
> 配对服务器无需安装 Crew。除了主会话和 bot worker，还能看到 Orca 列出的子代理，以及能从命令中认出的外派。命令被截断、后台运行或旧版 Orca 缺少数据时，可能漏掉部分任务。完整记录留在执行任务的电脑上。

## 它能读什么

Crew 是 `trusted-worker` 插件，Orca 不会把它关进沙箱，因为沙箱里的面板读不到本机会话记录。它碰的东西都在这里：

| 读什么 | 用来显示什么 |
| --- | --- |
| Orca 自己的数据，通过本机 `orca` 命令行 | worker、主会话、子代理、外派启动命令、任务书（只为找 War Room 那一行）、报告、机器名 |
| `~/.claude` 和 `~/.codex` 里 Claude Code、Codex 的会话记录 | 外派、子代理、聊天标题、tokens |
| 外派的任务书和日志文件 | 进度、结果、属于哪个 War Room |
| 正在运行的进程列表，只在某个外派没了动静时才查 | 它是不是已经退出 |

- **不上传。** Crew 自己不发任何网络请求。看配对服务器时，是请 `orca` 命令行走你已经配好的连接去问。
- **不改动。** 不启动、不停止 agent，不改你的文件。只有你点了，才会打开工作区、终端、报告或链接。
- **历史留在本机。** Crew 只记看到的结果，最多保留最近 7 个自然日、200 条、192 KiB。保留标题、用时、tokens 和报告位置等摘要，不存报告正文或整段对话。更早的任务可去 Orca 事项查看。
- **当前看板也存在本机。** 为了重启后马上有内容，当前看板也会存下来，包括配对服务器的行：标题、目录、日志路径和每个 agent 最新的一行进度。都在这台电脑的 Orca 插件数据里。

源码就是 TypeScript，没有构建步骤，也没有运行时依赖，可以自己看。[全部命令、文件和 Orca 权限](docs/how-it-works.zh-CN.md#权限明细)写在文档里。

## 和 Crew-Workflow 一起用

[Crew-Workflow](https://github.com/akitokunnn/Crew-Workflow/blob/main/README.zh-CN.md) 是一组让多个 AI 协作干活的技能，有四种做法：solo、duo、crew mission、crew war。Crew 是配套的看板：认得出它的 `dispatch` 技能起的外派，并把每场 crew war 收成一个 War Room。

不装它也能用 Crew：Orca bot worker、Claude Code 和 Codex 的子代理照样显示。

## 更多

- [工作原理](docs/how-it-works.zh-CN.md)：分组、刷新、跟随主机、权限明细
- [开发](docs/how-it-works.zh-CN.md#开发)
- [反馈问题](https://github.com/akitokunnn/crew-board/issues)

[MIT](LICENSE)
