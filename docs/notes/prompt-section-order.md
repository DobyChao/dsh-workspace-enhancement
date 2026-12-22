# 系统提示段的 order

> 专题附录，不是入口、也不是待办。待办是 `REQ-I20`。
> 磁盘权威源：`@deepseek-ai/dsh-system-prompt@0.3.0-rc.4`
> （`lib/types/index.d.ts` 的 `SECTION_ORDERS` / `CONTEXT_ORDERS`）。
> 装配按 `order` 再按段名排序（同包 `comparePromptSections`）。
> 0.1.7 的 `CONTEXT_ORDERS` 还没有 `WORKING_DIRECTORY`；`getContextOrder` 对未知名字返回非有限值时，本插件回退到 101。

2026-09-22 lab 系统提示词面板：身份两行之后紧接着本插件的远程工作区段。`REQ-I20` 把远程段和工具段移到官方工具带附近。

## 1. 官方段位

| 名字 | order | 段名 |
|---|---|---|
| `HARNESS_IDENTITY` | -1000 | `harness:identity`（「You are an AI agent powered by DeepSeek Harness.」） |
| `DEPLOYMENT_PERSONA_PREFIX` | 0 | `deployment:persona-prefix`（截图里的 glm 编码代理行） |
| `PLAN_POLICY` | 500 | |
| `TEAM_POLICY` | 600 | |
| `PTC_ONLY` | 800 | |
| `FILE_REFERENCE` | 900 | |
| `TOOL_BASH` | 1000 | 官方 `tool:bash` |
| `TOOL_PWSH` | 1010 | 官方 `tool:pwsh` |
| `TOOL_READ` … `TOOL_REPORT` | 1100–2900 | 官方各工具段 |
| `MCP_SERVERS` | 3100 | |
| `TOOLS_SDK` | 5000 | |
| `DEPLOYMENT_PERSONA_SUFFIX` | 10200 | |

官方工具插件用 `getSectionOrder("TOOL_…")` 取位。`dsh-tool-bash` 的 `apply` 无条件注册段名 `tool:bash`。

运行时上下文是另一条列表，不进系统提示词正文。已命名的位置：`WORKING_DIRECTORY` 100、`SANDBOX_POLICY` 110、`APPROVAL_POLICY` 115、`SUBAGENT_DELEGATION` 120。官方 `dsh-tool-exec-host` 把 `tool-exec-host:current` 放在 `getContextOrder('WORKING_DIRECTORY') + 1`（101）。

工具 schema 也不走这段 order。未配置 `toolOrder` 时按工具名排序。

## 2. 本插件现在的位置

注册时优先走 `getSectionOrder` / `getContextOrder`；测试替身或旧 mock 没有这两个方法、或返回非有限值时，用下表括号里的 0.3.0 数字。实现见 `src/prompt-orders.ts`。

| 注册 | order | 落在 |
|---|---|---|
| `section('sw-remote')`（`src/tools.ts`） | `TOOL_BASH - 10`（990） | 官方工具带之前，离开身份行与 `PLAN_POLICY` 之间的空档 |
| `context('dsw-session-workspace')` | `WORKING_DIRECTORY + 1`（101） | 官方工作目录行之后、沙箱策略 110 之前。与 `tool-exec-host:current` 同为 101 时按段名排序。易变清单（当前有效目录的远端路径与占位路径、已连接机器、尚未连接的注册表机器及其 `ssh://` 文件路由、副根、每台机器的组件是否生效）走 user-role 快照，整段与上一份相同则宿主不追加。已连接机器不进文件路由清单。本地会话不写「当前远程机器不在清单里」。读注册表失败则省掉文件路由块。不在系统提示词面板里 |
| `section('tool:bash')`（`src/exec-tools.ts`，仅 win32） | `TOOL_BASH`（1000） | 与官方 bash 同一槽。POSIX 上本插件不注册该段名，官方 `tool:bash` 独占 |
| `section('tool:sw-exec')`（`src/exec-tools.ts`） | `TOOL_PWSH + 10`（1020） | 官方 pwsh 之后、`TOOL_READ` 1100 之前 |

`tool:bash` 与官方段同名。同一 layer 重名会在注册时抛错。Windows 上官方 bash 通常不挂，本插件在 win32 注册 `tool:bash`。Linux 上两边都挂载时，本插件保持 no-op（`registerWin32Bash` 对 POSIX 直接返回），由官方段占名。
