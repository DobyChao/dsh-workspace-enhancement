/**
 * REQ-I32: multi-folder workspace creation — workspace-level default side
 * directories, inheritance onto a new session, and picker draft state.
 * @module test/req-i32-multi-folder
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import {
  SessionSideWorkspaceStore,
  normalizeSideRootKey,
  normalizeWorkspaceKey,
} from '../src/session-workspaces.ts'
import { sshRoutePlaceholder } from '../src/transport.ts'
import {
  addSourceFolder,
  canConfirmMultiFolder,
  emptyMultiFolderState,
  extraFoldersOf,
  primaryFolderOf,
  removeSourceFolder,
  setMultiFolderEnabled,
  setPrimaryFolder,
  sourceFolderOf,
} from '../src/client/multi-folder.ts'
import { sessionWorkspaceContextOf } from '../src/session-remote-context.ts'

function localKey(...parts: string[]): string {
  const key = normalizeSideRootKey('local', join(...parts))
  assert.ok(key !== null, `not a local path: ${parts.join(', ')}`)
  return key
}

function storeAt(dir: string): SessionSideWorkspaceStore {
  return new SessionSideWorkspaceStore(new Context(), { file: join(dir, 'state.json') })
}

test('REQ-I32: normalizeWorkspaceKey collapses remote spellings and canonicalizes local paths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsw-i32-'))
  const local = localKey(dir, 'proj')
  assert.equal(normalizeWorkspaceKey(local), local)
  assert.equal(normalizeWorkspaceKey('relative'), null)
  assert.equal(normalizeWorkspaceKey(''), null)
  assert.equal(normalizeWorkspaceKey('ssh://c1/srv/work'), 'ssh://c1/srv/work')
  assert.equal(normalizeWorkspaceKey(sshRoutePlaceholder('c1', '/srv/work')), 'ssh://c1/srv/work')
})

test('REQ-I32: workspace default side dirs persist, skip the primary, and reload', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsw-i32-'))
  const file = join(dir, 'state.json')
  const store = new SessionSideWorkspaceStore(new Context(), { file })
  const primary = localKey(dir, 'primary')
  const extra = localKey(dir, 'extra')
  const remote = 'ssh://c1/srv/lib'

  const saved = store.setWorkspaceDefaults(primary, [
    { kind: 'local', path: primary, label: 'should-skip' },
    { id: 'sw-extra', kind: 'local', path: extra, label: 'Extra' },
    { id: 'sw-remote', kind: 'remote', path: remote },
  ])
  assert.deepEqual(saved.map(item => item.rootKey), [extra, remote])
  assert.equal(saved[0]?.label, 'Extra')

  const revived = new SessionSideWorkspaceStore(new Context(), { file })
  assert.deepEqual(revived.listWorkspaceDefaults(primary).map(item => item.id), ['sw-extra', 'sw-remote'])
  const onDisk = JSON.parse(readFileSync(file, 'utf8')) as { workspaces: Record<string, string[]> }
  assert.deepEqual(onDisk.workspaces[primary], [extra, remote])
})

test('REQ-I32: invalid workspace or folder paths reject with a dsw: error', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsw-i32-'))
  const store = storeAt(dir)
  assert.throws(() => store.setWorkspaceDefaults('relative', []), /dsw:/)
  assert.throws(
    () => store.setWorkspaceDefaults(localKey(dir, 'p'), [{ kind: 'local', path: 'relative' }]),
    /absolute local path/,
  )
  assert.throws(
    () => store.setWorkspaceDefaults(localKey(dir, 'p'), [{ kind: 'remote', path: '/home/uuz' }]),
    /ssh:\/\/<id>/,
  )
})

test('REQ-I32: a new session inherits workspace defaults; existing session sides are not overwritten', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsw-i32-'))
  const store = storeAt(dir)
  const primary = localKey(dir, 'primary')
  const extra = localKey(dir, 'extra')
  const other = localKey(dir, 'other')
  store.setWorkspaceDefaults(primary, [{ id: 'sw-extra', kind: 'local', path: extra }])

  const inherited = store.inheritWorkspaceDefaults('sess-new', primary)
  assert.deepEqual(inherited.map(item => item.id), ['sw-extra'])
  assert.deepEqual(store.listFor('sess-new').map(item => item.rootKey), [extra])

  store.attach('sess-explicit', { id: 'sw-other', kind: 'local', path: other })
  const kept = store.inheritWorkspaceDefaults('sess-explicit', primary)
  assert.deepEqual(kept.map(item => item.id), ['sw-other'])
  assert.equal(store.listFor('sess-explicit').some(item => item.id === 'sw-extra'), false)
})

test('REQ-I32: remote placeholder cwd inherits defaults keyed by the ssh:// workspace path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsw-i32-'))
  const store = storeAt(dir)
  store.setWorkspaceDefaults('ssh://c1/srv/work', [
    { id: 'sw-lib', kind: 'remote', path: 'ssh://c1/srv/lib' },
  ])
  const inherited = store.inheritWorkspaceDefaults('sess-remote', sshRoutePlaceholder('c1', '/srv/work'))
  assert.deepEqual(inherited.map(item => item.id), ['sw-lib'])
})

test('REQ-I32: clearing inherited sides does not re-seed the same session', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsw-i32-'))
  const store = storeAt(dir)
  const primary = localKey(dir, 'primary')
  const extra = localKey(dir, 'extra')
  store.setWorkspaceDefaults(primary, [{ id: 'sw-extra', kind: 'local', path: extra }])
  store.inheritWorkspaceDefaults('sess-1', primary)
  assert.equal(store.detach('sess-1', extra), true)
  assert.deepEqual(store.inheritWorkspaceDefaults('sess-1', primary), [])
  assert.deepEqual(store.listFor('sess-1'), [])
  // The workspace default itself stays, so a later NEW session still inherits.
  assert.deepEqual(store.listWorkspaceDefaults(primary).map(item => item.id), ['sw-extra'])
  assert.deepEqual(store.inheritWorkspaceDefaults('sess-2', primary).map(item => item.id), ['sw-extra'])
})

test('REQ-I32: prompt assembly inherits defaults before reading session sides', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsw-i32-'))
  const store = storeAt(dir)
  const primary = localKey(dir, 'primary')
  const extra = localKey(dir, 'extra')
  store.setWorkspaceDefaults(primary, [{ id: 'sw-extra', kind: 'local', path: extra }])
  const facts = sessionWorkspaceContextOf(
    { scope: { id: 'a1', session: { header: { cwd: primary, id: 'sess-prompt' } } } },
    () => store,
  )
  assert.deepEqual(facts.sides.map(item => item.id), ['sw-extra'])
})

test('REQ-I32: picker multi-folder state adds, dedupes, re-primaries, and lists extras', () => {
  let state = emptyMultiFolderState()
  assert.equal(state.enabled, false)
  assert.equal(canConfirmMultiFolder(state), false)

  const local = sourceFolderOf({ kind: 'local' }, '/home/user/proj')
  const remote = sourceFolderOf({ kind: 'remote', id: 'c1' }, '/srv/lib')
  assert.ok(local !== null && remote !== null)
  assert.equal(remote.path, 'ssh://c1/srv/lib')

  state = setMultiFolderEnabled(state, true)
  state = addSourceFolder(state, local)
  state = addSourceFolder(state, remote)
  state = addSourceFolder(state, local) // duplicate is a no-op
  assert.equal(state.folders.length, 2)
  assert.equal(primaryFolderOf(state)?.path, local.path)
  assert.deepEqual(extraFoldersOf(state).map(folder => folder.path), [remote.path])
  assert.equal(canConfirmMultiFolder(state), true)

  state = setPrimaryFolder(state, remote.id)
  assert.equal(primaryFolderOf(state)?.path, remote.path)
  assert.deepEqual(extraFoldersOf(state).map(folder => folder.path), [local.path])

  state = removeSourceFolder(state, remote.id)
  assert.equal(primaryFolderOf(state)?.path, local.path)
  state = removeSourceFolder(state, local.id)
  assert.equal(canConfirmMultiFolder(state), false)
})
