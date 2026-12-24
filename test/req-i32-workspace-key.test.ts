/**
 * REQ-I32: workspace default keys follow membership / immutable header.cwd,
 * never the live workingDirectory projection.
 * @module test/req-i32-workspace-key
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import {
  SessionSideWorkspaceStore,
  normalizeSideRootKey,
  normalizeWorkspaceKey,
} from '../src/session-workspaces.ts'
import {
  sessionDefaultStateOf,
  sessionListInheritPathOf,
  sessionSetDefaultFromSession,
  sessionWorkspacePathOf,
} from '../src/session-workspace-path.ts'
import { sessionWorkspaceContextOf } from '../src/session-remote-context.ts'
import { sshRoutePlaceholder } from '../src/transport.ts'

function localKey(...parts: string[]): string {
  const key = normalizeSideRootKey('local', join(...parts))
  assert.ok(key !== null, `not a local path: ${parts.join(', ')}`)
  return key
}

function storeAt(dir: string): SessionSideWorkspaceStore {
  return new SessionSideWorkspaceStore(new Context(), { file: join(dir, 'state.json') })
}

function writeHeaderCwd(home: string, sessionId: string, cwd: string): void {
  const dir = join(home, 'sessions', '--fixture--', sessionId)
  mkdirSync(dir, { recursive: true })
  const header = JSON.stringify({
    type: 'session',
    version: 3,
    id: sessionId,
    createdAt: 1,
    isSeeded: false,
    delegationDepth: 0,
    cwd,
  })
  writeFileSync(join(dir, 'session.v3.jsonl'), `${header}\n`)
}

interface FakeHost {
  headerCwd: string
  projectedCwd: string
  sessionId: string
  workspaces?: Array<{ path: string; sessionIds: string[] }>
}

function fakeCtx(host: FakeHost): Context {
  const session = { header: { id: host.sessionId, cwd: host.headerCwd } }
  return {
    get(name: string) {
      if (name === 'agents') {
        return { get: (id: string) => (id === host.sessionId ? { session } : undefined) }
      }
      if (name === 'sessions') {
        return { get: (id: string) => (id === host.sessionId ? session : undefined) }
      }
      if (name === 'sessionProjections') {
        return {
          stateOf: (_session: unknown, key: string) => (key === 'workingDirectory' ? host.projectedCwd : undefined),
        }
      }
      if (name === 'workspaceRegistry' && host.workspaces !== undefined) {
        return { list: () => host.workspaces }
      }
      return undefined
    },
  } as unknown as Context
}

test('REQ-I32: set as default after a local directory switch writes the creation workspace', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsw-i32-key-'))
  const store = storeAt(dir)
  const workspaceA = localKey(dir, 'workspace-a')
  const workspaceB = localKey(dir, 'workspace-b')
  const extraA = localKey(dir, 'extra-a')
  const extraB = localKey(dir, 'extra-b')
  mkdirSync(workspaceA, { recursive: true })
  mkdirSync(workspaceB, { recursive: true })
  store.setWorkspaceDefaults(workspaceA, [{ id: 'sw-a', kind: 'local', path: extraA }])
  store.setWorkspaceDefaults(workspaceB, [{ id: 'sw-old-b', kind: 'local', path: extraB }])
  store.attach('sess-switch', { id: 'sw-a', kind: 'local', path: extraA })
  store.attach('sess-switch', { id: 'sw-old-b', kind: 'local', path: extraB })

  const ctx = fakeCtx({
    sessionId: 'sess-switch',
    headerCwd: workspaceA,
    projectedCwd: workspaceB,
    workspaces: [{ path: workspaceA, sessionIds: ['sess-switch'] }],
  })

  assert.equal(normalizeWorkspaceKey(sessionWorkspacePathOf(ctx, store, 'sess-switch') ?? ''), workspaceA)
  const saved = sessionSetDefaultFromSession(ctx, store, 'sess-switch')
  assert.equal(saved.workspaceKey, workspaceA)
  assert.deepEqual(store.listWorkspaceDefaults(workspaceA).map(item => item.id), ['sw-a', 'sw-old-b'])
  assert.deepEqual(store.listWorkspaceDefaults(workspaceB).map(item => item.id), ['sw-old-b'])

  const state = sessionDefaultStateOf(ctx, store, 'sess-switch')
  assert.equal(state.available, true)
  assert.equal(state.workspaceKey, workspaceA)
  assert.equal(state.matches, true)
})

test('REQ-I32: set as default after switching to another ssh machine keeps the creation workspace key', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsw-i32-key-'))
  const store = storeAt(dir)
  const workspaceA = localKey(dir, 'workspace-a')
  const extraA = localKey(dir, 'extra-a')
  const extraB = localKey(dir, 'extra-b')
  mkdirSync(workspaceA, { recursive: true })
  const switched = sshRoutePlaceholder('c2', '/srv/other')
  store.setWorkspaceDefaults(workspaceA, [{ id: 'sw-a', kind: 'local', path: extraA }])
  store.setWorkspaceDefaults('ssh://c2/srv/other', [{ id: 'sw-old-remote', kind: 'local', path: extraB }])
  store.attach('sess-ssh', { id: 'sw-a', kind: 'local', path: extraA })
  store.attach('sess-ssh', { id: 'sw-old-remote', kind: 'local', path: extraB })

  const ctx = fakeCtx({
    sessionId: 'sess-ssh',
    headerCwd: workspaceA,
    projectedCwd: switched,
    workspaces: [{ path: workspaceA, sessionIds: ['sess-ssh'] }],
  })

  const saved = sessionSetDefaultFromSession(ctx, store, 'sess-ssh')
  assert.equal(saved.workspaceKey, workspaceA)
  assert.deepEqual(store.listWorkspaceDefaults(workspaceA).map(item => item.id), ['sw-a', 'sw-old-remote'])
  assert.deepEqual(store.listWorkspaceDefaults('ssh://c2/srv/other').map(item => item.id), ['sw-old-remote'])
  const state = sessionDefaultStateOf(ctx, store, 'sess-ssh')
  assert.equal(state.workspaceKey, workspaceA)
  assert.equal(state.matches, true)
})

test('REQ-I32: without workspaceRegistry, set as default uses immutable header.cwd', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsw-i32-key-'))
  const store = storeAt(dir)
  const workspaceA = localKey(dir, 'workspace-a')
  const workspaceB = localKey(dir, 'workspace-b')
  const extraA = localKey(dir, 'extra-a')
  mkdirSync(workspaceA, { recursive: true })
  mkdirSync(workspaceB, { recursive: true })
  store.setWorkspaceDefaults(workspaceA, [{ id: 'sw-old-a', kind: 'local', path: extraA }])
  store.attach('sess-header', { id: 'sw-old-a', kind: 'local', path: extraA })
  writeHeaderCwd(dir, 'sess-header', workspaceA)

  const ctx = fakeCtx({
    sessionId: 'sess-header',
    headerCwd: workspaceA,
    projectedCwd: workspaceB,
  })

  const saved = sessionSetDefaultFromSession(ctx, store, 'sess-header')
  assert.equal(saved.workspaceKey, workspaceA)
  assert.deepEqual(store.listWorkspaceDefaults(workspaceA).map(item => item.id), ['sw-old-a'])
  assert.deepEqual(store.listWorkspaceDefaults(workspaceB), [])
})

test('REQ-I32: a session that belongs to no workspace cannot set defaults', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsw-i32-key-'))
  const store = storeAt(dir)
  const orphanCwd = localKey(dir, 'orphan')
  const extraA = localKey(dir, 'extra-a')
  mkdirSync(orphanCwd, { recursive: true })
  store.setWorkspaceDefaults(orphanCwd, [{ id: 'sw-keep', kind: 'local', path: extraA }])
  store.attach('sess-orphan', { id: 'sw-a', kind: 'local', path: extraA })

  const ctx = fakeCtx({
    sessionId: 'sess-orphan',
    headerCwd: orphanCwd,
    projectedCwd: orphanCwd,
    workspaces: [{ path: localKey(dir, 'other-ws'), sessionIds: ['someone-else'] }],
  })

  const state = sessionDefaultStateOf(ctx, store, 'sess-orphan')
  assert.equal(state.available, false)
  assert.equal(state.matches, false)
  assert.equal(state.workspaceKey, null)
  assert.throws(() => sessionSetDefaultFromSession(ctx, store, 'sess-orphan'), /dsw:/)
  assert.deepEqual(store.listWorkspaceDefaults(orphanCwd).map(item => item.id), ['sw-keep'])
})

test('REQ-I32: prompt inherit uses creation cwd after a directory switch; prompt facts still follow the projection', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsw-i32-key-'))
  const store = storeAt(dir)
  const workspaceA = localKey(dir, 'workspace-a')
  const workspaceB = localKey(dir, 'workspace-b')
  const extraA = localKey(dir, 'extra-a')
  const extraB = localKey(dir, 'extra-b')
  mkdirSync(workspaceA, { recursive: true })
  mkdirSync(workspaceB, { recursive: true })
  store.setWorkspaceDefaults(workspaceA, [{ id: 'sw-a', kind: 'local', path: extraA }])
  store.setWorkspaceDefaults(workspaceB, [{ id: 'sw-b', kind: 'local', path: extraB }])

  const session = { header: { cwd: workspaceA, id: 'sess-prompt' } }
  const facts = sessionWorkspaceContextOf(
    { scope: { id: 'a1', session } },
    () => store,
    () => ({
      stateOf: (_session: unknown, key: string) => (key === 'workingDirectory' ? workspaceB : undefined),
    }),
  )
  assert.equal(facts.cwd, workspaceB)
  assert.deepEqual(facts.sides.map(item => item.id), ['sw-a'])
  assert.deepEqual(store.listFor('sess-prompt').map(item => item.id), ['sw-a'])
})

test('REQ-I32: panel list inherit ignores the projected cwd the client sends', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsw-i32-key-'))
  const store = storeAt(dir)
  const workspaceA = localKey(dir, 'workspace-a')
  const workspaceB = localKey(dir, 'workspace-b')
  mkdirSync(workspaceA, { recursive: true })
  mkdirSync(workspaceB, { recursive: true })
  const ctx = fakeCtx({
    sessionId: 'sess-list',
    headerCwd: workspaceA,
    projectedCwd: workspaceB,
    workspaces: [{ path: workspaceA, sessionIds: ['sess-list'] }],
  })
  assert.equal(
    normalizeWorkspaceKey(sessionListInheritPathOf(ctx, store, 'sess-list', workspaceB) ?? ''),
    workspaceA,
  )
})

test('REQ-I32: set as default, inherit, and reload keep side-dir order so the button stays already-default', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsw-i32-key-'))
  const file = join(dir, 'state.json')
  const store = new SessionSideWorkspaceStore(new Context(), { file })
  const primary = localKey(dir, 'main')
  const extraA = localKey(dir, 'extra-a')
  const extraB = localKey(dir, 'extra-b')
  mkdirSync(primary, { recursive: true })
  store.attach('sess-order', { id: 'sw-b', kind: 'local', path: extraB })
  store.attach('sess-order', { id: 'sw-a', kind: 'local', path: extraA })
  store.setWorkspaceDefaultsFromSession('sess-order', primary)
  assert.equal(store.sessionSidesMatchWorkspaceDefaults('sess-order', primary), true)
  assert.deepEqual(store.listWorkspaceDefaults(primary).map(item => item.id), ['sw-b', 'sw-a'])

  const revived = new SessionSideWorkspaceStore(new Context(), { file })
  assert.deepEqual(revived.listFor('sess-order').map(item => item.id), ['sw-b', 'sw-a'])
  assert.deepEqual(revived.listWorkspaceDefaults(primary).map(item => item.id), ['sw-b', 'sw-a'])
  assert.equal(revived.sessionSidesMatchWorkspaceDefaults('sess-order', primary), true)
  assert.deepEqual(revived.inheritWorkspaceDefaults('sess-new', primary).map(item => item.id), ['sw-b', 'sw-a'])
  assert.equal(revived.sessionSidesMatchWorkspaceDefaults('sess-new', primary), true)
})
