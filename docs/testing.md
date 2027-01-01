# 测试与验证策略

> 本文是测试面的唯一说明。文档地图见 `docs/README.md`。命令清单在 `AGENTS.md`，待办在 `docs/backlog.md`，
> 每轮真实验收记录在 `docs/rounds/`（档案），用户验收脚本在 `docs/uat/`。

## 1. 五层验证金字塔

| 层 | 内容 | 命令 | 运行者 | 失败含义 |
|---|---|---|---|---|
| L0 静态闸门 | 词典键集、CJK 硬编码、密钥/真实主机泄漏、版本一致性、peer 家族、CHANGELOG/README 一致、提交信息、仓库根残留物、backlog 排版、core manifest | `npm run check:static` | 代理 / CI | 契约被破坏，先修再谈 |
| L1 类型 | `tsc --noEmit` | `npm run typecheck` | 代理 / CI | 类型面不成立 |
| L2 单测 | `test/**/*.test.ts`（`node --test`） | `npm test` | CI / 本地 shell | 逻辑回归 |
| L3 宿主启动 | 真宿主 boot + token 兑换 + `/api/dsw/connections.list` 强断言 | `node scripts/boot-smoke.mjs` | 代理 / CI | 组合/注入/路由装配损坏 |
| L4 实机与验收 | 手动 headless `e2e:l1`（假模型 + sshd）与 `docs/uat/` 人工走查 | `npm run e2e:l1` / 人工 | 代理 / 用户 | 真实工具链路或体验不达预期 |

发布前的最低要求：L0–L3 全绿 + 涉及用户可见改动时的实机核验。

## 2. 沙箱内的现实（重要）

代理运行在 DSH 文件沙箱（workspace-write）里，**不能开管道**，因此：

| 现象 | 原因 | 结论 |
|---|---|---|
| `npm test` / `node --test` 失败 `spawn EPERM` | 测试运行器逐文件 spawn 子进程 | 沙箱内改用 `npm run test:agent` |
| `tsx` 失败 `spawn EPERM` | tsx 启动 esbuild service worker | 沙箱内不要用 tsx |
| `tsc --noEmit` 正常 | 纯 JS，不 spawn | 代理可独立跑 |
| 真进程用例失败（`MixedSubprocess*`、`AUDIT-TC*`） | 沙箱拒绝 spawn | `test:agent` 归类为 SANDBOX，不计失败 |
| `SetFileSecurityW EACCES` | 沙箱拒绝复制 Windows DACL | 同上 |

`npm run test:agent` 的行为（`scripts/test-agent.mjs`）：

1. 扫描 `test/*.test.ts`；**import `.tsx` 的文件被跳过**（JSX 需要 esbuild），当前 5 个；
2. 其余文件用 `node --experimental-transform-types --test --experimental-test-isolation=none` 单进程跑；
3. 把失败按块分类：命中 `spawn EPERM` / `EACCES` / `SetFileSecurityW` 等标记的算 **沙箱受限**，
   只要没有"真失败"，退出码为 0 并打印 `SANDBOX-LIMITED PASS`。

因此代理的可信信号是：

- `npm run test:agent` 退出 0 → 单测面没被自己写坏；
- **权威判定仍然是 CI 里的 `npm test`**（Linux / Windows runner 无沙箱限制，全量单测）。

## 3. 隔离 Lab 与 headless L1 冒烟

- 目标实例永远是**隔离 lab**（`scripts/dev-lab.ps1`，`DSH_HOME=.dsh-lab`，端口 `50599`），绝不碰 `3080` 与 `~/.dsh`。
- **lab 的插件安装形态**：用 `npm pack` 出的 tarball 安装（与用户装 npm 包一致）：
  `npm run build` → `npm pack` → `$env:DSH_HOME='~/.dsh-lab'` →
  `dsh plugin --profile web remove dsh-workspace-enhancement` → `add <tgz>` → 重启 lab。
- **headless L1（`npm run e2e:l1`）**：脚本在 `scripts/e2e-l1/`，用假 Anthropic 模型驱动真宿主 + sshd 断言 M3–M5；CI 中通过 `workflow_dispatch`（`e2e_l1=true`，需配置 `DSW_E2E_SSH_PASSWORD` secret）按需运行。
- （旧 Playwright `e2e/` 套件已于 2026-12-25 随 `INFRA-28` 退役。）

## 4. 组合层断言（L3）

Cordis 的组合树可以离线断言，比装真实例便宜得多：

```bash
dsh --profile <scratch> --dump-config   # 检查 bundle 行、patch 行、工具与 client 注入
```

`upstream.yml` 每周用最新宿主 rc 跑一次这套断言 + 全量单测，作为"上游坏了第一时间知道"的哨兵。

## 5. 写测试的约定

- 一个测试 = 一个可验证断言；用例名写清"什么行为"，不要写"test1"。
- 与需求相关的用例，在文件头注释里带需求 ID（`REQ-I3`），并在提交信息尾行写 `Refs: REQ-I3`。
- **逻辑放 `.ts`，`.tsx` 只做视图**：`.tsx` 里的逻辑无法被沙箱内单测覆盖（JSX 需 esbuild）。
  新增组件时，把可测逻辑抽到同名 `.ts`，由 `.tsx` 引用。
- 需要真进程的用例单独分组命名（如 `(process-level)`），便于沙箱分类识别。
- 不写 `.only` / `.skip`（静态闸门会拦）。

## 6. 已知环境要求

- 围栏档远端前置是**部署远程组件**（代码中称 core；设置页 `core.deploy`，linux x86_64/arm64）。`off` 机器仍可用系统
  `bash`/`pwsh`；搜索在围栏档走远程组件捆绑 `rg`。Go 单测：`core/` 下 `go test`（CI ubuntu 另 `go build` linux/amd64 + arm64）。
- Node ≥ 22.8（`--experimental-test-isolation` 与内置 TS transform 的最低要求）。

## 7. 跨平台与 CI 矩阵

CI 跑三个组合：**ubuntu 22 / ubuntu 24 / windows 22**。Windows 是真实开发与部署平台
（占位路径解析、DPAPI 钥匙串、PowerShell 审计用例只在那里存在），ubuntu 是跨平台正确性检查。

平台相关的测试写法（踩过坑，务必遵守）：

| 情况 | 写法 |
|---|---|
| 断言依赖 win32 语义（盘符、裸 POSIX 占位拼写、大小写不敏感） | 包在 `if (process.platform === 'win32') { … }` 里，或早期 `return` |
| 需要真实 PowerShell 的用例（`AUDIT-TC04/05/06/12` 的 spawn） | 用 `shellTest`（非 win32 或无 shell 时自动 skip），**不要**在模块顶层 `throw` |
| 拼接占位路径 | 用 `join()` / `sep`，**不要写死 `\\`**——在 POSIX 上那是文件名的一部分 |

> 注意：GitHub 的 ubuntu runner **自带 pwsh**，所以「POSIX 上没有 PowerShell」不能当作跳过条件；
> 判据是 `process.platform === 'win32'`（这些用例复现的是 Windows 部署路径的命令文本语义）。

> 历史教训：`AUDIT` 文件在模块顶层解析 PowerShell 并抛错，导致整个文件在 Linux 上加载失败
> （连不需要 shell 的门禁用例也一起死）；两处硬编码 `\\` 让占位路径在 Linux 上永远解析不出。
> 这批问题在第一次 Linux CI 运行中全部暴露。

**另一类只在特定机器上出现的坑：路径拼写**。同一目录可能有多种拼写（NTFS junction、
`subst` 虚拟盘、Windows 8.3 短名如 `RUNNER~1`）。凡是「存下来的路径」与「运行时算出的路径」
做比较的地方，都必须走同一个规范化函数；测试里的期望也要用同一个函数构造，**不要直接和
`resolve()` 比**——否则测试只在"词法 == realpath"的机器上偶然通过。
本机复现这类问题的办法：把 `%TEMP%` 指向一个 junction 再跑测试。

```powershell
New-Item -ItemType Directory -Force 'D:\a\longtarget12345'
New-Item -ItemType Junction -Path 'D:\a\j' -Target 'D:\a\longtarget12345'
$env:TEMP='D:\a\j'; $env:TMP='D:\a\j'; npm test
```

> 这条路径正是 `FIX-5`（只读门静默失效）的发现方式：CI 的 windows runner 的 `%TEMP%`
> 就是短名/junction 形状，本机全绿而 CI 全红。

**本地验 Linux**：机器上有 WSL 时，push 前先跑 `scripts/verify-linux.sh`
（复制工作树到 WSL 原生盘 → `npm ci` → 与 CI 相同的全套命令；不碰 Windows 工作树）：

```powershell
wsl -e bash -lc "bash /mnt/d/ZCodeProject/dsh-workspace-enhancement/scripts/verify-linux.sh"
```

## 8. 实机矩阵（INFRA-19，2026-09-28 起）

L0–L4 全绿也拦不住「工具执行路径」的运行时断点（UPSTREAM-8 实证：render / 后台
jobs 只在真实工具调用时走到）。补一层**实机**验证，case 清单与执行协议的唯一真相源是
[`docs/uat/matrix.md`](./uat/matrix.md)：

| 层 | 内容 | 驱动 | 何时 |
|---|---|---|---|
| L1 实机冒烟 | 矩阵 §3（7 条：boot 注入 / 机器连接 / 前后台远程执行 / fs 读写 / 停止 / 语言标记） | agent + browser-use + lab | 每 PR（改动涉及工具/服务/接缝时必跑） |
| L2 实机全量 | 矩阵 §4（L1×双 lab + 12 条） | 同上 | 发版前 |

两个 lab：win32（`scripts/dev-lab.ps1`，50599）与 **WSL Linux 宿主**
（`scripts/dev-lab-wsl.ps1`，50600）。上游信号侧由 `upstream.yml` 的 `drift`（`pinned-0.4.0-rc.2` / `pinned-0.3.0-rc.5` / `pinned-0.2.2-rc.1` / `next` / `alpha`）+ `desktop-watch` + `signals-watch` 承担。
