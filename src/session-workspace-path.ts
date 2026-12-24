/**
 * REQ-I32: resolve the workspace a session belongs to, for default side-dir
 * reads and "set as default" writes.
 *
 * Host membership validates the immutable creation directory
 * (`session.header.cwd`) against `workspace.path`. The live `workingDirectory`
 * projection can change mid-conversation (`sw_use_machine`, `working_directory`)
 * and must not re-key workspace defaults.
 *
 * @module dsh-workspace-enhancement/session-workspace-path
 */

import { dirname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { durableSessionCwdOf } from './session-message-presence.ts'
import { normalizeWorkspaceKey, type SessionSideWorkspaceStore, type SideWorkspaceItem } from './session-workspaces.ts'

interface WorkspaceMembershipFace {
  list?: () => ReadonlyArray<{ path?: unknown; sessionIds?: unknown }>
}

interface SessionHeaderFace {
  header?: { cwd?: string }
}

/**
 * Live session object for one id: agents first, then the sessions service.
 * Only the immutable header is read.
 */
function liveSessionOf(ctx: Context, sessionId: string): SessionHeaderFace | undefined {
  if (typeof ctx.get !== 'function') return undefined
  const agents = ctx.get('agents', false) as {
    get?: (id: string) => { session?: SessionHeaderFace } | undefined
  } | undefined
  const sessions = ctx.get('sessions', false) as {
    get?: (id: string) => SessionHeaderFace | undefined
  } | undefined
  try {
    return agents?.get?.(sessionId)?.session ?? sessions?.get?.(sessionId)
  } catch {
    return undefined
  }
}

/** Immutable creation cwd: live header first, then the durable session header. */
function creationCwdOf(ctx: Context, store: SessionSideWorkspaceStore, sessionId: string): string | undefined {
  const live = liveSessionOf(ctx, sessionId)?.header?.cwd
  if (typeof live === 'string' && live.trim() !== '') return live
  return durableSessionCwdOf(sessionId, dirname(store.statePath))
}

/**
 * Host workspace registry, when the composition mounted it.
 * `undefined` means the service is absent and callers fall back to header.cwd.
 */
function workspaceRegistryOf(ctx: Context): WorkspaceMembershipFace | undefined {
  if (typeof ctx.get !== 'function') return undefined
  try {
    const value = ctx.get('workspaceRegistry', false) as WorkspaceMembershipFace | undefined
    return value !== undefined && typeof value.list === 'function' ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * Workspace path that owns `sessionId`.
 *
 * When `workspaceRegistry` is mounted, membership is `sessionIds`: a hit
 * returns that workspace's `path`; a miss returns `undefined` even if the
 * session still has a cwd. When the registry is absent, fall back to the
 * immutable header cwd (live, then durable). Never reads the
 * `workingDirectory` projection.
 */
export function sessionWorkspacePathOf(
  ctx: Context,
  store: SessionSideWorkspaceStore,
  sessionId: string,
): string | undefined {
  const sid = sessionId.trim()
  if (sid === '') return undefined
  const registry = workspaceRegistryOf(ctx)
  if (registry !== undefined) {
    let listed: ReturnType<NonNullable<WorkspaceMembershipFace['list']>>
    try {
      listed = registry.list?.() ?? []
    } catch {
      // A throwing list is treated as "service unusable": fall back to header.cwd.
      const fallback = creationCwdOf(ctx, store, sid)
      if (fallback === undefined || fallback.trim() === '') return undefined
      return normalizeWorkspaceKey(fallback) === null ? undefined : fallback
    }
    for (const workspace of listed) {
      const ids = workspace.sessionIds
      if (!Array.isArray(ids) || !ids.some(id => String(id) === sid)) continue
      if (typeof workspace.path !== 'string' || workspace.path.trim() === '') return undefined
      return normalizeWorkspaceKey(workspace.path) === null ? undefined : workspace.path
    }
    return undefined
  }
  const cwd = creationCwdOf(ctx, store, sid)
  if (cwd === undefined || cwd.trim() === '') return undefined
  return normalizeWorkspaceKey(cwd) === null ? undefined : cwd
}

/** Snapshot used by `session.ws.defaultState`. */
export interface SessionDefaultState {
  available: boolean
  matches: boolean
  workspaceKey: string | null
  items: SideWorkspaceItem[]
}

/** Read whether this session's sides already match its workspace defaults. */
export function sessionDefaultStateOf(
  ctx: Context,
  store: SessionSideWorkspaceStore,
  sessionId: string,
): SessionDefaultState {
  const workspacePath = sessionWorkspacePathOf(ctx, store, sessionId)
  if (workspacePath === undefined) {
    return { available: false, matches: false, workspaceKey: null, items: [] }
  }
  return {
    available: true,
    matches: store.sessionSidesMatchWorkspaceDefaults(sessionId, workspacePath),
    workspaceKey: normalizeWorkspaceKey(workspacePath),
    items: store.listWorkspaceDefaults(workspacePath),
  }
}

/** Protocol marker mapped by the web channel onto `rpc.sideWsNoWorkspace`. */
export const SESSION_NOT_IN_WORKSPACE = 'dsw: session is not in a workspace'

/**
 * Promote this session's current side roots to its workspace defaults.
 * Throws when the session is not in a workspace.
 */
export function sessionSetDefaultFromSession(
  ctx: Context,
  store: SessionSideWorkspaceStore,
  sessionId: string,
): { items: SideWorkspaceItem[]; matches: true; workspaceKey: string | null } {
  const workspacePath = sessionWorkspacePathOf(ctx, store, sessionId)
  if (workspacePath === undefined) {
    throw new Error(SESSION_NOT_IN_WORKSPACE)
  }
  const items = store.setWorkspaceDefaultsFromSession(sessionId, workspacePath)
  return {
    items,
    matches: true,
    workspaceKey: normalizeWorkspaceKey(workspacePath),
  }
}

/**
 * Cwd used to inherit workspace defaults when the panel lists sides.
 * The client may send the projected working directory; inherit ignores it
 * and uses the same membership / header.cwd key as set-as-default.
 */
export function sessionListInheritPathOf(
  ctx: Context,
  store: SessionSideWorkspaceStore,
  sessionId: string,
  _clientCwd: string | undefined,
): string | undefined {
  return sessionWorkspacePathOf(ctx, store, sessionId)
}
