/**
 * R5 → REQ-I7: per-session attached side-workspace state — plugin-owned records
 * of extra roots (local directories or remote machine directories) a session
 * may operate on. A side root is a THIN DECLARATION (id/kind/rootKey/label):
 * the per-root permission pair (fs r|rw, exec on|off) was retired with
 * REQ-I7 (ADR-0019) — after the remote MAIN workspace matured, any absolute
 * path on the same machine was already reachable from the session, so the
 * gates only ever restricted, and they were advisory with known bypasses.
 *
 * The core session model is 1 session → 1 immutable header cwd, so the
 * attachments and the routing index all live HERE: one state file
 * (`<dsh home>/dsw-session-workspaces.json`) with these maps —
 *
 * - `roots`: rootKey → record (rootKey = canonical key: a `resolve()`d local
 *   absolute path, or `ssh://<machineId>/<posix path>`); ONE record per root;
 * - `sessions`: sessionId → ordered rootKey list (the attachment account;
 *   display and prompt order, no core involvement);
 * - `workspaces`: workspaceKey → ordered rootKey list of that workspace's
 *   DEFAULT side directories (REQ-I32). A new session whose cwd names the
 *   workspace inherits the list when it has no explicit attachments yet;
 * - `pendingOperations`: staged defaults keyed by create-operation id. Inherit
 *   never commits these. The picker commits one operation only after that
 *   create produces a session, and abort drops only that operation;
 * - `seeded`: session ids that already went through inheritance (or an
 *   explicit attach), so clearing every side root does not re-seed;
 * - `inheritedSessions`: sessionId → workspaceKey for sessions whose side
 *   roots came only from auto-inherit. A later default commit refreshes
 *   only those that are still confirmed blank (no conversation events in
 *   the live or durable session log).
 *
 * Legacy state files that still carry `fs` / `exec` fields on root records
 * load cleanly: the two fields are ignored on read and dropped on the next
 * persist (no error, no migration step).
 *
 * Consumers: the mixed filesystem provider (path→root ROUTING for
 * resolve/lstat), the per-session prompt section (the attached list), and the
 * `/dsw` web endpoints (CRUD).
 * @module dsh-workspace-enhancement/session-workspaces
 */

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, parse, posix, resolve } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { dshHome } from './hostkey.ts'
import { parseSshRoute } from './registry.ts'
import { remoteRouteFromCwd } from './transport.ts'
import { hostLocaleOf } from './locale/host.ts'
import { sessionMessagePresenceOf, type SessionMessagePresence } from './session-message-presence.ts'

/** The two attachment kinds a side workspace can be. */
export type SideWorkspaceKind = 'local' | 'remote'

/** One side workspace record (canonical rootKey + display label). */
export interface SideWorkspaceItem {
  /** Stable anchor (uuid-ish string; not the path — a path may be re-rooted). */
  id: string
  kind: SideWorkspaceKind
  /**
   * Canonical root key: a `resolve()`d absolute local path (kind `local`) or
   * `ssh://<machineId>/<absolute posix path>` (kind `remote`).
   */
  rootKey: string
  /** Display label (defaults to the basename at attach time). */
  label: string
}

/** Attach/update payload (paths in any spelling; canonicalized here). */
export interface SideWorkspaceInput {
  id?: string
  kind: SideWorkspaceKind
  path: string
  label?: string
}

/** The persisted file shape. */
export interface SideWorkspacesFile {
  roots: Record<string, SideWorkspaceItem>
  sessions: Record<string, string[]>
  /** REQ-I32: workspaceKey → default side-root keys. */
  workspaces?: Record<string, string[]>
  /** REQ-I32: staged defaults keyed by create-operation id. */
  pendingOperations?: Record<string, PendingWorkspaceDefaults>
  /** REQ-I32: session ids that already inherited (or explicitly attached). */
  seeded?: string[]
  /** REQ-I32: sessions whose sides came only from auto-inherit, keyed by workspace. */
  inheritedSessions?: Record<string, string>
}

/** How long an abandoned staged operation is kept before leak cleanup (REQ-I32). */
export const WORKSPACE_DEFAULTS_PENDING_TTL_MS = 120_000

/** One staged create operation. Inherit never commits this record. */
export interface PendingWorkspaceDefaults {
  workspaceKey: string
  keys: string[]
  stagedAt: number
}

/** Default state file path: `<dsh home>/dsw-session-workspaces.json`. */
export function defaultSideWorkspacesFile(dshBase?: string): string {
  return join(dshBase ?? dshHome(), 'dsw-session-workspaces.json')
}

/** The root key of a remote `ssh://<id>/<abs>` route, normalized. */
function normalizeRemoteKey(path: string): string | null {
  const route = parseSshRoute(path)
  if (route === null) return null
  const normalized = posix.normalize(route.path)
  const pathPart = normalized.length > 1 ? normalized.replace(/\/+$/u, '') : normalized
  return `ssh://${route.id}${pathPart.startsWith('/') ? pathPart : `/${pathPart}`}`
}

/**
 * Canonicalize a LOCAL path the way the fs backends report target keys.
 *
 * A lexical `resolve()` is not enough: `dsh-fs-local` hands the facade
 * realpath-shaped target keys, so a root key stored lexically stops matching as
 * soon as the two spellings differ — a junction, a `subst` drive, or a win32 8.3
 * short name (`RUNNER~1` vs `runneradmin`, which is what a CI runner's `%TEMP%`
 * looks like) is enough to make the root match (and with it the routing) miss
 * silently.
 *
 * Resolve the nearest EXISTING ancestor through `realpath` (the target file
 * usually does not exist yet) and re-append the remaining segments lexically.
 */
function canonicalLocalPath(value: string): string {
  const absolute = resolve(value)
  const rest: string[] = []
  let head = absolute
  for (;;) {
    try {
      const real = realpathSync.native(head)
      return rest.length === 0 ? real : join(real, ...rest.slice().reverse())
    } catch {
      const parent = dirname(head)
      if (parent === head) return absolute // no existing ancestor (unreachable drive)
      rest.push(basename(head))
      head = parent
    }
  }
}

/**
 * Canonicalize one side-workspace path into a root key, or null when the path
 * cannot name a side root: a `remote` kind requires the `ssh://<id>/<abs>`
 * spelling (any POSIX directory spelled through a machine connection), a
 * `local` kind requires an absolute local path. The remote path is
 * posix-normalized; the local path is realpath-canonicalized (see
 * {@link canonicalLocalPath}) so every spelling of the same directory lands on
 * one key.
 */
export function normalizeSideRootKey(kind: SideWorkspaceKind, path: string): string | null {
  if (typeof path !== 'string' || path.trim() === '') return null
  const value = path.trim()
  if (kind === 'remote') return normalizeRemoteKey(value)
  if (!isAbsolute(value)) return null
  return canonicalLocalPath(value)
}

/**
 * Canonicalize ANY remote side-workspace spelling into the
 * `ssh://<id>/<posix>` root key, or null when the path cannot name a remote
 * root. Three spellings select the same registry route (transport rule): the
 * `ssh://<id>/<abs>` form and the local placeholder trees
 * (`dsw-routes/<id>/…`, pre-rename `dsh-ssh-routes/<id>/…`) — so an attach
 * fed a placeholder path must land on exactly the record {@link sideWorkspaceOf}
 * matches for that same path.
 */
export function remoteSideRootKey(path: string): string | null {
  const route = remoteRouteFromCwd(path)
  if (route === null) return null
  return normalizeRemoteKey(`ssh://${route.connectionId}${route.path}`)
}

/** Parse a stored root key back into its kind + canonical path parts. */
export function sideRootKeyOf(rootKey: string): { kind: SideWorkspaceKind; path: string } | null {
  if (rootKey.startsWith('ssh://')) {
    const route = parseSshRoute(rootKey)
    if (route === null) return null
    return { kind: 'remote', path: route.path }
  }
  if (!isAbsolute(rootKey)) return null
  return { kind: 'local', path: resolve(rootKey) }
}

/** Canonicalize one persisted rootKey spelling exactly like an attach would. */
function canonicalStoredKey(entry: string): string | null {
  if (entry.startsWith('ssh://')) return normalizeRemoteKey(entry)
  if (!isAbsolute(entry)) return null
  return canonicalLocalPath(entry)
}

/**
 * REQ-I32: canonicalize a workspace primary path into the key that default
 * side directories are stored under. Remote spellings (`ssh://<id>/<path>`
 * and both placeholder trees) collapse onto the same `ssh://` root key a
 * side-root attach would store; a local workspace uses the realpath-canonical
 * absolute path. Returns null when the value cannot name a workspace.
 */
export function normalizeWorkspaceKey(path: string): string | null {
  if (typeof path !== 'string' || path.trim() === '') return null
  const value = path.trim()
  const remote = remoteRouteFromCwd(value)
  if (remote !== null) return normalizeRemoteKey(`ssh://${remote.connectionId}${remote.path}`)
  if (value.startsWith('ssh://')) return normalizeRemoteKey(value)
  if (!isAbsolute(value)) return null
  return canonicalLocalPath(value)
}

/** Canonicalize one extra-folder spelling into a side-root key, or null. */
export function normalizeDefaultSidePath(kind: SideWorkspaceKind, path: string): string | null {
  if (kind === 'remote') return remoteSideRootKey(path) ?? normalizeSideRootKey('remote', path)
  return normalizeSideRootKey('local', path)
}

/** The path separator a stored root key canonically uses. */
function separatorOf(rootKey: string): string {
  return rootKey.startsWith('ssh://') ? '/' : (rootKey.includes('\\') ? '\\' : '/')
}

/**
 * Whether `candidate` equals `root` or lives strictly BELOW it (separator
 * boundary). A root that ALREADY ends with its separator (`C:\`, `ssh://c1/`)
 * matches by plain prefix — appending another separator would double it and
 * miss every child. `insensitive` is the win32 local-family comparison.
 */
function isUnderRoot(root: string, candidate: string, insensitive: boolean): boolean {
  const r = insensitive ? root.toLowerCase() : root
  const c = insensitive ? candidate.toLowerCase() : candidate
  if (c === r) return true
  const sep = separatorOf(root)
  if (r.endsWith(sep)) return c.startsWith(r)
  return c.startsWith(r + sep)
}

/** The longest root whose predicate holds (insertion order breaks ties). */
function bestMatchingRoot(
  roots: ReadonlyMap<string, SideWorkspaceItem>,
  matches: (rootKey: string) => boolean,
): SideWorkspaceItem | undefined {
  let best: SideWorkspaceItem | undefined
  let bestLength = -1
  for (const item of roots.values()) {
    if (!matches(item.rootKey)) continue
    if (item.rootKey.length > bestLength) {
      best = item
      bestLength = item.rootKey.length
    }
  }
  return best
}

/**
 * Match one operation path against a root map: the LONGEST owning root, with
 * every real-world spelling canonicalized FIRST:
 *
 * - remote routes: `ssh://<id>/<path>` AND the local placeholder trees
 *   (`dsw-routes/<id>/…`, legacy `dsh-ssh-routes/<id>/…`) — a remote session's
 *   cwd is a placeholder, so path routing must see the same root;
 * - absolute local paths (win32: case-insensitive comparison, NTFS-realpath
 *   targetKeys vs lexical attach spellings);
 * - win32 bare POSIX-absolute paths: remote-by-spelling (the R4 worldOfCwd
 *   rule) — matched against remote roots by path part, machine-agnostic.
 *
 * Relative paths stay unmatched (they resolve against the session cwd world).
 */
export function sideWorkspaceOf(
  roots: ReadonlyMap<string, SideWorkspaceItem>,
  path: string,
): SideWorkspaceItem | undefined {
  if (typeof path !== 'string' || path.trim() === '') return undefined
  const value = path.trim()
  const remote = remoteRouteFromCwd(value) // ssh:// + both placeholder trees
  if (remote !== null) {
    const key = normalizeRemoteKey(`ssh://${remote.connectionId}${remote.path}`)
    if (key === null) return undefined
    return bestMatchingRoot(roots, root => root.startsWith('ssh://') && isUnderRoot(root, key, false))
  }
  // R4 rule (worldOfCwd): a POSIX-absolute value on win32 is a REMOTE spelling
  // (its only sources are remote routes / remote workspace values). This MUST
  // run BEFORE the local-absolute branch: `path.win32.isAbsolute('/a/b')` is
  // true (rooted), so a bare POSIX value would otherwise be `resolve()`d onto
  // the local drive and fall into the local family.
  if (process.platform === 'win32' && value.startsWith('/') && !value.startsWith('//')) {
    const normalized = posix.normalize(value)
    let best: SideWorkspaceItem | undefined
    let bestLength = -1
    for (const item of roots.values()) {
      const root = item.rootKey
      if (!root.startsWith('ssh://')) continue
      const parsed = sideRootKeyOf(root)
      if (parsed === null || parsed.kind !== 'remote') continue
      // Longest by PATH part: the machine id length must not decide the winner.
      if (!isUnderRoot(parsed.path, normalized, false)) continue
      if (parsed.path.length > bestLength) {
        best = item
        bestLength = parsed.path.length
      }
    }
    return best
  }
  if (isAbsolute(value)) {
    // Realpath-canonical key: the fs layer reports realpath-shaped target keys,
    // so a lexical `resolve()` here would miss every junction/short-name
    // spelling and route the operation to the wrong world.
    const key = canonicalLocalPath(value)
    const insensitive = process.platform === 'win32'
    return bestMatchingRoot(roots, root => !root.startsWith('ssh://') && isUnderRoot(root, key, insensitive))
  }
  return undefined
}

/**
 * REQ-I24 (ADR-0028 §5): the session's LOCAL side root that stands in for the
 * workspace root of one write or one command — the longest of `localRoots`
 * holding `path`. A path the main root already holds keeps the main root (a
 * nested side root shares it). `undefined` = keep the policy's own root.
 *
 * Never chosen: a side root that CONTAINS the main root, and a filesystem
 * root. The Windows ACL backend grants an inheritable, never-revoked write
 * ACE on the chosen root, so either would let one command write the main
 * root too, or leave a permanent grant on a whole drive.
 */
export function localSideRootFor(
  localRoots: readonly string[],
  mainRoot: string | undefined,
  path: string | undefined,
): string | undefined {
  if (localRoots.length === 0 || typeof path !== 'string' || !isAbsolute(path)) return undefined
  if (process.platform === 'win32' && path.startsWith('/') && !path.startsWith('//')) return undefined
  const insensitive = process.platform === 'win32'
  const key = canonicalLocalPath(path)
  const mainKey = typeof mainRoot === 'string' && isAbsolute(mainRoot) ? canonicalLocalPath(mainRoot) : undefined
  if (mainKey !== undefined && isUnderRoot(mainKey, key, insensitive)) return undefined
  let best: string | undefined
  for (const root of localRoots) {
    if (root.startsWith('ssh://') || !isUnderRoot(root, key, insensitive)) continue
    if (parse(root).root === root) continue
    if (mainKey !== undefined && isUnderRoot(root, mainKey, insensitive)) continue
    if (best === undefined || root.length > best.length) best = root
  }
  return best
}

/** Pure validation/normalization of one record (persisted-file safety net). */
export function normalizeSideWorkspaceRecord(raw: unknown): SideWorkspaceItem | null {
  if (typeof raw !== 'object' || raw === null) return null
  const record = raw as Record<string, unknown>
  if (typeof record.id !== 'string' || record.id === '') return null
  if (record.kind !== 'local' && record.kind !== 'remote') return null
  if (typeof record.rootKey !== 'string') return null
  // Re-canonicalize on load: a hand-edited or old spelling (`C:\a\..\b`,
  // `ssh://c1//a//b/`) must resolve onto the same key an attach would store,
  // otherwise the record can never match again.
  const rootKey = normalizeSideRootKey(record.kind, record.rootKey)
  if (rootKey === null) return null
  const parsed = sideRootKeyOf(rootKey)
  if (parsed === null || parsed.kind !== record.kind) return null
  const label = typeof record.label === 'string' && record.label.trim() !== '' ? record.label.trim() : basenameLabel(record.kind, parsed.path)
  // REQ-I7 (ADR-0019): legacy `fs` / `exec` permission fields are ignored
  // when present — no error, no migration; the next persist drops them.
  return { id: record.id, kind: record.kind, rootKey, label }
}

/** Default display label for a root (last path segment, remote uses the POSIX part). */
export function basenameLabel(kind: SideWorkspaceKind, path: string): string {
  if (kind === 'remote') return posix.basename(path) || path
  return basename(path) || path
}

/** Re-canonicalize a stored rootKey list against the loaded roots map. */
function canonicalRootKeyList(list: unknown, roots: ReadonlyMap<string, SideWorkspaceItem>): string[] {
  if (!Array.isArray(list)) return []
  const keys: string[] = []
  for (const entry of list) {
    if (typeof entry !== 'string') continue
    const canonical = canonicalStoredKey(entry)
    if (canonical === null || !roots.has(canonical) || keys.includes(canonical)) continue
    keys.push(canonical)
  }
  return keys
}

/** Load the persisted file (missing → empty; corrupt → warn + empty). */
export function loadSideWorkspaces(file: string, warn: (message: string) => void): {
  roots: Map<string, SideWorkspaceItem>
  sessions: Map<string, string[]>
  workspaces: Map<string, string[]>
  pendingOperations: Map<string, PendingWorkspaceDefaults>
  seeded: Set<string>
  inheritedSessions: Map<string, string>
} {
  const roots = new Map<string, SideWorkspaceItem>()
  const sessions = new Map<string, string[]>()
  const workspaces = new Map<string, string[]>()
  const pendingOperations = new Map<string, PendingWorkspaceDefaults>()
  const seeded = new Set<string>()
  const inheritedSessions = new Map<string, string>()
  if (!existsSync(file)) return { roots, sessions, workspaces, pendingOperations, seeded, inheritedSessions }
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<SideWorkspacesFile>
    if (typeof parsed.roots === 'object' && parsed.roots !== null) {
      for (const record of Object.values(parsed.roots)) {
        const item = normalizeSideWorkspaceRecord(record)
        if (item !== null && !roots.has(item.rootKey)) roots.set(item.rootKey, item)
      }
    }
    if (typeof parsed.sessions === 'object' && parsed.sessions !== null) {
      for (const [sessionId, list] of Object.entries(parsed.sessions)) {
        if (typeof sessionId !== 'string' || sessionId === '' || !Array.isArray(list)) continue
        // Re-canonicalize every reference exactly like the roots map was (a
        // hand-edited/old spelling must resolve onto the loaded record), and
        // drop emptied accounts so the next persist writes them back clean.
        const keys = canonicalRootKeyList(list, roots)
        if (keys.length > 0) sessions.set(sessionId.trim(), keys)
      }
    }
    if (typeof parsed.workspaces === 'object' && parsed.workspaces !== null) {
      for (const [workspacePath, list] of Object.entries(parsed.workspaces)) {
        const workspaceKey = normalizeWorkspaceKey(workspacePath)
        if (workspaceKey === null) continue
        const keys = canonicalRootKeyList(list, roots).filter(key => key !== workspaceKey)
        if (keys.length > 0) workspaces.set(workspaceKey, keys)
      }
    }
    if (typeof parsed.pendingOperations === 'object' && parsed.pendingOperations !== null) {
      for (const [operationId, raw] of Object.entries(parsed.pendingOperations)) {
        if (typeof operationId !== 'string' || operationId.trim() === '') continue
        if (typeof raw !== 'object' || raw === null) continue
        const record = raw as { workspaceKey?: unknown; keys?: unknown; stagedAt?: unknown }
        if (typeof record.workspaceKey !== 'string' || typeof record.stagedAt !== 'number' || !Number.isFinite(record.stagedAt)) continue
        const workspaceKey = normalizeWorkspaceKey(record.workspaceKey)
        if (workspaceKey === null) continue
        const keys = canonicalRootKeyList(record.keys, roots).filter(key => key !== workspaceKey)
        pendingOperations.set(operationId.trim(), { workspaceKey, keys, stagedAt: record.stagedAt })
      }
    }
    if (Array.isArray(parsed.seeded)) {
      for (const sessionId of parsed.seeded) {
        if (typeof sessionId !== 'string' || sessionId.trim() === '') continue
        seeded.add(sessionId.trim())
      }
    }
    if (typeof parsed.inheritedSessions === 'object' && parsed.inheritedSessions !== null) {
      for (const [sessionId, workspacePath] of Object.entries(parsed.inheritedSessions)) {
        if (typeof sessionId !== 'string' || sessionId.trim() === '' || typeof workspacePath !== 'string') continue
        const workspaceKey = normalizeWorkspaceKey(workspacePath)
        if (workspaceKey === null) continue
        inheritedSessions.set(sessionId.trim(), workspaceKey)
      }
    }
  } catch (error) {
    warn(`dsw: cannot read side-workspace state ${file}: ${error instanceof Error ? error.message : String(error)}`)
  }
  return { roots, sessions, workspaces, pendingOperations, seeded, inheritedSessions }
}

/** New stable side-workspace id (timestamp + random, like the temp machine ids). */
export function allocateSideId(): string {
  return `sw-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/**
 * Session-attached side workspace store (cordis service `sideWorkspaces`).
 * Owns the durable attachment state; pure path matching lives in the exported
 * helpers so the mixed providers can route without touching this class.
 */
export class SessionSideWorkspaceStore extends Service {
  private readonly file: string
  private readonly roots = new Map<string, SideWorkspaceItem>()
  private readonly sessions = new Map<string, string[]>()
  private readonly workspaces = new Map<string, string[]>()
  private readonly pendingOperations = new Map<string, PendingWorkspaceDefaults>()
  private readonly seeded = new Set<string>()
  private readonly inheritedSessions = new Map<string, string>()
  private readonly now: () => number
  private readonly pendingTtlMs: number
  private readonly sessionMessagePresence: (sessionId: string) => SessionMessagePresence

  constructor(ctx: Context, opts?: {
    file?: string
    now?: () => number
    pendingTtlMs?: number
    sessionMessagePresence?: (sessionId: string) => SessionMessagePresence
  }) {
    super(ctx, 'sideWorkspaces')
    this.file = opts?.file ?? defaultSideWorkspacesFile()
    this.now = opts?.now ?? Date.now
    this.pendingTtlMs = opts?.pendingTtlMs ?? WORKSPACE_DEFAULTS_PENDING_TTL_MS
    const home = dirname(this.file)
    this.sessionMessagePresence = opts?.sessionMessagePresence
      ?? (sessionId => sessionMessagePresenceOf(sessionId, home, this.ctx))
    const state = loadSideWorkspaces(this.file, message => this.ctx.logger.warn(message))
    for (const [key, item] of state.roots) this.roots.set(key, item)
    for (const [sessionId, keys] of state.sessions) this.sessions.set(sessionId, keys)
    for (const [workspaceKey, keys] of state.workspaces) this.workspaces.set(workspaceKey, keys)
    for (const [operationId, pending] of state.pendingOperations) this.pendingOperations.set(operationId, pending)
    for (const sessionId of state.seeded) this.seeded.add(sessionId)
    for (const [sessionId, workspaceKey] of state.inheritedSessions) this.inheritedSessions.set(sessionId, workspaceKey)
  }

  /** The physical state file (tests/displays). */
  get statePath(): string {
    return this.file
  }

  /** All side workspaces (canonical records), insertion order. */
  list(): SideWorkspaceItem[] {
    return [...this.roots.values()]
  }

  /** The attachment account of one session, in order (roots only). */
  listFor(sessionId: string): SideWorkspaceItem[] {
    const keys = this.sessions.get(sessionId.trim()) ?? []
    const seen = new Set<string>()
    const items: SideWorkspaceItem[] = []
    for (const key of keys) {
      const item = this.roots.get(key)
      if (item === undefined || seen.has(key)) continue
      seen.add(key)
      items.push(item)
    }
    return items
  }

  /** One record by canonical root key. */
  get(rootKey: string): SideWorkspaceItem | undefined {
    return this.roots.get(rootKey)
  }

  /** The longest owning record of one operation path (routing index). */
  match(path: string): SideWorkspaceItem | undefined {
    // Short-circuit: with no side workspace the matcher must not touch the
    // filesystem (canonicalLocalPath does a realpath probe) on every fs call.
    if (this.roots.size === 0) return undefined
    return sideWorkspaceOf(this.roots, path)
  }

  /**
   * Attach one side workspace to a session (idempotent per rootKey: an
   * existing root updates record + moves it to the end of the session's
   * account; a new root is canonicalized and appended). Rejects with a `dsw:`
   * error when the path cannot name a side root.
   * @returns the stored record.
   */
  attach(sessionId: string, input: SideWorkspaceInput): SideWorkspaceItem {
    // t15-r2 (captain decision F2): the validation errors of this public
    // surface are keyed in the host language, read live at call time (the
    // store's context — settings preference ?? en; a settings-less composition
    // reads the EN wording, identical to the pre-i18n copy). web.ts re-checks
    // the same conditions before the store call (dispatch boundary).
    const t = hostLocaleOf(this.ctx).t
    const id = (input.id ?? '').trim()
    if (id === '') throw new Error(`dsw: ${t('rpc.sideWsIdEmpty')}`)
    if (sessionId.trim() === '') throw new Error(`dsw: ${t('rpc.sideWsSessionEmpty')}`)
    const rootKey = normalizeSideRootKey(input.kind, input.path)
    if (rootKey === null) {
      throw new Error(`dsw: ${t(input.kind === 'remote' ? 'rpc.sideWsPathRemote' : 'rpc.sideWsPathLocal', { path: JSON.stringify(input.path) })}`)
    }
    const existing = this.roots.get(rootKey)
    const parsed = sideRootKeyOf(rootKey)
    const labelValue = (input.label ?? '').trim()
    const item: SideWorkspaceItem = existing !== undefined
      ? {
          ...existing,
          ...(labelValue !== '' ? { label: labelValue } : {}),
        }
      : {
          id,
          kind: input.kind,
          rootKey,
          label: labelValue !== '' ? labelValue : (parsed !== null ? basenameLabel(input.kind, parsed.path) : id),
        }
    this.roots.set(rootKey, item)
    const sid = sessionId.trim()
    const list = (this.sessions.get(sid) ?? []).filter(key => key !== rootKey)
    list.push(rootKey)
    this.sessions.set(sid, list)
    this.seeded.add(sid)
    this.inheritedSessions.delete(sid)
    void this.persist()
    return item
  }

  /** Detach one root from a session; drops the root record when nothing references it. */
  detach(sessionId: string, rootKey: string): boolean {
    const sid = sessionId.trim()
    const list = this.sessions.get(sid)
    if (list === undefined || !list.includes(rootKey)) return false
    const remaining = list.filter(key => key !== rootKey)
    // Prune the empty session account: a detached-to-empty session must not
    // leave a dangling `"<id>": []` key behind in the state file.
    if (remaining.length === 0) this.sessions.delete(sid)
    else this.sessions.set(sid, remaining)
    this.seeded.add(sid)
    this.inheritedSessions.delete(sid)
    this.dropRootIfUnreferenced(rootKey)
    void this.persist()
    return true
  }

  /** REQ-I32: the default side directories of one workspace (canonical records). */
  listWorkspaceDefaults(workspacePath: string): SideWorkspaceItem[] {
    const workspaceKey = normalizeWorkspaceKey(workspacePath)
    if (workspaceKey === null) return []
    return this.itemsOf(this.workspaces.get(workspaceKey) ?? [])
  }

  /**
   * REQ-I32: replace one workspace's default side directories. The primary
   * folder itself is never stored as a side root. An empty list clears the
   * workspace entry. Rejects with a `dsw:` error when the workspace path or
   * any folder cannot name a root.
   */
  setWorkspaceDefaults(workspacePath: string, folders: readonly SideWorkspaceInput[]): SideWorkspaceItem[] {
    const workspaceKey = this.requireWorkspaceKey(workspacePath)
    const keys = this.upsertDefaultFolders(workspaceKey, folders)
    this.dropOperationsForWorkspace(workspaceKey)
    this.replaceLiveDefaults(workspaceKey, keys)
    this.refreshInheritedSessions(workspaceKey, keys)
    void this.persist()
    return this.listWorkspaceDefaults(workspacePath)
  }

  /**
   * REQ-I32: copy THIS session's current side-root list into the workspace
   * defaults. The list is read from the store, never from a client payload.
   * An empty session list clears the workspace default. The promoting
   * session's own attachments are left as they are.
   */
  setWorkspaceDefaultsFromSession(sessionId: string, workspacePath: string): SideWorkspaceItem[] {
    const sid = sessionId.trim()
    if (sid === '') throw new Error('dsw: workspace default session id must be a non-empty string')
    const folders: SideWorkspaceInput[] = this.listFor(sid).map(item => ({
      id: item.id,
      kind: item.kind,
      path: item.rootKey,
      label: item.label,
    }))
    return this.setWorkspaceDefaults(workspacePath, folders)
  }

  /**
   * Whether this session's side roots already equal the workspace defaults.
   *
   * Order is part of the match: the sessions map is display and prompt order,
   * inherit copies the default list in that order, and persist/reload keep
   * the stored arrays. A set comparison would hide a reorder the panel and
   * the prompt still show.
   */
  sessionSidesMatchWorkspaceDefaults(sessionId: string, workspacePath: string): boolean {
    const current = this.listFor(sessionId).map(item => item.rootKey)
    const defaults = this.listWorkspaceDefaults(workspacePath).map(item => item.rootKey)
    return current.length === defaults.length && current.every((key, index) => key === defaults[index])
  }

  /**
   * REQ-I32: stage default side directories without replacing the live list.
   * The picker calls this after the primary path is routable and before
   * `onPicked`. A later failed create leaves the previous live defaults.
   */
  stageWorkspaceDefaults(workspacePath: string, folders: readonly SideWorkspaceInput[], operationId: string): SideWorkspaceItem[] {
    const id = operationId.trim()
    if (id === '') throw new Error('dsw: workspace default operation id must be a non-empty string')
    const workspaceKey = this.requireWorkspaceKey(workspacePath)
    this.dropStalePending()
    const previous = this.pendingOperations.get(id)?.keys ?? []
    const keys = this.upsertDefaultFolders(workspaceKey, folders)
    this.pendingOperations.set(id, { workspaceKey, keys, stagedAt: this.now() })
    for (const rootKey of previous) this.dropRootIfUnreferenced(rootKey)
    void this.persist()
    return this.itemsOf(keys)
  }

  /** Drop one staged create operation and keep the live workspace defaults. */
  abortStagedWorkspaceDefaults(operationId: string): boolean {
    const id = operationId.trim()
    const pending = this.pendingOperations.get(id)
    if (pending === undefined) return false
    this.pendingOperations.delete(id)
    for (const rootKey of pending.keys) this.dropRootIfUnreferenced(rootKey)
    void this.persist()
    return true
  }

  /**
   * Commit one staged operation to the live workspace defaults. When
   * `sessionId` is given, that session's side roots are replaced with the
   * committed list so the create session does not keep a pre-commit inherit.
   */
  commitStagedWorkspaceDefaults(operationId: string, sessionId?: string): SideWorkspaceItem[] {
    const id = operationId.trim()
    const pending = this.pendingOperations.get(id)
    if (pending === undefined) return []
    this.pendingOperations.delete(id)
    this.replaceLiveDefaults(pending.workspaceKey, pending.keys)
    this.refreshInheritedSessions(pending.workspaceKey, pending.keys)
    const sid = (sessionId ?? '').trim()
    if (sid !== '' && this.inheritedSessions.get(sid) === pending.workspaceKey) {
      if (this.sessionIsConfirmedBlank(sid)) this.applyInheritedKeys(sid, pending.workspaceKey, pending.keys)
    } else if (sid !== '' && !this.seeded.has(sid) && (this.sessions.get(sid) ?? []).length === 0) {
      this.applyInheritedKeys(sid, pending.workspaceKey, pending.keys)
    }
    void this.persist()
    return this.itemsOf(pending.keys)
  }

  /**
   * REQ-I32: copy a workspace's default side directories into a session that
   * has no explicit attachments yet. A session that already lists side roots
   * is left untouched. After the first attempt the session is marked seeded,
   * so detaching every inherited root does not bring the defaults back.
   */
  inheritWorkspaceDefaults(sessionId: string, workspacePath: string): SideWorkspaceItem[] {
    const sid = sessionId.trim()
    if (sid === '') return []
    if ((this.sessions.get(sid) ?? []).length > 0) return this.listFor(sid)
    if (this.seeded.has(sid)) return this.listFor(sid)
    this.seeded.add(sid)
    const workspaceKey = normalizeWorkspaceKey(workspacePath)
    const defaults = workspaceKey === null ? [] : (this.workspaces.get(workspaceKey) ?? [])
    if (workspaceKey !== null) this.applyInheritedKeys(sid, workspaceKey, defaults)
    void this.persist()
    return this.listFor(sid)
  }

  /** Update a root's presentation field (undefined keeps the value). */
  update(rootKey: string, patch: { label?: string }): boolean {
    const item = this.roots.get(rootKey)
    if (item === undefined) return false
    this.roots.set(rootKey, {
      ...item,
      ...(patch.label !== undefined && patch.label.trim() !== '' ? { label: patch.label.trim() } : {}),
    })
    void this.persist()
    return true
  }

  /** Persist (mkdir -p first; a failed write warns and never crashes the caller). */
  persist(): void {
    const roots: Record<string, SideWorkspaceItem> = {}
    for (const [key, item] of this.roots) roots[key] = item
    const sessions: Record<string, string[]> = {}
    for (const [sessionId, keys] of this.sessions) sessions[sessionId] = keys
    const workspaces: Record<string, string[]> = {}
    for (const [workspaceKey, keys] of this.workspaces) workspaces[workspaceKey] = keys
    const pendingOperations: Record<string, PendingWorkspaceDefaults> = {}
    for (const [operationId, pending] of this.pendingOperations) pendingOperations[operationId] = pending
    try {
      mkdirSync(dirname(this.file), { recursive: true })
    } catch {
      // A read-only home must not crash the session; the write below surfaces it.
    }
    try {
      writeFileSync(this.file, JSON.stringify({
        roots,
        sessions,
        workspaces,
        pendingOperations,
        seeded: [...this.seeded],
        inheritedSessions: Object.fromEntries(this.inheritedSessions),
      }, null, 2) + '\n', 'utf8')
    } catch (error) {
      // Honest surface: log the failure, keep the in-memory state authoritative.
      this.ctx.logger.warn(`dsw: cannot persist side-workspace state ${this.file}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Resolve an ordered rootKey list onto stored records. */
  private itemsOf(keys: readonly string[]): SideWorkspaceItem[] {
    const seen = new Set<string>()
    const items: SideWorkspaceItem[] = []
    for (const key of keys) {
      const item = this.roots.get(key)
      if (item === undefined || seen.has(key)) continue
      seen.add(key)
      items.push(item)
    }
    return items
  }

  /** Drop a root record when neither a session nor a workspace default names it. */
  private dropRootIfUnreferenced(rootKey: string): void {
    const sessionHolds = [...this.sessions.values()].some(keys => keys.includes(rootKey))
    const workspaceHolds = [...this.workspaces.values()].some(keys => keys.includes(rootKey))
    const pendingHolds = [...this.pendingOperations.values()].some(pending => pending.keys.includes(rootKey))
    if (!sessionHolds && !workspaceHolds && !pendingHolds) this.roots.delete(rootKey)
  }

  private requireWorkspaceKey(workspacePath: string): string {
    const workspaceKey = normalizeWorkspaceKey(workspacePath)
    if (workspaceKey === null) {
      const t = hostLocaleOf(this.ctx).t
      throw new Error(`dsw: ${t('rpc.workspacePathInvalid', { path: JSON.stringify(workspacePath) })}`)
    }
    return workspaceKey
  }

  /** Validate folders and upsert their root records; skip the primary itself. */
  private upsertDefaultFolders(workspaceKey: string, folders: readonly SideWorkspaceInput[]): string[] {
    const t = hostLocaleOf(this.ctx).t
    const keys: string[] = []
    for (const input of folders) {
      if (input.kind !== 'local' && input.kind !== 'remote') {
        throw new Error(`dsw: ${t('rpc.sideWsPathLocal', { path: JSON.stringify(input.path) })}`)
      }
      const rootKey = normalizeDefaultSidePath(input.kind, input.path)
      if (rootKey === null) {
        throw new Error(`dsw: ${t(input.kind === 'remote' ? 'rpc.sideWsPathRemote' : 'rpc.sideWsPathLocal', { path: JSON.stringify(input.path) })}`)
      }
      if (rootKey === workspaceKey || keys.includes(rootKey)) continue
      const existing = this.roots.get(rootKey)
      const parsed = sideRootKeyOf(rootKey)
      const labelValue = (input.label ?? '').trim()
      const requestedId = (input.id ?? '').trim()
      const id = requestedId !== '' ? requestedId : allocateSideId()
      const item: SideWorkspaceItem = existing !== undefined
        ? {
            ...existing,
            ...(labelValue !== '' ? { label: labelValue } : {}),
          }
        : {
            id,
            kind: input.kind,
            rootKey,
            label: labelValue !== '' ? labelValue : (parsed !== null ? basenameLabel(input.kind, parsed.path) : id),
          }
      this.roots.set(rootKey, item)
      keys.push(rootKey)
    }
    return keys
  }

  private replaceLiveDefaults(workspaceKey: string, keys: readonly string[]): void {
    const previous = this.workspaces.get(workspaceKey) ?? []
    if (keys.length === 0) this.workspaces.delete(workspaceKey)
    else this.workspaces.set(workspaceKey, [...keys])
    for (const rootKey of previous) this.dropRootIfUnreferenced(rootKey)
  }

  private pendingIsFresh(pending: PendingWorkspaceDefaults): boolean {
    return this.now() - pending.stagedAt <= this.pendingTtlMs
  }

  private dropStalePending(): void {
    for (const [operationId, pending] of [...this.pendingOperations]) {
      if (this.pendingIsFresh(pending)) continue
      this.pendingOperations.delete(operationId)
      for (const rootKey of pending.keys) this.dropRootIfUnreferenced(rootKey)
    }
  }

  private dropOperationsForWorkspace(workspaceKey: string): void {
    for (const [operationId, pending] of [...this.pendingOperations]) {
      if (pending.workspaceKey !== workspaceKey) continue
      this.pendingOperations.delete(operationId)
      for (const rootKey of pending.keys) this.dropRootIfUnreferenced(rootKey)
    }
  }

  /** Record that this session's sides are only the workspace's auto-inherited defaults. */
  private applyInheritedKeys(sessionId: string, workspaceKey: string, keys: readonly string[]): void {
    const previous = this.sessions.get(sessionId) ?? []
    if (keys.length === 0) this.sessions.delete(sessionId)
    else this.sessions.set(sessionId, [...keys])
    this.seeded.add(sessionId)
    this.inheritedSessions.set(sessionId, workspaceKey)
    for (const rootKey of previous) this.dropRootIfUnreferenced(rootKey)
  }

  /**
   * Refresh blank sessions that still carry only auto-inherited defaults.
   * A session that already started a conversation, or whose log cannot be
   * classified after restart, keeps the side directories it already has.
   */
  private refreshInheritedSessions(workspaceKey: string, keys: readonly string[]): void {
    for (const [sessionId, inheritedKey] of [...this.inheritedSessions]) {
      if (inheritedKey !== workspaceKey) continue
      if (!this.sessionIsConfirmedBlank(sessionId)) continue
      this.applyInheritedKeys(sessionId, workspaceKey, keys)
    }
  }

  /** Only a confirmed blank session may receive a later default-side refresh. */
  private sessionIsConfirmedBlank(sessionId: string): boolean {
    return this.sessionMessagePresence(sessionId) === 'blank'
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    sideWorkspaces: SessionSideWorkspaceStore
  }
}

/** Convenience: the default file path without touching the service. */
export const sessionWorkspacesFilePath = (dshBase?: string): string => defaultSideWorkspacesFile(dshBase)
