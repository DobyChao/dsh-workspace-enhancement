/**
 * REQ-I32: confirm a multi-folder workspace without committing default side
 * directories until the primary path is ready to hand to the host.
 *
 * Remote primaries run `session.route` first. Staging happens only after that
 * succeeds. Live defaults stay unchanged until the first new session inherits
 * and commits the staged list — a later create failure therefore cannot
 * overwrite the previous workspace defaults.
 * @module dsh-workspace-enhancement/client/multi-folder-confirm
 */

import type { SourceFolder } from './multi-folder.ts'

/** Host/picker seats used by {@link deliverMultiFolderWorkspace}. */
export interface MultiFolderConfirmSeats {
  /** Resolve a remote primary into the cwd the host should adopt. */
  routeRemote(connectionId: string, posixPath: string): Promise<string>
  /** Stage extras as pending workspace defaults (live list unchanged). */
  stageDefaults(workspacePath: string, extras: readonly SourceFolder[]): Promise<void>
  /** Drop a staged list after a later failure. */
  abortDefaults(workspacePath: string): Promise<void>
  /** Hand the primary path to the host (`onPicked`). */
  pick(path: string): void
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

/**
 * Route (when needed), stage extras, then pick the primary. Throws without
 * calling `pick` when routing or staging fails. Live defaults are not written
 * here.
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
  if (extras.length > 0) {
    try {
      await seats.stageDefaults(primary.path, extras)
    } catch (error) {
      try {
        await seats.abortDefaults(primary.path)
      } catch {
        // Abort is best-effort; the original staging error is the one to surface.
      }
      throw error
    }
  }
  seats.pick(pickedPath)
}
