/**
 * REQ-I32: confirm a multi-folder workspace using the host
 * `workspaces.create({ path })` promise as the success receipt.
 *
 * `onPicked` is void and the host may fail the later open asynchronously, so
 * a global session-list / cwd match cannot prove which create produced a
 * session. Staging stays bound to one operation id. Live defaults change
 * only after that create call resolves.
 * @module dsh-workspace-enhancement/client/multi-folder-confirm
 */

import type { SourceFolder } from './multi-folder.ts'

/** Result of the host workspace create call, when the service returns one. */
export interface WorkspaceCreateReceipt {
  sessionId?: string
  workspaceId?: string
}

/** Host/picker seats used by {@link deliverMultiFolderWorkspace}. */
export interface MultiFolderConfirmSeats {
  /** Resolve a remote primary into the cwd the host should adopt. */
  routeRemote(connectionId: string, posixPath: string): Promise<string>
  /** Stage extras for one create operation (live list unchanged). */
  stageDefaults(workspacePath: string, extras: readonly SourceFolder[], operationId: string): Promise<void>
  /** Drop one staged operation after a later failure. */
  abortDefaults(operationId: string): Promise<void>
  /** Commit one staged operation after `workspaces.create` succeeds. */
  commitDefaults(operationId: string, sessionId?: string): Promise<void>
  /**
   * Register the primary path as a workspace. The resolved value is the
   * success receipt for THIS call; a rejection means this create failed.
   */
  createWorkspace(path: string): Promise<WorkspaceCreateReceipt>
  /** Hand the primary path to the host (`onPicked`) so it can open the workspace. */
  pick(path: string): void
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

/** Read an optional session id from a host create result. */
export function sessionIdOfCreateReceipt(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.sessionId === 'string' && record.sessionId.trim() !== '') return record.sessionId.trim()
  if (typeof record.session === 'object' && record.session !== null) {
    const session = record.session as Record<string, unknown>
    if (typeof session.id === 'string' && session.id.trim() !== '') return session.id.trim()
  }
  return undefined
}

/** Serialize multi-folder creates so two receipts cannot be confused. */
let createChain: Promise<void> = Promise.resolve()

function enqueueCreate<T>(task: () => Promise<T>): Promise<T> {
  const run = createChain.then(task, task)
  createChain = run.then(() => undefined, () => undefined)
  return run
}

/**
 * Route (when needed), stage extras, await `workspaces.create` for the
 * primary path, then commit that operation and hand the path to the host.
 * A rejected create aborts only this operation id.
 */
export async function deliverMultiFolderWorkspace(
  primary: SourceFolder,
  extras: readonly SourceFolder[],
  seats: MultiFolderConfirmSeats,
): Promise<void> {
  return enqueueCreate(async () => {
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
    let receipt: WorkspaceCreateReceipt
    try {
      receipt = await seats.createWorkspace(pickedPath)
    } catch (error) {
      try {
        await seats.abortDefaults(operationId)
      } catch {
        // Keep the create error as the surfaced failure.
      }
      throw error
    }
    await seats.commitDefaults(operationId, receipt.sessionId)
    seats.pick(pickedPath)
  })
}
