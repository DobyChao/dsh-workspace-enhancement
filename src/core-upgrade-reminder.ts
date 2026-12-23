/**
 * UX-21: once per agent turn, remind the model when a remote tool call ran
 * against a machine whose dsh-core is older than the bundled artifact but
 * still on the accepted major.minor line.
 *
 * Detection uses a probed/known version only: missing, rejected, or already
 * current cores stay silent. The reminder is appended to model-facing
 * `content` and never rewrites the schema-validated `value`.
 *
 * Rate limit keys on `(sessionId, turn)` from the host `turnBoundary`
 * projection (`lastTurn`), with a session-log fallback. A new user turn
 * therefore gets a fresh allowance; parallel calls in the same turn share one.
 *
 * @module dsh-workspace-enhancement/core-upgrade-reminder
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { PostToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { coreHubOf } from './core-hub.ts'
import { CORE_ARTIFACT_VERSION, coreVersionAccepted } from './core-protocol.ts'
import { modelPrompt } from './model-prompts.ts'
import { effectiveCwdOf, sessionProjectionsOf } from './remote-policy.ts'
import { cachedCoreEffect, rememberCoreEffect } from './remote-component-context.ts'
import { remoteRouteFromCwd } from './transport.ts'

/** Tools whose default target is the session cwd (mixed fs / subprocess). */
const CWD_ROUTED_TOOLS = new Set([
  'read',
  'write',
  'edit',
  'glob',
  'grep',
  'bash',
  'list_dir',
  'delete',
  'move',
  'apply_patch',
  'str_replace',
  'sw_status',
])

const PATH_KEYS = new Set([
  'path',
  'file_path',
  'filePath',
  'workdir',
  'cwd',
  'directory',
  'target',
  'source',
  'destination',
  'old_path',
  'new_path',
  'oldPath',
  'newPath',
])

/** One machine whose known core is accepted but not the bundled version. */
export interface OutdatedCoreFact {
  id: string
  found: string
}

/**
 * A probed version is an outdated-but-compatible core when it exists, the
 * version gate accepts it, and it is not the binary this plugin ships.
 */
export function isOutdatedCompatibleCore(
  version: string | undefined,
  shipped: string = CORE_ARTIFACT_VERSION,
): boolean {
  if (version === undefined) return false
  const found = version.trim()
  if (found === '') return false
  if (!coreVersionAccepted(found, shipped)) return false
  return found !== shipped
}

/** English model-facing reminder. Empty when there is nothing to say. */
export function renderCoreUpgradeReminder(
  facts: readonly OutdatedCoreFact[],
  shipped: string = CORE_ARTIFACT_VERSION,
): string {
  if (facts.length === 0) return ''
  if (facts.length === 1) {
    const fact = facts[0]!
    return modelPrompt('coreUpgradeReminder', { id: fact.id, found: fact.found, expected: shipped })
  }
  const machines = facts.map(fact => `\`${fact.id}\` (${fact.found})`).join(', ')
  return modelPrompt('coreUpgradeReminderMany', { machines, expected: shipped })
}

/**
 * Append the reminder as a trailing text block. The original blocks stay in
 * order so a structured renderer output remains intact.
 */
export function contentWithUpgradeReminder(
  content: readonly ContentBlock[],
  reminder: string,
): ContentBlock[] {
  if (reminder === '') return [...content]
  if (content.some(block => block.type === 'text' && block.text.includes(reminder))) {
    return [...content]
  }
  return [...content, { type: 'text', text: reminder }]
}

/** Session + turn identity used to allow one reminder per agent turn. */
export interface TurnIdentity {
  sessionId: string
  turn: number
}

/**
 * At most one successful claim per `(sessionId, turn)`. A later turn on the
 * same session claims again. Claims are synchronous so parallel tool calls
 * in one turn cannot both win.
 */
export class TurnReminderGate {
  private readonly seen = new Map<string, number>()

  claim(identity: TurnIdentity): boolean {
    const previous = this.seen.get(identity.sessionId)
    if (previous === identity.turn) return false
    this.seen.set(identity.sessionId, identity.turn)
    return true
  }

  /** Test isolation. */
  clear(): void {
    this.seen.clear()
  }
}

interface AgentFace {
  readonly id?: string
  readonly session?: {
    readonly header?: { readonly cwd?: string; readonly id?: string }
    snapshotEvents?: () => readonly SessionEventFace[]
    ownEvents?: () => readonly SessionEventFace[]
  }
}

interface SessionEventFace {
  readonly type?: string
  readonly data?: { readonly turn?: number }
}

/** Leaf session id of one tool execution. */
export function sessionIdOfToolExec(exec: Pick<ToolExecution, 'agent'>): string | undefined {
  const agent = exec.agent as AgentFace | undefined
  const headerId = agent?.session?.header?.id
  if (typeof headerId === 'string' && headerId !== '') return headerId
  if (typeof agent?.id === 'string' && agent.id !== '') return agent.id
  return undefined
}

/** Effective cwd of the calling session (projection first, header fallback). */
export function sessionCwdOfToolExec(ctx: Context | undefined, exec: Pick<ToolExecution, 'agent'>): string | undefined {
  const agent = exec.agent as AgentFace | undefined
  const headerCwd = agent?.session?.header?.cwd
  if (ctx === undefined) return headerCwd
  return effectiveCwdOf(sessionProjectionsOf(ctx), agent?.session, headerCwd)
}

/**
 * Current agent turn. Prefers the host `turnBoundary.lastTurn` projection;
 * otherwise walks the session log for the latest `turn/start`. Unknown → 0.
 */
export function turnOfToolExec(ctx: Context | undefined, exec: Pick<ToolExecution, 'agent'>): number {
  const agent = exec.agent as AgentFace | undefined
  const session = agent?.session
  if (ctx !== undefined && session !== undefined) {
    const state = sessionProjectionsOf(ctx)?.stateOf(session, 'turnBoundary')
    if (state !== null && typeof state === 'object' && typeof (state as { lastTurn?: unknown }).lastTurn === 'number') {
      return (state as { lastTurn: number }).lastTurn
    }
  }
  const events = session?.snapshotEvents?.() ?? session?.ownEvents?.()
  if (events !== undefined) {
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type === 'turn/start' && typeof event.data?.turn === 'number') return event.data.turn
    }
  }
  return 0
}

function addRouteId(ids: Set<string>, value: string): void {
  const route = remoteRouteFromCwd(value)
  if (route !== null) ids.add(route.connectionId)
}

function argRecord(args: unknown): Record<string, unknown> | undefined {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return undefined
  return args as Record<string, unknown>
}

function stringArg(args: unknown, key: string): string | undefined {
  const value = argRecord(args)?.[key]
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function walkRouteStrings(value: unknown, ids: Set<string>): void {
  if (typeof value === 'string') {
    addRouteId(ids, value)
    return
  }
  if (Array.isArray(value)) {
    for (const entry of value) walkRouteStrings(entry, ids)
    return
  }
  if (value === null || typeof value !== 'object') return
  for (const child of Object.values(value as Record<string, unknown>)) {
    walkRouteStrings(child, ids)
  }
}

function pathRouteIds(args: unknown): string[] {
  const rec = argRecord(args)
  if (rec === undefined) return []
  const ids = new Set<string>()
  for (const key of PATH_KEYS) {
    const value = rec[key]
    if (typeof value === 'string') addRouteId(ids, value)
  }
  return [...ids]
}

function hasPathLikeArgument(args: unknown): boolean {
  const rec = argRecord(args)
  if (rec === undefined) return false
  return Object.keys(rec).some(key => PATH_KEYS.has(key))
}

function uniqueIds(ids: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const id of ids) {
    if (id === '' || id === 'local' || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

/**
 * Machine ids this tool call actually routes to. Local calls return an empty
 * list. An explicit server, machine, or `ssh://` path is the whole decision;
 * the session cwd is used only when the tool has no other target.
 */
export function remoteMachineIdsOfToolCall(input: {
  name: string
  arguments: unknown
  sessionCwd?: string | undefined
}): string[] {
  const args = input.arguments
  const sessionRoute = remoteRouteFromCwd(input.sessionCwd)

  if (input.name === 'sw_exec') {
    const server = stringArg(args, 'server')
    if (server === 'local') return []
    const workdir = stringArg(args, 'workdir')
    const workdirRoute = workdir === undefined ? null : remoteRouteFromCwd(workdir)
    // `resolveSwExecCwd`: an `ssh://` workdir names its own machine.
    if (workdirRoute !== null) return [workdirRoute.connectionId]
    if (server !== undefined) return [server]
    return sessionRoute === null ? [] : [sessionRoute.connectionId]
  }

  if (input.name === 'sw_connect') {
    const machines = argRecord(args)?.machines
    if (!Array.isArray(machines)) return []
    return uniqueIds(machines.filter((entry): entry is string => typeof entry === 'string'))
  }

  if (input.name === 'sw_use_machine') {
    const machine = stringArg(args, 'machine')
    return machine === undefined || machine === 'local' ? [] : [machine]
  }

  // bash / sw_status stay on the session machine; another server is a refusal
  // or a different tool, not a second target of this call.
  if (input.name === 'bash' || input.name === 'sw_status') {
    return sessionRoute === null ? [] : [sessionRoute.connectionId]
  }

  // Mixed fs: a machine-bearing path binds to ITS machine; cwd only selects
  // the world for machine-less paths.
  const pathIds = pathRouteIds(args)
  if (pathIds.length > 0) return uniqueIds(pathIds)

  const cwdBound = CWD_ROUTED_TOOLS.has(input.name) || hasPathLikeArgument(args)
  if (cwdBound && sessionRoute !== null) return [sessionRoute.connectionId]

  const walked = new Set<string>()
  walkRouteStrings(args, walked)
  return uniqueIds([...walked])
}

/** Known core version for one machine, or `undefined` when none is known. */
export type CoreVersionLookup = (connectionId: string) => Promise<string | undefined> | string | undefined

export interface ReminderDecisionInput {
  name: string
  arguments: unknown
  sessionCwd?: string | undefined
  sessionId: string
  turn: number
  lookupVersion: CoreVersionLookup
  gate: TurnReminderGate
  shipped?: string
}

/**
 * Decide whether this call should carry the reminder. Does not mutate the
 * tool result; the installer appends {@link renderCoreUpgradeReminder}.
 */
export async function outdatedCoresForToolCall(input: ReminderDecisionInput): Promise<OutdatedCoreFact[]> {
  const shipped = input.shipped ?? CORE_ARTIFACT_VERSION
  const machineIds = remoteMachineIdsOfToolCall({
    name: input.name,
    arguments: input.arguments,
    sessionCwd: input.sessionCwd,
  })
  if (machineIds.length === 0) return []
  const facts: OutdatedCoreFact[] = []
  for (const id of machineIds) {
    const version = await input.lookupVersion(id)
    if (!isOutdatedCompatibleCore(version, shipped) || version === undefined) continue
    facts.push({ id, found: version.trim() })
  }
  if (facts.length === 0) return []
  if (!input.gate.claim({ sessionId: input.sessionId, turn: input.turn })) return []
  return facts
}

async function defaultVersionLookup(ctx: Context, connectionId: string): Promise<string | undefined> {
  const cached = cachedCoreEffect(connectionId)
  if (cached !== undefined) {
    if (!cached.ok) return undefined
    return cached.version
  }
  const hub = coreHubOf(ctx)
  if (hub === undefined) return undefined
  const live = hub.peek(connectionId)
  if (live !== undefined) {
    try {
      const hello = await live.hello(undefined, { cached: true })
      if (typeof hello.version === 'string' && hello.version !== '') return hello.version
    } catch {
      // Fall through to the on-disk status probe.
    }
  }
  try {
    const view = await hub.status(connectionId)
    rememberCoreEffect(connectionId, view)
    if (!view.ok) return undefined
    return view.version
  } catch {
    return undefined
  }
}

function reminderContentOf(
  decision: PostToolDecision,
  result: Readonly<ToolExecutionResult>,
): readonly ContentBlock[] {
  if (decision.kind === 'accept' && decision.content !== undefined) return decision.content
  return result.content
}

/**
 * Install the `tools/post-execute` listener. No-ops when the host context
 * cannot subscribe (unit-test fakes that only stub `tools.register`).
 */
export function installCoreUpgradeReminder(
  ctx: Context,
  options: {
    lookupVersion?: CoreVersionLookup
    gate?: TurnReminderGate
    shipped?: string
  } = {},
): void {
  if (typeof ctx.on !== 'function') return
  const gate = options.gate ?? new TurnReminderGate()
  const lookup = options.lookupVersion ?? ((id: string) => defaultVersionLookup(ctx, id))
  ctx.effect(() => ctx.on('tools/post-execute' as never, (async (
    exec: ToolExecution,
    result: Readonly<ToolExecutionResult>,
    next: () => Promise<PostToolDecision>,
  ) => {
    const downstream = await next()
    try {
      if (downstream.kind !== 'accept') return downstream
      const sessionId = sessionIdOfToolExec(exec) ?? 'unknown'
      const facts = await outdatedCoresForToolCall({
        name: exec.name,
        arguments: exec.arguments,
        sessionCwd: sessionCwdOfToolExec(ctx, exec),
        sessionId,
        turn: turnOfToolExec(ctx, exec),
        lookupVersion: lookup,
        gate,
        ...(options.shipped !== undefined ? { shipped: options.shipped } : {}),
      })
      const reminder = renderCoreUpgradeReminder(facts, options.shipped ?? CORE_ARTIFACT_VERSION)
      if (reminder === '') return downstream
      // A downstream value replacement cannot also replace content.
      if (Object.hasOwn(downstream, 'value')) return downstream
      return {
        ...downstream,
        content: contentWithUpgradeReminder(reminderContentOf(downstream, result), reminder),
      }
    } catch (error) {
      ctx.logger?.warn?.(`dsw: core upgrade reminder skipped: ${error instanceof Error ? error.message : String(error)}`)
      return downstream
    }
  }) as never), 'dsw core upgrade reminder')
}
