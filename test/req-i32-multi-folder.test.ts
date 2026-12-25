/**
 * REQ-I32: multi-folder workspace creation — workspace-level default side
 * directories, inheritance onto a new session, and picker draft state.
 * @module test/req-i32-multi-folder
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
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
import { deliverMultiFolderWorkspace } from '../src/client/multi-folder-confirm.ts'
import type { SourceFolder } from '../src/client/multi-folder.ts'

function localKey(...parts: string[]): string {
  const key = normalizeSideRootKey('local', join(...parts))
  assert.ok(key !== null, `not a local path: ${parts.join(', ')}`)
  return key
}

function storeAt(dir: string): SessionSideWorkspaceStore {
  return new SessionSideWorkspaceStore(new Context(), { file: join(dir, 'state.json') })
}

/** Write a durable JSONL session log the host would leave under `<home>/sessions`. */
function writeSessionLog(home: string, sessionId: string, conversation: boolean, compressed = false): void {
  const dir = join(home, 'sessions', '--fixture--', sessionId)
  mkdirSync(dir, { recursive: true })
  const header = JSON.stringify({ type: 'session', version: 3, id: sessionId, createdAt: 1, isSeeded: false, delegationDepth: 0 })
  const lines = [header]
  if (conversation) {
    lines.push(JSON.stringify({ type: 'turn/start', seq: 0, time: 2, data: { turn: 1 } }))
    lines.push(JSON.stringify({
      type: 'user/message', seq: 1, time: 3, data: { source: { kind: 'user' }, content: 'hello' },
      surfaceOp: 'append',
    }))
  }
  const text = `${lines.join('\n')}\n`
  if (compressed) {
    const headerFrame = zstdCompressSync(Buffer.from(`${header}\n`))
    const rest = lines.slice(1).join('\n')
    const body = rest === '' ? Buffer.alloc(0) : zstdCompressSync(Buffer.from(`${rest}\n`))
    writeFileSync(join(dir, 'session.v3.jsonl.zstd'), body.length === 0 ? headerFrame : Buffer.concat([headerFrame, body]))
    return
  }
  writeFileSync(join(dir, 'session.v3.jsonl'), text)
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

test('REQ-I32: staging defaults does not replace the live list; inherit never commits pending', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsw-i32-'))
  const store = storeAt(dir)
  const primary = localKey(dir, 'primary')
  const oldExtra = localKey(dir, 'old-extra')
  const newExtra = localKey(dir, 'new-extra')
  store.setWorkspaceDefaults(primary, [{ id: 'sw-old', kind: 'local', path: oldExtra }])

  store.stageWorkspaceDefaults(primary, [{ id: 'sw-new', kind: 'local', path: newExtra }], 'op-1')
  assert.deepEqual(store.listWorkspaceDefaults(primary).map(item => item.id), ['sw-old'])

  const inherited = store.inheritWorkspaceDefaults('sess-unrelated', primary)
  assert.deepEqual(inherited.map(item => item.id), ['sw-old'])
  assert.deepEqual(store.listWorkspaceDefaults(primary).map(item => item.id), ['sw-old'])

  store.commitStagedWorkspaceDefaults('op-1', 'sess-created')
  assert.deepEqual(store.listWorkspaceDefaults(primary).map(item => item.id), ['sw-new'])
  assert.deepEqual(store.listFor('sess-created').map(item => item.id), ['sw-new'])
  assert.deepEqual(store.inheritWorkspaceDefaults('sess-after-commit', primary).map(item => item.id), ['sw-new'])
})

test('REQ-I32: aborting one staged operation keeps the previous live defaults', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsw-i32-'))
  const store = storeAt(dir)
  const primary = localKey(dir, 'primary')
  const oldExtra = localKey(dir, 'old-extra')
  const newExtra = localKey(dir, 'new-extra')
  store.setWorkspaceDefaults(primary, [{ id: 'sw-old', kind: 'local', path: oldExtra }])
  store.stageWorkspaceDefaults(primary, [{ id: 'sw-new', kind: 'local', path: newExtra }], 'op-1')
  assert.equal(store.abortStagedWorkspaceDefaults('op-1'), true)
  assert.deepEqual(store.listWorkspaceDefaults(primary).map(item => item.id), ['sw-old'])
  assert.deepEqual(store.inheritWorkspaceDefaults('sess-after-abort', primary).map(item => item.id), ['sw-old'])
})

test('REQ-I32: two staged creates do not abort or commit each other', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsw-i32-'))
  const store = storeAt(dir)
  const primary = localKey(dir, 'primary')
  const oldExtra = localKey(dir, 'old-extra')
  const extraA = localKey(dir, 'extra-a')
  const extraB = localKey(dir, 'extra-b')
  store.setWorkspaceDefaults(primary, [{ id: 'sw-old', kind: 'local', path: oldExtra }])
  store.stageWorkspaceDefaults(primary, [{ id: 'sw-a', kind: 'local', path: extraA }], 'op-a')
  store.stageWorkspaceDefaults(primary, [{ id: 'sw-b', kind: 'local', path: extraB }], 'op-b')
  assert.equal(store.abortStagedWorkspaceDefaults('op-a'), true)
  assert.deepEqual(store.listWorkspaceDefaults(primary).map(item => item.id), ['sw-old'])
  store.commitStagedWorkspaceDefaults('op-b', 'sess-b')
  assert.deepEqual(store.listWorkspaceDefaults(primary).map(item => item.id), ['sw-b'])
})

test('REQ-I32: a stale staged list is dropped and does not replace live defaults', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsw-i32-'))
  let now = 1_000
  const store = new SessionSideWorkspaceStore(new Context(), {
    file: join(dir, 'state.json'),
    now: () => now,
    pendingTtlMs: 50,
  })
  const primary = localKey(dir, 'primary')
  const oldExtra = localKey(dir, 'old-extra')
  const newExtra = localKey(dir, 'new-extra')
  store.setWorkspaceDefaults(primary, [{ id: 'sw-old', kind: 'local', path: oldExtra }])
  store.stageWorkspaceDefaults(primary, [{ id: 'sw-new', kind: 'local', path: newExtra }], 'op-stale')
  now = 1_000 + 51
  store.stageWorkspaceDefaults(primary, [{ id: 'sw-new', kind: 'local', path: newExtra }], 'op-fresh')
  assert.equal(store.abortStagedWorkspaceDefaults('op-stale'), false)
  assert.deepEqual(store.inheritWorkspaceDefaults('sess-stale', primary).map(item => item.id), ['sw-old'])
  assert.deepEqual(store.listWorkspaceDefaults(primary).map(item => item.id), ['sw-old'])
})

test('REQ-I32: confirm routes the remote primary before staging, and a route failure never stages', async () => {
  const primary: SourceFolder = {
    id: 'p', kind: 'remote', path: 'ssh://c1/srv/work', label: 'work', connectionId: 'c1',
  }
  const extra: SourceFolder = {
    id: 'e', kind: 'remote', path: 'ssh://c1/srv/new-extra', label: 'new-extra', connectionId: 'c1',
  }
  const calls: string[] = []
  await assert.rejects(
    () => deliverMultiFolderWorkspace(primary, [extra], {
      routeRemote: async () => {
        calls.push('route')
        throw new Error('placeholder mkdir failed')
      },
      stageDefaults: async () => { calls.push('stage') },
      abortDefaults: async () => { calls.push('abort') },
      commitDefaults: async () => { calls.push('commit') },
      createWorkspace: async () => { calls.push('create'); return {} },
      pick: () => { calls.push('pick') },
      allocateOperationId: () => 'op-1',
    }),
    /placeholder mkdir failed/,
  )
  assert.deepEqual(calls, ['route'])
})

test('REQ-I32: a successful confirm stages, awaits workspaces.create, commits, then picks', async () => {
  const primary: SourceFolder = {
    id: 'p', kind: 'remote', path: 'ssh://c1/srv/work', label: 'work', connectionId: 'c1',
  }
  const extra: SourceFolder = {
    id: 'e', kind: 'local', path: '/tmp/new-extra', label: 'new-extra',
  }
  const calls: string[] = []
  await deliverMultiFolderWorkspace(primary, [extra], {
    routeRemote: async (id, posixPath) => {
      calls.push(`route:${id}:${posixPath}`)
      return '/dsh/dsw-routes/c1/srv/work'
    },
    stageDefaults: async (workspacePath, extras, operationId) => {
      calls.push(`stage:${operationId}:${workspacePath}:${extras.map(folder => folder.path).join(',')}`)
    },
    abortDefaults: async () => { calls.push('abort') },
    commitDefaults: async (operationId, sessionId) => { calls.push(`commit:${operationId}:${sessionId ?? ''}`) },
    createWorkspace: async (path) => {
      calls.push(`create:${path}`)
      return { sessionId: 'sess-new' }
    },
    pick: (path) => { calls.push(`pick:${path}`) },
    allocateOperationId: () => 'op-1',
  })
  assert.deepEqual(calls, [
    'route:c1:/srv/work',
    'stage:op-1:ssh://c1/srv/work:/tmp/new-extra',
    'create:/dsh/dsw-routes/c1/srv/work',
    'commit:op-1:sess-new',
    'pick:/dsh/dsw-routes/c1/srv/work',
  ])
})

test('REQ-I32: workspaces.create failure after staging aborts that operation and does not pick', async () => {
  const primary: SourceFolder = {
    id: 'p', kind: 'local', path: '/tmp/primary', label: 'primary',
  }
  const extra: SourceFolder = {
    id: 'e', kind: 'local', path: '/tmp/new-extra', label: 'new-extra',
  }
  const calls: string[] = []
  await assert.rejects(
    () => deliverMultiFolderWorkspace(primary, [extra], {
      routeRemote: async () => '',
      stageDefaults: async (_path, _extras, operationId) => { calls.push(`stage:${operationId}`) },
      abortDefaults: async (operationId) => { calls.push(`abort:${operationId}`) },
      commitDefaults: async () => { calls.push('commit') },
      createWorkspace: async () => {
        calls.push('create')
        throw new Error('createWorkspace failed')
      },
      pick: () => { calls.push('pick') },
      allocateOperationId: () => 'op-fail',
    }),
    /createWorkspace failed/,
  )
  assert.deepEqual(calls, ['stage:op-fail', 'create', 'abort:op-fail'])
})

test('REQ-I32: a successful create may reuse an existing blank session id', async () => {
  const primary: SourceFolder = {
    id: 'p', kind: 'local', path: '/tmp/primary', label: 'primary',
  }
  const extra: SourceFolder = {
    id: 'e', kind: 'local', path: '/tmp/new-extra', label: 'new-extra',
  }
  const calls: string[] = []
  await deliverMultiFolderWorkspace(primary, [extra], {
    routeRemote: async () => '',
    stageDefaults: async (_path, _extras, operationId) => { calls.push(`stage:${operationId}`) },
    abortDefaults: async (operationId) => { calls.push(`abort:${operationId}`) },
    commitDefaults: async (operationId, sessionId) => { calls.push(`commit:${operationId}:${sessionId ?? ''}`) },
    createWorkspace: async () => ({ sessionId: 'blank-existing' }),
    pick: () => { calls.push('pick') },
    allocateOperationId: () => 'op-blank',
  })
  assert.deepEqual(calls, ['stage:op-blank', 'commit:op-blank:blank-existing', 'pick'])
})

test('REQ-I32: concurrent confirms serialize and each commits only its own create receipt', async () => {
  const extra: SourceFolder = {
    id: 'e', kind: 'local', path: '/tmp/new-extra', label: 'new-extra',
  }
  const calls: string[] = []
  let releaseFirst: (() => void) | undefined
  const firstCreate = new Promise<void>(resolve => { releaseFirst = resolve })
  const first = deliverMultiFolderWorkspace(
    { id: 'a', kind: 'local', path: '/tmp/same', label: 'same' },
    [extra],
    {
      routeRemote: async () => '',
      stageDefaults: async (_path, _extras, operationId) => { calls.push(`stage:${operationId}`) },
      abortDefaults: async (operationId) => { calls.push(`abort:${operationId}`) },
      commitDefaults: async (operationId, sessionId) => { calls.push(`commit:${operationId}:${sessionId ?? ''}`) },
      createWorkspace: async () => {
        calls.push('create:a')
        await firstCreate
        throw new Error('create A failed')
      },
      pick: () => { calls.push('pick:a') },
      allocateOperationId: () => 'op-a',
    },
  )
  const second = deliverMultiFolderWorkspace(
    { id: 'c', kind: 'local', path: '/tmp/same', label: 'same' },
    [extra],
    {
      routeRemote: async () => '',
      stageDefaults: async (_path, _extras, operationId) => { calls.push(`stage:${operationId}`) },
      abortDefaults: async (operationId) => { calls.push(`abort:${operationId}`) },
      commitDefaults: async (operationId, sessionId) => { calls.push(`commit:${operationId}:${sessionId ?? ''}`) },
      createWorkspace: async () => {
        calls.push('create:c')
        return { sessionId: 'sess-c' }
      },
      pick: () => { calls.push('pick:c') },
      allocateOperationId: () => 'op-c',
    },
  )
  await Promise.resolve()
  releaseFirst?.()
  await assert.rejects(first, /create A failed/)
  await second
  assert.deepEqual(calls, [
    'stage:op-a',
    'create:a',
    'abort:op-a',
    'stage:op-c',
    'create:c',
    'commit:op-c:sess-c',
    'pick:c',
  ])
})

test('REQ-I32: committing new defaults refreshes a reused blank that only auto-inherited', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsw-i32-'))
  const store = storeAt(dir)
  const primary = localKey(dir, 'primary')
  const oldExtra = localKey(dir, 'old-extra')
  const newExtra = localKey(dir, 'new-extra')
  store.setWorkspaceDefaults(primary, [{ id: 'sw-old', kind: 'local', path: oldExtra }])
  writeSessionLog(dir, 'blank-s', false)
  assert.deepEqual(store.inheritWorkspaceDefaults('blank-s', primary).map(item => item.id), ['sw-old'])

  store.stageWorkspaceDefaults(primary, [{ id: 'sw-new', kind: 'local', path: newExtra }], 'op-blank')
  store.commitStagedWorkspaceDefaults('op-blank')
  assert.deepEqual(store.listWorkspaceDefaults(primary).map(item => item.id), ['sw-new'])
  assert.deepEqual(store.listFor('blank-s').map(item => item.id), ['sw-new'])
  assert.deepEqual(store.inheritWorkspaceDefaults('blank-s', primary).map(item => item.id), ['sw-new'])
})

test('REQ-I32: committing new defaults does not overwrite a session with explicit sides', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsw-i32-'))
  const store = storeAt(dir)
  const primary = localKey(dir, 'primary')
  const oldExtra = localKey(dir, 'old-extra')
  const newExtra = localKey(dir, 'new-extra')
  const explicit = localKey(dir, 'explicit')
  store.setWorkspaceDefaults(primary, [{ id: 'sw-old', kind: 'local', path: oldExtra }])
  store.inheritWorkspaceDefaults('sess-user', primary)
  store.attach('sess-user', { id: 'sw-explicit', kind: 'local', path: explicit })
  store.inheritWorkspaceDefaults('sess-cleared', primary)
  assert.equal(store.detach('sess-cleared', oldExtra), true)
  store.stageWorkspaceDefaults(primary, [{ id: 'sw-new', kind: 'local', path: newExtra }], 'op-explicit-keep')
  store.commitStagedWorkspaceDefaults('op-explicit-keep')
  assert.deepEqual(store.listFor('sess-user').map(item => item.id), ['sw-old', 'sw-explicit'])
  assert.deepEqual(store.listFor('sess-cleared'), [])
})

test('REQ-I32 A: a failed host create aborts the staged list and later sessions keep the old defaults', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsw-i32-'))
  const store = storeAt(dir)
  const primary = localKey(dir, 'main')
  const extraA = localKey(dir, 'extra-a')
  const gone = localKey(dir, 'gone')
  store.setWorkspaceDefaults(primary, [{ id: 'sw-a', kind: 'local', path: extraA }])

  const calls: string[] = []
  await assert.rejects(
    () => deliverMultiFolderWorkspace(
      { id: 'p', kind: 'local', path: primary, label: 'main' },
      [{ id: 'e', kind: 'local', path: gone, label: 'gone' }],
      {
        routeRemote: async () => '',
        stageDefaults: async (workspacePath, extras, operationId) => {
          calls.push(`stage:${operationId}`)
          store.stageWorkspaceDefaults(workspacePath, extras.map(folder => ({
            kind: folder.kind, path: folder.path, label: folder.label,
          })), operationId)
        },
        abortDefaults: async (operationId) => {
          calls.push(`abort:${operationId}`)
          store.abortStagedWorkspaceDefaults(operationId)
        },
        commitDefaults: async (operationId) => {
          calls.push(`commit:${operationId}`)
          store.commitStagedWorkspaceDefaults(operationId)
        },
        createWorkspace: async () => {
          calls.push('create')
          throw new Error('workspace create aborted')
        },
        pick: () => { calls.push('pick') },
        allocateOperationId: () => 'op-a',
      },
    ),
    /workspace create aborted/,
  )
  assert.deepEqual(calls, ['stage:op-a', 'create', 'abort:op-a'])
  assert.deepEqual(store.listWorkspaceDefaults(primary).map(item => item.id), ['sw-a'])
  assert.deepEqual(store.inheritWorkspaceDefaults('sess-after-fail', primary).map(item => item.id), ['sw-a'])
  assert.equal(store.listFor('sess-after-fail').some(item => item.rootKey === gone), false)
})

test('REQ-I32 B: a successful create writes defaults and refreshes a reused blank that inherited none', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsw-i32-'))
  const store = storeAt(dir)
  const primary = localKey(dir, 'late')
  const extraB = localKey(dir, 'extra-b')
  // Single-folder open: the blank session is seeded with no side dirs.
  writeSessionLog(dir, 'blank-late', false)
  assert.deepEqual(store.inheritWorkspaceDefaults('blank-late', primary), [])

  await deliverMultiFolderWorkspace(
    { id: 'p', kind: 'local', path: primary, label: 'late' },
    [{ id: 'e', kind: 'local', path: extraB, label: 'extra-b' }],
    {
      routeRemote: async () => '',
      stageDefaults: async (workspacePath, extras, operationId) => {
        store.stageWorkspaceDefaults(workspacePath, extras.map(folder => ({
          kind: folder.kind, path: folder.path, label: folder.label,
        })), operationId)
      },
      abortDefaults: async (operationId) => { store.abortStagedWorkspaceDefaults(operationId) },
      commitDefaults: async (operationId) => { store.commitStagedWorkspaceDefaults(operationId) },
      createWorkspace: async () => ({ workspaceId: 'ws-late' }),
      pick: () => {},
      allocateOperationId: () => 'op-b',
    },
  )
  assert.deepEqual(store.listWorkspaceDefaults(primary).map(item => item.rootKey), [extraB])
  assert.deepEqual(store.listFor('blank-late').map(item => item.rootKey), [extraB])
  assert.deepEqual(store.inheritWorkspaceDefaults('blank-late', primary).map(item => item.rootKey), [extraB])
})

test('REQ-I32: inherit after a staged confirm does not overwrite a session that already has sides', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsw-i32-'))
  const store = storeAt(dir)
  const primary = localKey(dir, 'primary')
  const oldExtra = localKey(dir, 'old-extra')
  const newExtra = localKey(dir, 'new-extra')
  const explicit = localKey(dir, 'explicit')
  store.setWorkspaceDefaults(primary, [{ id: 'sw-old', kind: 'local', path: oldExtra }])
  store.attach('sess-explicit', { id: 'sw-explicit', kind: 'local', path: explicit })
  store.stageWorkspaceDefaults(primary, [{ id: 'sw-new', kind: 'local', path: newExtra }], 'op-explicit')
  assert.deepEqual(store.inheritWorkspaceDefaults('sess-explicit', primary).map(item => item.id), ['sw-explicit'])
  assert.deepEqual(store.listWorkspaceDefaults(primary).map(item => item.id), ['sw-old'])
})

function assertProblemC(
  home: string,
  primary: string,
  inheritCwd: string,
  extraA: string,
  extraB: string,
): void {
  const store = storeAt(home)
  store.setWorkspaceDefaults(primary, [
    { id: 'sw-a', kind: 'local', path: extraA },
    { id: 'sw-b', kind: 'local', path: extraB },
  ])
  writeSessionLog(home, 'sess-talked', true, true)
  writeSessionLog(home, 'sess-blank', false)
  assert.deepEqual(store.inheritWorkspaceDefaults('sess-talked', inheritCwd).map(item => item.id), ['sw-a', 'sw-b'])
  assert.deepEqual(store.inheritWorkspaceDefaults('sess-blank', inheritCwd).map(item => item.id), ['sw-a', 'sw-b'])

  store.stageWorkspaceDefaults(primary, [{ id: 'sw-a', kind: 'local', path: extraA }], 'op-c')
  store.commitStagedWorkspaceDefaults('op-c')
  assert.deepEqual(store.listWorkspaceDefaults(primary).map(item => item.id), ['sw-a'])
  assert.deepEqual(store.listFor('sess-talked').map(item => item.id), ['sw-a', 'sw-b'])
  assert.deepEqual(store.listFor('sess-blank').map(item => item.id), ['sw-a'])
  assert.deepEqual(store.inheritWorkspaceDefaults('sess-new', inheritCwd).map(item => item.id), ['sw-a'])
}

test('REQ-I32 C: a local session with messages keeps inherited sides; a blank session refreshes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsw-i32-'))
  const primary = localKey(dir, 'main')
  assertProblemC(dir, primary, primary, localKey(dir, 'extra-a'), localKey(dir, 'extra-b'))
})

test('REQ-I32 C: an ssh:// session with messages keeps inherited sides; a blank session refreshes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsw-i32-'))
  const extraA = localKey(dir, 'extra-a')
  const extraB = localKey(dir, 'extra-b')
  const store = storeAt(dir)
  store.setWorkspaceDefaults('ssh://c1/srv/work', [
    { id: 'sw-a', kind: 'local', path: extraA },
    { id: 'sw-b', kind: 'local', path: extraB },
  ])
  writeSessionLog(dir, 'sess-talked', true)
  writeSessionLog(dir, 'sess-blank', false)
  const cwd = sshRoutePlaceholder('c1', '/srv/work')
  store.inheritWorkspaceDefaults('sess-talked', cwd)
  store.inheritWorkspaceDefaults('sess-blank', cwd)
  store.setWorkspaceDefaults('ssh://c1/srv/work', [{ id: 'sw-a', kind: 'local', path: extraA }])
  assert.deepEqual(store.listFor('sess-talked').map(item => item.id), ['sw-a', 'sw-b'])
  assert.deepEqual(store.listFor('sess-blank').map(item => item.id), ['sw-a'])
  assert.deepEqual(store.inheritWorkspaceDefaults('sess-new', cwd).map(item => item.id), ['sw-a'])
})

test('REQ-I32 C: after reload, a session with messages still keeps its inherited sides', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsw-i32-'))
  const primary = localKey(dir, 'main')
  const extraA = localKey(dir, 'extra-a')
  const extraB = localKey(dir, 'extra-b')
  const file = join(dir, 'state.json')
  const store = new SessionSideWorkspaceStore(new Context(), { file })
  store.setWorkspaceDefaults(primary, [
    { id: 'sw-a', kind: 'local', path: extraA },
    { id: 'sw-b', kind: 'local', path: extraB },
  ])
  writeSessionLog(dir, 'sess-talked', true)
  writeSessionLog(dir, 'sess-blank', false)
  store.inheritWorkspaceDefaults('sess-talked', primary)
  store.inheritWorkspaceDefaults('sess-blank', primary)

  const revived = new SessionSideWorkspaceStore(new Context(), { file })
  revived.stageWorkspaceDefaults(primary, [{ id: 'sw-a', kind: 'local', path: extraA }], 'op-c-restart')
  revived.commitStagedWorkspaceDefaults('op-c-restart')
  assert.deepEqual(revived.listWorkspaceDefaults(primary).map(item => item.id), ['sw-a'])
  assert.deepEqual(revived.listFor('sess-talked').map(item => item.id), ['sw-a', 'sw-b'])
  assert.deepEqual(revived.listFor('sess-blank').map(item => item.id), ['sw-a'])
})

test('REQ-I32 C: after reload, an ssh:// session with messages still keeps its inherited sides', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsw-i32-'))
  const extraA = localKey(dir, 'extra-a')
  const extraB = localKey(dir, 'extra-b')
  const file = join(dir, 'state.json')
  const cwd = sshRoutePlaceholder('c1', '/srv/work')
  const store = new SessionSideWorkspaceStore(new Context(), { file })
  store.setWorkspaceDefaults('ssh://c1/srv/work', [
    { id: 'sw-a', kind: 'local', path: extraA },
    { id: 'sw-b', kind: 'local', path: extraB },
  ])
  writeSessionLog(dir, 'sess-talked', true, true)
  store.inheritWorkspaceDefaults('sess-talked', cwd)

  const revived = new SessionSideWorkspaceStore(new Context(), { file })
  revived.setWorkspaceDefaults('ssh://c1/srv/work', [{ id: 'sw-a', kind: 'local', path: extraA }])
  assert.deepEqual(revived.listFor('sess-talked').map(item => item.id), ['sw-a', 'sw-b'])
  assert.deepEqual(revived.inheritWorkspaceDefaults('sess-new', cwd).map(item => item.id), ['sw-a'])
})

test('REQ-I32 C: an inherited session whose log cannot be classified is left unchanged', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsw-i32-'))
  const store = storeAt(dir)
  const primary = localKey(dir, 'main')
  const extraA = localKey(dir, 'extra-a')
  const extraB = localKey(dir, 'extra-b')
  store.setWorkspaceDefaults(primary, [
    { id: 'sw-a', kind: 'local', path: extraA },
    { id: 'sw-b', kind: 'local', path: extraB },
  ])
  store.inheritWorkspaceDefaults('sess-unknown', primary)
  store.setWorkspaceDefaults(primary, [{ id: 'sw-a', kind: 'local', path: extraA }])
  assert.deepEqual(store.listFor('sess-unknown').map(item => item.id), ['sw-a', 'sw-b'])
})

test('REQ-I32: set as default copies the session list, including an empty clear', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsw-i32-'))
  const store = storeAt(dir)
  const primary = localKey(dir, 'main')
  const extraA = localKey(dir, 'extra-a')
  const extraB = localKey(dir, 'extra-b')
  store.setWorkspaceDefaults(primary, [{ id: 'sw-a', kind: 'local', path: extraA }])
  writeSessionLog(dir, 'sess-edit', false)
  store.inheritWorkspaceDefaults('sess-edit', primary)
  store.attach('sess-edit', { id: 'sw-b', kind: 'local', path: extraB })
  assert.equal(store.sessionSidesMatchWorkspaceDefaults('sess-edit', primary), false)
  assert.deepEqual(store.listWorkspaceDefaults(primary).map(item => item.id), ['sw-a'])

  const saved = store.setWorkspaceDefaultsFromSession('sess-edit', primary)
  assert.deepEqual(saved.map(item => item.id), ['sw-a', 'sw-b'])
  assert.deepEqual(store.listFor('sess-edit').map(item => item.id), ['sw-a', 'sw-b'])
  assert.equal(store.sessionSidesMatchWorkspaceDefaults('sess-edit', primary), true)
  assert.deepEqual(store.inheritWorkspaceDefaults('sess-new', primary).map(item => item.id), ['sw-a', 'sw-b'])

  store.detach('sess-edit', extraA)
  store.detach('sess-edit', extraB)
  store.setWorkspaceDefaultsFromSession('sess-edit', primary)
  assert.deepEqual(store.listWorkspaceDefaults(primary), [])
  assert.deepEqual(store.inheritWorkspaceDefaults('sess-after-clear', primary), [])
})

test('REQ-I32: editing sides without set-as-default leaves workspace defaults unchanged', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsw-i32-'))
  const store = storeAt(dir)
  const primary = localKey(dir, 'main')
  const extraA = localKey(dir, 'extra-a')
  const extraB = localKey(dir, 'extra-b')
  store.setWorkspaceDefaults(primary, [{ id: 'sw-a', kind: 'local', path: extraA }])
  writeSessionLog(dir, 'sess-temp', false)
  store.inheritWorkspaceDefaults('sess-temp', primary)
  store.attach('sess-temp', { id: 'sw-b', kind: 'local', path: extraB })
  assert.deepEqual(store.listWorkspaceDefaults(primary).map(item => item.id), ['sw-a'])
  assert.deepEqual(store.inheritWorkspaceDefaults('sess-other', primary).map(item => item.id), ['sw-a'])
})

test('REQ-I32: set as default refreshes blank inherited sessions and leaves messaged or manual ones', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsw-i32-'))
  const store = storeAt(dir)
  const primary = localKey(dir, 'main')
  const extraA = localKey(dir, 'extra-a')
  const extraB = localKey(dir, 'extra-b')
  store.setWorkspaceDefaults(primary, [
    { id: 'sw-a', kind: 'local', path: extraA },
    { id: 'sw-b', kind: 'local', path: extraB },
  ])
  writeSessionLog(dir, 'sess-blank', false)
  writeSessionLog(dir, 'sess-talked', true)
  writeSessionLog(dir, 'sess-manual', false)
  writeSessionLog(dir, 'sess-source', false)
  store.inheritWorkspaceDefaults('sess-blank', primary)
  store.inheritWorkspaceDefaults('sess-talked', primary)
  store.inheritWorkspaceDefaults('sess-manual', primary)
  store.detach('sess-manual', extraB)
  store.inheritWorkspaceDefaults('sess-source', primary)
  store.detach('sess-source', extraB)

  store.setWorkspaceDefaultsFromSession('sess-source', primary)
  assert.deepEqual(store.listFor('sess-source').map(item => item.id), ['sw-a'])
  assert.deepEqual(store.listFor('sess-blank').map(item => item.id), ['sw-a'])
  assert.deepEqual(store.listFor('sess-talked').map(item => item.id), ['sw-a', 'sw-b'])
  assert.deepEqual(store.listFor('sess-manual').map(item => item.id), ['sw-a'])
})

test('REQ-I32: set as default uses the ssh:// workspace key for a remote placeholder cwd', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsw-i32-'))
  const store = storeAt(dir)
  const extraA = localKey(dir, 'extra-a')
  const extraB = localKey(dir, 'extra-b')
  const cwd = sshRoutePlaceholder('c1', '/srv/work')
  store.setWorkspaceDefaults('ssh://c1/srv/work', [{ id: 'sw-a', kind: 'local', path: extraA }])
  writeSessionLog(dir, 'sess-remote', false)
  store.inheritWorkspaceDefaults('sess-remote', cwd)
  store.attach('sess-remote', { id: 'sw-b', kind: 'local', path: extraB })
  store.setWorkspaceDefaultsFromSession('sess-remote', cwd)
  assert.deepEqual(store.listWorkspaceDefaults('ssh://c1/srv/work').map(item => item.id), ['sw-a', 'sw-b'])
  assert.deepEqual(store.inheritWorkspaceDefaults('sess-remote-new', cwd).map(item => item.id), ['sw-a', 'sw-b'])
})

test('REQ-I32: a failed set-as-default leaves the previous workspace defaults', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsw-i32-'))
  const store = storeAt(dir)
  const primary = localKey(dir, 'main')
  const extraA = localKey(dir, 'extra-a')
  store.setWorkspaceDefaults(primary, [{ id: 'sw-a', kind: 'local', path: extraA }])
  writeSessionLog(dir, 'sess-fail', false)
  store.inheritWorkspaceDefaults('sess-fail', primary)
  assert.throws(() => store.setWorkspaceDefaultsFromSession('sess-fail', 'relative'), /dsw:/)
  assert.deepEqual(store.listWorkspaceDefaults(primary).map(item => item.id), ['sw-a'])
})

test('REQ-I32: set as default after reload still follows blank/message rules', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsw-i32-'))
  const file = join(dir, 'state.json')
  const primary = localKey(dir, 'main')
  const extraA = localKey(dir, 'extra-a')
  const extraB = localKey(dir, 'extra-b')
  const store = new SessionSideWorkspaceStore(new Context(), { file })
  store.setWorkspaceDefaults(primary, [{ id: 'sw-a', kind: 'local', path: extraA }])
  writeSessionLog(dir, 'sess-blank', false)
  writeSessionLog(dir, 'sess-talked', true)
  store.inheritWorkspaceDefaults('sess-blank', primary)
  store.inheritWorkspaceDefaults('sess-talked', primary)
  store.attach('sess-blank', { id: 'sw-b', kind: 'local', path: extraB })

  const revived = new SessionSideWorkspaceStore(new Context(), { file })
  revived.setWorkspaceDefaultsFromSession('sess-blank', primary)
  assert.deepEqual(revived.listWorkspaceDefaults(primary).map(item => item.id), ['sw-a', 'sw-b'])
  assert.deepEqual(revived.listFor('sess-talked').map(item => item.id), ['sw-a'])
  assert.deepEqual(revived.inheritWorkspaceDefaults('sess-new', primary).map(item => item.id), ['sw-a', 'sw-b'])
})
