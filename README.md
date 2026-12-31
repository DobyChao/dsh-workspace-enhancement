# dsh-workspace-enhancement

English | [中文](README.zh.md)

![npm version](https://img.shields.io/npm/v/dsh-workspace-enhancement) ![license](https://img.shields.io/npm/l/dsh-workspace-enhancement) ![node version](https://img.shields.io/badge/node-%3E%3D22.8-339933) ![dsh-plugin](https://img.shields.io/badge/dsh-plugin-2ea44f)

**A DeepSeek Harness (DSH) plugin that lets the agent work in remote workspaces over SSH.** The agent runs on your machine. When the workspace is remote, its shell, file and terminal tools run on that host. A session can hold **multiple workspaces** (a main directory plus side directories, local or remote), and the machines you register stay in your local `$DSH_HOME` (default `~/.dsh`). Built on [ssh2](https://github.com/mscdex/ssh2).

## Features

| Feature | Description |
|---|---|
| Remote workspaces | One SSH connection (multi-hop jump chains) carries shell commands, files, a terminal and directory browsing. Tools built on `ctx.subprocess` / `ctx.fs` work remotely with no code changes |
| Remote sandbox | `read-only` and `workspace-write` are enforced on a Linux remote when bubblewrap or Landlock can run. `danger-full-access` runs with the sandbox off. A terminal a person opens is not jailed; a model persistent shell in a confined tier is refused |
| Multi-workspace sessions | The **Workspace** button in the session header (and on a blank new-session page) attaches extra directories (local or remote). Changes in that panel apply only to the current conversation. **Set as default** saves the current side directories for new conversations in this workspace; conversations that already have messages stay unchanged. Machine settings has its own default machine, used when a new workspace does not name a connection. The model can use a side root the operation targets; only a person can attach one, and a command in the main root cannot write a sibling root without an escalation |
| Add-workspace flow | Connection sidebar (local directory, saved machines, `~/.ssh/config` aliases) plus a directory browser. Confirming still picks one folder by default. **Multiple folders** selects one primary folder plus extra local or remote source folders in one step; the extras become that workspace's default side directories |
| Machine settings | Add / edit / test machines, set a default, forget a host key. Host keys default to TOFU (`accept-new`); passwords are stored in plain text in the local machine registry unless you opt in per machine to the OS keychain |
| Session awareness | Sidebar rows show a remote marker and reachability (Checking / Reachable / Unreachable) and flag a changed host key |
| Model tools | `sw_status`, `sw_connect`, `sw_exec` (run a command on a registered machine by name). Experimental `sw_use_machine` registers only when its settings toggle is on (off by default) and the host is 0.2.1+; a call still needs `danger-full-access` and a machine already connected to this session |
| Remote files | Uploads to a remote session land in the workspace's `.dsh-uploads/`; with [dsh-better-sidebar](https://github.com/omdsh-dev/DSH-better-sidebar) installed, a **Remote files** tab browses uploads and artifacts |
| Approval gate (legacy) | Per-machine approval before remote commands and terminals run; off by default, with no UI switch any more |
| Runtime localization | UI copy follows the settings-page **Language** option (`zh` / `en`), and so do dictionary tool errors. Sandbox refusals, approval-gate errors, and the retries that say to use bash or pwsh stay English, as do tool descriptions and the session prompt the model reads |

## How it works

```mermaid
flowchart LR
    subgraph local["Your machine"]
        agent["agent loop<br/>orchestration · memory · LLM calls"] --> seam["this plugin<br/>ctx.subprocess · ctx.fs"]
    end
    subgraph remote["Remote host"]
        core["dsh-core serve<br/>sandbox · file read/write · command execution"]
        run["bash · files · PTY (terminal)"]
        core --> run
    end
    seam -- "one SSH connection (multi-hop jumps)" --> core
    seam -- "ssh exec (danger, no component) · SFTP (no component: danger files, confined reads) · PTY (terminals)" --> run
```

No DSH install on the remote: the model orchestrates locally, commands run remotely, and results come back into context.

### Remote component

The npm package ships a first-party binary, `dsh-core` (Go, Linux x86_64 / arm64). The first time a session needs it, it is uploaded over SFTP to `~/.dsh-core/` on the remote, where it runs as a long-lived `dsh-core serve` process speaking framed JSON-RPC. It does three things:

- **Sandbox** — under `read-only` / `workspace-write`, the process enters a bubblewrap jail when the remote has a usable `bwrap`, otherwise a Landlock jail. Landlock does not give a private `/tmp` or a PID namespace. Bubblewrap is not shipped; it has to be installed on the remote. `danger-full-access` still uses the component, with `--sandbox off`.
- **File read/write** — file operations are syscalls inside the component; `write` goes to a temporary file and is `rename(2)`d into place, so it is atomic.
- **Command execution** — the `argv` array is `exec`ed directly, with no shell command line; terminating a job sends `SIGKILL` to its whole process group.

File search is not a method of the component. If the remote already has ripgrep it is left alone; otherwise deploy tries to fetch the official `rg` build and place it beside the component. A failed fetch does not fail the deploy, and grep/glob then need `rg` on the remote.

Without the component — non-Linux remotes, Windows included, or a failed deploy — `danger-full-access` falls back to one `ssh exec` per command and to SFTP for files. `read-only` / `workspace-write` can still read over SFTP; writes and commands are refused until the session is `danger-full-access`. The same read-only refusal holds when the component is up but the remote has neither bubblewrap nor Landlock (Linux 5.13+); in that case `danger-full-access` still goes through the component with the sandbox off, not a bare `ssh exec`. The interactive terminal always opens a plain SSH PTY, component or not.

If a remote machine is still running an older `dsh-core` that this plugin accepts, a remote tool call on that machine appends one English reminder to the result the model sees, asking to upgrade. The reminder appears at most once per turn. It does not appear when the component is missing, rejected as another version line, or already the version this plugin ships.

Details and known boundaries: [SECURITY.md](./SECURITY.md) and [docs/architecture.md](./docs/architecture.md).

## Install

```sh
# from npm
dsh plugin --profile web add dsh-workspace-enhancement
# from source: build first
npm run build
dsh plugin --profile web add <this-repo-path>
```

- Plugin minimum: Node ≥ 22.8 (`engines.node`). The real host follows `@deepseek-ai/dsh`'s own requirement — for example, `0.3.0-rc.5` requires Node `^24.22.3 || >=26.13.1`. Building from source also needs Go 1.22+ to compile `dsh-core`. `npm run build` still finishes without Go, but then there is no remote component to deploy.
- If the first `add` fails because pnpm blocked install scripts, allow `ssh2` and `cpu-features` under `allowBuilds` in the profile's `pnpm-workspace.yaml`, then re-run it.

## Compatibility

Check your host with `dsh --version`:

| DSH host | Install |
|---|---|
| The `0.4` line (including npm `latest` `0.4.0-rc.*`) | not supported yet |
| The `0.3.0` and `0.2.2` lines | latest |
| The `0.2.1` and `0.2.0` lines, and `0.1.7-rc.2` | `0.3.1` (unmaintained) |
| The `0.1.5` line | `0.2.2` |
| `alpha` builds, the `0.1.2` family and older | not supported |

Host and plugin must be upgraded together. The full window and history are in [docs/compatibility.md](./docs/compatibility.md).

## Roadmap

Public progress: [docs/ROADMAP.md](./docs/ROADMAP.md). The single backlog is [docs/backlog.md](./docs/backlog.md).

## Development

Rules and commands: [AGENTS.md](./AGENTS.md). Contribution flow: [CONTRIBUTING.md](./CONTRIBUTING.md). Document map: [docs/README.md](./docs/README.md) (the docs under `docs/` are in Chinese). One gate for everything: `npm run check`.

## References

- [dsh-ssh](https://github.com/UynajGI/dsh-ssh): remote execution engine — `ctx.subprocess` / `ctx.fs` providers, jump chains, PTY, directory-picker seam, `session.route` placeholder.
- [dsh-remote](https://github.com/flymysql/dsh-remote): workspace helper — machines registry, TOFU, OS keychain, web UI and settings page.

## License

MIT
