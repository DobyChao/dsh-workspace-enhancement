# dsh-workspace-enhancement

[English](README.md) | 中文

![npm 版本](https://img.shields.io/npm/v/dsh-workspace-enhancement) ![许可证](https://img.shields.io/npm/l/dsh-workspace-enhancement) ![Node 版本](https://img.shields.io/badge/node-%3E%3D22.8-339933) ![dsh-plugin](https://img.shields.io/badge/dsh-plugin-2ea44f)

**一个 DeepSeek Harness（DSH）插件：让模型通过 SSH 在远程工作区里干活。** 模型在本机运行。工作区在远端时，shell、文件和终端工具在那台主机上执行。一个会话可以挂**多个工作区**（主目录 + 一组副目录，本地或远程均可），注册的机器存在本机的 `$DSH_HOME`（默认 `~/.dsh`）。底层用 [ssh2](https://github.com/mscdex/ssh2)。

## 功能

| 功能 | 说明 |
|---|---|
| 远程工作区 | 一条 SSH（可多级跳板）承载 shell 命令、文件、终端和目录浏览；基于 `ctx.subprocess` / `ctx.fs` 的工具不用改代码 |
| 远程沙箱 | `read-only` 与 `workspace-write` 在 Linux 远端、且 bubblewrap 或 Landlock 可用时生效。`danger-full-access` 不围栏。人开的终端不进 jail；围栏档下模型侧的持久 shell 会被拒绝 |
| 多工作区会话 | 标题栏「工作区」按钮（空白新会话页上是同一按钮）把额外目录（本地或远程）挂为副工作区。面板里的改动只对当前对话有效。点「设为默认」后，这个工作区的新对话也会使用这些副目录；已有消息的对话不变。「机器设置」里另有默认机器：未指定连接时，新建工作区从那里开始。模型能用这次调用落到的那个根；只有人能挂载，在主根里跑的命令写并列副根要提权 |
| 添加工作区 | 连接侧栏（本机目录、已保存机器、`~/.ssh/config` 别名）+ 目录浏览器。默认仍是确认一个文件夹。打开「多文件夹」后，可一次选定一个主文件夹和若干本机或远程源文件夹；多出来的文件夹会成为该工作区的默认副目录 |
| 机器设置 | 机器增删改、测试、设为默认、忘记指纹。主机指纹默认 TOFU（`accept-new`）；密码默认明文存在本机的机器注册表里，可按机器转存 OS 钥匙串 |
| 会话感知 | 侧栏显示远程标识和可达性（检测中 / 可连接 / 不可连接），主机密钥变更会提示 |
| 模型工具 | `sw_status`、`sw_connect`、`sw_exec`（在指定的已注册机器上执行命令）。实验性 `sw_use_machine` 只在设置开关打开（默认关）且宿主为 0.2.1+ 时注册；调用仍要 `danger-full-access`，且目标机器已连到本会话 |
| 远程文件 | 远程会话的上传落到工作区的 `.dsh-uploads/`；装有 [dsh-better-sidebar](https://github.com/omdsh-dev/DSH-better-sidebar) 时多一个「远程文件」页，浏览上传与产物 |
| 审批门（遗留） | 远程命令和终端执行前的逐机器审批；默认关闭，已无界面开关 |
| 运行时国际化 | UI 文案跟随设置页的 **Language** 选项（zh / en），词典里的工具错误也跟随。沙箱拒绝、审批门错误，以及让模型改用 bash 或 pwsh 的提示保持英文；给模型看的工具描述和会话提示也保持英文 |

## 工作原理

```mermaid
flowchart LR
    subgraph local["本机"]
        agent["agent loop<br/>编排 · 记忆 · LLM 调用"] --> seam["本插件<br/>ctx.subprocess · ctx.fs"]
    end
    subgraph remote["远程主机"]
        core["dsh-core serve<br/>沙箱 · 文件读写 · 命令执行"]
        run["bash · 文件 · PTY（终端）"]
        core --> run
    end
    seam -- "一条 SSH（可多级跳板）" --> core
    seam -- "ssh exec（完全权限且无组件）· SFTP（无组件：完全权限的文件，围栏档的读）· PTY（终端）" --> run
```

远程不用装 DSH：模型在本地编排，命令在远程跑，结果再回本地进上下文。

### 远程组件

npm 包自带一个第一方二进制 `dsh-core`（Go，Linux x86_64 / arm64）。会话第一次用到它时，它经 SFTP 自动上传到远端的 `~/.dsh-core/`，以长驻进程 `dsh-core serve` 的形式提供成帧 JSON-RPC。它负责三件事：

- **沙箱**：`read-only` / `workspace-write` 档下，远端有可用的 `bwrap` 时进程进入 bubblewrap，否则进入 Landlock。Landlock 没有独立的 `/tmp`，也没有 PID 隔离。bubblewrap 不随包分发，要装在远端。`danger-full-access` 仍走组件，但是 `--sandbox off`。
- **文件读写**：文件操作是组件内的 syscall；`write` 先写临时文件再 `rename(2)`，是原子写。
- **命令执行**：`argv` 数组直接 `exec`，不经 shell 命令行；终止时对整个进程组发 `SIGKILL`。

文件搜索不是组件的方法。远端已经有 ripgrep 就不动它；没有的话，部署会试着拉取官方 `rg` 并放到组件旁边。拉取失败不让部署失败，这时 grep/glob 需要远端自己有 `rg`。

没有组件时（非 Linux 远端、含 Windows，或部署失败），`danger-full-access` 的命令退回每条一次的 `ssh exec`，文件退回 SFTP。`read-only` / `workspace-write` 仍可读（SFTP），写和命令会被拒绝，直到会话改为 `danger-full-access`。组件在、但远端既没有 bubblewrap 也没有 Landlock（Linux 5.13+）时，围栏档同样只能读；这时 `danger-full-access` 仍走组件且沙箱关闭，不是裸 `ssh exec`。交互式终端始终走裸 SSH PTY，不经组件。

若某台远程机器仍在跑本插件接受、但比随包版本旧的 `dsh-core`，该机器上的远程工具调用会在模型可见结果末尾附一句英文升级提醒。同一轮最多出现一次。组件未安装、因版本线不同被拒绝、或已是本插件随包版本时，不提醒。

细节与已知边界见 [SECURITY.md](./SECURITY.md) 和 [docs/architecture.md](./docs/architecture.md)。

## 安装

```sh
# 从 npm 安装
dsh plugin --profile web add dsh-workspace-enhancement
# 源码安装：先构建
npm run build
dsh plugin --profile web add <本仓库路径>
```

- 插件自身最低要求 Node ≥ 22.8（`engines.node`）；运行真实宿主还需满足 `@deepseek-ai/dsh` 自身要求（例如 `0.3.0-rc.5` 的 CLI `engines.node` 为 `^24.22.3 || >=26.13.1`）。从源码构建还需要 Go 1.22+ 来编 `dsh-core`。没有 Go 时 `npm run build` 仍能完成，但没有可部署的远程组件。
- 首次 `add` 若因 pnpm 拦截安装脚本而失败：在 profile 的 `pnpm-workspace.yaml` 里把 `ssh2` 和 `cpu-features` 加进 `allowBuilds`，然后重跑。

## 版本兼容

用 `dsh --version` 查看宿主版本：

| DSH 宿主 | 安装 |
|---|---|
| `0.4` 线（含 npm `latest` 的 `0.4.0-rc.*`） | 暂不支持 |
| `0.3.0`、`0.2.2` 线 | 最新版 |
| `0.2.1`、`0.2.0` 线，以及 `0.1.7-rc.2` | `0.3.1`（停止维护） |
| `0.1.5` 线 | `0.2.2` |
| `alpha` 构建、`0.1.2` 家族及更早 | 不支持 |

宿主与插件必须同步升级。完整支持窗口与历史见 [docs/compatibility.md](./docs/compatibility.md)。

## 路线图

公开进度见 [docs/ROADMAP.md](./docs/ROADMAP.md)。唯一待办真相源是 [docs/backlog.md](./docs/backlog.md)。

## 开发

规则与命令见 [AGENTS.md](./AGENTS.md)，贡献流程见 [CONTRIBUTING.md](./CONTRIBUTING.md)，文档地图见 [docs/README.md](./docs/README.md)（`docs/` 下的文档是中文）。统一质量门：`npm run check`。

## 参考项目

- [dsh-ssh](https://github.com/UynajGI/dsh-ssh)：远程执行引擎（`ctx.subprocess` / `ctx.fs` provider、跳板链、PTY、directory-picker 接缝、`session.route` 占位）。
- [dsh-remote](https://github.com/flymysql/dsh-remote)：工作区助手（machines 注册表、TOFU、OS 钥匙串、Web UI 与设置页）。

## License

MIT
