# Changelog

所有显著改动记录在此文件，格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.0.0/)（版本：语义化版本）。

## Unreleased

### 变更

- **宿主支持窗口收窄为 `0.2.2` / `0.3.0` 双家族（`INFRA-28`）**：13 个 `@deepseek-ai/dsh-*` peer 收窄为 `^0.2.2-rc.1 || ^0.3.0-rc.1`（dev 对齐 `^0.3.0-rc.1`），`0.1.7`–`0.2.1` 老宿主不再维护。仍停留在 `0.1.7-rc.2`、`0.2.0`、`0.2.1` 宿主的用户请固定安装 `0.3.1`（停止维护）。

## [0.3.1](https://github.com/DobyChao/dsh-workspace-enhancement) (2026-12-25)

0.3.0 之后合入 master、随本版发布。插件 `0.3.1`，远程组件仍是 `0.2.9`（本版不改 Go 源码、不改版本门、不改 `compatHashes`、不重部署）。peer 范围不变。

添加工作区可以一次选定多个源文件夹，远程 SFTP 打开失败后会自动重试；系统提示段对齐官方 order，远程工具结果会提醒升级过期但仍兼容的远程组件。

### 新增

- **添加工作区一次选定多个源文件夹（`REQ-I32`）**：目录选择器默认仍是单文件夹一步确认。打开「多文件夹」后可选 1 个主文件夹 + N 个本机或远程源文件夹。确认时先保证主目录可路由，再按创建操作暂存其余项；只有该次 `workspaces.create` 成功返回后才提交为默认副目录。仅自动继承且尚未开始对话的空白会话会换成新默认副目录；已经发过消息的会话、以及用户明确改过的会话副根保持不动。会话「工作区」面板里增删副目录只影响当前对话；点「设为默认」才把当前列表写成该工作区默认。空白新会话页通过 `conversation.hero.options` 提供同一入口。「设为默认」按工作区归属 / 不可变 `header.cwd` 定 key，对话中途切换目录不会写到别的工作区。

### 修复

- **远程 SFTP 打开失败后无法自动重试（`BUG-33`）**：`getSftp()` 把失败的打开 Promise 一直缓存，网络或远端恢复后文件读写仍报错，只有重新检测或重启才恢复。失败后清掉缓存，下次调用重新打开；并发调用仍共用同一次打开；dispose 会结束在途通道。

### 变更

- **系统提示段对齐官方 order（`REQ-I20`）**：`sw-remote` 改到 `TOOL_BASH - 10`（990），win32 `tool:bash` 改到 `TOOL_BASH`（1000），`tool:sw-exec` 改到 `TOOL_PWSH + 10`（1020），运行时上下文 `dsw-session-workspace` 改到 `WORKING_DIRECTORY + 1`（101）。优先读宿主 `getSectionOrder` / `getContextOrder`；缺方法或非有限返回时用上述数字。POSIX 仍不注册 `tool:bash`，避免与官方段同名冲突。当前目录那一行略收紧，远端路径、占位路径和工具用法仍在。
- **远程工具结果提醒升级过期但仍兼容的远程组件（`UX-21`）**：已探测到的核心版本若仍被版本门接受、但不是本插件随包的 `CORE_ARTIFACT_VERSION`，该机器上的远程工具调用（含官方文件/搜索/命令与 `sw_*`）会在模型可见结果末尾附一句英文升级提示。同一会话同一轮只提醒一次；未安装、跨线拒绝、或版本已一致时不提醒。结构化 `value` 不改写。

## [0.3.0](https://github.com/DobyChao/dsh-workspace-enhancement) (2026-12-14)

0.2.11 之后合入 master、随本版发布。插件 `0.3.0`，远程组件仍是 `0.2.9`（本版不改 Go 源码、不改版本门、不改 `compatHashes`、不重部署）。peer 在 #113 追加 `^0.3.0-rc.1`，旧范围保留。

### 变更

- **peer 联合 pin 纳入 0.3.0-rc**（`UPSTREAM-15`）：13 个 seam peer 追加 `^0.3.0-rc.1`，成为 `^0.1.7-rc.2 || ^0.2.0-rc.1 || ^0.2.1-rc.1 || ^0.2.2-rc.1 || ^0.3.0-rc.1`（旧范围保留；devDependencies 仍是 `^0.1.7-rc.2`）。混合门面、SFTP 引擎和远程组件写路径实现 `writeBytes`（字节原样往返，围栏档仍走组件）。`boot-smoke.sh` 先兑换启动 token，再 `POST /api/dsw/connections.list`。

## [0.2.11](https://github.com/DobyChao/dsh-workspace-enhancement) (2026-12-02)

0.2.10 之后合入 master、随本版发布。远程组件仍是 `0.2.9`（本版不改 Go 源码、不重部署）。peer 范围不变。

### 修复

- **目录选择器滚轮透传到下层（`BUG-32`）**：选择器渲染在侧栏 viewport 内、不在 section scroller 里。宿主对冒泡上来的 wheel 调用 `preventDefault`，列表因此不滚动，下面的页面在滚。遮罩上用原生监听 `stopPropagation`（不 `preventDefault`），目录列表和连接列表加 `overscroll-behavior: contain`。
- **装好 bubblewrap 后同会话围栏仍失败（`BUG-31`，Fixes #68）**：缺 bubblewrap、bwrap 不可用或没有 Landlock 时，下一次 `require` 会重新打开 serve。这次重试仍失败，则 15 秒内直接抛缓存错误，不再每条读都起 SSH serve。版本、协议、能力、溯源和缺组件的失败仍缓存到 `close` / 重新部署。
- **dev-lab 冒烟探针（`FIX-8`）**：`-Smoke` 改为兑换会话 cookie 后 `POST /api/dsw/connections.list`，不再打已废弃的 `/dsw/connections.list`。
- **boot-smoke 成功后退出（`INFRA-12`）**：探针结束后显式 `process.exit`；只删除 `dsh-boot-smoke-*` 临时目录。

### 变更

- **模型提示写明注册表级文件路由（`UX-20`）**：运行时上下文只列出尚未连到本会话、且不是当前远程机器的注册表机器，并说明用官方 read/edit/glob/grep 加 `ssh://<id>/<绝对 POSIX 路径>` 读写搜索。不必先连接或声明副根；只在任务需要时才访问。首次访问用已存凭据建连，默认 accept-new 记下主机指纹；围栏档下首次访问（包括读）可能部署远程组件；组件打不开或部署不了时，读退回 SFTP。命令仍用 sw_exec。`sw_connect` 会替换整组连接，提示不引导为了读文件去调用它。已连接机器不重复列出。当前远程机器仍用 POSIX 路径，这句只出现在远程会话。读注册表失败则省掉这块。
- **系统提示点名 `sw_status`（`UX-18`）**：远程会话的 `sw-remote` 段补一句，说明何时调用 `sw_status`。

## [0.2.10](https://github.com/DobyChao/dsh-workspace-enhancement) (2026-11-13)

0.2.9 之后的客户端修复。远程组件仍是 `0.2.9`（本版不改 Go 源码、不重部署）。peer 范围不变。

### 修复

- **0.2.2 标题栏「工作区」弹层被裁掉（`BUG-30`）**：宿主 0.2.2 的标题簇对 `conversation.session.header.actions` 使用 `overflow: clip` 和遮罩，原地 `position: fixed` 的驾驶舱画在按钮条里。0.2.1 没有这层裁切。面板改 portal 到 `document.body`。

### 变更

- **发版前 UI 点击（`INFRA-25`）**：`docs/uat/matrix.md` §4.1 增加 U1（标题栏工作区弹层）。与 L2 一起在发版前跑。现有 L0 仍是 boot 哨兵。`REQ-I33` 斜杠指令本版不带，形态未定。

## [0.2.9](https://github.com/DobyChao/dsh-workspace-enhancement) (2026-11-06)

0.2.8 之后合入 master、随本版发布。插件与远程组件工件**同为 `0.2.9`**
（hello / `dsh-core version` / 工件名同步）。版本门仍按 **major.minor** 接受已部署的 0.2.x，
同线 patch **不强制**重部署。`compatHashes` 保留已发布二进制的哈希；本版构建再登记新哈希。

13 个 seam peer 在原联合范围后追加 `^0.2.2-rc.1`，成为
`^0.1.7-rc.2 || ^0.2.0-rc.1 || ^0.2.1-rc.1 || ^0.2.2-rc.1`
（devDependencies 仍是 `^0.1.7-rc.2`；`@deepseek-ai/cordis`、`@deepseek-ai/schemastery`、`dsh-better-sidebar` 不动）。
caret 只覆盖同一 `[major, minor, patch]` tuple 的更晚预发布，所以 `^0.2.2-rc.1` 含
`0.2.2-rc.2`，不含 `0.2.2-alpha.*`。本版发布时宿主 `@deepseek-ai/dsh` 的 `latest` 与 `next`
都是 `0.2.2-rc.1`（`alpha` 是 `0.2.2-alpha.3`）。`upstream.yml` 的 `next` 通道安装
`0.2.2-rc.*`；`next` 离开 0.2.1 后增加 `pinned-0.2.1-rc.1`。

### 修复

- **远程文件系统补上三个抽象方法（#97，Fixes #93 / #91）**：`SshFileSystem` 实现上游 `@deepseek-ai/dsh@0.2.2-rc.1` `FileSystem` 的 `patchText` / `deleteFile` / `moveFile`。写路径与 `writeText` 相同：引擎加 `confinedWriter`。这是 npm `0.2.8` 相对该宿主缺的成员。

### 变更

- **peer 联合 pin 纳入 0.2.2-rc**：13 个 seam peer 从 `^0.1.7-rc.2 || ^0.2.0-rc.1 || ^0.2.1-rc.1` 扩为 `^0.1.7-rc.2 || ^0.2.0-rc.1 || ^0.2.1-rc.1 || ^0.2.2-rc.1`。旧范围保留。drift：`next` 探 0.2.2（当前 `0.2.2-rc.1`，且 `latest` 同为该版本），`pinned-0.2.1-rc.1` 精确安装离开 `next` 的 0.2.1 家族。

## [0.2.8](https://github.com/DobyChao/dsh-workspace-enhancement) (2026-11-02)

0.2.7 之后合入 master、随本版发布。插件与远程组件工件**同为 `0.2.8`**
（hello / `dsh-core version` / 工件名同步）。版本门仍按 **major.minor** 接受已部署的 0.2.x，
同线 patch **不强制**重部署。`compatHashes` 保留已发布二进制的哈希；本版构建再登记新哈希。
peer 范围不变，仍是 `^0.1.7-rc.2 || ^0.2.0-rc.1 || ^0.2.1-rc.1`。

### 安全

- **远程围栏档的命令跑在 `--sandbox off`（`BUG-25`）**：混合子进程门面改写 argv 时复制了数组，confine 标记按对象身份对不上，远程 bash 不受会话沙箱约束。标记现在跟着送去 spawn 的那份 argv。有标记的远程命令仍走 workspace-write / bwrap。没有标记的命令仍是 off。

### 变更

- **目录占位标注（`UX-19`）**：远程会话的运行时目录条目显示实际远端目录，并在紧邻的本地路径上标明 routing placeholder；本地会话保持宿主目录文本。通过会话级 context 覆盖实现，不改变实际 cwd 或安装包。
- **设为默认与本机行（`UX-17`）**：设置页「设为当前」改为「设为默认」（存储键仍是 `currentId`）。已配置的机器列表始终有一条「本机」：不可编辑、不能部署远程组件、不能删除。把它设为默认后，未指定连接的新建工作区从本机开始。
- **完全权限也部署远程组件，且不再先问（`BUG-26`）**：`sw_connect` 不再因为会话是 `danger-full-access` 就跳过安装，也不再弹审批。这一档有组件时走 `dsh-core serve --sandbox off`，没有才退回 SFTP 和裸 SSH。缺组件或版本过期时直接部署；已是当前版本不装。围栏档第一次用到组件、磁盘上没有时同样直接部署并重试。
- **官方组件的 sha256 按发布线累计（`BUG-27`）**：同一条 major.minor 的官方二进制继续可用，已知哈希照常运行。白名单仍然拒绝没发过的文件。发布脚本从已发布的 npm 包把那些哈希并进来。名单外的不运行，下一次 `sw_connect` 换成这份插件自带的。
- **既不能用 bubblewrap 也不能用 Landlock 的机器**：围栏档的写入和命令仍拒绝。拒绝文案和运行时上下文要求用 `danger-full-access` 重试同一操作，由审批提示问用户。不批准则这个会话只能读。设置页状态用同一句话。
- **远程搜索用 grep / glob，不用 bash（`BUG-28`）**：远程会话的提示写明 grep 和 glob 就在这台远端机器上跑，不要用 bash 的 find、grep 或 rg。模型若把占位路径传给这两个工具，参数会改写成远端 POSIX 路径。没有系统 ripgrep 的裸 SSH 会在 `PATH` 末尾加上已部署组件的 `bin`，系统自己的 `rg` 仍优先。`rg` 打出的 POSIX 绝对路径在进入收集器前改写成占位路径，避免 Windows 把它们加成当前盘符。
- **组件状态留在运行时上下文里（`BUG-29`）**：宿主发请求前会按 provider 重渲染同名上下文，只在 assemble 里追加的组件行到不了模型。探测仍在 assemble 里做并写入缓存，上下文正文读这份缓存。
- **运行时上下文按机器写远程组件是否生效**：本会话已连接的机器（含 cwd 上的主工作区）各一行。生效指同一条 major.minor 且 sha256 在白名单（或这次探测没算哈希）。缺组件、跨版本线、读不出或名单外都写明未生效。探测结果缓存约一分钟，部署成功后清掉。同一份快照还写当前有效目录的远端路径和具体占位路径；同机副根写成 POSIX 路径，另一台机器仍用 `ssh://`。目录跟着有效 cwd 走，`sw_use_machine` 换机器后下一份快照会换。
- **npm 发布成功后自动建 GitHub Release（#88）**：`release.yml` 在 `npm publish` 成功之后执行 `gh release create`（`--generate-notes --latest`）。该 tag 已有 Release 时跳过，重跑不失败。Trusted Publishing 与 `npm-publish` 的人工 Approve 不变。

## [0.2.7](https://github.com/DobyChao/dsh-workspace-enhancement) (2026-10-27)

0.2.6 之后合入 master、随本版发布。插件与远程组件工件**同为 `0.2.7`**
（hello / `dsh-core version` / 工件名同步）。版本门仍按 **major.minor** 接受已部署的 0.2.x，
同线 patch **不强制**重部署。`compatHashes` 保留已发布二进制的哈希；本版构建再登记新哈希。
peer 范围不变，仍是 `^0.1.7-rc.2 || ^0.2.0-rc.1 || ^0.2.1-rc.1`。

### 变更

- **实验性切机器工具 `sw_use_machine`（`REQ-I31`，默认关）**：设置页新增「实验特性」区的开关（`dsw-experimental.json` 持久化，默认关，关闭时工具不注册、翻动即生效）。开启后（且宿主带 `workingDirectory` 服务，即 0.2.1+ 家族）注册 `sw_use_machine`：把**本会话**切到另一台已连接的注册机器，切换走宿主 `workingDirectory.set`，之后的相对路径、文件工具、`sw_exec` 默认机、项目技能扫描与新终端都跟随新机器。门禁：仅 `danger-full-access` 档（单次 `sandbox_permissions` 提权也算）、目标须本会话已连接（`sw_connect`）、落点必须是登记根（机器 `workspace`/`cwd`，或显式绝对 POSIX `path`；两者皆无或为 `/` 时拒绝）。拒绝不改目录；已在该机为诚实 no-op。
- **投影优先的会话 cwd 读缝（`REQ-I31`）**：插件内原先读冻结 `header.cwd` 的 5 处（`sw_exec`/win32 bash 会话 cwd、`sw-remote` 与 `tool:*` 提示段、core hub 声明根、core fs cwd 默认、远程 confine 与 spawn 策略）改为经 `effectiveCwdOf` 读 `workingDirectory` 投影、header 兜底。0.2.1 宿主上模型经宿主 `working_directory` 工具改目录后，插件的远程机制不再滞留旧机器；0.2.1 前家族与无 cwd 会话行为不变。
- **清理被取代的单元测试（`AUDIT-8`）**：删掉 7 个已被更严用例覆盖的测试，并去掉零生产调用的 `passthroughConfinedArgv` 导出。行为不变。

### 修复

- **嵌套远程工作区侧边终端打不开（`BUG-20`）**：列目录 canonicalize 改走共享 SFTP，不再为每条子路径另开 SSH exec。父工作区解析子目录时不再打满 OpenSSH MaxSessions，侧边终端可以打开通道。取消的终端会关掉已经打开的通道。
- **本机主工作区对远程副工作区跑 `sw_exec`（`BUG-21`）**：本机会话对已连接的远程机器按这次命令的目标 cwd 同步标记 argv，不再把宿主 confine 的 Promise 当成 argv 送去远端。
- **远程会话子代理扫不到项目技能（`BUG-22`）**：`processPath` 返回可路由的占位路径，`fileUrl` 仍是远端 POSIX。子代理的技能扫描能指回远端项目技能。
- **远程沙箱不可用仍显示成绿色成功（`BUG-23`）**：既没有 bwrap 也没有 Landlock（tier `none`）时，部署横幅和状态芯片改用警告色。再点「远程组件状态」仍显示远程沙箱不可用。文案分行，不写「无法围栏」。
- **子代理权限显示成 Custom（`BUG-24`）**：审批为 never、沙箱档与某个预设一致时，芯片显示该预设名。不显示成完全权限。

## [0.2.6](https://github.com/DobyChao/dsh-workspace-enhancement) (2026-10-22)

0.2.5 之后合入 master、随本版发布。插件与远程组件工件**同为 `0.2.6`**
（hello / `dsh-core version` / 工件名同步）。版本门仍按 **major.minor** 接受已部署的 0.2.x，
同线 patch **不强制**重部署。`compatHashes` 保留已发布二进制的哈希；本版构建再登记新哈希。
peer 范围不变，仍是 `^0.1.7-rc.2 || ^0.2.0-rc.1 || ^0.2.1-rc.1`。

### 变更

- **目录选择器（`UX-14`）**：已保存连接悬停显示完整名称和 `user@host:port`。面包屑当前段或铅笔按钮可直接输入路径，回车跳转，Esc 取消。左右分区可拖拽，宽度记在本次浏览的 sessionStorage。悬停不再铺整条灰带。
- **重新检测改为刷新图标（`UX-15`）**：侧栏工作区行、目录选择器里的连接徽章、会话头远程状态、设置页机器行，都只显示一枚刷新图标。悬停仍是「重新检测并尝试连接」。侧栏远程标记改为线框服务器图标；刷新按钮无边框，悬停才有底色。
- **工作区悬停（`UX-16`）**：悬停远程工作区时，占位路径改成对应服务器和远端真实目录。宿主的复制按钮仍复制它保存的占位路径。

### 修复

- **连接表单拖选仍关窗（`BUG-18`）**：新建远程连接、新建文件夹、删除连接、确认添加这四层弹窗，按下起点在窗内、松开在背景上时不再关闭。目录选择器和副工作区卡沿用 `BUG-14` 的同一条件。
- **远程文件原生预览（`BUG-16`）**：以独立资源类型认领远程会话的工作区文件，经有会话/连接/工作区约束的 `workspace.read` 读取正文，不再交给 better-sidebar 本地 stat。原生文件页通过现有 actions 槽显示远端路径；会话 cwd 与内部树键仍保持占位路由。
- **浏览器远程终端（`BUG-17`）**：shell 探测与查找在终端请求内绑定会话路由，并发会话互不串线，本地调用仍走本地。修复 SSH 默认 shell 探测的空行、候选 shell 缺失错误类型，以及成功写入回调的 `null` 被当成失败。
- **远程终端不再回显启动环境（`BUG-19`）**：启动命令改走带 PTY 的 `exec`，作为会话载荷执行，不再写入登录 shell。清理后的环境变量不会被 shell 回显到屏幕；环境清理仍在。

## [0.2.5](https://github.com/DobyChao/dsh-workspace-enhancement) (2026-10-19)

0.2.4 之后合入 master、随本版发布。插件与远程组件工件**同为 `0.2.5`**
（hello / `dsh-core version` / 工件名同步）。版本门仍按 **major.minor** 接受已部署的 0.2.x，
同线 patch **不强制**重部署。`compatHashes` 保留已发布二进制的哈希；本版构建再登记新哈希。

正式支持宿主 **0.2.1-rc 家族**。13 个 seam peer 的联合范围扩为
`^0.1.7-rc.2 || ^0.2.0-rc.1 || ^0.2.1-rc.1`（devDependencies 仍是 `^0.1.7-rc.2`）。
caret 只覆盖同一 `[major, minor, patch]` tuple 的更晚预发布，所以 `^0.2.1-rc.1` 含
`0.2.1-rc.2`，不含 `0.2.1-alpha.*`。宿主 boot（`dsh-app-boot@0.2.1-rc.2`）用
`semver.satisfies(runtime, range, { includePrerelease: true })` 对照 **app-boot 版本**，
旧双家族 pin 在 boot 上已经匹配 `0.2.1-rc.2`；npm/pnpm 默认解析不开 `includePrerelease`，
安装面不满足，所以本版把 `^0.2.1-rc.1` 写成显式备选。`upstream.yml` 的 `next` 通道安装
`0.2.1-rc.*`；`next` 离开 0.2.0 后增加 `pinned-0.2.0-rc.1`。运行时证据：ZCode lab 宿主
`0.2.1-rc.2` boot/闸门通过；`watchLinuxScopeStart` 归内部方法见 PR #76。

### 新增

- **better-sidebar 远程文件页（`REQ-A6`）**：`dsh-better-sidebar` 为 optional peer。装了它时注册 `dsw:workspaces`（不占用宿主 `files`），用已有远程浏览列出 `.dsh-uploads` / `.dsh-artifacts` 和工作区内产物。点击文件时，若宿主文档预览能读远程内容则 `openResource`；否则（以及同时）在页内预览文本、图片和 PDF。附属的文件查看器只认这两类路径。
- **linux-arm64 远程组件（`REQ-I26`）**：与 linux-x64 同一套工件。`uname -m` 选 tarball，各自 sha256 进入 `compatHashes`，CI 与 pack 都要求两份。官方 rg 按架构 pin，不会把 x64 的 rg 推到 arm64。Windows 远端仍拒绝。
- **远程会话上传落到远端工作区（`REQ-I28`，ADR-0032）**：远程 cwd 的上传在回执返回前经 SFTP 写入该工作区的 `.dsh-uploads/`；复制失败则这次上传失败。工作区内的产物记入运行时上下文；工作区外且本机存在的绝对路径复制到 `.dsh-artifacts/`。本地会话不复制。
- **拍板队列（`INFRA-24`）**：`docs/decisions/queue.md` 收推荐、代价与 `reversible-until` / `irreversible`。可逆项逾期则静态闸门失败。round 报告只用于里程碑和事故。

### 修复

- **探测不写入主机密钥（`UX-13`）**：打开界面触发的 `conn.probe`，以及 ssh-config 主机的 `config.probe`，不再用 accept-new 把未见过的主机密钥写进 known_hosts。已记录的密钥仍会核对，对不上仍是不可连接，悬停写「主机密钥已变更」（Host key changed），和网络不通分开；未见过的密钥只在这一次探测的内存里接受。连接、添加机器、以及手点「重新检测」（`conn.reconnect`）仍按 accept-new 记录。
- **远程文件点击预览（`REQ-A6`）**：`remote.workspaceFiles` 是关联属性，未 inject 时读取会抛 `without inject`，点击停在「选择一个文件以预览」。改为 `ctx.get('remote.workspaceFiles')` 探测；缺了也不挡页内 `browse.read`。
- **设为当前（`UX-11`）**：未指定连接时，目录选择从当前机器开始浏览；成功横幅点名该机器；当前行有选中样式。
- **部署失败样式（`UX-12`）**：`core.deploy` 返回失败时用红色错误横幅和红色芯片，不再走绿色成功横幅。

### 变更

- **peer 联合 pin 纳入 0.2.1-rc（`PUB-10`）**：13 个 seam peer 从 `^0.1.7-rc.2 || ^0.2.0-rc.1` 扩为 `^0.1.7-rc.2 || ^0.2.0-rc.1 || ^0.2.1-rc.1`。drift：`next` 探 0.2.1（当前 `0.2.1-rc.2`），`pinned-0.2.0-rc.1` 与 `pinned-0.1.7-rc.2` 精确安装离开 `next` 的家族。tag 基线认领 `next=0.2.1-rc.2`、`alpha=0.2.1-alpha.5`（`latest` 仍是 `0.2.0-rc.2`）。
- **连接状态自动探测与文案（`UX-13`）**：侧栏列出远程机器、打开远程会话，或打开添加工作区面板时自动探测，不再停在「未检测」等点击。「SSH 配置主机」行同样探测（已保存的连接复用其 id；只在 `~/.ssh/config` 里的别名走 `config.probe`，不写入注册表）。探测有防抖、可达结果缓存和失败退避。「重新检测」在检测中、可连接、不可连接三种状态都保留，会话头「远程状态」里也有这颗按钮。可达性三态为检测中 / 可连接 / 不可连接（Checking / Reachable / Unreachable），不再把探测结果叫「已连接」。
- **侧栏徽章对齐行（`UX-8` 选项 A）**：分组行按 `data-row-key` 匹配连接；没有该属性的宿主（0.1.5）仍按标题匹配。Session 行不迁到官方槽。

## [0.2.4](https://github.com/DobyChao/dsh-workspace-enhancement) (2026-10-13)

0.2.3 之后合入 master、随本版发布。插件与远程组件工件**同为 `0.2.4`**
（hello / `dsh-core version` / 工件名同步）。版本门仍按 **major.minor** 接受已部署的 0.2.x，
同线 patch **不强制**重部署；围栏档（`fenceinfo` / Landlock）在新二进制里，要用档位就再部署一次。
`compatHashes` 保留已发布 0.2.2 与 master 上 0.2.3 构建的哈希，并登记本版二进制。

### 新增

- **远程围栏档位（`REQ-I29`，含 `REQ-I30` 方向）**：核心按功能探测选档——bwrap 真跑只读 profile 包 `true` 才 exec；否则 Landlock（内核 ABI，手写 UAPI，go.mod 零依赖）；双缺在 exec 前拒绝并列出出路（发行版装 bwrap / Landlock 内核 ≥5.13 / sandbox off）。`dsh-core fenceinfo` 上报档位；部署、`sw_status` 与设置页三态（bwrap / landlock 降档 / 无法围栏）。授权对齐宿主：两种模式都给 `/dev/null` 写，workspace-write 给真实 `/tmp`。老同线核心对非形态 `fenceinfo` 记 unknown，不谎报。`DSH_CORE_FENCE_TIER` 只覆盖偏好，不覆盖可行性。
- **远程围栏改走 `confine` 逐次策略（`REQ-I27`，spike `REQ-I22` / ADR-0031）**：argv 身份注册表驱动 spawn、终端与 fence 标记；模型侧 persistent shell 仍拒，浏览器终端（人开）放行。ALS 旁路退役。
- **L1 实机冒烟进 CI（`INFRA-23`）**：假模型 + headless 真宿主，`scripts/e2e-l1/`，`ci.yml` 的 `e2e-l1` 作业跑 M3–M5。
- **桌面版适配哨兵（`UPSTREAM-11`）**：每周探 monorepo 四文件指纹 + `PROFILE_TEMPLATES.web` 语义断言。桌面壳包 web 模板，架构上零改动可用；桌面真机 UAT 仍待用户。
- **本机副根与主根同权（`REQ-I24`）**：workspace-write 下，写入目标或命令 workdir 落在本会话挂的并列副根内即可写（一次写 / 一条命令只写一个根；同时写两个根仍要提权）。在副根里跑命令时，Windows ACL 后端会给副根一条持久、可继承的授权，卸载副根不收回；包含主根的祖先目录与盘符根不放宽。

### 变更

- **远程只剩远程组件一条执行路径（`AUDIT-7`）**：机器字段 `remoteSandbox` 与宿主侧 bwrap 包装删除；远端权限只跟会话 `/permission`。旧 machines.json 的该键读入忽略、下次保存丢弃。子路径部署没挂远程组件时，围栏档的远程命令与写被拒；宿主组合没有 `sandboxPolicy` 服务时远程按 `read-only` 处理。`core.status` 不再返回 `sandbox` 字段。
- **设置页去掉「远程命令审批」（`UX-7`）**：下拉与列表徽标删除；执行门保留，machines.json 里已有的值仍生效。
- **术语（`UX-9`）**：用户可见文案中的「核心」改称「远程组件」。
- **连接状态色 token 化（`UX-4`）**：三态色改宿主 `var(--dsw-alias-state-*)`，DOM 增辉与 React 徽章同档随双主题。
- **新建/编辑连接表单（`UX-10`，含原 `UX-5`）**：不预填 root、别名不再猜 `/home/<user>`；保存重置不再继承 revealed 警告；测试连接拒空用户名。

### 修复

- **0.2.0 宿主上远程会话 pwsh 提权不生效（`BUG-12`）**：官方 shell 的 `resolve` / `execute` 接缝现在也带上单次提权与 workdir。
- **直连停止线假 EOF（`BUG-13`，#59）**：没有远程组件的远端上，`bash` / `sw_exec` / `glob` 一启动就被 SIGTERM 杀掉。原因是作业控制关闭时，后台 `cat` 的 stdin 被接到 `/dev/null`，几毫秒内读到假 EOF 就组杀。现在先把真实 stdin 复制到 fd 4，停止线读这个副本；用户命令不继承它。stdin 真的关闭时仍会组杀。
- **目录选择器拖选松手在窗外即关窗（`BUG-14`）**：关闭要 mousedown 起点与 click 落点都在背景上。
- **核心 sha 登记在沙箱里被管道 EPERM 静默跳过（`BUG-15`）**：tar 解到临时目录再哈希；tarball 在但读不出必抛，pack-smoke 干净判红。

## [0.2.3](https://github.com/DobyChao/dsh-workspace-enhancement) (2026-09-30)

0.2.2 之后的供给线重做：**可在 0.2.0 宿主上安装**（peer 联合 pin `^0.1.7-rc.2 || ^0.2.0-rc.1`，
0.2.0 宿主 boot 时强制执行 peer，npm 上的 0.2.2 装不上——这是本版的发版动机）、0.1.7 两处运行时
断点修复、上游信号升级（tag 每日轻探 + 家族形状契约）、跨 agent 协作协议，以及核心部署的四次
行为拍板（工具渠道 / 部署必问 / 版本线放宽 / sha256 溯源）。

核心工件仍为 `0.2.2`（本版未改核心）：已部署 0.2.x 核心的远端**无需重部署**——版本门现按
major.minor 线接受；升级后首次连接触发的部署询问属新行为（问不了就不装）。

### 新增

- **核心供给并入工具面（`REQ-I21`）**：2026-09-30 用户 lab 实测发现首用审批会**静默**不弹（转录无 approval 审计对 ⇒ `request()` 从未被调用，而 asker 的全部 false 路径零日志、不可定位）。本轮把模型工具渠道做实：**`sw_connect` 对每台可达的围栏机器同步执行 `core.status` → 缺失/过期即 `core.deploy`**，结果逐机写进工具输出（`core: deployed 0.2.x（围栏工具就绪）` / `已是当前版本` / `部署失败 — <原因>（重跑 sw_connect 可重试）`）——部署失败是报告行，绝不会让 connect 失败；**`sw_status` 对每台已连接的围栏机器报告核心版本/缺口**（当前 / 版本不符 / 未安装，均附模型可执行的修复指向）；REQ-I17 的两条 fail-closed 文案改为**先指 `sw_connect`**（设置页 / `core.deploy` 仍作为操作员出路）。首用审批 ask 保留为能弹则弹的零触摸补充，其全部 false 路径（无 approval 服务 / 无 initiator / 无连接 / 请求失败 / 非 allowed-once）现在都会打 warn 日志；后台预热（面板/通道连接路径）语义不变。**同轮门控修正（实机第二根因）**：供给此前按机器 `remoteSandbox` 字段门控，而围栏跟**会话**走（fail-safe read-only）——用户会话以 workspace-write 围栏时机器字段为 `off`，预热与审批双双被挡；现改为已知机器一律供给（状态探针保证幂等开销），机器字段只继续管终端守卫/旧路径 fence/状态显示。**再修（同日用户终拍板：部署必问）**：`sw_connect` 的部署尝试现接平台 approval——拒绝输出 `core: deploy was not approved (left at <现状>)` 报告行（机器保持连接，重跑会再问）；danger-full-access 会话跳过供给（核心非必需）；已是当前版本不问不装；后台预热（面板/通道路径在 turn 外问不了）降级为纯探测+告警，部署只发生在能问的路径。**版本门放宽（同日拍板）**：围栏接受随包版本的 **major.minor 线**内任意 patch（新旧皆可，依赖语义）——同线 patch 漂移不再询问/部署，跨 minor 才拒绝并走询问；跨线判定与兜底集中在 `coreVersionAccepted`（无法解析的版本串回退精确匹配）。**溯源门（sha256 白名单）**：版本串是自报的、hash 不是——serve 打开后插件经控制通道 `sha256sum` 远端二进制，不在 `core/artifact.json` `compatHashes` 内即拒（danger 落 SFTP 也不运行）；装后校验安装哈希 = MANIFEST 值；静态闸门 + pack-smoke 断言 dist 二进制已登记且**包内自洽**（投影清单必须包含 dist 二进制的 hash，陈旧投影发不出去）；清单由 `ensure-core` **构建自登记**维护（Go 构建跨工具链不可字节复现——CI 首日即抓到重建产物 hash 不同于本地，故登记跟随构建而非手维护；`npm run build` 改为先 ensure 后编译）。
- **核心部署无感化（`REQ-I14`）**：围栏≠off 的机器连进会话（`sw_connect` / 面板开关 / `session.conn.*`）即触发后台预热——`core.status` 发现缺核心或版本过期就自动 `core.deploy`（fire-and-forget，连接时延不为上传买单；并发去重、失败仅告警留现状）。围栏打开撞上磁盘工件确证缺失/过期时走**首用审批**：经平台 approval 问一次（`[dsw-core-deploy]` 标记，与 AI 应答器的 gate 标记不同——给远端装二进制永远人拍板），`allowed-once` 才部署并自动重试；其余结局落回原 fail-closed 拒绝。升级改**探测翻链**：解压到版本目录后先探 `dsh-core version`（退出 0）才翻 `current` 符号链接——坏工件永远搁浅不了机器。ADR-0024 §3/§6.1 的「自动安装禁止」随之修订（区别：装的是本插件第一方工件、经用户自己的 SSH 通道；模型工具路径上的安装仍禁止）。
- **backlog 表格断行闸门（`INFRA-22`）**：`npm run check:static` 的 backlog 布局检查新增两条规则——同一分节的表格行必须连续（表中断行会让后续行渲染成散文本）、全文不得有连续空行（本轮 HEAD 里两者都已发生而旧解析器对非行行静默跳过、不可见）；顺手清掉 ba56c88 带入的断行与双空行。

### 变更

- **核心版本门（`REQ-I17`）**：围栏档（read-only / workspace-write）的 spawn 与写面现在只认本插件随包的 `CORE_ARTIFACT_VERSION`——活会话 `hello.version` 对不上即 `SANDBOX_UNAVAILABLE`，文案带实测/期望版本并提示部署（设置页或重连触发预热）；存活旧 serve 复用时同样被丢弃重 exec（读缓存 hello，不加 RPC）。`danger-full-access` 与 `off` 不挡（经 `CoreMissingError` 落回 SFTP，绝不默默跑旧核）；读面降级仍是 `REQ-I15`。远端运行旧核心时 Write/bash 会被拒——这是有意的 fail-closed（组杀、CAS `version` 算法都在核心里，旧二进制等于没修），部署或重连即恢复。

### 新增

- **跨 agent 协作协议（`INFRA-21`）**：AGENTS.md §7 写死交互模型——**一轮 = 用户点名的一组 backlog ID = 恰好一个 PR**（同会话顺手改动折进同一 PR）；**开工先跑 `npm run preflight`**（新增能力预检脚本：node/npm/git/gh/wsl/端口/lab/打包产物；browser-use 由 agent 自报——探测不了的诚实边界），缺能力 ⇒ 对应 backlog 行标 `agent-missing:<cap>` 进 §3，**绝不静默跳过**；**跨 agent 接续协议**：交接 = WIP 提交到分支 + backlog 备注现状与下一步 + PR 评论留交接说明，项目状态不依赖任何 agent 的会话记忆；**脚本化文档编辑一律走 `scripts/lib/doc-edit.mjs`**（`replaceOrThrow`/`mustInclude`，不命中/不唯一/无变化必抛）——R41–R43 三次裸 replace 静默丢编辑的教训，本轮修 backlog 时即拦下两次失配。

### 变更

- **peer 联合 pin：0.1.7 + 0.2.0 双家族（`UPSTREAM-10`）**：0.2.0 宿主在 boot 时**强制执行**插件 peerDependencies——不符即整 bundle 跳过、通道静默 404（0.1.x 仅 pnpm 警告；boot 哨兵 09-29 实证）。13 个 peer 改为 `^0.1.7-rc.2 || ^0.2.0-rc.1`，联合 pin 副本对 0.2.0-rc.1 宿主 boot 哨兵 **SMOKE PASS**；devDependencies 留 `^0.1.7-rc.2`（主家族不变）。`upstream.yml` 为联合范围补**固定版本 drift 通道**（`pinned-0.1.7-rc.2`；0.2.0 线随 `next` tag 探），闸门的家族点名检查随之按备选归一化。静态闸门新增 **workflow 顶层键唯一性检查**——2026-09-28 重复 `jobs:` 键曾让整个 upstream.yml 失效（tag-watch 与 drift 全部静默不跑），而 CI 不校验此文件；该检查已在本地对重建的坏文件做过负向验证。

### 新增

- **实机测试矩阵 + WSL Linux lab（`INFRA-19`）**：`docs/uat/matrix.md` 成为实机 case 的唯一清单——L1 每 PR 冒烟（7 条，锚点全为真实事故：F1/F2、BUG-5/7/9、UPSTREAM-8 ①②）+ L2 发版前全量（12 条 + 双 lab 对拍）；执行协议跨 agent（能力缺失 → `agent-missing:<cap>` 标 blocked，不静默跳过）。新增 `scripts/dev-lab-wsl.ps1` / `dev-lab-wsl.sh`：WSL 内起 **Linux 宿主** lab（端口 50600，家族校验跟 peer pin、自动重装错家族 CLI、代填宿主 `allowBuilds` 占位、smoke = token 兑换 + `/api/dsw` 通道断言）——本机已真机 PASS（0.1.7-rc.2 Linux 宿主）。
- **上游信号升级（`INFRA-20`）**：①宿主包 dist-tag **每日**轻探（`node scripts/upstream-tags.mjs` + 基线 + `upstream.yml` 每日作业，漂移开 issue；`latest` 翻版不再靠肉眼）；②真实安装家族的 settings 面契约测试（`test/settings-family-face.test.ts`：方法名 ⊆ 两族已知并集 + UPSTREAM-8 崩坏复现）——drift 通道每周对 next/alpha 家族跑它，上游再改服务面先在 CI 红。机理修正见 R41 追记：CI drift 一直 boot 被测家族，真漏网是工具路径无用例（归 INFRA-19 L1 覆盖）。

### 变更

- **peer 锚升到 0.1.7 家族（`UPSTREAM-9`）**：2026-09-28 宿主包 `@deepseek-ai/dsh` 的 `latest` 翻到 `0.1.7-rc.2`（seam 包自身 `latest` 卡在 `0.0.1-rc.1`，家族信号以宿主包为准），`UPSTREAM-5` 留下的「peer 等 `latest` 翻再升」兑现：13 个 peer + 21 个 devDependency 全部 `^0.1.5-rc.1` → `^0.1.7-rc.2`，cordis `^4.0.4` / schemastery `^3.18.4` 跟随家族闭包要求。0.1.7 家族下 typecheck / 单测 / build 全绿；boot 哨兵在 0.1.5-rc.1 宿主上仍 SMOKE PASS（已装 0.2.2 的 0.1.5 宿主运行时不回退，但新发布物起安装要求 0.1.7 家族）。

### 修复

- **0.1.7-rc.2 宿主两处运行时断点（`UPSTREAM-8`，用户实机报告）**：① `dsh-settings` 被上游重写为 `SettingsForms`（无 `get` 读取器），插件渲染本地化标记（空输出 / exit code / 沙箱拒绝）即抛 `TypeError`——改为家族自适应读取（`localePreferenceOf`）：0.1.5 家族仍读 `get('locale').preference`，0.1.7 家族回退 EN（与官方 bash 工具的硬编码英文标记一致）。② `ctx.jobs.start` 的 `owner` 契约从 Agent 实例改为 **SessionId 字符串**，后台输出从 `readOutput` hook 改为 ring **pull source**——三处后台注册（`sw_exec` 远程 / `sw_exec local` / win32 `bash`）按 `readAt` 在场判别 ring 家族：owner 传 `agent.id` 并接上输出通道（collect readers 直连 / 宿主 shell 增量读的字节游标桥 `deltaRingSource`，8 MiB 保留界、UTF-8 码点边界裁剪）；0.1.5 家族行为不变（owner 实例 + `readOutput` hook）。

## [0.2.2](https://github.com/DobyChao/dsh-workspace-enhancement) (2026-09-26)

0.2.1 之后的修复与上游对齐：远程 skill 目录包发现（宿主 join 三种破坏形态）、
0.1.7-rc 接缝（fs `watch` + subprocess `terminalEnvironment`）、上游新包巡检哨兵、
drift workflow 加固。宿主窗口仍是 `^0.1.5-rc.1`（0.1.7-rc 线经哨兵实证兼容，随本版生效，
升 pin 等 `latest` 翻）。

升级已部署 0.2.1 核心的机器时请再点一次「部署核心」：工件版本改为 `0.2.2`
（serve 的 workspace 世界绑定变化在核心里，`dsh-core version` / hello 同步到 `0.2.2`）。

### 修复

- **远程目录包 skill 发现（`BUG-10`）**：win32 宿主用 `join(entry.path, "SKILL.md")` 重组我们的 `ssh://` 条目时会**整体搅碎**前缀（`ssh://c1/a` + `SKILL.md` ⇒ `.\ssh:\c1\SKILL.md`），resolve 无 cwd 落本地分支、目录包静默消失（R38 UAT §4 实证）。修复两层：① `parseSshRoute` 把 `ssh://` 路径部分的字面 `\` 归一为 `/`（子缺口，`bs-probe` 探针验证）；② `remoteRouteFromCwd` 识别搅碎拼写并重建路由——win32 形（`ssh:` 后仅反斜杠）与 posix 塌缩形（`join` 把 `://` 塌成 `:/`，Linux 复测实证）两个分支。平铺 `.md` 不经 join 不受影响。
- **fs `watch` 接缝（`UPSTREAM-5`）**：0.1.7-rc.2 在具体后端上新增第 15 个接缝方法 `watch`（chokidar），混合门面未实现会让新宿主经 `ctx.fs` 调用时 `TypeError`。门面照 `readByteRange` 先例补齐：本地目标转发委托（老家族委托缺失时诚实 `FS_IO_ERROR`），远程目标明确拒绝（SFTP 无宿主侧监听）。契约测试同步锁死 15 方法全集，基类原型快照家族自适应（0.1.7 基类自己具现 `watch`）。subprocess 门面同轮补上 `terminalEnvironment`（世界无关随 local 委托，委托太老按上游同式自算宿主事实）。

### 变更

- **上游新包巡检哨兵（`UPSTREAM-7`，ADR-0026 §5）**：`upstream.yml` 新增 scope-watch 作业（每周一 + 手动）：比对 `@deepseek-ai/dsh` / `dsh-web-app` 在 latest/next/alpha 三通道的 `@deepseek-ai/*` 依赖组成与入库基线 `scripts/upstream-baseline.json`，漂移即开/更新 issue；官方 SSH 四包被收编单独点名（`UPSTREAM-6` 复评触发器）。基线确认 = `node scripts/upstream-watch.mjs --write-baseline` 后提交。

- **远程 spawn 一次提权（`REQ-I18`，ADR-0025）**：官方 bash/pwsh 的 `sandboxPolicy` 经 shell 桥进入这一次 `subprocess.spawn`；`danger-full-access` 的允许一次让该次核心 `--sandbox off`，下一次仍跟会话档。win32 `bash` 与 `sw_exec` 补上 `sandbox_permissions` / `justification`。远程 `confine` 短路仍不包本机 runner，并带上 bwrap 的 `read-only file system` 拒绝方言，越界结果才有官方提权 hint。
- **工具 schema 固定英文（`UX-6`，ADR-0014）**：`bash` / `sw_*` 的 description 与 parameters 不再跟设置页 Language。执行错误和工具输出仍按宿主语言。

## [0.2.1](https://github.com/DobyChao/dsh-workspace-enhancement) (2026-09-20)

0.2.0 之后的修口：日落 `sw_pick_workspace`、围栏档读面降级、win32 bash 按工作区注入，
以及远端停止 / CAS version / 宿主 tar 三个修复。宿主窗口仍是 `^0.1.5-rc.1`。

升级已部署 0.2.0 核心的机器时请再点一次「部署核心」：工件版本改为 `0.2.1`（组杀与
`version` 算法都在核心里）。`dsh-core version` / hello 从误留的 `0.2.0-dev` 对齐到 `0.2.1`。

### 变更

- **日落 `sw_pick_workspace`（`REQ-I10`，ADR-0027）**：模型工具只留 `sw_status` / `sw_connect` / `sw_exec`。工作区目录是会话 cwd / 添加工作区目录流，不是工具。`sw_status` / `sw_connect` 文案不再指向已删工具。ADR-0001 的工具清单被取代。旧会话再调该工具会未知工具。
- **围栏档读/写面拆分（`REQ-I15`，ADR-0025 §2.1）**：核心不可用时官方 Read / 宿主项目根探测走 SFTP，聊天能进；Write / bash 仍 `SANDBOX_UNAVAILABLE`。提示 `remoteNoSandbox` 写明这条拆分。
- **win32 `bash` 按工作区注入（`REQ-I16`，ADR-0014 ③）**：本地 Windows 会话工具清单不再出现 `bash`。打开远程 Linux 工作区时 `agent/created` 在 `agent.ctx` 上注册。词典描述去掉「本地会报错」那段错键。

### 修复

- **远端任务停止（`BUG-9`）**：核心腿组杀 + pending-abort 保留。直连腿不再把远端 pid 交给宿主（去掉 `echo $$` 与二次 `kill <pid>`）；改由远端 steward 在 SSH stdin EOF 时 `kill -TERM 0`，宿主只 signal + 关 channel。`handle.pid` 恒为 `-1`。有核心时 `danger-full-access` 仍走核心（`--sandbox off`）。
- **跨传输 `version` 误报 CAS（`BUG-7`）**：SFTP 与核心共用 `fileContentVersion`——完整 POSIX 路径 + size + 秒量化 `mtimeMs` 的 sha256。SFTP attrs 只有秒级 mtime，量化后两边一致。
- **`core.deploy` 解压（`BUG-8`）**：宿主读 MANIFEST / 抽 `rg` 不再 spawn PATH `tar`（MSYS GNU tar 会弄坏 `-xzOf` 且 stderr 被丢）。改 Node gzip/ustar；失败信息带档案名与原因。远端 Linux 安装脚本仍用 GNU `tar -xzf`。

### 文档

- **待办表可执行**：`docs/backlog.md` 分区必须等于状态列（`doing` 只在 §1），§2 按 P0→P3，备注限长；规则在 `scripts/lib/backlog.mjs`，`check:static` 与 `npm run status` 共用。专题附录迁到 `docs/notes/`（`host-silent-fs` 不再占文档根）。

## [0.2.0](https://github.com/DobyChao/dsh-workspace-enhancement) (2026-09-17)

远端「一个核心」（`REQ-I5` / `REQ-I13`，ADR-0023 / ADR-0024 / ADR-0025）+ 核心分发与第三方工具来源
（`INFRA-15`）+ 客户端 UI 统一到宿主设计语言（`UX-3`）+ 三个修复（`BUG-4` / `BUG-5` / `BUG-6`）。

### 新增

- **Go `dsh-core` + 成帧 JSON RPC**：围栏档远程 `ctx.fs` / spawn / browse 改走核心；进程自 re-exec 捆绑 bwrap；`off` 仍 SFTP + 裸 exec。未知方法 `UNIMPLEMENTED`；`hello.caps` 为演进舱口。
- **设置页部署**：通道 `core.deploy` / `core.status`；首次上传允许 SFTP；**不**在模型调用时偷偷安装。v1 只认 linux x86_64。
- UAT：`docs/uat/R27-req-i13-remote-session-sandbox.md`（REQ-I5 + REQ-I13 合验；对偶 I9-1/2/3，**反转 I9-9**）。原 R26 脚本已作废。
- **核心分发与第三方工具来源（`INFRA-15`，ADR-0024 §3 政策修订）**：npm 包只带第一方 `core/dist/dsh-core-<ver>-linux-x64.tar.gz`（`files` 加 `core/dist`、`prepack` 守卫保证打包前工件必在、`check` 链加 `build:core`、发布机加 `setup-go`）；**本仓库不再分发任何第三方二进制**——`bwrap` 由远端发行版提供（核心按 `DSH_CORE_BWRAP` → 同目录 `bin/bwrap` → 远端 `PATH` 三层解析，缺失即拒绝该次围栏并给出各发行版安装命令或 `danger-full-access` 出路，不崩宿主），`rg` 远端优先、缺失才由宿主从 **ripgrep 官方 release** 下载静态件、按 pin 的 sha256 校验后缓存到 `$DSH_HOME/cache/dsw-core-vendor/` 并随核心推送（`DSW_CORE_VENDOR_PROXY` / `_BASE_URL` / `_OFFLINE` / 开发开关 `_FORCE_MISSING`）。版本与 pin 单一来源：`core/artifact.json` + `core/vendor.json` → 生成 `src/core-artifact.ts` / `src/core-vendor-pins.ts`，`check:static` 第 14 道闸门拦漂移。
- **客户端 UI 统一到宿主 dsh 设计语言（`UX-3`）**：四类界面全量走 `--dsw-*` token + 宿主几何；CSS module 内联进 `lib/client.js`，词典 370/370。**真机尾巴**：`docs/uat/R28-ui-design-language.md`（浅/深主题 12 步）待跑。

### 变更

- 围栏提示与 `envMissing` 不再声称「文件工具不在围栏内」，也不再教 `apt-get install ripgrep`。
- 死字段 `remoteSandboxRunner` 不再读取（REQ-I12 ④）。
- **核心进程寿命与工作区键（ADR-0024 §6）**：活 `dsh-core serve` 按 `(machine, mode, workspaceRoot)` 缓存；`read-only`/`off` 每机一条，`workspace-write` 每工作区根一条（嵌套共用祖先）；browse/list 路径不再变成 `--workspace`。channel 死后驱逐；SSH 重连/删机器关掉该机全部 serve；空闲 10 分钟且无 spawn job 则杀进程（根身份记得住）。`core.status` 对活会话发不缓存的 `hello`。部署脚本给 `bin/bwrap`/`bin/rg` 也 `chmod +x`。不改 SSH keepalive 默认 0，不随连接自动安装。
- **远端权限对齐本地提权（REQ-I13 / ADR-0025）**：取消远程会话 `danger-full-access` 钉档；远程 cwd 上 `confine` 短路本机 runner；`sandboxPolicy` 转发到核心 `--sandbox`（`danger` → `off`）；无核心+围栏档 fail-closed；核心拒写带 `FS_SANDBOX_DENIED` + `sandboxDenialMarker`。机器 `remoteSandbox` 不再当权限轴。
- **R27 当场**：官方 Write 缺叶路径走祖先 `realpath`；禁止 workspace-write `--workspace /`（会盖掉 tmpfs 泄漏 `/tmp`）。
### 修复

- **宿主静默项目根探测铸出祖先 jail（`BUG-4`）**：`resolve`/`lstat` 把**探测目标**当 `cwd` 交给核心 hub，而 `resolveCoreWorkspace` 对不在已声明根里的 cwd 会铸 sibling workspace-write jail ⇒ 上游 `findProjectRoot` 每上一层祖先就多一份 `--workspace` bind（`/home`、`$HOME`…）。改为只传 `path`（cwd 回落发起会话自己的 cwd），探测落回会话根/机器登记 workspace。事实与取证 `docs/notes/host-silent-fs.md`。
- **ssh2 死链打挂宿主进程（`BUG-5`）**：`connectReady()` 在 ready 一到就摘掉唯一的 error 监听，此后 `Client` 无任何 error 监听；keepalive 默认 0 ⇒ 空闲回收/超时以裸 `ECONNRESET` 冒出，Node 对无人监听的 `'error'` 抛未捕获异常，整个 `dsh web` 退出。改为连接前即挂 `watchChainClient`（error/close）+ `handleChainDeath`（generation/disposed 守卫）→ `invalidate` 下次自动重连；keepalive 默认 `30 000 × 3`。档案 `docs/rounds/R29-bug5-ssh-error-listener.md`。
- **删掉核心后状态仍报「已安装」（`BUG-6`）**：`CoreHub.status` 优先问还活着的 `dsh-core serve`（`hello`），只有没有活会话时才探磁盘；serve 活得比它自己的目录久 ⇒ 手工删 `~/.dsh-core/<ver>/` 后面板继续报 installed（最长到空闲回收）。改为**只以磁盘工件为准**（`dsh-core version`），缺失且仍有活会话时在 detail 里说明。
- **围栏拒绝文案误诊（`INFRA-15` 收口）**：runner 缺失提示只匹配 `No such file or directory` 这类通用串，把「核心被删」误报成「缺 bwrap」。改为按 detail 里出现的**程序名**分诊：`dsh-core` ⇒ 去 `core.deploy`；runner 名 ⇒ 装 bubblewrap；两者都不是 ⇒ 不给建议。

### 质量

- 新增回归：`test/core-vendor.test.ts`（官方取件/校验/缓存/离线 fail-closed）、`test/core-routing.test.ts`「BUG-4」「BUG-6」、`test/core-deploy.test.ts`（安装脚本与远端工具判定）、`test/remote-sandbox.test.ts`「fenceMissingHint」、`core/jail_test.go`（bwrap 三层解析 5 例）。关键用例都跑过**负向对照**（拿掉修复即红）。
- `check:static` 新增第 14 道闸门（生成的核心清单不得漂移）；`pack-smoke` 硬要求 `core/dist` 工件、体积上限 5→15 MB，并新增「`core/dist` 下只允许 `dsh-core-*.tar.gz`」闸门（0.2.0 发布前实测抓到 `build:core` 的 staging 暂存目录会被一起发出去：+4.72 MB 裸二进制 + 重复 MANIFEST；修后整包 **135 文件 / 3.03 MB**）。

## [0.1.4](https://github.com/DobyChao/dsh-workspace-enhancement) (2026-09-13)

0.1.5 家族运行时支持成立 + 浏览器通道换轨到官方 `/api` + **0.1.2 家族退场** +
**副工作区权限档位退役（REQ-I7）** + **远程会话审批门（AUDIT-6）** +
**会话级机器连接（REQ-I11）** + **远端 spawn 围栏（REQ-I9）**。

### 新增

- **会话级机器连接（REQ-I11，ADR-0021，吸收 SEC-5）**：`sw_connect(machines: string[])` 改为本会话已连接机器集合的替换开关（`[]` = 全断）；只接受注册表里已有的机器 id，凭据不再进工具参数。面板变成会话工作区驾驶舱（主工作区 / 副根 / 已连机器）。`ssh://<id>/…` 走注册表级 fs 路由（可见性门，不是围栏）。UAT：`docs/uat/R24-req-i11-session-connections.md`。
- **远端 spawn 围栏（REQ-I9，ADR-0022）**：逐机器 `remoteSandbox: off | read-only | workspace-write`（默认 `off`，零迁移）。围栏只覆盖经 spawn 的命令；缺 runner / 探针失败即 `SANDBOX_UNAVAILABLE`，不裸跑。**SFTP 写面此刻不在围栏内**（UAT I9-9）；收口是后续核心（`ADR-0023` / `REQ-I5`，预定 0.2.0）。UAT：`docs/uat/R24-req-i9-remote-runner.md`。
- **远程命令审批门 + AI answerer + 诚实化文案（AUDIT-6，ADR-0020，用户 2026-09-12 拍板）**：混合 subprocess 接缝的远程分支上单一审批门——`bash -c`/`pwsh -Command` 形状的 spawn（含官方 bash/pwsh、`sw_exec`、win32 bash、后台任务，argv 以 `remoteArgvOf` 改写后的最终形态判定）与 `spawnTerminal`（交互 shell 本身即任意命令入口）在**任何 SSH 活动之前**经 `ctx.approval.request` 问询；`agent` 取 `ctx.agents.currentInitiator()`（仅路由/归因，非授权），`reason` 携带 `[dsw-remote-gate] machine=<id> target=<user>@<host> cmd=<预览>` 标记（ask 不带参数，reason 是预览唯一通道）。逐机器 `remoteApproval: 'off' | 'human' | 'ai'`（machines.json，**默认 `'off'` 零迁移**）同时驱动 asker（是否拦）与 answerer（是否自动放权）；`'ai'` 模式下一个 `prepend` 注册的 `approval/request` waterfall 监听器（`ctx.effect` 挂载、全量 try/catch、异常一律 `next()` 委派人类）只对可评审只读白名单（`pwd`/`whoami`/`uname`/`ls`/`cat`/`head`/`tail`/`wc`/`echo`/`git status|log|diff|show`/`node -v`/`rg --version` 等，独立常量表）自动放行。降级全 fail-closed 且文案两两可区分（无 approval 服务 / 无 agent / `rejected`（含 `never` 策略确定性拒绝）/ `cancelled` / `unavailable` / `request()` 抛错）。配套：`sw-remote` 提示段恒注入「远端执行不受本地沙箱限制」诚实句 + 门开启机器注入「勿原样重试被拒命令」预期句（`remoteNoSandbox`/`remoteGateActive` 英文常量，ADR-0014）；设置页机器表单高级区「远程命令审批」下拉（zh/en 词典键）与机器行「🛡 审批」徽标；README/SECURITY 边界句与 D1 不覆盖清单（SFTP 写路径、固定探针、临时连接——结构性答案是 REQ-I9）；UAT 脚本 `docs/uat/R22-audit6-remote-approval-gate.md`。已知实现偏离：`@deepseek-ai/dsh-user-approval` 未落 devDependency（沙箱禁 install、lockfile 无该条目，加列会令 `npm ci` 失步）——契约以本地结构化最小面镜像 + `ctx.get('approval')` 字符串名消费（与上游 0.1.5-rc.1/rc.2 d.ts 核对一致），见 R22 报告。

### 修复

- **`/dsw` 通道在 `0.1.5` 家族上返回 405（`UPSTREAM-3` F2）**：`ctx.connection.rpc.handle('/dsw', …)` 不可用——`dsh-client-connection` 的 `register` 末行读 `owner.webServer`，而 `owner` 是 **Connection 服务自己的 ctx**，该包在 0.1.5 上只声明 `["credentials"]` ⇒ 抛 `cannot get property "webServer" without inject`，注册**从未发生**（F1 的启动崩溃是它的行级形态，子 fiber 化后就是静默 405）。通道改挂**官方共享 `/api` 的精确 Fetch 路由**（`ctx.connection.fetch.register`）：`rpc.intercept('/api')` 这条官方扩展点被单占位的 `dsh-api-gateway` 占死，而精确路由**先于**拦截器被分发且不读 `owner.webServer`（`dsh-client-file-upload` 同款）。客户端改为 `rpc.call('/api', 'dsw/<endpoint>')`，**信封协议不变**。决策见 `ADR-0018`，实证见 `docs/rounds/R19-f2-shared-api-channel.md`。
- **启动崩溃（`UPSTREAM-3` F1）**：同上根因；换轨后宿主启动不再依赖「哪个上下文能读 `webServer`」。
- **`dsh-subprocess@0.1.5` 的 `@deepseek-ai/dsh-http-proxy` peer 未落盘**：仓库 `.npmrc` 的 `legacy-peer-deps=true` 不会自动装 peer ⇒ 三个套件在 0.1.5 类型面下直接 `ERR_MODULE_NOT_FOUND`；补进 devDependencies。

### 变更（**破坏性**）

- **`sw_connect` 不再注册机器或接受凭据（REQ-I11）**：参数面只剩 `machines: string[]`；`host` / `username` / `password` / `save:false` 临时连接全部删除。升级后旧的「用工具连任意主机」调用会失败，机器只能从设置页添加。
- **副工作区权限模型退役，副根降级为薄声明清单（REQ-I7，ADR-0019，用户 2026-09-12 拍板）**：`SideWorkspaceItem` 收缩为 `id/kind/rootKey/label`（删 `fs`/`exec` 字段；加载既有 `dsw-session-workspaces.json` 时忽略旧字段，不报错、不迁移）；删 `mixed.ts` 的 fs 写门与 exec 门（`writeText`/`editText`/`spawn`/`spawnTerminal` 不再因副根档位拒绝；副根路由分支与最长前缀匹配原样保留）；`session.ws.add`/`session.ws.update` RPC 参数收窄（校验是宽松白名单：仍带 `fs`/`exec` 的旧客户端请求照常受理、未知字段被静默忽略——破坏性在旧客户端发来的档位不再产生任何限权效果）；面板删两个权限下拉（只剩挂/卸 + 显示名）；提示词清单行去掉权限标记、边界注改为无档位表述；词典删 6 键（zh/en 仍严格相等）。`SEC-1`/`SEC-2` 随之 dropped（失去对象），`ADR-0012` 作废。动机：远程主工作区成熟后，远程会话内同机任意绝对路径本就可达，副根对同机目录只剩限权作用，而权限门是 advisory 且有已知绕过。
- **放弃 0.1.2 家族支持（`UPSTREAM-4`，所有者 2026-09-11 拍板）**：peer 13 项 + dev 21 项全部收窄为 `^0.1.5-rc.1`；`upstream.yml` 删除 `legacy`（0.1.2-rc.1）通道，哨兵只剩 `next` / `alpha`；`scripts/boot-smoke.mjs` 的 `--channel-warn`「已知破坏」降级口删除，每通道都强断言。
- **浏览器通道路径变更**：`/dsw/<endpoint>` → `/api/dsw/<endpoint>`（`docs/architecture.md` §5.6）。**与已发布的 0.1.3 客户端半不兼容**；升级宿主必须一并升级本插件。

### 质量

- `scripts/boot-smoke.mjs` 探测改新路径并强断言 `result.ok=true`；新增 `test/web-channel.test.ts`（线身份、信封/方法不符、415/400/404、dispatch 抛错 500、重载契约、端点清单 ↔ dispatch switch 一致性、两半不得再硬编码通道）。
- 真机实证（lab profile + `0.1.5-rc.2` 宿主）：`POST /api/dsw/connections.list → 200, result.ok=true`；同一探针在修前构建上给 405。
- 文档地图（INFRA-13）：`docs/README.md` 为入口；architecture 改为现状短引导；轮次报告降为档案。方向 ADR-0023：远端核心把围栏执行与远端读写放进同一个产物（实现未排期）。

## [0.1.3](https://github.com/DobyChao/dsh-workspace-enhancement) (2026-09-09)

依赖对齐发布 + 模型提示词英文化 + 带图请求修复。

### 新增

- **模型提示词英文化与按需注入（REQ-I6）**：model-facing 文案统一英文、不随 UI 语言切换（`prompt.remote.emphasis` / `prompt.side.*` / `prompt.env.missing` / `prompt.section.swExec` / `prompt.section.win32Bash`），且只在会话确有远程事实或副工作区时注入——本地会话的系统提示不再出现本插件文案；词典删 12 键（340→328，zh/en 仍严格相等）。决策见 `ADR-0014`。

### 修复

- **带图请求全部变成 `TRANSPORT`（BUG-2）**：`ctx.fs` 门面 `MixedFileSystem` 只实现了 `dsh-fs` 接缝的 12 个方法，缺第 13 个 `processPathFromHostPath`——图片附件解析正是走 `ctx.get("fs")?.processPathFromHostPath(hostPath)`，贴图必现 `TypeError` 并被适配器包成 `LlmError(TRANSPORT)`（请求根本没出网）。补齐该方法并转发 local 后端（远程世界不共享宿主文件），另加反射式契约用例锁定上游 13 个方法全集，删任一方法即红。
- **测试套件里的 Linux 假设（PR #3）**：新增契约用例用裸 POSIX 路径冒充远程 cwd（`worldOfCwd` 的 `/…`→remote 判定只对 win32 生效），Ubuntu 矩阵红、Windows 绿；改用 `sshRoutesRoot()`。
- **本地 Linux 复验脚本在 Windows 检出下不可执行（FIX-7）**：缺 `.gitattributes` 导致 `scripts/*.sh` 被检出为 CRLF，WSL 里 `set -euo pipefail` 直接报错；补 `*.sh text eol=lf`，并把 WSL 复验写进 push 前必做（`AGENTS.md`）。
- **发布物依赖形态（ADR-0009）**：0.1.2 的 npm 产物仍是旧的 `dependencies` 形态（13 个 `@deepseek-ai/*` 落在 dependencies），本版起 `dependencies` 仅 `ssh2`、宿主共享包全部走 `peerDependencies`（rc 通道）。

### 质量

- 单测 **259 用例**（`npm test`，CI 权威：ubuntu 22/24 + windows 22 矩阵）；typecheck 0 错误；静态闸门 16 项；`npm pack` 冒烟通过。
- 新增 WSL Linux 全量复验通道（`scripts/verify-linux.sh`），push 前必跑。
- 发布改用 **npm Trusted Publishing（OIDC）**：推 `v*` tag 由 GitHub Actions 发布并生成 provenance，不再需要本地 `npm login` 与通行密钥。

### 基建

- 默认分支 `main` → `master`，并加分支保护（必需 CI 检查、禁强推、禁删除）。

## [0.1.2](https://github.com/DobyChao/dsh-workspace-enhancement) (2026-08-31)
（R6 I18N）：客户端 UI、宿主「远程认知」系统提示与 `sw_*` 工具面三面全量双语（zh/en）。

### 新增

- **R6 I18N（运行时国际化）**：复用框架 `ctx.locale`（LocaleRuntime）与设置页 Language 行，单一共享词典 `src/locale/`（命名空间 `dsw`，zh 键集真源 + en 编译校验，zh/en 各 340 键严格相等）；客户端 UI 全部文案走 `t()`——目录浏览流程、连接/机器表单、设置页、副工作区面板、状态徽标（row-badges 语言切换即时重绘），切换即生效并持久化；宿主语言 = `settings.locale.preference ?? 'en'`（每次求值即时读，settings 可选、无缓存）；`sw_*` 工具描述/13 条参数/输出渲染/错误消息（路线 B description/parameters getter 范式）与远程认知系统提示（sw-remote section）按当前语言组装；机器标记（`[exit code: N]`/`[stderr]`/`[timed out after Nms]` 等）两语逐字节一致；`bad-request:` 协议层诊断与协议/品牌枚举值保持原文。
- **依赖对齐**：`@deepseek-ai` 接缝依赖族对齐 `^0.1.1-rc.2`（dsh-fs/dsh-subprocess/dsh-timeout/dsh-llm 等；对应 0.1.1 发布后的 web profile 依赖诊断），devDeps 增加 `dsh-client-locale`/`dsh-client-ui-slots`/`dsh-settings`（类型源，运行时零新增依赖），`dsh.client.inject` 增 `@deepseek-ai/dsh-client-locale`。

### 修复

- **副工作区只读门在 junction / subst / 8.3 短路径下静默失效**（`src/session-workspaces.ts`，`ADR-0013`）：store 用词法 `resolve()` 存 rootKey，而 `ctx.fs` 的本地后端交给门禁的是 realpath 形状的 targetKey —— 同一目录存在两种拼写时前缀匹配落空，写操作被放行且无任何报错。本地根键改为"最近存在祖先的 realpath + 词法尾段"规范化，持久化加载时自动愈合旧记录；新增 junction 回归用例。
- **设置页用户名输入框溢出卡片**（`src/client/machine-form.tsx`）：共享 `inputStyle` 只有 `flex: 1`，缺 `minWidth: 0`——flex 项的 `min-width: auto` 会退回输入框固有宽度（约 169px），在 1440px 视口下用户名输入框越出卡片 13px。补 `minWidth: 0` + `boxSizing: border-box`。
- **`test/mixed-install.test.ts` t6 静默失败**：`@deepseek-ai/dsh-session` 0.1.2-rc.1 移除了 `Session.events`（改为 `ownEvents()` / `snapshotEvents()`），断言自 2026-09-08 起失败而无人察觉（无 CI）。改用 `ownEvents()`。
- **测试污染仓库根目录**：`mixed-install` 的写入探针改为私有临时目录，不再每次 `npm test` 生成 `smoke-install.txt`。
- **npm 包内残留 source map**：`files` 增加 `!**/*.map`，tarball 由 118 文件 / 0.40 MB 降至 80 文件 / 0.26 MB（`pack-smoke` 闸门拦截回归）。

### 质量

- 单测 **238/238**（`npm test`，CI 权威）；沙箱内 `npm run test:agent` 提供可信子集信号；typecheck 0 错误；静态闸门 16 项全过；`npm pack` 冒烟全过。
- 浏览器黑盒：**Playwright 9/9**（`e2e/`，隔离 lab 50599），覆盖启动注入、设置页 zh/en 布局、窄/宽视口换行、副工作区面板主题跟随、语言即时切换、本地会话无远程徽标。
- lab E2E（历史）：设置页 Language 行 中文↔English 即时切换、新建远程会话（c1）系统提示与工具面随语言重新组装、重启后语言偏好持久；全程隔离 `.dsh-lab`，未触碰真实实例与 `~/.dsh`。

## [0.1.1](https://github.com/DobyChao/dsh-workspace-enhancement) (2026-08-26)

跨服务器执行与主工作区命令接缝。

### 新增

- **`sw_exec` 工具**：在指定 `server`（机器 id）上执行命令，缺省 = 本会话主工作区机器。规格与官方 bash/pwsh 对齐（`command` / `description` / `timeoutMs` / `workdir` / `run_in_background`），另按目标机器 OS 判定选择 `bash -c` 或 `pwsh -Command`（`uname` → `cmd /c ver`，结果按连接缓存），输出首行标注 `server: <id> (<user@host>) · OS: …`；后台任务经 `ctx.jobs`（job_output / job_kill 可收集），命中副工作区 `exec: off` 仍被权限门拒绝。
- **win32 宿主补注册 `bash` 工具**：Windows 用户在远程 Linux 主工作区直接使用 bash；本地（Windows）会话下明确报错并引导 pwsh，绝不静默降级。POSIX 宿主不注册（避免与官方冲突）。
- 副工作区提示注入追加：命令默认在主工作区执行，其它服务器请用 `sw_exec(server, command)`。

### 修复

- 中止错误按官方契约归类为 `HarnessError(TOOL_ABORTED)`（name=AbortError），取消不再生成孤儿后台任务（background 注册前 abort 预检）。
- `timeoutMs` 对齐官方 executor 语义：默认 120s、上限 600s（越界钳制），返回值报告生效值。

### 质量

- 单测 202/202（+27），typecheck 0 错误；沙箱验证（sw_exec 真机直调 17/17 场景）；评审 + 复验闭环（Abort 分类 / background 预检 / 超时钳制）。

## [0.1.0](https://github.com/DobyChao/dsh-workspace-enhancement) (2026-08-26)

初始发布：统合 dsh-ssh 与 dsh-remote，把「工作区从哪里来、在哪里、如何被操作」收进一个插件——本地/远程（SSH）工作区、多跳连接、目录选择体验与机器管理，统一命名空间、统一配置、统一 UI。累计 R0.5–R5 七轮开发全部落地并通过真实实例验证。

### 里程碑（R0.5–R5）

- **R0.5** — dsh-ssh 精简引擎独立落地：provider 重构、死代码清除。
- **R0.6** — dsh-remote 最小合并：TOFU 主机指纹、OS 钥匙串、机器注册表、设置页、`sw_*` 模型工具。
- **R1** — 更名抛光：`/dsw` 渠道、`dsw:` 前缀、dsw-routes 新根 + 旧树兼容、边界清理。
- **R2** — UI 统一：共享机器表单 + 会话栏远程标识 / 三态徽标 / 重连。
- **R3** — A1 抛光轮：表单交互守卫、缓存一致性、同名误标修复等。
- **R4** — I2+I4 并轨：远程认知提示 + 混合 provider 真实远程执行 + 执行适配 + 覆盖/编辑修复。
- **R5** — I3：会话关联多工作区（主 cwd 不变 + 副目录，无焦点切换）+ 逐工作区权限（fs 只读/读写 + 执行开关，本地/远程）。

### 特性

- **引擎**：`ctx.subprocess` / `ctx.fs` 混合 provider，按工作目录路由本地/远程；单条 SSH 连接（支持 ProxyJump 多跳）承载 bash / 文件 / PTY（终端）；远端无需安装 DSH。
- **多机注册表**：`remote-workspaces/machines.json` + `ssh://<id>/<path>` 路由；识别 `~/.ssh/config` 别名。
- **安全**：TOFU 主机指纹（`accept-new` / `verify` / `off`，默认 `accept-new`）；凭据存 OS 钥匙串（DPAPI / security / secret-tool），错误信息脱敏；远程命令参数 POSIX 单引号转义。
- **Web UI**：添加工作区（连接侧栏 + 远程目录浏览）、机器设置（CRUD / 测试 / 设为当前 / 忘记指纹）、共享机器表单、会话栏远程标识与三态徽标。
- **模型工具**：`sw_status`、`sw_connect`（含 `save:false` 临时连接）、`sw_pick_workspace`。
- **副工作区**：会话关联多工作区，主 cwd 不变 + 副目录本地/远程，逐副目录权限（fs 只读/读写 + 执行开关），插件自持状态，不动 core。

### 修复 / 抛光

- 侧栏「浏览」picker 只回填、不挂载（方案一）：心智「浏览=辅助填写 → 挂载=提交」。
- 副工作区面板打开即定位到所选机器（`initialConnectionId`），只在匹配机器存在时回填路径。
- 副工作区面板跟随主题，并复用添加工作区的目录选择器。

### 质量

- 单测 175/175（node --test），typecheck 0 错误；每轮 AgentTeams 评审 + 沙箱 E2E 验证 + 真实 3080 实例运行态验证。
- 已知环境要求：远端需安装 pwsh（PowerShell 工具）与 ripgrep（glob）；终端（bash）开箱即用。

### 已知边界 / 后续

- 镜像/同步与审计日志明确不做（审计由会话轨迹替代）。
- A2 上游 PR 已撤销（上游当前不接受 PR；行级徽标由本插件 DOM 增辉层承担）。
- 后续排期：R6（对话/轨迹区可扩展面板 Tab）→ 端口转发（local/reverse + autoStart）→ 顺带清理。详见 [docs/ROADMAP.md](./docs/ROADMAP.md)。
