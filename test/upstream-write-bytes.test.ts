/**
 * UPSTREAM-15: `writeBytes` on the SSH engine, the core writer, and the mixed
 * facade. Bytes must round-trip exactly (NUL and non-UTF-8). A pre-0.3.0
 * local delegate fails with `FsError`, not `TypeError`. Confined routing is
 * covered in `remote-sandbox-wiring` (the SshFileSystem own-property path).
 * @module test/upstream-write-bytes
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { FsError, FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs'
import type { FsTarget, FsWriteIntent } from '@deepseek-ai/dsh-fs'
import { CoreClient } from '../src/core-client.ts'
import { serveFakeCore } from '../src/core-fake.ts'
import { CoreFileSystem } from '../src/core-fs.ts'
import { SshFileSystemEngine } from '../src/filesystem.ts'
import type { FsWriteBytesOutcome } from '../src/fs-patch.ts'
import { MixedFileSystem } from '../src/mixed.ts'
import type { FileSystemBranch } from '../src/mixed.ts'
import type { SshTransport } from '../src/transport.ts'

/** NUL plus bytes that UTF-8 cannot round-trip. */
const BINARY = Uint8Array.from([0x00, 0xff, 0xfe, 0x80, 0x01])

function remoteTarget(path: string): FsTarget {
  return { targetKey: FsTargetKey(`ssh://c1${path}`), displayPath: path }
}

function memoryEngine(initial: Record<string, { bytes?: Uint8Array; text?: string; directory?: boolean }>): {
  engine: SshFileSystemEngine
  bytes: (path: string) => Buffer | undefined
} {
  const files = new Map<string, { bytes: Buffer; mode: number; directory: boolean; mtime: number }>()
  for (const [path, file] of Object.entries(initial)) {
    files.set(path, {
      bytes: file.bytes === undefined ? Buffer.from(file.text ?? '') : Buffer.from(file.bytes),
      mode: file.directory === true ? 0o040755 : 0o100644,
      directory: file.directory === true,
      mtime: 1_700_000_000,
    })
  }
  const statsOf = (rec: { bytes: Buffer; mode: number; directory: boolean; mtime: number }) => ({
    size: rec.bytes.length,
    mtime: rec.mtime,
    mode: rec.mode,
    isFile: () => !rec.directory,
    isDirectory: () => rec.directory,
    isSymbolicLink: () => false,
  })
  const sftp = {
    stat: (path: string, callback: (error: Error | undefined, value?: unknown) => void) => {
      const rec = files.get(path)
      if (rec === undefined) callback(Object.assign(new Error('No such file'), { code: 'NO_SUCH_FILE' }))
      else callback(undefined, statsOf(rec))
    },
    readFile: (path: string, callback: (error: Error | undefined, value: Buffer) => void) => {
      const rec = files.get(path)
      if (rec === undefined) callback(Object.assign(new Error('No such file'), { code: 'NO_SUCH_FILE' }), Buffer.alloc(0))
      else callback(undefined, rec.bytes)
    },
    mkdir: (path: string, callback: (error?: Error) => void) => {
      files.set(path, { bytes: Buffer.alloc(0), mode: 0o040755, directory: true, mtime: 1 })
      callback()
    },
    writeFile: (path: string, data: Buffer | string, callback: (error?: Error) => void) => {
      files.set(path, { bytes: Buffer.from(data), mode: 0o100600, directory: false, mtime: 2 })
      callback()
    },
    ext_openssh_rename: (from: string, to: string, callback: (error?: Error) => void) => {
      const rec = files.get(from)
      if (rec === undefined) {
        callback(new Error('missing temp'))
        return
      }
      const prev = files.get(to)
      files.set(to, { ...rec, directory: false, mtime: (prev?.mtime ?? 1) + 1 })
      files.delete(from)
      callback()
    },
  }
  const transport = {
    endpoint: 'u@h',
    cwd: '/srv',
    getClient: async () => ({}) as never,
    getSftp: async () => sftp as never,
    getRemoteEnvironment: async () => ({}),
    exec: async (command: string) => {
      const match = /^chmod\s+([0-7]+)\s+--\s+'([^']*)'/.exec(command)
      if (match !== null) {
        const mode = Number.parseInt(match[1] ?? '', 8)
        const path = match[2] ?? ''
        const rec = files.get(path)
        if (rec !== undefined) rec.mode = 0o100000 | mode
      }
      return { exitCode: 0, signal: null, stdout: '', stderr: '' }
    },
    resolveRemoteCwd: (cwd?: string) => cwd ?? '/srv',
  } as unknown as SshTransport
  const ctx = new Context()
  ctx.provide('ssh', transport)
  ctx.provide('sshRegistry', { get: (id: string) => (id === 'c1' ? transport : undefined) })
  return {
    engine: new SshFileSystemEngine(ctx),
    bytes: (path: string) => files.get(path)?.bytes,
  }
}

function isCode(code: string) {
  return (error: unknown): boolean => error instanceof FsError && error.code === code
}

test('engine: writeBytes stores NUL and non-UTF-8 bytes, including a subarray view', async () => {
  const mem = memoryEngine({})
  const target = remoteTarget('/srv/bin.dat')
  const view = Uint8Array.from([0x09, ...BINARY, 0x7f]).subarray(1, 1 + BINARY.length)
  const created = await mem.engine.writeBytes(target, view)
  assert.equal(created.operation, 'create')
  const stored = mem.bytes('/srv/bin.dat')
  assert.ok(stored !== undefined)
  assert.deepEqual(Uint8Array.from(stored), BINARY)
  const read = await mem.engine.readBytes(target, undefined, 64)
  assert.deepEqual(Uint8Array.from(read), BINARY)

  const next = Uint8Array.from([0x00, 0x00])
  const updated = await mem.engine.writeBytes(target, next, { kind: 'replaceIfVersion', version: created.version })
  assert.equal(updated.operation, 'update')
  assert.notEqual(updated.version, created.version)
  assert.deepEqual(Uint8Array.from(mem.bytes('/srv/bin.dat') ?? Buffer.alloc(0)), Uint8Array.from([0x00, 0x00]))
})

test('engine: writeBytes rejects a stale version, a missing file, an existing create, and a directory', async () => {
  const mem = memoryEngine({
    '/srv/a.dat': { bytes: BINARY },
    '/srv/dir': { directory: true },
  })
  const target = remoteTarget('/srv/a.dat')
  const before = Buffer.from(mem.bytes('/srv/a.dat') ?? Buffer.alloc(0))
  await assert.rejects(
    () => mem.engine.writeBytes(target, Uint8Array.from([1]), { kind: 'replaceIfVersion', version: FsVersion('stale') }),
    isCode('FS_STALE_VERSION'),
  )
  assert.deepEqual(mem.bytes('/srv/a.dat'), before)
  await assert.rejects(
    () => mem.engine.writeBytes(remoteTarget('/srv/missing.dat'), BINARY, { kind: 'replaceIfVersion', version: FsVersion('stale') }),
    (error: unknown) => error instanceof FsError && error.code === 'FS_STALE_VERSION' && /no longer exists/.test(error.message),
  )
  await assert.rejects(
    () => mem.engine.writeBytes(target, Uint8Array.from([1]), { kind: 'createIfAbsent' }),
    isCode('FS_NOT_OBSERVED'),
  )
  assert.deepEqual(mem.bytes('/srv/a.dat'), before)
  await assert.rejects(
    () => mem.engine.writeBytes(remoteTarget('/srv/dir'), BINARY),
    isCode('FS_NOT_REGULAR_FILE'),
  )
})

test('core: writeBytes round-trips bytes inside the jail and refuses a path outside it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsw-write-bytes-'))
  try {
    const work = join(root, 'work')
    mkdirSync(work)
    const toServer = new PassThrough()
    const toClient = new PassThrough()
    serveFakeCore(toServer, toClient, { root, sandbox: 'workspace-write', workspace: '/work' })
    const transport = {
      endpoint: 'u@h',
      cwd: '/work',
      getSftp: async () => { throw new Error('SFTP must not run') },
      exec: async () => ({ exitCode: 0, signal: null, stdout: '', stderr: '' }),
      resolveRemoteCwd: (cwd?: string) => cwd ?? '/work',
    }
    const ctx = new Context()
    ctx.provide('ssh', transport)
    ctx.provide('sshRegistry', { get: (id: string) => (id === 'c1' ? transport : undefined) })
    const fs = new CoreFileSystem(ctx, new CoreClient(toServer, toClient), 'workspace-write')
    const target = { targetKey: FsTargetKey('ssh://c1/work/bin.dat'), displayPath: '/work/bin.dat' }
    const created = await fs.writeBytes(target, BINARY)
    assert.equal(created.operation, 'create')
    assert.deepEqual(Uint8Array.from(readFileSync(join(work, 'bin.dat'))), BINARY)
    await assert.rejects(
      () => fs.writeBytes(target, Uint8Array.from([9]), { kind: 'replaceIfVersion', version: FsVersion('stale') }),
      isCode('FS_STALE_VERSION'),
    )
    assert.deepEqual(Uint8Array.from(readFileSync(join(work, 'bin.dat'))), BINARY)
    const replaced = await fs.writeBytes(target, Uint8Array.from([0x00, 0xff]), {
      kind: 'replaceIfVersion',
      version: created.version,
    })
    assert.equal(replaced.operation, 'update')
    assert.deepEqual(Uint8Array.from(readFileSync(join(work, 'bin.dat'))), Uint8Array.from([0x00, 0xff]))
    await assert.rejects(
      () => fs.writeBytes(
        { targetKey: FsTargetKey('ssh://c1/etc/passwd'), displayPath: '/etc/passwd' },
        BINARY,
      ),
      isCode('FS_SANDBOX_DENIED'),
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

function recordingBranch(label: string, calls: string[], implemented: boolean): FileSystemBranch {
  const boom = async (): Promise<never> => {
    throw new Error(`unexpected ${label}`)
  }
  const branch: FileSystemBranch = {
    resolve: boom,
    processPath: () => '',
    processPathFromHostPath: () => undefined,
    fileUrl: () => 'file:///',
    contains: () => false,
    stat: async () => undefined,
    lstat: async () => undefined,
    readText: boom,
    streamText: boom,
    readBytes: boom,
    listDir: boom,
    writeText: boom,
    editText: boom,
  }
  if (implemented) {
    branch.writeBytes = async (target, data, expected): Promise<FsWriteBytesOutcome> => {
      calls.push(`bytes:${label}:${target.displayPath}:${data.length}:${expected?.kind ?? 'unconditional'}`)
      return { operation: 'create', version: FsVersion('v') }
    }
  }
  return branch
}

test('facade: writeBytes follows the target world', async () => {
  const localCalls: string[] = []
  const remoteCalls: string[] = []
  const mixed = new MixedFileSystem(
    recordingBranch('local', localCalls, true),
    recordingBranch('remote', remoteCalls, true),
  )
  const intent: FsWriteIntent = { kind: 'createIfAbsent' }
  await mixed.writeBytes({ targetKey: FsTargetKey('/tmp/a.dat'), displayPath: '/tmp/a.dat' }, BINARY, intent)
  await mixed.writeBytes(remoteTarget('/srv/a.dat'), BINARY)
  assert.deepEqual(localCalls, [`bytes:local:/tmp/a.dat:${BINARY.length}:createIfAbsent`])
  assert.deepEqual(remoteCalls, [`bytes:remote:/srv/a.dat:${BINARY.length}:unconditional`])
})

test('facade: a pre-0.3.0 local delegate fails with FsError, not TypeError', async () => {
  const mixed = new MixedFileSystem(
    recordingBranch('local', [], false),
    recordingBranch('remote', [], true),
  )
  await assert.rejects(
    () => mixed.writeBytes({ targetKey: FsTargetKey('/tmp/a.dat'), displayPath: '/tmp/a.dat' }, BINARY),
    (error: unknown) => {
      assert.ok(error instanceof FsError)
      assert.equal(error.code, 'FS_IO_ERROR')
      assert.match(error.message, /before the 0.3.0 line/)
      assert.ok(!(error instanceof TypeError))
      return true
    },
  )
})
