/**
 * REQ-I32: confirm a multi-folder workspace without committing default side
 * directories until that create operation actually produces a session.
 *
 * Remote primaries run `session.route` first. Staging is bound to a unique
 * operation id. Inherit never commits a staged list, so a failed host create
 * cannot let an unrelated later session overwrite the live defaults.
 * @module dsh-workspace-enhancement/client/multi-folder-confirm
 */

import type { SourceFolder } from './multi-folder.ts'

/** How long the picker waits for the host create to open a session. */
export const CREATE_SESSION_WAIT_MS = 8_000

/** Host/picker seats used by {@link deliverMultiFolderWorkspace}. */
export interface MultiFolderConfirmSeats {
  /** Resolve a remote primary into the cwd the host should adopt. */
  routeRemote(connectionId: string, posixPath: string): Promise<string>
  /** Stage extras for one create operation (live list unchanged). */
  stageDefaults(workspacePath: string, extras: readonly SourceFolder[], operationId: string): Promise<void>
  /** Drop one staged operation after a later failure. */
  abortDefaults(operationId: string): Promise<void>
  /** Commit one staged operation after the create session exists. */
  commitDefaults(operationId: string, sessionId: string): Promise<void>
  /** Hand the primary path to the host (`onPicked`). */
  pick(path: string): void
  /**
   * Resolve the session opened by this create, or null when none appears.
   * `pickedPath` is the cwd handed to `onPicked`.
   */
  waitForCreatedSession(pickedPath: string, previousSessionIds: readonly string[]): Promise<string | null>
  /** Session ids known before `pick`, so the waiter can spot the new one. */
  listSessionIds(): readonly string[]
  /** Allocate a unique create-operation id. */
  allocateOperationId(): string
}

/** POSIX path of a remote draft row (`ssh://<id><posix>`). */
export function remotePrimaryPosixPath(primary: SourceFolder): { connectionId: string; posixPath: string } | null {
  if (primary.kind !== 'remote') return null
  const connectionId = primary.connectionId ?? ''
  if (connectionId === '') return null
  const prefix = `ssh://${connectionId}`
  if (!primary.path.startsWith(prefix)) return null
  const rest = primary.path.slice(prefix.length)
  if (rest === '') return null
  return { connectionId, posixPath: rest.startsWith('/') ? rest : `/${rest}` }
}

/** New create-operation id (timestamp + random). */
export function allocateWorkspaceCreateId(): string {
  return `wsc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/**
 * Whether a session cwd belongs to the path just handed to `onPicked`.
 * Remote creates adopt the placeholder cwd; local creates adopt the folder.
 */
export function sessionCwdMatchesPicked(pickedPath: string, sessionCwd: string | undefined): boolean {
  if (typeof sessionCwd !== 'string' || sessionCwd.trim() === '') return false
  const picked = pickedPath.replace(/[/\\]+$/u, '')
  const cwd = sessionCwd.replace(/[/\\]+$/u, '')
  return cwd === picked
}

/**
 * Route (when needed), stage extras under a new operation id, pick the
 * primary, then commit only if that create opens a session. Any failure
 * after staging aborts that operation id and leaves live defaults alone.
 */
export async function deliverMultiFolderWorkspace(
  primary: SourceFolder,
  extras: readonly SourceFolder[],
  seats: MultiFolderConfirmSeats,
): Promise<void> {
  let pickedPath = primary.path
  if (primary.kind === 'remote') {
    const route = remotePrimaryPosixPath(primary)
    if (route === null) throw new Error('remote primary is missing a connection route')
    pickedPath = await seats.routeRemote(route.connectionId, route.posixPath)
    if (pickedPath.trim() === '') throw new Error('remote primary route returned an empty cwd')
  }
  if (extras.length === 0) {
    seats.pick(pickedPath)
    return
  }
  const operationId = seats.allocateOperationId()
  try {
    await seats.stageDefaults(primary.path, extras, operationId)
  } catch (error) {
    try {
      await seats.abortDefaults(operationId)
    } catch {
      // Abort is best-effort; the original staging error is the one to surface.
    }
    throw error
  }
  const previousSessionIds = seats.listSessionIds()
  try {
    seats.pick(pickedPath)
  } catch (error) {
    try {
      await seats.abortDefaults(operationId)
    } catch {
      // Keep the pick/create error as the surfaced failure.
    }
    throw error
  }
  const sessionId = await seats.waitForCreatedSession(pickedPath, previousSessionIds)
  if (sessionId === null || sessionId.trim() === '') {
    await seats.abortDefaults(operationId)
    throw new Error('workspace create did not open a session')
  }
  await seats.commitDefaults(operationId, sessionId)
}
