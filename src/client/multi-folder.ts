/**
 * REQ-I32: picker-side state for creating a workspace from 1 primary folder
 * plus N extra source folders. Pure and sandbox-testable — `flow.tsx` only
 * renders this state and drives the wire.
 * @module dsh-workspace-enhancement/client/multi-folder
 */

/** One folder the operator added to the multi-folder workspace draft. */
export interface SourceFolder {
  /** Stable row id inside the draft (not a persisted side-workspace id). */
  id: string
  kind: 'local' | 'remote'
  /**
   * Local: absolute host path. Remote: `ssh://<id><posixPath>` (the same
   * spelling pickOnly / session.ws.add already accept).
   */
  path: string
  label: string
  connectionId?: string
}

/** Draft of the folders that will become the new workspace. */
export interface MultiFolderState {
  enabled: boolean
  folders: SourceFolder[]
  primaryId: string | null
}

/** Empty draft: single-folder creation stays the default. */
export function emptyMultiFolderState(): MultiFolderState {
  return { enabled: false, folders: [], primaryId: null }
}

/** Identity used to reject picking the same folder twice. */
export function folderIdentity(folder: Pick<SourceFolder, 'kind' | 'path'>): string {
  return `${folder.kind}:${folder.path}`
}

/** Display label: last path segment, falling back to the full path. */
export function sourceFolderLabel(kind: 'local' | 'remote', path: string): string {
  const trimmed = path.replace(/[/\\]+$/u, '')
  const parts = trimmed.split(/[/\\]/u).filter(part => part !== '')
  const last = parts[parts.length - 1]
  if (last !== undefined && last !== '' && !last.startsWith('ssh:')) return last
  return path
}

/**
 * Build a draft row from the picker's current pane. Remote rows use the
 * `ssh://<id><posixPath>` spelling so the host can store them without a
 * `session.route` placeholder.
 */
export function sourceFolderOf(
  mode: { kind: 'local' } | { kind: 'remote'; id: string },
  panePath: string,
): SourceFolder | null {
  const path = panePath.trim()
  if (path === '') return null
  if (mode.kind === 'local') {
    return {
      id: `draft-${folderIdentity({ kind: 'local', path })}`,
      kind: 'local',
      path,
      label: sourceFolderLabel('local', path),
    }
  }
  const route = `ssh://${mode.id}${path.startsWith('/') ? path : `/${path}`}`
  return {
    id: `draft-${folderIdentity({ kind: 'remote', path: route })}`,
    kind: 'remote',
    path: route,
    label: sourceFolderLabel('remote', path),
    connectionId: mode.id,
  }
}

/** Turn multi-folder mode on or off. Turning it off keeps the draft so a mis-click is recoverable until the dialog closes. */
export function setMultiFolderEnabled(state: MultiFolderState, enabled: boolean): MultiFolderState {
  return { ...state, enabled }
}

/**
 * Append one folder. The first folder becomes primary. A duplicate identity
 * is a no-op (the existing row stays).
 */
export function addSourceFolder(state: MultiFolderState, folder: SourceFolder): MultiFolderState {
  const identity = folderIdentity(folder)
  if (state.folders.some(entry => folderIdentity(entry) === identity)) return state
  const folders = [...state.folders, folder]
  return {
    ...state,
    enabled: true,
    folders,
    primaryId: state.primaryId ?? folder.id,
  }
}

/** Drop one folder. Removing the primary promotes the first remaining row. */
export function removeSourceFolder(state: MultiFolderState, id: string): MultiFolderState {
  const folders = state.folders.filter(folder => folder.id !== id)
  const primaryId = state.primaryId === id ? (folders[0]?.id ?? null) : state.primaryId
  return { ...state, folders, primaryId }
}

/** Make one already-added folder the primary. Unknown ids are ignored. */
export function setPrimaryFolder(state: MultiFolderState, id: string): MultiFolderState {
  if (!state.folders.some(folder => folder.id === id)) return state
  return { ...state, primaryId: id }
}

/** The primary folder, when the draft has one. */
export function primaryFolderOf(state: MultiFolderState): SourceFolder | undefined {
  if (state.primaryId === null) return undefined
  return state.folders.find(folder => folder.id === state.primaryId)
}

/** Extra source folders (everything except the primary), in draft order. */
export function extraFoldersOf(state: MultiFolderState): SourceFolder[] {
  const primaryId = state.primaryId
  return state.folders.filter(folder => folder.id !== primaryId)
}

/** Confirm is allowed when multi-folder mode has at least one folder. */
export function canConfirmMultiFolder(state: MultiFolderState): boolean {
  return state.enabled && primaryFolderOf(state) !== undefined
}
