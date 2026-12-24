/**
 * Web-facing RPC channel of dsh-workspace-enhancement: mounts the connection
 * registry and registers the plugin's unary channel as exact Fetch routes on the
 * shared `/api` transport (the loopback/Host fence and the browser-session check
 * are applied by that transport, not here). The client half drives connection
 * management and remote directory browsing through it; endpoints are plain JSON.
 * Remote listing shares one level walk with the directory-picker backend
 * ({@link module:dsh-workspace-enhancement/listing}).
 *
 * The wire identity (channel path, namespace, envelope) lives in
 * `./web-channel.ts`, which the client half imports too.
 * @module dsh-workspace-enhancement/web
 */

import { mkdir, rm } from 'node:fs/promises'
import { dirname, posix } from 'node:path'
import type { Stats } from 'ssh2'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { pickNativeDirectory } from '@deepseek-ai/dsh-host-directory-picker-native'
import SshRegistry from './registry.ts'
import type { ConnectionInput, MachineInput, RegistryConfig } from './registry.ts'
import type { SshConnection } from './connection.ts'
import type { HostKeyMode } from './hostkey.ts'
import { registerWorkspaceTools } from './tools.ts'
import { ExperimentalToggles } from './experimental.ts'
import { sshRoutePlaceholder } from './transport.ts'
import { parseSshRoute } from './registry.ts'
import { listRemoteFiles, listRemoteFilesViaCore, listRemoteLevel, listRemoteLevelViaCore, mkdirRemoteViaCore, remoteHome as sharedRemoteHome } from './listing.ts'
import { SessionMachineConnections, normalizeMachineIds } from './session-connections.ts'
import type { SessionSideWorkspaceStore, SideWorkspaceInput } from './session-workspaces.ts'
import { normalizeSideRootKey, normalizeWorkspaceKey, remoteSideRootKey } from './session-workspaces.ts'
import { durableSessionCwdOf } from './session-message-presence.ts'
import { effectiveCwdOf, sessionProjectionsOf } from './remote-policy.ts'
import type { SessionConnectionsFace } from './session-remote-context.ts'
import { hostLocaleOf } from './locale/host.ts'
import { channelRouteOf, isAlreadyRegistered } from './web-channel.ts'
import type { ChannelDispatch, ChannelResult, ChannelRoute } from './web-channel.ts'
import { ensureCoreHub } from './core-hub.ts'
import type { CoreHub } from './core-hub.ts'
import { createCoreWarmup } from './core-provision.ts'
import { deployCore } from './core-deploy.ts'
import { forgetCoreEffect } from './remote-component-context.ts'
import { isCoreMissingError } from './remote-policy.ts'
import { previewPathAllowed } from './remote-layout.ts'
import { PREVIEW_MAX_BYTES, previewDocument, readRemotePreviewFile, sessionWorkspaceFor, workspacePreviewAllowed } from './remote-preview.ts'
import type { PreviewSftp } from './remote-preview.ts'
import { sessionFileIndex } from './session-uploads.ts'
import type { SshTransport } from './transport.ts'

/** Channel config. */
export interface WebChannelConfig extends RegistryConfig {
  /** Complete-result bound of one remote listing level. */
  maxEntries?: number
}

export type { ChannelResult } from './web-channel.ts'

/** One wire directory row / crumb. */
interface WireEntry {
  name: string
  path: string
  hidden: boolean
}

/** One remote listing level for the client browser. */
interface WireListing {
  path: string
  home: string
  crumbs: WireEntry[]
  entries: WireEntry[]
  truncated: boolean
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /**
     * Host connection transport. Only the surface this row uses is declared —
     * the exact Fetch-route registry on the shared `/api` channel, mirrored from
     * `@deepseek-ai/dsh-client-connection`'s `HostConnectionFetch` /
     * `ConnectionFetchRoute` types. `connection.rpc.handle` is deliberately NOT
     * declared: it is unusable on the 0.1.5 line (see `./web-channel.ts`), and
     * leaving it out keeps it from creeping back in.
     */
    connection: {
      fetch: {
        register(route: ChannelRoute): () => Promise<void>
      }
    }
  }
}

/** Required host services: the web transport + the tools/system-prompt registry. */
export const inject = ['connection', 'tools', 'systemPrompt']

/** Validated channel config. */
export const Config: z<WebChannelConfig> = z.object({
  stateFile: z.string(),
  maxEntries: z.number().min(1).default(1000),
})

/** Message text of an unknown thrown value. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Await a value, failing with a `bad-request` error when the guard rejects. */
function requirePayload<T>(payload: unknown, guard: (value: unknown) => value is T, what: string): T {
  if (!guard(payload)) {
    throw new Error(`bad-request: ${what} payload is invalid`)
  }
  return payload
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isString = (value: unknown): value is string => typeof value === 'string'

/** `ssh://<id>` route payload. */
function isIdPayload(value: unknown): value is { id: string } {
  return isRecord(value) && isString(value.id) && value.id.trim() !== ''
}

/** `{ alias }` for `config.probe` — one exact ssh-config Host alias. */
function isAliasPayload(value: unknown): value is { alias: string } {
  return isRecord(value) && isString(value.alias) && value.alias.trim() !== ''
}

/** Browse payload: `{ id, path? }`. */
function isBrowsePayload(value: unknown): value is { id: string; path?: string } {
  return isRecord(value) && isString(value.id) && value.id.trim() !== ''
    && (value.path === undefined || isString(value.path))
}

/** Preview tree payload: `{ id, path, sessionId? }` with an absolute remote path. */
function isPreviewListPayload(value: unknown): value is { id: string; path: string; sessionId?: string } {
  return isRecord(value) && isString(value.id) && value.id.trim() !== ''
    && isString(value.path) && posix.isAbsolute(value.path)
    && (value.sessionId === undefined || isString(value.sessionId))
}

/** Session-route payload: `{ id, path }` with an absolute POSIX remote path. */
function isSessionRoutePayload(value: unknown): value is { id: string; path: string } {
  return isRecord(value) && isString(value.id) && value.id.trim() !== ''
    && isString(value.path) && posix.isAbsolute(value.path)
}

/** REQ-I31 experimental-set payload: `{ switchMachine: boolean }`. */
function isExperimentalSetPayload(value: unknown): value is { switchMachine: boolean } {
  return isRecord(value) && typeof value.switchMachine === 'boolean'
}

/** Connection input payload (subset keys, all strings/numbers/arrays). */
function isConnectionInput(value: unknown): value is ConnectionInput {
  if (!isRecord(value)) return false
  if (!isString(value.host) || value.host.trim() === '') return false
  for (const key of ['label', 'username', 'password', 'privateKeyPath', 'passphrase', 'agent', 'cwd']) {
    const field = value[key]
    if (field !== undefined && !isString(field)) return false
  }
  if (value.port !== undefined && (typeof value.port !== 'number' || !Number.isInteger(value.port))) return false
  if (value.jump !== undefined) {
    if (!Array.isArray(value.jump)) return false
    for (const hop of value.jump) {
      if (!isRecord(hop) || !isString(hop.host) || hop.host.trim() === '') return false
      if (hop.port !== undefined && (typeof hop.port !== 'number' || !Number.isInteger(hop.port))) return false
      for (const key of ['username', 'privateKeyPath', 'agent']) {
        if (hop[key] !== undefined && !isString(hop[key])) return false
      }
    }
  }
  if (value.strictHostKeyChecking !== undefined && typeof value.strictHostKeyChecking !== 'boolean') return false
  if (value.hostKeyMode !== undefined && !isHostKeyMode(value.hostKeyMode)) return false
  if (value.knownHosts !== undefined) {
    if (!Array.isArray(value.knownHosts)) return false
    for (const entry of value.knownHosts) {
      if (!isString(entry)) return false
    }
  }
  return true
}

const isHostKeyMode = (value: unknown): value is HostKeyMode =>
  value === 'accept-new' || value === 'verify' || value === 'off'

/** Machine add payload (legacy connection input + dsh-remote machine fields). */
function isMachineInput(value: unknown): value is MachineInput {
  if (!isConnectionInput(value)) return false
  if (!isRecord(value)) return false
  if (value.id !== undefined && !isString(value.id)) return false
  if (value.name !== undefined && !isString(value.name)) return false
  if (value.workspace !== undefined && !isString(value.workspace)) return false
  if (value.encryptPassword !== undefined && typeof value.encryptPassword !== 'boolean') return false
  if (value.credentialBackend !== undefined
    && value.credentialBackend !== 'plain' && value.credentialBackend !== 'keychain'
    && value.credentialBackend !== 'windows' && value.credentialBackend !== 'secret') return false
  if (value.remoteApproval !== undefined
    && value.remoteApproval !== 'off' && value.remoteApproval !== 'human' && value.remoteApproval !== 'ai') return false
  // AUDIT-7: legacy `remoteSandbox` keys are tolerated and ignored (not persisted).
  return true
}

/** Host-key forget payload: `{ id }` (machine) or `{ host, port }`. */
function isHostKeyForgetPayload(value: unknown): value is { id?: string; host?: string; port?: number } {
  if (!isRecord(value)) return false
  if (value.id !== undefined && (!isString(value.id) || value.id.trim() === '')) return false
  if (value.host !== undefined && !isString(value.host)) return false
  if (value.port !== undefined && (typeof value.port !== 'number' || !Number.isInteger(value.port))) return false
  return value.id !== undefined || value.host !== undefined
}

/**
 * Side-workspace add payload: `{ sessionId, id?, kind, path, label? }`.
 *
 * Lenient whitelist: unknown keys (e.g. legacy `fs`/`exec` from clients
 * ≤0.1.3) pass validation and are dropped by the attach call — the request
 * is accepted, not rejected (ADR-0019 §3).
 */
function isSideWorkspaceAddPayload(value: unknown): value is SideWorkspaceInput & { sessionId: string } {
  if (!isRecord(value)) return false
  if (!isString(value.sessionId) || value.sessionId.trim() === '') return false
  if (value.kind !== 'local' && value.kind !== 'remote') return false
  if (!isString(value.path) || value.path.trim() === '') return false
  for (const key of ['id', 'label'] as const) {
    if (value[key] !== undefined && !isString(value[key])) return false
  }
  return true
}

/** REQ-I32 `workspace.sides.set` folder row. */
function isWorkspaceSideFolder(value: unknown): value is SideWorkspaceInput {
  if (!isRecord(value)) return false
  if (value.kind !== 'local' && value.kind !== 'remote') return false
  if (!isString(value.path) || value.path.trim() === '') return false
  for (const key of ['id', 'label'] as const) {
    if (value[key] !== undefined && !isString(value[key])) return false
  }
  return true
}

/** REQ-I32 `workspace.sides.set` payload: `{ workspacePath, folders }`. */
function isWorkspaceSidesSetPayload(value: unknown): value is { workspacePath: string; folders: SideWorkspaceInput[] } {
  if (!isRecord(value)) return false
  if (!isString(value.workspacePath) || value.workspacePath.trim() === '') return false
  if (!Array.isArray(value.folders)) return false
  return value.folders.every(isWorkspaceSideFolder)
}

/** REQ-I32 `workspace.sides.stage` payload: set payload plus `operationId`. */
function isWorkspaceSidesStagePayload(value: unknown): value is { workspacePath: string; folders: SideWorkspaceInput[]; operationId: string } {
  if (!isRecord(value) || !isString(value.operationId) || value.operationId.trim() === '') return false
  return isWorkspaceSidesSetPayload(value)
}

/** REQ-I32 operation-id payload: `{ operationId, sessionId? }`. */
function isWorkspaceSidesOperationPayload(value: unknown): value is { operationId: string; sessionId?: string } {
  if (!isRecord(value)) return false
  if (!isString(value.operationId) || value.operationId.trim() === '') return false
  if (value.sessionId !== undefined && (!isString(value.sessionId) || value.sessionId.trim() === '')) return false
  return true
}

/** REQ-I11 `session.conn.*` payload: `{ sessionId, id }` (one machine). */
function isSessionConnIdPayload(value: unknown): value is { sessionId: string; id: string } {
  return isRecord(value)
    && isString(value.sessionId) && value.sessionId.trim() !== ''
    && isString(value.id) && value.id.trim() !== ''
}

/** REQ-I11 `session.conn.list` payload: `{ sessionId }`. */
function isSessionConnListPayload(value: unknown): value is { sessionId: string } {
  return isRecord(value) && isString(value.sessionId) && value.sessionId.trim() !== ''
}

/** REQ-I11 `session.conn.set` payload: `{ sessionId, ids: string[] }` (replace form). */
function isSessionConnSetPayload(value: unknown): value is { sessionId: string; ids: string[] } {
  if (!isRecord(value)) return false
  if (!isString(value.sessionId) || value.sessionId.trim() === '') return false
  if (!Array.isArray(value.ids)) return false
  return value.ids.every(entry => isString(entry))
}

/** Side-workspace detach/update payload: `{ sessionId, rootKey }` / `{ rootKey, ...patch }`. */
function isSideWorkspaceKeyPayload(value: unknown): value is { sessionId?: string; rootKey: string } {
  return isRecord(value) && isString(value.rootKey) && value.rootKey.trim() !== ''
    && (value.sessionId === undefined || isString(value.sessionId))
}

/**
 * Side-workspace update payload: `{ rootKey, label? }`.
 *
 * Same lenient whitelist as the add guard: unknown keys such as legacy
 * `fs`/`exec` are ignored and the request is accepted (ADR-0019 §3).
 */
/**
 * Resolve the workspace path a session belongs to. Prefer the live effective
 * cwd (projection, then header); fall back to the durable session header.
 * Returns undefined when the session is not in any workspace — callers must
 * not invent a key.
 */
function sessionWorkspacePathOf(
  ctx: Context,
  store: SessionSideWorkspaceStore,
  sessionId: string,
): string | undefined {
  const sid = sessionId.trim()
  if (sid === '') return undefined
  const agents = ctx.get('agents', false) as {
    get?: (id: string) => { session?: { header?: { cwd?: string } } } | undefined
  } | undefined
  const sessions = ctx.get('sessions', false) as {
    get?: (id: string) => { header?: { cwd?: string } } | undefined
  } | undefined
  const session = agents?.get?.(sid)?.session ?? sessions?.get?.(sid)
  const live = effectiveCwdOf(sessionProjectionsOf(ctx), session, session?.header?.cwd)
  const cwd = (typeof live === 'string' && live.trim() !== '' ? live : undefined)
    ?? durableSessionCwdOf(sid, dirname(store.statePath))
  if (cwd === undefined || cwd.trim() === '') return undefined
  return normalizeWorkspaceKey(cwd) === null ? undefined : cwd
}

function isSideWorkspaceUpdatePayload(value: unknown): value is { rootKey: string; label?: string } {
  if (!isSideWorkspaceKeyPayload(value)) return false
  const record = value as { rootKey: string; label?: unknown }
  if (record.label !== undefined && !isString(record.label)) return false
  return true
}

/**
 * Map a channel failure onto the HOST's closed rpc error vocabulary — the
 * client transport validates `code` against its discriminated union and
 * per-code `details` shapes, so an off-vocabulary code surfaces as a raw zod
 * dump instead of the business message.
 */
const wireError = (code: string, message: string): ChannelResult => {
  if (code === 'bad-request') {
    return { ok: false, error: { code, message, details: { issues: [] } } }
  }
  return { ok: false, error: { code: 'internal', message, details: {} } }
}

/**
 * Every endpoint this row serves, in one place.
 *
 * The dispatch switch below is the implementation and this list is the mount
 * surface, so the two can drift; `test/web-channel.test.ts` reads this file and
 * fails when a `case 'x':` is not listed here (or vice versa).
 */
export const CHANNEL_ENDPOINTS = [
  'connections.list',
  'config.hosts',
  'config.probe',
  'connections.resolve',
  'connections.add',
  'connections.remove',
  'connections.test',
  'machines.list',
  'machines.current',
  'machines.setCurrent',
  'machines.add',
  'machines.remove',
  'machines.test',
  'hostkey.forget',
  'status',
  'conn.status',
  'conn.probe',
  'conn.reconnect',
  'browse.home',
  'browse.list',
  'browse.files',
  'browse.read',
  'workspace.read',
  'browse.mkdir',
  'session.files',
  'session.route',
  'local.pickNative',
  'session.ws.list',
  'session.ws.add',
  'session.ws.update',
  'session.ws.remove',
  'session.ws.defaultState',
  'session.ws.setDefault',
  'workspace.sides.set',
  'workspace.sides.stage',
  'workspace.sides.abort',
  'workspace.sides.commit',
  'session.conn.list',
  'session.conn.connect',
  'session.conn.disconnect',
  'session.conn.set',
  'experimental.get',
  'experimental.set',
  'core.deploy',
  'core.status',
] as const

/**
 * Live dispatch per endpoint, refreshed by every {@link apply}.
 *
 * A route registered by a PREVIOUS apply can survive a plugin reload (see
 * {@link isAlreadyRegistered}); routing through this map keeps it serving the
 * newest host code instead of a stale closure.
 */
const liveDispatch = new Map<string, ChannelDispatch>()

/**
 * Mount the connection registry and this row's `/api/dsw/*` channel.
 * @param ctx - the mounting Cordis context.
 * @param config - state file and listing bound.
 */
export function apply(ctx: Context, config: WebChannelConfig): void {
  ctx.plugin(SshRegistry, { ...(config.stateFile !== undefined ? { stateFile: config.stateFile } : {}) })
  const maxEntries = config.maxEntries ?? 1000
  // Host-language translate face: `dsw:` protocol errors keep the 'dsw: '
  // prefix (protocol value, not translated) while the message body follows
  // the host language (settings.locale.preference ?? en, read live).
  const locale = hostLocaleOf(ctx)
  const t = locale.t
  const registry = (): SshRegistry => {
    const value = ctx.get('sshRegistry')
    if (value === undefined) throw new Error(`dsw: ${t('rpc.registryNotMounted')}`)
    return value
  }
  const requireConnection = (id: string): SshConnection => {
    const connection = registry().get(id)
    if (connection === undefined) {
      throw new Error(`dsw: ${t('rpc.unknownConnectionId', { id: JSON.stringify(id) })}`)
    }
    return connection
  }
  /** The side-workspace store (R5; mounted by the aggregate row). */
  const sides = (): SessionSideWorkspaceStore => {
    const value = ctx.get('sideWorkspaces', false) as SessionSideWorkspaceStore | undefined
    if (value === undefined) throw new Error(`dsw: ${t('rpc.sideStoreNotMounted')}`)
    return value
  }
  /**
   * REQ-I11: the per-session connected-machine store. Constructed HERE (this row
   * owns the tools AND the channel, so tool and panel write one instance) right
   * next to the workspace tools; it self-registers as the `sessionConnections`
   * cordis service. The accessor is optional-service style (`ctx.get(..., false)`)
   * like `sideWorkspaces`, so a composition that never mounts this row degrades
   * to "no session connections" instead of failing assembly.
   */
  void new SessionMachineConnections(ctx)
  /**
   * REQ-I31: the experimental-toggles store. Mounted next to the other dsw
   * stores (this row owns the tools AND the channel); the tools half reads it
   * by service name to gate `sw_use_machine` registration, the settings page
   * writes it through `experimental.get` / `experimental.set`.
   */
  void new ExperimentalToggles(ctx)
  const hub = (): CoreHub => ensureCoreHub(ctx)
  /**
   * REQ-I14/REQ-I21 background core-gap probe (the PANEL/CHANNEL connect
   * paths): these only name the gap in the host log. The upload happens on
   * the next sw_connect, or on the first confined use that needs the core.
   * Neither path asks for approval (BUG-26).
   */
  const warmup = createCoreWarmup({
    machine: (id) => registry().listMachines().machines.find(machine => machine.id === id),
    connection: (id) => {
      const connection = registry().get(id)
      return connection === undefined ? undefined : (connection as unknown as SshTransport)
    },
    status: (id, signal) => hub().status(id, signal),
    deploy: (id, signal) => {
      const connection = registry().get(id)
      if (connection === undefined) return Promise.resolve({ ok: false, detail: 'machine is not usable as a registry connection' })
      return deployCore(connection as unknown as SshTransport, signal !== undefined ? { signal } : {})
    },
    afterDeploy: (id) => {
      forgetCoreEffect(id)
      hub().close(id)
    },
    warn: (text) => { ctx.logger.warn(text) },
  })
  /** R5: a remote side workspace must name a registered machine. */
  const requireRemoteMachine = (rootKey: string): void => {
    const route = parseSshRoute(rootKey)
    if (route === null) {
      throw new Error(`dsw: ${t('rpc.invalidSideRoot', { root: JSON.stringify(rootKey) })}`)
    }
    if (registry().get(route.id) === undefined) {
      throw new Error(`dsw: ${t('rpc.unknownMachine', { id: route.id })}`)
    }
  }
  /** Canonicalize REQ-I32 extra folders and require registered remote machines. */
  const normalizeWorkspaceSideFolders = (folders: readonly SideWorkspaceInput[]): SideWorkspaceInput[] => {
    const normalized: SideWorkspaceInput[] = []
    for (const folder of folders) {
      let path = folder.path
      if (folder.kind === 'remote') {
        const rootKey = remoteSideRootKey(folder.path)
        if (rootKey === null) {
          throw new Error(`dsw: ${t('rpc.sideWsPathRemote', { path: JSON.stringify(folder.path) })}`)
        }
        requireRemoteMachine(rootKey)
        path = rootKey
      } else if (normalizeSideRootKey('local', folder.path) === null) {
        throw new Error(`dsw: ${t('rpc.sideWsPathLocal', { path: JSON.stringify(folder.path) })}`)
      }
      normalized.push({
        ...(folder.id !== undefined ? { id: folder.id } : {}),
        kind: folder.kind,
        path,
        ...(folder.label !== undefined ? { label: folder.label } : {}),
      })
    }
    return normalized
  }
  /**
   * REQ-I11: the connected-machine store the `session.conn.*` endpoints write —
   * the SAME service the `sw_connect` tool and the prompt contributions read, so
   * the panel toggle and the model can never disagree (ADR-0021 §0/§2.9).
   */
  const connStore = (): SessionConnectionsFace => {
    const value = ctx.get('sessionConnections', false) as SessionConnectionsFace | undefined
    if (value === undefined) throw new Error(`dsw: ${t('rpc.connStoreNotMounted')}`)
    return value
  }
  /** REQ-I11: every named machine must be in the registry (the machine universe). */
  const requireRegisteredMachines = (ids: readonly string[]): string[] => {
    const normalized = normalizeMachineIds(ids)
    const known = registry().listMachines().machines.map(machine => machine.id)
    const unknown = normalized.filter(id => !known.includes(id))
    if (unknown.length > 0) {
      throw new Error(`dsw: ${t('rpc.connUnknownMachine', {
        ids: unknown.join(', '),
        known: known.length > 0 ? known.join(', ') : t('rpc.connNoKnownMachines'),
      })}`)
    }
    return normalized
  }
  /** The `{ items }` shape the client half reads (ids only, never endpoints). */
  const connItems = (sessionId: string): { items: string[] } => ({ items: [...connStore().listFor(sessionId)] })

  /** The remote home directory: the login environment's HOME, else the spec cwd. */
  const remoteHome = async (id: string, signal?: AbortSignal): Promise<string> => {
    return sharedRemoteHome(requireConnection(id), signal)
  }

  const operatorCore = async (id: string, path: string, signal?: AbortSignal) => {
    try {
      return await hub().require(id, {
        path,
        policy: 'danger-full-access',
        ...(signal !== undefined ? { signal } : {}),
      })
    } catch (error) {
      if (isCoreMissingError(error)) return undefined
      throw error
    }
  }

  /**
   * Workspace used to authorize a preview path. The session cwd wins when it
   * routes to this machine; otherwise the machine's saved workspace.
   */
  const workspaceForPreview = (id: string, sessionId: string): string => {
    const fromSession = sessionId === '' ? undefined : sessionWorkspaceFor(ctx, sessionId, id)
    if (fromSession !== undefined && posix.isAbsolute(fromSession)) return fromSession
    const saved = registry().listMachines().machines.find(machine => machine.id === id)?.workspace
    if (saved === undefined || !posix.isAbsolute(saved)) {
      throw new Error(`dsw: ${t('rpc.previewDenied')}`)
    }
    return saved
  }
  /** Refuse paths outside the upload dir, the artifact dir, and recorded extras. */
  const assertPreviewPath = (id: string, sessionId: string, path: string): void => {
    const index = sessionId === '' ? { uploads: [] as readonly string[], artifacts: [] as readonly string[] } : sessionFileIndex(sessionId)
    const workspace = workspaceForPreview(id, sessionId)
    if (!previewPathAllowed(workspace, path, [...index.uploads, ...index.artifacts])) {
      throw new Error(`dsw: ${t('rpc.previewDenied')}`)
    }
  }
  /** Files and directories in one preview-tree level. */
  const listFiles = async (id: string, target: string, signal?: AbortSignal) => {
    if (!posix.isAbsolute(target)) throw new Error(`dsw: ${t('rpc.cannotList', { target })}`)
    const client = await operatorCore(id, target, signal)
    if (client !== undefined) return listRemoteFilesViaCore(client, target, maxEntries, signal)
    return listRemoteFiles(requireConnection(id), target, maxEntries, signal)
  }

  /** List one remote level: core RPC when a Linux core is up, else SFTP. */
  const listRemote = async (id: string, target: string | undefined, signal?: AbortSignal): Promise<WireListing> => {
    const connection = requireConnection(id)
    const resolvedTarget = target ?? await sharedRemoteHome(connection, signal)
    if (!posix.isAbsolute(resolvedTarget)) {
      throw new Error(`dsw: ${t('rpc.cannotList', { target: resolvedTarget })}`)
    }
    const home = await sharedRemoteHome(connection, signal)
    const client = await operatorCore(id, resolvedTarget, signal)
    if (client !== undefined) {
      return listRemoteLevelViaCore(client, resolvedTarget, maxEntries, { signal, home })
    }
    return listRemoteLevel(connection, resolvedTarget, maxEntries, {
      signal,
      home,
    })
  }

  /** Create one child directory: core RPC when fenced, SFTP when `off`. */
  const createRemoteDirectory = async (id: string, path: string, name: string, signal?: AbortSignal): Promise<string> => {
    if (!posix.isAbsolute(path)) throw new Error(`dsw: ${t('rpc.cannotCreate', { path: JSON.stringify(path) })}`)
    if (name.trim() === '' || name === '.' || name === '..' || /[/\\]/.test(name)) {
      throw new Error(`dsw: ${t('rpc.notSingleSegment', { name: JSON.stringify(name) })}`)
    }
    const target = posix.join(path, name)
    const connection = requireConnection(id)
    const client = await operatorCore(id, path, signal)
    if (client !== undefined) {
      try {
        await mkdirRemoteViaCore(client, path, name, signal)
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error)
        if (/EEXIST|exists/i.test(text)) throw new Error(`dsw: ${t('rpc.alreadyExists', { target })}`)
        throw error
      }
      return target
    }
    const sftp = await connection.getSftp(signal)
    const existing = await new Promise<Stats | undefined>((resolvePromise) => {
      sftp.lstat(target, (error, value) => { resolvePromise(error === undefined ? value : undefined) })
    })
    if (existing !== undefined) throw new Error(`dsw: ${t('rpc.alreadyExists', { target })}`)
    await new Promise<void>((resolvePromise, reject) => {
      sftp.mkdir(target, (error) => { if (error !== undefined) reject(error); else resolvePromise() })
    })
    return target
  }

  const dispatch = async (endpoint: string, payload: unknown, signal: AbortSignal): Promise<ChannelResult> => {
    try {
      switch (endpoint) {
        case 'connections.list': return { ok: true, value: registry().list() }
        case 'config.hosts': {
          // Re-reads ~/.ssh/config on every call; wildcards stay hidden.
          return { ok: true, value: registry().listConfigHosts() }
        }
        case 'config.probe': {
          // Reachability of one ssh-config alias. Does not save a machine.
          // A failure is an offline status, not an RPC error.
          const input = requirePayload(payload, isAliasPayload, 'config.probe')
          return { ok: true, value: await registry().probeConfigAlias(input.alias.trim(), signal) }
        }
        case 'connections.resolve': {
          const input = requirePayload(payload, isRecord, 'connections.resolve')
          const host = input.host
          if (!isString(host) || host.trim() === '') throw new Error('bad-request: host must be a non-empty string')
          const resolved = registry().resolveSshConfig(host.trim())
          return { ok: true, value: { ...resolved, alias: host.trim() } }
        }
        case 'connections.add': {
          const input = requirePayload(payload, isConnectionInput, 'connections.add')
          const added = registry().add(input)
          return { ok: true, value: added }
        }
        case 'connections.remove': {
          const input = requirePayload(payload, isIdPayload, 'connections.remove')
          const removed = registry().remove(input.id.trim())
          if (removed) {
            // Drop the connection's local route placeholders; stale ones would
            // route to a dead registry id on the next session resume.
            void rm(sshRoutePlaceholder(input.id.trim(), '/'), { recursive: true, force: true })
              .catch(() => undefined)
          }
          return { ok: true, value: { removed } }
        }
        case 'connections.test': {
          const input = requirePayload(payload, isConnectionInput, 'connections.test')
          const outcome = await registry().test(input)
          return outcome.ok ? { ok: true, value: { ok: true } } : wireError('connection-failed', outcome.message)
        }
        case 'machines.list': {
          const state = registry().listMachines()
          return { ok: true, value: state }
        }
        case 'machines.current': {
          const status = registry().status()
          const active = registry().getActive()
          return {
            ok: true,
            value: {
              currentId: status.currentId,
              activeSource: status.activeSource,
              machine: active === null ? null : registry().listMachines().machines.find(machine => machine.id === active.spec.id) ?? null,
            },
          }
        }
        case 'machines.setCurrent': {
          const input = requirePayload(payload, isIdPayload, 'machines.setCurrent')
          const okSet = registry().setCurrent(input.id.trim())
          if (!okSet) throw new Error('bad-request: machine not found')
          return { ok: true, value: { ok: true, ...registry().listMachines() } }
        }
        case 'machines.add': {
          const input = requirePayload(payload, isMachineInput, 'machines.add')
          const view = await registry().saveMachine(input)
          return { ok: true, value: { ok: true, machine: view, ...registry().listMachines() } }
        }
        case 'machines.remove': {
          const input = requirePayload(payload, isIdPayload, 'machines.remove')
          hub().close(input.id.trim())
          const removed = registry().remove(input.id.trim())
          if (removed) {
            // Drop the connection's local route placeholders; stale ones would
            // route to a dead registry id on the next session resume.
            void rm(sshRoutePlaceholder(input.id.trim(), '/'), { recursive: true, force: true })
              .catch(() => undefined)
            // REQ-I11 (ADR-0021 §2.3): a deleted machine must not stay "connected"
            // to any session. The store keeps id references only, so pruning them
            // here is the one place that can know the id is gone.
            connStore().retain(new Set(registry().listMachines().machines.map(machine => machine.id)))
          }
          return { ok: true, value: { ok: true, removed, ...registry().listMachines() } }
        }
        case 'machines.test': {
          const input = requirePayload(payload, isMachineInput, 'machines.test')
          const outcome = await registry().test(input)
          return outcome.ok ? { ok: true, value: { ok: true } } : wireError('connection-failed', outcome.message)
        }
        case 'hostkey.forget': {
          const input = requirePayload(payload, isHostKeyForgetPayload, 'hostkey.forget')
          let host = input.host
          let port = input.port
          if (host === undefined && input.id !== undefined) {
            const spec = registry().listMachines().machines.find(machine => machine.id === input.id)
            if (spec === undefined) throw new Error('bad-request: unknown machine id')
            host = spec.host
            port = spec.port
          }
          if (host === undefined || host.trim() === '') throw new Error('bad-request: host is required')
          const targetPort = port ?? 22
          const forgot = registry().forgetHostKey(host.trim(), targetPort)
          return { ok: true, value: { ok: true, forgot, host: host.trim(), port: targetPort } }
        }
        case 'status': {
          return { ok: true, value: registry().status() }
        }
        case 'conn.status': {
          // Tri-state snapshot (unknown/active/offline), served from the probe
          // cache or the live chain — never a network call itself.
          const input = requirePayload(payload, isIdPayload, 'conn.status')
          const status = registry().statusOf(input.id.trim())
          if (status === undefined) throw new Error('bad-request: unknown connection id')
          return { ok: true, value: status }
        }
        case 'conn.probe': {
          // Active verification: `echo ok` over the entry's live chain within a
          // bounded budget. A failure is an offline status, not an RPC error.
          const input = requirePayload(payload, isIdPayload, 'conn.probe')
          const status = await registry().probe(input.id.trim(), signal)
          if (status === undefined) throw new Error('bad-request: unknown connection id')
          return { ok: true, value: status }
        }
        case 'conn.reconnect': {
          // Failed-connection-cache root fix: dispose the poisoned live chain,
          // rebuild a fresh one, and probe it. A failure is an offline status,
          // not an RPC error.
          const input = requirePayload(payload, isIdPayload, 'conn.reconnect')
          hub().close(input.id.trim())
          const status = await registry().reconnect(input.id.trim(), signal)
          if (status === undefined) throw new Error('bad-request: unknown connection id')
          return { ok: true, value: status }
        }
        case 'browse.home': {
          const input = requirePayload(payload, isIdPayload, 'browse.home')
          return { ok: true, value: { path: await remoteHome(input.id.trim(), signal) } }
        }
        case 'browse.list': {
          const input = requirePayload(payload, isBrowsePayload, 'browse.list')
          return { ok: true, value: await listRemote(input.id.trim(), input.path, signal) }
        }
        case 'browse.files': {
          const input = requirePayload(payload, isPreviewListPayload, 'browse.files')
          const id = input.id.trim()
          const sessionId = input.sessionId?.trim() ?? ''
          assertPreviewPath(id, sessionId, input.path)
          return { ok: true, value: await listFiles(id, input.path, signal) }
        }
        case 'workspace.read':
        case 'browse.read': {
          const input = requirePayload(payload, isPreviewListPayload, 'browse.read')
          const id = input.id.trim()
          const sessionId = input.sessionId?.trim() ?? ''
          if (endpoint === 'workspace.read') {
            const agents = ctx.get('agents', false) as { get?: (id: string) => { session?: { header?: { cwd?: string } } } | undefined } | undefined
            const cwd = sessionId === '' ? undefined : agents?.get?.(sessionId)?.session?.header?.cwd
            if (!workspacePreviewAllowed(cwd, id, input.path)) throw new Error(`dsw: ${t('rpc.previewDenied')}`)
          } else {
            assertPreviewPath(id, sessionId, input.path)
          }
          try {
            const read = await readRemotePreviewFile(
              await requireConnection(id).getSftp(signal) as unknown as PreviewSftp,
              input.path,
              PREVIEW_MAX_BYTES,
            )
            if (!read.isFile) throw new Error(`dsw: ${t('rpc.previewNotFile')}`)
            return { ok: true, value: previewDocument(input.path, read) }
          } catch (error) {
            const message = messageOf(error)
            if (message.startsWith('dsw:') || message.startsWith('bad-request:')) throw error
            throw new Error(`dsw: ${t('rpc.previewRead')}`)
          }
        }
        case 'session.files': {
          const input = requirePayload(payload, isSessionConnListPayload, 'session.files')
          const index = sessionFileIndex(input.sessionId.trim())
          return { ok: true, value: { uploads: [...index.uploads], artifacts: [...index.artifacts] } }
        }
        case 'browse.mkdir': {
          const input = requirePayload(payload, isRecord, 'browse.mkdir')
          if (!isString(input.id) || !isString(input.path) || !isString(input.name)) {
            throw new Error('bad-request: browse.mkdir needs id, path, and name')
          }
          const created = await createRemoteDirectory(input.id.trim(), input.path, input.name, signal)
          return { ok: true, value: { path: created } }
        }
        case 'session.route': {
          // The host's session service `mkdir`s the project directory through
          // `node:fs`, so an `ssh://` cwd can never pass; hand the client a
          // LOCAL placeholder instead, which both sides translate back into
          // the registry route (see transport.ts).
          const input = requirePayload(payload, isSessionRoutePayload, 'session.route')
          requireConnection(input.id.trim())
          const placeholder = sshRoutePlaceholder(input.id.trim(), input.path)
          await mkdir(placeholder, { recursive: true })
          // R4 flow write-back: the picked remote directory becomes the
          // machine's workspace, so the per-session prompt shows the
          // SELECTION rather than the session's default remote cwd. Called on
          // the exact connection id (not the active machine): the picked
          // connection may not be current, and setActiveWorkspace would write
          // onto the wrong record.
          registry().setMachineWorkspace(input.id.trim(), input.path)
          return { ok: true, value: { cwd: placeholder } }
        }
        case 'local.pickNative': {
          // One OS folder chooser on the host display — faster than walking
          // the browse list for local workspaces. Null means the operator
          // cancelled.
          const path = await pickNativeDirectory(signal)
          return { ok: true, value: { path } }
        }
        case 'session.ws.list': {
          const input = requirePayload(payload, isRecord, 'session.ws.list')
          if (!isString(input.sessionId) || input.sessionId.trim() === '') {
            throw new Error('bad-request: session.ws.list needs sessionId')
          }
          // REQ-I32: the panel may open before the first prompt assembly. When
          // the client names the session cwd, inherit workspace defaults first
          // (no-op when the session already has explicit side directories).
          if (isString(input.cwd) && input.cwd.trim() !== '') {
            sides().inheritWorkspaceDefaults(input.sessionId, input.cwd)
          }
          return { ok: true, value: { items: sides().listFor(input.sessionId) } }
        }
        case 'session.ws.add': {
          const input = requirePayload(payload, isSideWorkspaceAddPayload, 'session.ws.add')
          // R5: a remote side workspace must name a REGISTERED machine — and the
          // check runs BEFORE the attach persists anything (an unknown machine
          // must never leave a record behind). Every remote spelling (the
          // ssh:// root AND the local placeholder trees) canonicalizes to the
          // same ssh://<id>/<posix> root key, so the attach stores exactly the
          // record sideWorkspaceOf would match for that path.
          // i18n (t15-r2): the user-visible validation errors of `attach`
          // (session-workspaces.ts id/sessionId/path) are re-checked HERE with
          // keyed messages in the host language, so the client never sees the
          // class-level English fallback; the attach call itself keeps its
          // internal English messages as an unreachable-in-practice fallback.
          if ((input.id ?? '').trim() === '') throw new Error(`dsw: ${t('rpc.sideWsIdEmpty')}`)
          if (input.sessionId.trim() === '') throw new Error(`dsw: ${t('rpc.sideWsSessionEmpty')}`)
          let attachPath = input.path
          if (input.kind === 'remote') {
            const rootKey = remoteSideRootKey(input.path)
            if (rootKey === null) {
              throw new Error(`dsw: ${t('rpc.sideWsPathRemote', { path: JSON.stringify(input.path) })}`)
            }
            requireRemoteMachine(rootKey)
            attachPath = rootKey
          } else if (normalizeSideRootKey('local', input.path) === null) {
            throw new Error(`dsw: ${t('rpc.sideWsPathLocal', { path: JSON.stringify(input.path) })}`)
          }
          const item = sides().attach(input.sessionId, {
            ...(input.id !== undefined ? { id: input.id } : {}),
            kind: input.kind,
            path: attachPath,
            ...(input.label !== undefined ? { label: input.label } : {}),
          })
          return { ok: true, value: { item } }
        }
        case 'session.ws.update': {
          const input = requirePayload(payload, isSideWorkspaceUpdatePayload, 'session.ws.update')
          const updated = sides().update(input.rootKey, {
            ...(input.label !== undefined ? { label: input.label } : {}),
          })
          if (!updated) throw new Error('bad-request: session.ws.update names an unknown root')
          return { ok: true, value: { item: sides().get(input.rootKey) } }
        }
        case 'session.ws.remove': {
          const input = requirePayload(payload, isSideWorkspaceKeyPayload, 'session.ws.remove')
          if (!isString(input.sessionId) || input.sessionId.trim() === '') {
            throw new Error('bad-request: session.ws.remove needs sessionId')
          }
          return { ok: true, value: { removed: sides().detach(input.sessionId, input.rootKey) } }
        }
        case 'session.ws.defaultState': {
          const input = requirePayload(payload, isSessionConnListPayload, 'session.ws.defaultState')
          const workspacePath = sessionWorkspacePathOf(ctx, sides(), input.sessionId)
          if (workspacePath === undefined) {
            return { ok: true, value: { available: false, matches: false, workspaceKey: null, items: [] } }
          }
          return {
            ok: true,
            value: {
              available: true,
              matches: sides().sessionSidesMatchWorkspaceDefaults(input.sessionId, workspacePath),
              workspaceKey: normalizeWorkspaceKey(workspacePath),
              items: sides().listWorkspaceDefaults(workspacePath),
            },
          }
        }
        case 'session.ws.setDefault': {
          // The client sends only sessionId. The side-root list and workspace
          // key are read on the server so a stale panel cannot write the wrong
          // defaults, and a session that left blank while the panel was open
          // still writes only this session's current list.
          const input = requirePayload(payload, isSessionConnListPayload, 'session.ws.setDefault')
          const workspacePath = sessionWorkspacePathOf(ctx, sides(), input.sessionId)
          if (workspacePath === undefined) {
            throw new Error(`dsw: ${t('rpc.sideWsNoWorkspace')}`)
          }
          const items = sides().setWorkspaceDefaultsFromSession(input.sessionId, workspacePath)
          return {
            ok: true,
            value: {
              items,
              matches: true,
              workspaceKey: normalizeWorkspaceKey(workspacePath),
            },
          }
        }
        case 'workspace.sides.set': {
          // REQ-I32: immediately replace a workspace's live default side
          // directories. The picker stages instead (`workspace.sides.stage`)
          // so a failed create cannot overwrite the previous list.
          const input = requirePayload(payload, isWorkspaceSidesSetPayload, 'workspace.sides.set')
          if (normalizeWorkspaceKey(input.workspacePath) === null) {
            throw new Error(`dsw: ${t('rpc.workspacePathInvalid', { path: JSON.stringify(input.workspacePath) })}`)
          }
          return { ok: true, value: { items: sides().setWorkspaceDefaults(input.workspacePath, normalizeWorkspaceSideFolders(input.folders)) } }
        }
        case 'workspace.sides.stage': {
          // REQ-I32: stage extras without replacing live defaults. The first
          // new session commits the staged list; a failed create leaves the
          // previous workspace defaults in place.
          const input = requirePayload(payload, isWorkspaceSidesStagePayload, 'workspace.sides.stage')
          if (normalizeWorkspaceKey(input.workspacePath) === null) {
            throw new Error(`dsw: ${t('rpc.workspacePathInvalid', { path: JSON.stringify(input.workspacePath) })}`)
          }
          return { ok: true, value: { items: sides().stageWorkspaceDefaults(input.workspacePath, normalizeWorkspaceSideFolders(input.folders), input.operationId) } }
        }
        case 'workspace.sides.abort': {
          const input = requirePayload(payload, isWorkspaceSidesOperationPayload, 'workspace.sides.abort')
          return { ok: true, value: { aborted: sides().abortStagedWorkspaceDefaults(input.operationId) } }
        }
        case 'workspace.sides.commit': {
          const input = requirePayload(payload, isWorkspaceSidesOperationPayload, 'workspace.sides.commit')
          return { ok: true, value: { items: sides().commitStagedWorkspaceDefaults(input.operationId, input.sessionId) } }
        }
        case 'session.conn.list': {
          // REQ-I11: the session's CONNECTED machine ids — `{ items: string[] }`
          // exactly; the client panel is written against this shape.
          const input = requirePayload(payload, isSessionConnListPayload, 'session.conn.list')
          return { ok: true, value: connItems(input.sessionId.trim()) }
        }
        case 'session.conn.connect': {
          // One panel toggle ON. It writes the store directly (no ping): the
          // store is the single session truth, and the client already has
          // `conn.probe` for connectivity display. Machine ids are validated
          // against the registry — the same universe `sw_connect` accepts.
          const input = requirePayload(payload, isSessionConnIdPayload, 'session.conn.connect')
          const [id] = requireRegisteredMachines([input.id])
          if (id === undefined) throw new Error(`dsw: ${t('rpc.connMachineEmpty')}`)
          connStore().connect(input.sessionId.trim(), id)
          warmup(id)
          return { ok: true, value: connItems(input.sessionId.trim()) }
        }
        case 'session.conn.disconnect': {
          const input = requirePayload(payload, isSessionConnIdPayload, 'session.conn.disconnect')
          const [id] = requireRegisteredMachines([input.id])
          if (id === undefined) throw new Error(`dsw: ${t('rpc.connMachineEmpty')}`)
          connStore().disconnect(input.sessionId.trim(), id)
          return { ok: true, value: connItems(input.sessionId.trim()) }
        }
        case 'session.conn.set': {
          // The replace form (same semantics as `sw_connect(machines: …)`),
          // including `ids: []` = disconnect everything.
          const input = requirePayload(payload, isSessionConnSetPayload, 'session.conn.set')
          const ids = requireRegisteredMachines(input.ids)
          const sessionId = input.sessionId.trim()
          const previously = new Set(connStore().listFor(sessionId))
          connStore().set(sessionId, ids)
          // REQ-I14: only the NEWLY connected machines warm up — re-setting an
          // already-connected set must not re-upload the artifact.
          for (const id of ids) {
            if (!previously.has(id)) warmup(id)
          }
          return { ok: true, value: connItems(sessionId) }
        }
        case 'experimental.get': {
          // REQ-I31: the experimental toggles for the settings page —
          // `{ switchMachine }` plus the tool-row gate diagnostics. Default
          // OFF in every fresh install.
          const value = ctx.get('experimentalToggles', false)
          if (value === undefined) throw new Error(`dsw: ${t('rpc.experimentalStoreMissing')}`)
          return {
            ok: true,
            value: {
              switchMachine: value.switchMachine(),
              ...(typeof value.gateState === 'function' ? { gate: value.gateState() } : {}),
            },
          }
        }
        case 'experimental.set': {
          const input = requirePayload(payload, isExperimentalSetPayload, 'experimental.set')
          const value = ctx.get('experimentalToggles', false)
          if (value === undefined) throw new Error(`dsw: ${t('rpc.experimentalStoreMissing')}`)
          value.setSwitchMachine(input.switchMachine)
          return { ok: true, value: { switchMachine: value.switchMachine() } }
        }
        case 'core.status': {
          const input = requirePayload(payload, isIdPayload, 'core.status')
          const id = input.id.trim()
          requireConnection(id)
          // BUG-6: one source of truth (`CoreHub.status` probes the installed
          // artifact). Probing here as well could only disagree with itself.
          return { ok: true, value: await hub().status(id, signal) }
        }
        case 'core.deploy': {
          const input = requirePayload(payload, isIdPayload, 'core.deploy')
          const id = input.id.trim()
          const connection = requireConnection(id)
          const view = await deployCore(connection as unknown as SshTransport, { signal })
          if (view.ok) forgetCoreEffect(id)
          hub().close(id)
          return { ok: true, value: view }
        }
        default:
          throw new Error(`bad-request: unknown endpoint ${JSON.stringify(endpoint)}`)
      }
    } catch (error) {
      const message = messageOf(error)
      const code = message.startsWith('bad-request:') ? 'bad-request' : 'connection-failed'
      return wireError(code, message.replace(/^bad-request: /u, ''))
    }
  }

  // The channel rides the official shared `/api` transport as exact Fetch
  // routes. `connection.fetch.register` only touches the Connection service's
  // own effect scope — it never reads `owner.webServer`, which is what killed
  // the old standalone `/dsw` channel on this line (F1/F2: see
  // `./web-channel.ts` and `docs/rounds/R18-F2-dsw-405.md`). A host without a
  // web transport therefore just never serves these routes; nothing to guard.
  //
  // Registration happens per endpoint and is REVERSIBLE: the returned disposer
  // is bound to this context through `ctx.effect`. A reload that leaves the
  // Connection service (and thus the previous routes) alive hits the registry's
  // duplicate-path guard instead of throwing out of `apply` — the survivor is
  // the same stateless route and reads `liveDispatch`, so it already serves this
  // apply's handler.
  for (const endpoint of CHANNEL_ENDPOINTS) {
    liveDispatch.set(endpoint, dispatch)
    const route = channelRouteOf(endpoint, (name) => liveDispatch.get(name))
    ctx.effect(() => {
      try {
        return ctx.connection.fetch.register(route)
      } catch (error) {
        if (!isAlreadyRegistered(error)) throw error
        ctx.logger.debug(`dsw: ${route.path} was already registered; serving the new dispatch through it`)
        // The surviving registration owns the route; this apply adds nothing to
        // dispose (the route reads `liveDispatch`, so it is already current).
        return async () => {}
      }
    }, `dsw: ${route.path}`)
  }
  registerWorkspaceTools(
    ctx,
    registry,
    () => ctx.get('sideWorkspaces', false) as SessionSideWorkspaceStore | undefined,
    () => ctx.get('sessionConnections', false) as SessionConnectionsFace | undefined,
  )
}
