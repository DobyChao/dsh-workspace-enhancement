# AGENTS.md — dsh-workspace-enhancement

> 本仓库 AI 代理与人类协作者的**最小硬规则**。事实与设计见 [`docs/README.md`](./docs/README.md)，待办见 [`docs/backlog.md`](./docs/backlog.md)。

## 1. 项目与技术栈

DSH 统一 SSH 远程工作区插件：通过 `ctx.subprocess` / `ctx.fs` 远程 provider 让宿主工具零改动跑在远端。
Node ≥ 22.8、ESM only、TypeScript + `tsc`（宿主到 `lib/`）+ `tsdown`（客户端 `src/client/` 到 `lib/client.js`）。

## 2. 核心命令

| 命令 | 用途 | 适用环境 |
|---|---|---|
| `npm run check` | 唯一质量门（静态门 + typecheck + 单测 + build + core + pack 冒烟） | CI / 本地 shell |
| `npm run check:static` | 静态门（i18n / 密钥 / peer 家族 / manifest / backlog / Conventional Commit） | 代理 / CI |
| `npm run typecheck` | `tsc --noEmit` | 代理 / CI |
| `npm run test:agent` | 单进程无 esbuild 单测（DSH 沙箱内用；CI 以 `npm test` 为准） | 代理 |
| `npm run build` | `tsc` + `tsdown`（真宿主验证前必重新构建；进 lab 需先设隔离 `DSH_HOME` 再装 `npm pack` tarball） | 代理 / CI |
| `node scripts/boot-smoke.mjs` | 真宿主 boot + `client.js` 引用 + `/api/dsw/connections.list` 强断言 | 代理 / CI |
| `npm run slots -- --list \| --key \| --diff` | 只读查询上游客户端槽位/服务目录 | 代理 / CI |

- 改跨平台代码或测试后，push 前在 WSL 跑：`wsl -e bash -lc "bash /mnt/d/<repo>/scripts/verify-linux.sh"`。
- 凡改服务 / `inject` / Cordis 组合 / 路由挂载，必须跑一次 `node scripts/boot-smoke.mjs`。

## 3. DSH 沙箱现实

DSH 文件沙箱禁止开管道：`npm test` / `tsx` 会 `spawn EPERM`，代理用 `npm run test:agent`；`tsc --noEmit` 可直接跑。
脚本捕获子进程输出一律走文件描述符重定向（见 `scripts/lib/run.mjs`），不要用 `execFileSync` 默认管道。

## 4. 硬红线（静态工具拦不住，违反即回滚）

1. **凭据零泄漏 + TOFU**：密码 / passphrase / 私钥只进 `$DSH_HOME` 或 OS 钥匙串，不写日志、不进仓库；主机指纹首次记录、变化即拒绝。
2. **绝不碰产品环境**：不手工编辑 `$DSH_HOME/profiles/web`，不碰端口 `3080`；本地联调一律先确认隔离 `DSH_HOME`（`~/.dsh-lab`，端口 `50599`）并安装本轮 `npm pack` tarball。
3. **权责边界**：代理可 `git push` 分支、开 PR、盯 CI；**禁止**合并进 `master`、打 `git tag`、触发或批准发布（仅所有者执行）。
4. **远端命令防注入**：拼进远端 shell 的参数一律 POSIX 单引号转义。
5. **禁止调用 `cordis_inspect_list` / `cordis_inspect_query`**：页面无应答会永久挂起。查上游契约一律读磁盘包（`node_modules/@deepseek-ai/*` 或全局 `@deepseek-ai/dsh`）与 `npm run slots`。

## 5. 插件编码底线

- 写 Cordis 插件/组合前加载 `editing-cordis-compositions` 与 `cordis-plugin-development` 技能。
- 可选服务用 `ctx.get()` 判空，硬依赖才 `inject`；所有副作用（服务/监听/定时器/槽位/样式）挂 `ctx.effect()` / `ctx.on()` 保证卸载可逆。
- 逻辑放 `.ts`，`.tsx` 只做视图（否则沙箱内单测覆盖不到）；不序列化 Cordis 活对象。
- 用户和模型可见文案进 `src/locale/`（命名空间 `dsw`）；涉及 UI 改动随 PR 附 `docs/uat/` 验收步骤。

## 6. 范围与工作流

- **只处理本轮点名任务**，不自行扩围。短分支 + PR + squash merge（PR 标题须为 Conventional Commits，CI 会校验）。
- **不得提前标 `done`**：未合并进 `master` 或缺少必要验收时，`docs/backlog.md` 保留 `doing` / `blocked`，并在汇报中如实列出未执行项。
- 改完代码至少跑 `npm run check:static && npm run typecheck && npm run test:agent`；有完整 shell 时跑 `npm run check`。
