/**
 * UX-21: outdated-but-compatible remote cores attach one upgrade reminder
 * per agent turn on remote tool results, without rewriting structured values.
 * @module test/ux-21-core-upgrade-reminder
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { PostToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { CORE_ARTIFACT_VERSION } from '../src/core-protocol.ts'
import {
  TurnReminderGate,
  contentWithUpgradeReminder,
  installCoreUpgradeReminder,
  isOutdatedCompatibleCore,
  outdatedCoresForToolCall,
  remoteMachineIdsOfToolCall,
  renderCoreUpgradeReminder,
  turnOfToolExec,
} from '../src/core-upgrade-reminder.ts'

const SHIPPED = CORE_ARTIFACT_VERSION
const OLDER_PATCH = SHIPPED.replace(/\.(\d+)$/u, (_match, patch: string) => `.${Math.max(0, Number(patch) - 1)}`)

function textResult(text: string, value: unknown = text): ToolExecutionResult {
  return {
    isError: false,
    value: value as ToolExecutionResult extends { value: infer V } ? V : never,
    content: [{ type: 'text', text }],
  }
}

function objectResult(): ToolExecutionResult {
  const value = { kind: 'foreground', exitCode: 0, stdout: { text: 'ok', truncated: false } }
  return {
    isError: false,
    value,
    content: [{ type: 'text', text: 'ok' }],
  }
}

test('UX-21: outdated compatible core is accepted and different from the shipped artifact', () => {
  assert.equal(isOutdatedCompatibleCore(OLDER_PATCH, SHIPPED), true)
  assert.equal(isOutdatedCompatibleCore(SHIPPED, SHIPPED), false)
  assert.equal(isOutdatedCompatibleCore(undefined, SHIPPED), false)
  assert.equal(isOutdatedCompatibleCore('', SHIPPED), false)
  assert.equal(isOutdatedCompatibleCore('0.1.9', SHIPPED), false, 'cross-line is rejected, not reminded')
  assert.equal(isOutdatedCompatibleCore('not-a-version', SHIPPED), false)
})

test('UX-21: remote routing covers cwd tools, ssh:// paths, and sw_* targets', () => {
  assert.deepEqual(
    remoteMachineIdsOfToolCall({ name: 'read', arguments: { path: 'README.md' }, sessionCwd: 'ssh://c1/home/u/proj' }),
    ['c1'],
  )
  assert.deepEqual(
    remoteMachineIdsOfToolCall({ name: 'grep', arguments: { pattern: 'x' }, sessionCwd: 'ssh://c1/home/u/proj' }),
    ['c1'],
  )
  assert.deepEqual(
    remoteMachineIdsOfToolCall({ name: 'bash', arguments: { command: 'ls' }, sessionCwd: 'ssh://c1/home/u/proj' }),
    ['c1'],
  )
  assert.deepEqual(
    remoteMachineIdsOfToolCall({ name: 'sw_exec', arguments: { server: 'c2', command: 'uname' }, sessionCwd: '/tmp/local' }),
    ['c2'],
  )
  assert.deepEqual(
    remoteMachineIdsOfToolCall({
      name: 'sw_exec',
      arguments: { server: 'target', command: 'pwd' },
      sessionCwd: 'ssh://cwd/proj',
    }),
    ['target'],
    'an explicit sw_exec server is the whole target; the session cwd is not also collected',
  )
  assert.deepEqual(
    remoteMachineIdsOfToolCall({
      name: 'read',
      arguments: { path: 'ssh://c3/var/log/syslog' },
      sessionCwd: 'ssh://c1/proj',
    }),
    ['c3'],
    'a machine-bearing file path binds to its own machine',
  )
  assert.deepEqual(
    remoteMachineIdsOfToolCall({
      name: 'read',
      arguments: { path: 'ssh://c3/var/log/syslog' },
      sessionCwd: '/tmp/local',
    }),
    ['c3'],
  )
  assert.deepEqual(
    remoteMachineIdsOfToolCall({ name: 'sw_connect', arguments: { machines: ['c1', 'c2'] } }),
    ['c1', 'c2'],
  )
})

test('UX-21: local tool calls never resolve a remote machine', () => {
  assert.deepEqual(
    remoteMachineIdsOfToolCall({ name: 'read', arguments: { path: 'README.md' }, sessionCwd: '/tmp/local' }),
    [],
  )
  assert.deepEqual(
    remoteMachineIdsOfToolCall({ name: 'sw_exec', arguments: { server: 'local', command: 'ls' }, sessionCwd: 'ssh://c1/proj' }),
    [],
  )
  assert.deepEqual(
    remoteMachineIdsOfToolCall({ name: 'web_search', arguments: { query: 'dsh' }, sessionCwd: '/tmp/local' }),
    [],
  )
})

test('UX-21: reminder text names running vs bundled versions and stays English', () => {
  const text = renderCoreUpgradeReminder([{ id: 'c1', found: OLDER_PATCH }], SHIPPED)
  assert.match(text, /c1/)
  assert.match(text, new RegExp(OLDER_PATCH.replaceAll('.', '\\.')))
  assert.match(text, new RegExp(SHIPPED.replaceAll('.', '\\.')))
  assert.match(text, /sw_connect/)
  assert.equal(/[\u4e00-\u9fff]/u.test(text), false)
})

test('UX-21: structured tool values stay valid when the reminder is appended to content', () => {
  const result = objectResult()
  const reminder = renderCoreUpgradeReminder([{ id: 'c1', found: OLDER_PATCH }], SHIPPED)
  const content = contentWithUpgradeReminder(result.content, reminder)
  assert.deepEqual(result.value, { kind: 'foreground', exitCode: 0, stdout: { text: 'ok', truncated: false } })
  assert.equal(content[0]?.type, 'text')
  assert.equal((content[0] as { text: string }).text, 'ok')
  assert.equal(content.at(-1)?.type, 'text')
  assert.match((content.at(-1) as { text: string }).text, /sw_connect/)
})

test('UX-21: first remote call in a turn reminds; the second does not; the next turn can remind again', async () => {
  const gate = new TurnReminderGate()
  const lookup = async (id: string) => (id === 'c1' ? OLDER_PATCH : SHIPPED)
  const base = {
    name: 'read',
    arguments: { path: 'README.md' },
    sessionCwd: 'ssh://c1/proj',
    sessionId: 's1',
    lookupVersion: lookup,
    gate,
    shipped: SHIPPED,
  }
  const first = await outdatedCoresForToolCall({ ...base, turn: 1 })
  assert.deepEqual(first, [{ id: 'c1', found: OLDER_PATCH }])
  const second = await outdatedCoresForToolCall({ ...base, turn: 1 })
  assert.deepEqual(second, [])
  const nextTurn = await outdatedCoresForToolCall({ ...base, turn: 2 })
  assert.deepEqual(nextTurn, [{ id: 'c1', found: OLDER_PATCH }])
})

test('UX-21: up-to-date, missing, and rejected cores never remind', async () => {
  const gate = new TurnReminderGate()
  const call = (version: string | undefined) => outdatedCoresForToolCall({
    name: 'read',
    arguments: { path: 'README.md' },
    sessionCwd: 'ssh://c1/proj',
    sessionId: 's1',
    turn: 1,
    lookupVersion: async () => version,
    gate,
    shipped: SHIPPED,
  })
  assert.deepEqual(await call(SHIPPED), [])
  assert.deepEqual(await call(undefined), [])
  assert.deepEqual(await call('0.1.9'), [])
})

test('UX-21: sw_exec to a current server does not spend the turn reminder owed to the outdated cwd', async () => {
  const gate = new TurnReminderGate()
  const lookup = async (id: string) => (id === 'cwd' ? OLDER_PATCH : SHIPPED)
  const session = {
    sessionCwd: 'ssh://cwd/proj',
    sessionId: 's-cross',
    lookupVersion: lookup,
    gate,
    shipped: SHIPPED,
    turn: 1,
  }
  assert.deepEqual(
    remoteMachineIdsOfToolCall({
      name: 'sw_exec',
      arguments: { server: 'target', command: 'pwd' },
      sessionCwd: session.sessionCwd,
    }),
    ['target'],
  )
  const cross = await outdatedCoresForToolCall({
    ...session,
    name: 'sw_exec',
    arguments: { server: 'target', command: 'pwd' },
  })
  assert.deepEqual(cross, [], 'the current explicit server must not inherit the cwd reminder')
  const cwdRead = await outdatedCoresForToolCall({
    ...session,
    name: 'read',
    arguments: { path: 'README.md' },
  })
  assert.deepEqual(cwdRead, [{ id: 'cwd', found: OLDER_PATCH }])
})

test('UX-21: sw_exec to an outdated server reminds even when the session cwd is current', async () => {
  const facts = await outdatedCoresForToolCall({
    name: 'sw_exec',
    arguments: { server: 'target', command: 'pwd' },
    sessionCwd: 'ssh://cwd/proj',
    sessionId: 's-reverse',
    turn: 1,
    lookupVersion: async (id: string) => (id === 'target' ? OLDER_PATCH : SHIPPED),
    gate: new TurnReminderGate(),
    shipped: SHIPPED,
  })
  assert.deepEqual(facts, [{ id: 'target', found: OLDER_PATCH }])
})

test('UX-21: local tool calls never remind even when a machine core is outdated', async () => {
  const facts = await outdatedCoresForToolCall({
    name: 'read',
    arguments: { path: 'README.md' },
    sessionCwd: '/tmp/local',
    sessionId: 's-local',
    turn: 1,
    lookupVersion: async () => OLDER_PATCH,
    gate: new TurnReminderGate(),
    shipped: SHIPPED,
  })
  assert.deepEqual(facts, [])
})

test('UX-21: turnBoundary.lastTurn is the rate-limit identity', () => {
  const exec = {
    agent: {
      id: 's1',
      session: { header: { id: 's1', cwd: 'ssh://c1/proj' } },
    },
  }
  const ctx = {
    get: (name: string) => name === 'sessionProjections'
      ? { stateOf: (_session: unknown, key: string) => key === 'turnBoundary' ? { lastTurn: 4 } : undefined }
      : undefined,
  } as unknown as Context
  assert.equal(turnOfToolExec(ctx, exec as Pick<ToolExecution, 'agent'>), 4)
})

test('UX-21: post-execute appends the reminder once and leaves object values untouched', async () => {
  const listeners: Array<(exec: ToolExecution, result: ToolExecutionResult, next: () => Promise<PostToolDecision>) => Promise<PostToolDecision>> = []
  const ctx = {
    on: (_event: string, handler: typeof listeners[number]) => {
      listeners.push(handler)
      return () => {}
    },
    effect: (factory: () => unknown) => factory(),
    get: () => undefined,
    logger: { warn: () => {} },
  } as unknown as Context

  installCoreUpgradeReminder(ctx, {
    lookupVersion: async () => OLDER_PATCH,
    shipped: SHIPPED,
  })
  assert.equal(listeners.length, 1)
  const handler = listeners[0]!

  const exec = {
    name: 'bash',
    arguments: { command: 'ls' },
    agent: {
      id: 's1',
      session: {
        header: { id: 's1', cwd: 'ssh://c1/proj' },
        snapshotEvents: () => [{ type: 'turn/start', data: { turn: 7 } }],
      },
    },
  } as unknown as ToolExecution

  const structured = objectResult()
  const first = await handler(exec, structured, async () => ({ kind: 'accept' }))
  assert.equal(first.kind, 'accept')
  if (first.kind !== 'accept') return
  assert.equal(Object.hasOwn(first, 'value'), false)
  const firstContent = first.content as ContentBlock[]
  assert.equal(firstContent[0]?.type, 'text')
  assert.match((firstContent.at(-1) as { text: string }).text, /sw_connect/)
  assert.deepEqual(structured.value, { kind: 'foreground', exitCode: 0, stdout: { text: 'ok', truncated: false } })

  const second = await handler(exec, textResult('again'), async () => ({ kind: 'accept' }))
  assert.equal(second.kind, 'accept')
  if (second.kind !== 'accept') return
  assert.equal(second.content, undefined, 'same turn does not rewrite the second result')

  const localExec = {
    name: 'read',
    arguments: { path: 'README.md' },
    agent: {
      id: 's-local',
      session: {
        header: { id: 's-local', cwd: '/tmp/local' },
        snapshotEvents: () => [{ type: 'turn/start', data: { turn: 1 } }],
      },
    },
  } as unknown as ToolExecution
  const local = await handler(localExec, textResult('local'), async () => ({ kind: 'accept' }))
  assert.equal(local.kind, 'accept')
  if (local.kind !== 'accept') return
  assert.equal(local.content, undefined)
})
