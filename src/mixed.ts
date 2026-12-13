/**
 * Mixed execution-world providers for the `subprocess` and `fs` capability
 * seams: ONE service implementation for each seam routes every call by its
 * working directory / target key.
 *
 * - remote world — `ssh://<id>/<path>`, the `dsw-routes/<id>/…` placeholder
 *   tree, and the legacy `dsh-ssh-routes/<id>/…` tree (a session created from
 *   the remote workspace flow carries one of these as its header cwd) — runs
 *   over the registry-owned SSH transport ({@link SshSubprocessEngine} /
 *   {@link SshFileSystemEngine}).
 * - local world — everything else, including an absent cwd — delegates to the
 *   LOCAL provider implementation re-imported from the seam packages
 *   (`LocalSubprocessRuntime`, `SandboxedFileSystem`).
 *
 * This is the R4-I2 engine-routing fix: the model-facing tools
 * (`tool-bash`/`tool-pwsh`/`tool-fs`) stay bound to `ctx.subprocess`/
 * `ctx.fs`/`ctx.shell` exactly as shipped, and the routing happens inside the
 * services, so a remote workspace session executes its commands and file
 * operations on the server while a local session keeps today's local
 * behavior (including the sandbox fences).
 * @module dsh-workspace-enhancement/mixed
 */

import type {
  FsDirEntry,
  FsEditOutcome,
  FsEditRequest,
  FsInfo,
  FsPathInfo,
  FsTarget,
  FsVersion,
  FsWriteIntent,
  FsWriteOutcome,
} from '@deepseek-ai/dsh-fs'
import { FsError } from '@deepseek-ai/dsh-fs'
import type { FsDeleteResult, FsMoveOptions, FsMoveResult, FsWriteBytesOutcome, PatchHunk } from './fs-patch.ts'
import type {
  SubprocessHandle,
  SubprocessSpawnSpec,
  SubprocessTerminalHandle,
  SubprocessTerminalSpawnSpec,
} from '@deepseek-ai/dsh-subprocess'
import { posix } from 'node:path'
import { userInfo } from 'node:os'
import { parseSshTargetKey, remoteRouteFromCwd, sshTargetKey } from './transport.ts'
import { parseSshRoute } from './registry.ts'
import type { SshSubprocessEngine } from './subprocess.ts'
import type { SideWorkspaceItem } from './session-workspaces.ts'
import { browserTerminalCwd } from './browser-terminal.ts'
import { carryConfinedSpawnMark } from './remote-confine-policy.ts'

/**
 * R5 → REQ-I7: the side-workspace face the mixed filesystem provider routes
 * against — the store's `match(path)` (longest owning root).
 */
export interface SideWorkspaceFace {
  match(path: string): SideWorkspaceItem | undefined
}

/** Resolve the owning side workspace of one operation path (no store → none). */
function sideWorkspaceOf(
  sides: (() => SideWorkspaceFace | undefined) | undefined,
  path: string,
): SideWorkspaceItem | undefined {
  if (sides === undefined || typeof path !== 'string' || path === '') return undefined
  return sides()?.match(path)
}

/** The two execution worlds a mixed provider can route one call to. */
export type ExecutionWorld = 'remote' | 'local'

/** The minimal subprocess surface both branches implement. */
export interface SubprocessBranch {
  resolveExecutable(command: string, env?: Readonly<Record<string, string>>, signal?: AbortSignal): Promise<string>
  spawn(spec: SubprocessSpawnSpec): SubprocessHandle
  spawnTerminal(spec: SubprocessTerminalSpawnSpec): Promise<SubprocessTerminalHandle>
  /**
   * Shell-selection facts of this branch's execution environment — the seam
   * member the 0.1.7 line added on `SubprocessRuntime`. Optional **on delegates
   * only** (the pre-0.1.7 local runtime has none); the FACADE always implements
   * it, computing the same host facts itself when the delegate predates it.
   */
  terminalEnvironment?(signal?: AbortSignal): Promise<{ platform: 'posix' | 'windows'; defaultShell?: string }>
}

/**
 * Pure routing decision (exported for tests): a cwd resolves onto the remote
 * world exactly when it names a remote route — `ssh://`, the current
 * `dsw-routes` placeholder tree, or the legacy `dsh-ssh-routes` tree — OR,
 * on a Windows host, when it is a POSIX-absolute path a local Windows
 * working directory cannot represent (its only sources are remote routes and
 * remote workspace values, which the tool layer passes through verbatim).
 * Everything else — drive/UNC paths, relative paths, and most importantly an
 * ABSENT cwd — stays local (any other default would silently send ordinary
 * local sessions over SSH, the exact defect R4-I2 fixes).
 * @param cwd - the caller-supplied working directory.
 * @param platform - host platform override (tests); defaults to the process.
 */
export function worldOfCwd(cwd: string | undefined, platform: NodeJS.Platform = process.platform): ExecutionWorld {
  if (cwd === undefined) return 'local'
  if (remoteRouteFromCwd(cwd) !== null) return 'remote'
  // `ssh://.git/…` is a git-dir spelling, not a machine id (see parseSshRoute).
  if (cwd.startsWith('ssh://') && cwd.slice('ssh://'.length).startsWith('.')) return 'remote'
  if (platform === 'win32' && cwd.startsWith('/') && !cwd.startsWith('//')) return 'remote'
  return 'local'
}

/**
 * Rewrite one argv vector for the REMOTE world.
 *
 * A Windows-style absolute argv[0] (`C:\…\rg.exe`, `\\server\share\…`) cannot
 * exist on a POSIX host — the remote interpretation is its bare command name
 * (with the `.exe` suffix dropped), resolved by the remote PATH. Bare names
 * and POSIX absolute paths pass through unchanged.
 *
 * Later arguments that are a placeholder or `ssh://<id>/…` become the remote
 * POSIX path (BUG-28). Official grep/glob put the model's `path` behind `--`;
 * leaving the Windows placeholder there makes remote ripgrep search a path
 * that does not exist, and the model then retries with bash.
 */
export function remoteArgvOf(argv: readonly (string | undefined)[]): (string | undefined)[] {
  const program = argv[0]
  if (program === undefined || program.length === 0) return [...argv]
  let rewritten = program
  if (/^[A-Za-z]:[\\/]/.test(program) || program.includes('\\')) {
    const firstSlash = Math.max(program.lastIndexOf('/'), program.lastIndexOf('\\'))
    rewritten = firstSlash >= 0 ? program.slice(firstSlash + 1) : program
  }
  if (rewritten.toLowerCase().endsWith('.exe')) rewritten = rewritten.slice(0, -4)
  const rest = argv.slice(1).map(remotePathArgument)
  if (rewritten === program && rest.every((value, index) => value === argv[index + 1])) return [...argv]
  return [rewritten, ...rest]
}

/** One argv element: a route spelling becomes its remote POSIX path. */
function remotePathArgument(value: string | undefined): string | undefined {
  if (value === undefined || value.length === 0) return value
  const route = remoteRouteFromCwd(value)
  return route === null ? value : route.path
}

/**
 * The routing decision for one filesystem target: a target key of the form
 * `ssh://<id>/<path>` is remote; any other key (a local realpath) is local.
 */
export function worldOfTargetKey(targetKey: string): ExecutionWorld {
  return parseSshTargetKey(targetKey).connectionId !== undefined ? 'remote' : 'local'
}

/**
 * Mixed subprocess provider: `spawn`/`spawnTerminal` route on the spec's cwd.
 * World-less lookup stays LOCAL outside a scoped browser-terminal request.
 * That request pins lookup to the same session route as its later PTY. The bash/pwsh
 * executors never call it (they spawn `bash`/`pwsh` directly).
 *
 * REQ-I7 (ADR-0019): the per-side-workspace exec gate was RETIRED with the
 * permission model — the facade consults no side-workspace state; routing is
 * purely world-of-cwd.
 */
export class MixedSubprocessRuntime implements SubprocessBranch {
  constructor(
    private readonly local: SubprocessBranch,
    private readonly remote: SshSubprocessEngine,
  ) {}

  /** @inheritdoc — local world (see class doc: resolveExecutable is world-less). */
  resolveExecutable(command: string, env?: Readonly<Record<string, string>>, signal?: AbortSignal): Promise<string> {
    const cwd = browserTerminalCwd()
    if (cwd !== undefined) return this.remote.resolveExecutable(command, env, signal, cwd)
    return this.local.resolveExecutable(command, env, signal)
  }

  /** @inheritdoc */
  spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    if (worldOfCwd(spec.cwd) === 'remote') {
      // remoteArgvOf and filter each allocate. The confine mark is the argv
      // object's identity (ADR-0031), so the copy must take the mark with it.
      // Otherwise a workspace-write bash runs `dsh-core serve --sandbox off`
      // (BUG-25). An unmarked argv (danger grant, or a caller that skipped
      // confine) stays unmarked.
      const argv = remoteArgvOf(spec.argv as (string | undefined)[]).filter((value): value is string => value !== undefined)
      carryConfinedSpawnMark(spec.argv, argv)
      return this.remote.spawn({ ...spec, argv })
    }
    return this.local.spawn(spec)
  }

  /**
   * The 0.1.7 seam member, world-less like `resolveExecutable` (no cwd key to
   * route on): the facade answers the HARNESS-HOST facts through the local
   * delegate. Remote shell facts stay the SSH-side runtime's own answer
   * (`SshSubprocessRuntime` probes the connection — ADR-0026 §4.3); a delegate
   * predating the method gets the same facts computed here, using upstream's
   * exact formula (`dsh-subprocess-local@0.1.7` `terminalEnvironment`). BUG-17:
   * browser terminal requests carry an explicit async-local session route.
   */
  terminalEnvironment(signal?: AbortSignal): Promise<{ platform: 'posix' | 'windows'; defaultShell?: string }> {
    const cwd = browserTerminalCwd()
    if (cwd !== undefined) return this.remote.terminalEnvironment(signal, cwd)
    const viaDelegate = this.local.terminalEnvironment
    if (viaDelegate !== undefined) return viaDelegate.call(this.local, signal)
    const platform = process.platform === 'win32' ? 'windows' : 'posix'
    const defaultShell = platform === 'windows'
      ? process.env.ComSpec || undefined
      : process.env.SHELL || userInfo().shell || undefined
    return Promise.resolve({ platform, ...(defaultShell === undefined ? {} : { defaultShell }) })
  }

  /** @inheritdoc */
  async spawnTerminal(spec: SubprocessTerminalSpawnSpec): Promise<SubprocessTerminalHandle> {
    return worldOfCwd(spec.cwd) === 'remote' ? this.remote.spawnTerminal(spec) : this.local.spawnTerminal(spec)
  }
}

/** The minimal filesystem surface both branches implement (the seam's methods). */
export type FileSystemBranch = {
  /** The backend's default confinement mode, when it confines at all. */
  readonly sandboxMode?: unknown
  resolve(path: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<FsTarget>
  processPath(target: FsTarget): string
  /**
   * Map an absolute HARNESS-HOST path into this branch's execution world, or
   * `undefined` when that world cannot read the host file (the seam method the
   * base `FileSystem` declares with an empty body). BUG-2: it was missing from
   * this contract, so `tsc` could not catch a branch that never implemented it.
   */
  processPathFromHostPath(hostPath: string): string | undefined
  fileUrl(target: FsTarget): string
  contains(parent: FsTarget, child: FsTarget): boolean
  stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined>
  lstat(path: string, opts?: { cwd?: string }, signal?: AbortSignal): Promise<FsPathInfo | undefined>
  readText(target: FsTarget, signal?: AbortSignal): Promise<string>
  streamText(target: FsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>>
  readBytes(target: FsTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array>
  /**
   * One byte window `[offset, offset + length)` — the seam method the 0.1.5
   * line added (UPSTREAM-1). Optional **on delegates only**, and deliberately
   * so: the pre-0.1.5 host's own filesystem service has no such method, and a
   * required member here would make `plugin.ts` stop compiling against the
   * family we still ship for. The FACADE always implements it (the reflection
   * contract in `test/mixed-fs-contract.test.ts` is what locks that down) and
   * answers with a clear `FsError` for a local target when its delegate
   * predates the method — never a `TypeError`, and never a silent whole-file
   * buffer.
   */
  readByteRange?(target: FsTarget, range: { offset: number; length: number }, signal?: AbortSignal): Promise<Uint8Array>
  /**
   * Notify-on-change subscription, the seam method the 0.1.7 line added on
   * the concrete local backend (`LocalFileSystem.watch` — chokidar on the host
   * filesystem). Optional **on delegates only**, exactly like `readByteRange`:
   * the pre-0.1.7 family's backend has no such method, and the FACADE always
   * implements it (answering a clear `FsError` when its delegate predates it)
   * so a newer host never hits a `TypeError` through `ctx.get('fs')`.
   */
  watch?(target: FsTarget, changed: (error?: Error) => void, signal: AbortSignal): Promise<() => Promise<void>>
  listDir(target: FsTarget, signal?: AbortSignal): Promise<FsDirEntry[]>
  writeText(
    target: FsTarget,
    content: string,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
    sandboxPolicy?: unknown,
  ): Promise<FsWriteOutcome>
  editText(
    target: FsTarget,
    edit: FsEditRequest,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: unknown,
  ): Promise<FsEditOutcome>
  /**
   * Apply parsed hunks. Optional **on delegates only**: the 0.2.2 `FileSystem`
   * made it abstract, and a pre-0.2.2 local backend does not have it. The
   * facade always implements it (see `test/mixed-fs-contract.test.ts`).
   */
  patchText?(
    target: FsTarget,
    hunks: readonly PatchHunk[],
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: unknown,
  ): Promise<FsEditOutcome>
  /**
   * Remove one regular file. Optional on delegates for the same reason as
   * {@link patchText}. A directory must not be removed recursively.
   */
  deleteFile?(
    target: FsTarget,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: unknown,
  ): Promise<FsDeleteResult>
  /**
   * Publish source text at the destination, then remove the source. Optional
   * on delegates. Source and destination must belong to the same world.
   */
  moveFile?(
    source: FsTarget,
    destination: FsTarget,
    options: FsMoveOptions,
    signal?: AbortSignal,
    sandboxPolicy?: unknown,
  ): Promise<FsMoveResult>
  /**
   * Exact-byte write. Optional **on delegates only**: `FileSystem.writeBytes`
   * arrived as a concrete method on the 0.3.0 line (the base default rejects).
   * A pre-0.3.0 local backend does not have it. The facade always implements
   * it and answers `FS_IO_ERROR` when the delegate predates the method.
   */
  writeBytes?(
    target: FsTarget,
    data: Uint8Array,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
    sandboxPolicy?: unknown,
  ): Promise<FsWriteBytesOutcome>
}

/**
 * Mixed filesystem provider: `resolve`/`lstat` route on the supplied cwd,
 * every target operation routes on the target key (`ssh://` = remote).
 * The sandbox mode fact is inherited from the LOCAL delegate (the sandboxed
 * backend reports the deployment default so the tool layer still advertises
 * escalation honestly); the per-call sandbox policy is forwarded to BOTH
 * worlds so a remote write can open the matching core `--sandbox` (ADR-0025).
 *
 * REQ-I11: routing is REGISTRY-level, not side-root-level. An `ssh://<id>/<path>`
 * spelling (or its local placeholder) names the remote world on its own, so the
 * official read/write/edit/glob/grep tools reach any registered machine from a
 * LOCAL session cwd too — declaring a side workspace is no longer a
 * precondition for routing. The session's connected-machine set is a gate at
 * the TOOL layer only (ADR-0021): this face is a visibility gate, never a
 * fence — anything that can spell the path reaches the machine.
 */
export class MixedFileSystem implements FileSystemBranch {
  constructor(
    private readonly local: FileSystemBranch,
    private readonly remote: FileSystemBranch,
    private readonly sides?: () => SideWorkspaceFace | undefined,
  ) {}

  /** The deployment's confinement fact, as reported by the local backend. */
  get sandboxMode(): unknown {
    return this.local.sandboxMode
  }

  /** @inheritdoc */
  async resolve(path: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<FsTarget> {
    // REQ-I11: a remote spelling routes remote FIRST, before any side-root or
    // cwd consideration — the machine id in the path is the whole decision.
    const route = remoteRouteFromCwd(path)
    if (route !== null) {
      // BUG-20 (R58 step 11): a machine-bearing path binds to ITS OWN machine —
      // exactly what `lstat` below has always done. The old `opts?.cwd ??`
      // preference let a remote session cwd override the path's machine id:
      // `workingDirectory.set` (which always passes the current session cwd)
      // switching a→b resolved, stat'ed, and committed `ssh://a/<path>`
      // silently whenever the landing path also existed on a. The path
      // spelling is the whole MACHINE decision; the caller cwd only selects
      // the world for machine-less paths.
      const cwd = sshTargetKey(route.connectionId, route.path)
      return this.remote.resolve(route.path, { cwd, ...(opts?.signal !== undefined ? { signal: opts.signal } : {}) })
    }
    // R5 T2: a side-workspace PATH wins over the cwd world — an absolute path
    // under a remote side root must resolve over its machine even when the
    // session cwd is local, and vice versa (the cwd only fixes relative paths).
    const side = sideWorkspaceOf(this.sides, path)
    if (side !== undefined) {
      if (side.kind === 'remote') {
        const sideRoute = parseSshRoute(path)
        if (sideRoute !== null) {
          return this.remote.resolve(sideRoute.path, { cwd: side.rootKey, ...(opts?.signal !== undefined ? { signal: opts.signal } : {}) })
        }
      } else {
        return this.local.resolve(path, opts)
      }
    }
    return worldOfCwd(opts?.cwd) === 'remote' ? this.remote.resolve(path, opts) : this.local.resolve(path, opts)
  }

  /** @inheritdoc */
  processPath(target: FsTarget): string {
    return worldOfTargetKey(String(target.targetKey)) === 'remote'
      ? this.remote.processPath(target)
      : this.local.processPath(target)
  }

  /**
   * @inheritdoc
   *
   * BUG-2: unlike `processPath`/`fileUrl` there is NO target key to route on —
   * the argument is an absolute HARNESS-HOST path, and only the local world
   * shares the host filesystem. The remote world runs on another machine, so
   * `SshFileSystemEngine` can never read that host file and is deliberately NOT
   * consulted (returning a remote path here would fabricate a mapping that does
   * not exist); the local delegate owns the answer, including the "no mapping"
   * case (`LocalFileSystem`: `isAbsolute(hostPath) ? resolve(hostPath) :
   * undefined`, inherited by `SandboxedFileSystem`).
   */
  processPathFromHostPath(hostPath: string): string | undefined {
    return this.local.processPathFromHostPath(hostPath)
  }

  /** @inheritdoc */
  fileUrl(target: FsTarget): string {
    return worldOfTargetKey(String(target.targetKey)) === 'remote'
      ? this.remote.fileUrl(target)
      : this.local.fileUrl(target)
  }

  /** @inheritdoc — targets from different worlds never contain one another. */
  contains(parent: FsTarget, child: FsTarget): boolean {
    if (worldOfTargetKey(String(parent.targetKey)) !== worldOfTargetKey(String(child.targetKey))) return false
    return worldOfTargetKey(String(parent.targetKey)) === 'remote'
      ? this.remote.contains(parent, child)
      : this.local.contains(parent, child)
  }

  /** @inheritdoc */
  stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined> {
    return worldOfTargetKey(String(target.targetKey)) === 'remote'
      ? this.remote.stat(target, signal)
      : this.local.stat(target, signal)
  }

  /** @inheritdoc */
  lstat(path: string, opts?: { cwd?: string }, signal?: AbortSignal): Promise<FsPathInfo | undefined> {
    // REQ-I11: registry-level routing (see `resolve`).
    const route = remoteRouteFromCwd(path)
    if (route !== null) {
      return this.remote.lstat(route.path, { cwd: sshTargetKey(route.connectionId, route.path) }, signal)
    }
    const side = sideWorkspaceOf(this.sides, path)
    if (side !== undefined) {
      if (side.kind === 'remote') {
        const sideRoute = parseSshRoute(path)
        if (sideRoute !== null) return this.remote.lstat(sideRoute.path, { cwd: side.rootKey }, signal)
      } else {
        return this.local.lstat(path, opts, signal)
      }
    }
    return worldOfCwd(opts?.cwd) === 'remote' ? this.remote.lstat(path, opts, signal) : this.local.lstat(path, opts, signal)
  }

  /** @inheritdoc */
  readText(target: FsTarget, signal?: AbortSignal): Promise<string> {
    return worldOfTargetKey(String(target.targetKey)) === 'remote'
      ? this.remote.readText(target, signal)
      : this.local.readText(target, signal)
  }

  /** @inheritdoc */
  streamText(target: FsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>> {
    return worldOfTargetKey(String(target.targetKey)) === 'remote'
      ? this.remote.streamText(target, signal)
      : this.local.streamText(target, signal)
  }

  /** @inheritdoc */
  readBytes(target: FsTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array> {
    return worldOfTargetKey(String(target.targetKey)) === 'remote'
      ? this.remote.readBytes(target, signal, maxBytes)
      : this.local.readBytes(target, signal, maxBytes)
  }

  /**
   * UPSTREAM-1: the 0.1.5 line calls `ctx.get('fs')?.readByteRange(...)`, so the
   * facade is what the host actually reaches — exactly the BUG-2 shape. Remote
   * targets forward to the SSH engine; a local target forwards to the local
   * delegate, which only has the method from the 0.1.5 line on. On an older
   * host nothing calls this (no caller exists before that line), so the guard
   * below is a defensive, honest failure instead of a `TypeError` — and instead
   * of a fallback that would buffer the whole file, which the seam forbids.
   */
  async readByteRange(
    target: FsTarget,
    range: { offset: number; length: number },
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    if (worldOfTargetKey(String(target.targetKey)) === 'remote') {
      const reader = this.remote.readByteRange
      if (reader === undefined) {
        throw new FsError(
          `cannot read "${target.displayPath}": the remote filesystem backend does not support windowed reads`,
          'FS_IO_ERROR',
        )
      }
      return reader.call(this.remote, target, range, signal)
    }
    const reader = this.local.readByteRange
    if (reader === undefined) {
      throw new FsError(
        `cannot read "${target.displayPath}": the local filesystem backend does not support windowed reads (dsh-fs before the 0.1.5 line)`,
        'FS_IO_ERROR',
      )
    }
    return reader.call(this.local, target, range, signal)
  }

  /** @inheritdoc */
  listDir(target: FsTarget, signal?: AbortSignal): Promise<FsDirEntry[]> {
    return worldOfTargetKey(String(target.targetKey)) === 'remote'
      ? this.remote.listDir(target, signal)
      : this.local.listDir(target, signal)
  }

  /**
   * UPSTREAM-5: the 0.1.7 line added `watch` on the concrete local backend and
   * the host reaches it through `ctx.get('fs')` — the same BUG-2/UPSTREAM-1
   * shape. The remote world cannot honor it (SFTP has no host-side chokidar),
   * so a remote target fails honestly instead of fabricating a silent
   * never-fires watcher; a local target forwards to the delegate, which only
   * has the method from the 0.1.7 line on.
   */
  async watch(
    target: FsTarget,
    changed: (error?: Error) => void,
    signal: AbortSignal,
  ): Promise<() => Promise<void>> {
    if (worldOfTargetKey(String(target.targetKey)) === 'remote') {
      throw new FsError(
        `cannot watch "${target.displayPath}": the remote filesystem backend does not support watching`,
        'FS_IO_ERROR',
      )
    }
    const watcher = this.local.watch
    if (watcher === undefined) {
      throw new FsError(
        `cannot watch "${target.displayPath}": the local filesystem backend does not support watching (dsh-fs before the 0.1.7 line)`,
        'FS_IO_ERROR',
      )
    }
    return watcher.call(this.local, target, changed, signal)
  }

  /** @inheritdoc — the per-call policy reaches both backends (ADR-0025). */
  async writeText(
    target: FsTarget,
    content: string,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
    sandboxPolicy?: unknown,
  ): Promise<FsWriteOutcome> {
    // REQ-I7 (ADR-0019): no write gate — a side root is a declaration, and a
    // write under it routes purely by target key.
    return worldOfTargetKey(String(target.targetKey)) === 'remote'
      ? this.remote.writeText(target, content, expected, signal, sandboxPolicy)
      : this.local.writeText(target, content, expected, signal, sandboxPolicy)
  }

  /**
   * 0.3.0 host calls `ctx.get('fs').writeBytes`. Remote targets follow the
   * SSH/core writer (same fence as `writeText`); a local delegate that
   * predates the method fails with `FS_IO_ERROR` instead of a `TypeError`.
   */
  async writeBytes(
    target: FsTarget,
    data: Uint8Array,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
    sandboxPolicy?: unknown,
  ): Promise<FsWriteBytesOutcome> {
    const remote = worldOfTargetKey(String(target.targetKey)) === 'remote'
    const branch = remote ? this.remote : this.local
    const write = branch.writeBytes
    if (write === undefined) {
      throw new FsError(
        `cannot write "${target.displayPath}": the ${remote ? 'remote' : 'local'} filesystem backend does not support byte writes (dsh-fs before the 0.3.0 line)`,
        'FS_IO_ERROR',
      )
    }
    return write.call(branch, target, data, expected, signal, sandboxPolicy)
  }

  /** @inheritdoc — the per-call policy reaches both backends (ADR-0025). */
  async editText(
    target: FsTarget,
    edit: FsEditRequest,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: unknown,
  ): Promise<FsEditOutcome> {
    return worldOfTargetKey(String(target.targetKey)) === 'remote'
      ? this.remote.editText(target, edit, expected, signal, sandboxPolicy)
      : this.local.editText(target, edit, expected, signal, sandboxPolicy)
  }

  /**
   * UPSTREAM-14: the 0.2.2 host calls `ctx.get('fs').patchText`. Remote targets
   * follow the SSH/core writer; a local delegate that predates the method fails
   * with `FS_IO_ERROR` instead of a `TypeError`.
   */
  async patchText(
    target: FsTarget,
    hunks: readonly PatchHunk[],
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: unknown,
  ): Promise<FsEditOutcome> {
    const remote = worldOfTargetKey(String(target.targetKey)) === 'remote'
    const branch = remote ? this.remote : this.local
    const patch = branch.patchText
    if (patch === undefined) {
      throw new FsError(
        `cannot patch "${target.displayPath}": the ${remote ? 'remote' : 'local'} filesystem backend does not support patches (dsh-fs before the 0.2.2 line)`,
        'FS_IO_ERROR',
      )
    }
    return patch.call(branch, target, hunks, expected, signal, sandboxPolicy)
  }

  /** @inheritdoc — same routing and old-delegate guard as {@link patchText}. */
  async deleteFile(
    target: FsTarget,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: unknown,
  ): Promise<FsDeleteResult> {
    const remote = worldOfTargetKey(String(target.targetKey)) === 'remote'
    const branch = remote ? this.remote : this.local
    const remove = branch.deleteFile
    if (remove === undefined) {
      throw new FsError(
        `cannot delete "${target.displayPath}": the ${remote ? 'remote' : 'local'} filesystem backend does not support deletion (dsh-fs before the 0.2.2 line)`,
        'FS_IO_ERROR',
      )
    }
    return remove.call(branch, target, expected, signal, sandboxPolicy)
  }

  /**
   * @inheritdoc — both targets must sit in one world. A cross-world move would
   * publish through one backend and delete through another, which neither
   * sandbox fence can see as a single mutation.
   */
  async moveFile(
    source: FsTarget,
    destination: FsTarget,
    options: FsMoveOptions,
    signal?: AbortSignal,
    sandboxPolicy?: unknown,
  ): Promise<FsMoveResult> {
    const sourceRemote = worldOfTargetKey(String(source.targetKey)) === 'remote'
    const destRemote = worldOfTargetKey(String(destination.targetKey)) === 'remote'
    if (sourceRemote !== destRemote) {
      throw new FsError(
        `cannot move "${source.displayPath}" to "${destination.displayPath}": source and destination are in different filesystem worlds`,
        'FS_IO_ERROR',
      )
    }
    const branch = sourceRemote ? this.remote : this.local
    const move = branch.moveFile
    if (move === undefined) {
      throw new FsError(
        `cannot move "${source.displayPath}": the ${sourceRemote ? 'remote' : 'local'} filesystem backend does not support moves (dsh-fs before the 0.2.2 line)`,
        'FS_IO_ERROR',
      )
    }
    return move.call(branch, source, destination, options, signal, sandboxPolicy)
  }
}
