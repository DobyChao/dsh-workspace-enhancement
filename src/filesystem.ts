/**
 * Route-aware SSH filesystem provider for the filesystem capability seam.
 * The aggregate `ctx.ssh` connection is the default transport; a cwd of the
 * form `ssh://<connectionId>/<path>` (or a target resolved from such a cwd)
 * routes every operation to that registry-owned connection.
 * @module @deepseek-ai/dsh-fs-ssh
 */

import { randomUUID } from 'node:crypto'
import { Buffer } from 'node:buffer'
import { posix } from 'node:path'
import type { Readable } from 'node:stream'
import type { SFTPWrapper, Stats } from 'ssh2'
import type { Context } from '@deepseek-ai/cordis'
import { FileSystem, FsError, FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs'
import type {
  FsDirEntry,
  FsEditOutcome,
  FsEditRequest,
  FsInfo,
  FsPathInfo,
  FsTarget,
  FsWriteIntent,
  FsWriteOutcome,
} from '@deepseek-ai/dsh-fs'
import { quoteShellArg } from './ssh-core.ts'
import { fileContentVersion, statsVersionMtimeMs } from './fs-version.ts'
import { applyHunks, DIFF_BASIS_MAX_BYTES, seamFsError } from './fs-patch.ts'
import type { FsDeleteResult, FsMoveOptions, FsMoveResult, FsWriteBytesOutcome, PatchHunk } from './fs-patch.ts'
import { parseSshTargetKey, resolveSshCwd, resolveSshTargetKey, sshRoutePlaceholder, sshTargetKey } from './transport.ts'
import type { SshTransport } from './transport.ts'
import { CoreRoutingFileSystem } from './core-fs.ts'
import type { CoreHub } from './core-hub.ts'
import { isConfinedSandboxMode, resolveRemoteSessionMode } from './remote-policy.ts'
import { remoteSandboxUnavailable } from './remote-sandbox-fence.ts'

const BINARY_SAMPLE_BYTES = 8192

function assertNotAborted(signal: AbortSignal | undefined, operation: string): void {
  if (signal?.aborted === true) throw new FsError(`${operation} aborted`, 'FS_ABORTED')
}

function normalizeLineEndings(value: string): string {
  return value.replaceAll('\r\n', '\n')
}

function detectsCrlf(value: string): boolean {
  const sample = value.slice(0, 4096)
  const crlf = sample.split('\r\n').length - 1
  const lf = sample.split('\n').length - 1 - crlf
  return crlf > lf
}

function restoreLineEndings(value: string, crlf: boolean): string {
  return crlf ? normalizeLineEndings(value).replaceAll('\n', '\r\n') : value
}

function decodeText(bytes: Uint8Array, displayPath: string): string {
  if (bytes.subarray(0, BINARY_SAMPLE_BYTES).includes(0)) {
    throw new FsError(`cannot read "${displayPath}": binary file`, 'FS_NOT_TEXT')
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch (error: unknown) {
    throw new FsError(`cannot read "${displayPath}": invalid UTF-8 text`, 'FS_NOT_TEXT', { cause: error })
  }
}

function entryType(stats: Stats): FsInfo['type'] {
  if (stats.isFile()) return 'file'
  if (stats.isDirectory()) return 'directory'
  return 'other'
}

function entryVersion(stats: Stats, path: string): ReturnType<typeof FsVersion> {
  return FsVersion(fileContentVersion(path, Number(stats.size), statsVersionMtimeMs(stats)))
}

function mapError(error: unknown, operation: string, displayPath: string, signal?: AbortSignal): FsError {
  if (error instanceof FsError) return error
  if (signal?.aborted === true) return new FsError(`${operation} aborted`, 'FS_ABORTED', { cause: error })
  const code = String((error as { code?: unknown }).code ?? '')
  const message = String(error)
  if (/NO_SUCH_FILE|ENOENT|no such file|does not exist/i.test(`${code} ${message}`)) {
    return new FsError(`cannot ${operation} "${displayPath}": not found`, 'FS_NOT_FOUND', { cause: error })
  }
  if (/PERMISSION_DENIED|EACCES|permission denied/i.test(`${code} ${message}`)) {
    return new FsError(`cannot ${operation} "${displayPath}": permission denied`, 'FS_PERMISSION_DENIED', { cause: error })
  }
  return new FsError(`cannot ${operation} "${displayPath}": ${message}`, 'FS_IO_ERROR', { cause: error })
}

function literalEdit(content: string, request: FsEditRequest, displayPath: string): string {
  const oldString = normalizeLineEndings(request.oldString)
  const newString = normalizeLineEndings(request.newString)
  if (oldString.length === 0) {
    throw new FsError(`cannot edit "${displayPath}": old_string must be non-empty`, 'FS_EDIT_NOT_FOUND')
  }
  let matches = 0
  let offset = 0
  while (true) {
    const found = content.indexOf(oldString, offset)
    if (found < 0) break
    matches += 1
    offset = found + oldString.length
  }
  if (matches === 0) throw new FsError(`cannot edit "${displayPath}": old_string was not found`, 'FS_EDIT_NOT_FOUND')
  if (!request.replaceAll && matches !== 1) {
    throw new FsError(`cannot edit "${displayPath}": old_string matched ${matches} times`, 'FS_AMBIGUOUS_EDIT')
  }
  return request.replaceAll ? content.split(oldString).join(newString) : content.replace(oldString, newString)
}

/**
 * Route-aware remote filesystem backend. The engine half ({@link SshFileSystemEngine})
 * is a plain class the mixed provider embeds as its remote branch; the service
 * half ({@link SshFileSystem}) is the standalone plugin form that mounts as
 * `ctx.fs` in pure-SSH deployments.
 */
export class SshFileSystemEngine {
  private readonly locks = new Map<string, Promise<unknown>>()

  constructor(private readonly ctx: Context) {}

  private routeCwd(cwd: string | undefined): { transport: SshTransport; base: string; connectionId?: string } {
    const route = resolveSshCwd(this.ctx, cwd)
    return { transport: route.transport, base: route.cwd, ...(route.connectionId !== undefined ? { connectionId: route.connectionId } : {}) }
  }

  private routeTarget(target: FsTarget): { transport: SshTransport; path: string; connectionId?: string } {
    return resolveSshTargetKey(this.ctx, String(target.targetKey))
  }

  private pathOf(target: FsTarget): string {
    return this.routeTarget(target).path
  }

  private transportOf(target: FsTarget): SshTransport {
    return this.routeTarget(target).transport
  }

  async resolve(path: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<FsTarget> {
    assertNotAborted(opts?.signal, 'resolve')
    if (path.trim().length === 0) throw new FsError('file_path must be a non-empty string', 'FS_NOT_FOUND')
    const route = this.routeCwd(opts?.cwd)
    const remotePath = posix.resolve(route.base, path)
    const displayPath = route.connectionId === undefined ? remotePath : sshTargetKey(route.connectionId, remotePath)
    try {
      const canonical = await this.canonicalPath(remotePath, opts?.signal, route.transport)
      assertNotAborted(opts?.signal, 'resolve')
      const targetKey = route.connectionId === undefined ? canonical : sshTargetKey(route.connectionId, canonical)
      return { targetKey: FsTargetKey(targetKey), displayPath }
    } catch (error: unknown) {
      throw mapError(error, 'resolve', displayPath, opts?.signal)
    }
  }

  processPath(target: FsTarget): string {
    const route = this.routeTarget(target)
    if (route.connectionId === undefined) return route.path
    // BUG-22: `working-directory.set` stores this string as the session cwd.
    // A bare POSIX path is resolved on the host disk, so a Windows subagent
    // looks for project skills under `C:\home\…` and misses the remote tree.
    // The placeholder round-trips through `remoteRouteFromCwd`.
    return sshRoutePlaceholder(route.connectionId, route.path)
  }

  /**
   * BUG-2: the remote world does not share the harness host filesystem, so an
   * absolute host path never maps onto an SSH target.
   */
  processPathFromHostPath(_hostPath: string): string | undefined {
    return undefined
  }

  fileUrl(target: FsTarget): string {
    const path = this.pathOf(target)
    if (!posix.isAbsolute(path)) throw new Error(`fs-ssh: expected an absolute process path: ${JSON.stringify(path)}`)
    return `file://${path.split('/').map(segment => encodeURIComponent(segment)).join('/')}`
  }

  contains(parent: FsTarget, child: FsTarget): boolean {
    const parentRoute = parseSshTargetKey(String(parent.targetKey))
    const childRoute = parseSshTargetKey(String(child.targetKey))
    if (parentRoute.connectionId !== childRoute.connectionId) return false
    const relative = posix.relative(parentRoute.path, childRoute.path)
    return relative === '' || (relative !== '..' && !relative.startsWith('../') && !posix.isAbsolute(relative))
  }

  async stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined> {
    assertNotAborted(signal, 'stat')
    const route = this.routeTarget(target)
    const stats = await this.probe(route.path, target.displayPath, signal, route.transport)
    if (stats === undefined) return undefined
    return {
      version: entryVersion(stats, route.path),
      type: entryType(stats),
      ...(stats.isFile() ? { size: stats.size } : {}),
    }
  }

  async lstat(path: string, opts?: { cwd?: string }, signal?: AbortSignal): Promise<FsPathInfo | undefined> {
    assertNotAborted(signal, 'lstat')
    if (path.trim().length === 0) throw new FsError('file_path must be a non-empty string', 'FS_NOT_FOUND')
    const route = this.routeCwd(opts?.cwd)
    const displayPath = posix.resolve(route.base, path)
    const sftp = await route.transport.getSftp()
    try {
      const stats = await new Promise<Stats>((resolve, reject) => {
        sftp.lstat(displayPath, (error, value) => { if (error !== undefined) reject(error); else resolve(value) })
      })
      assertNotAborted(signal, 'lstat')
      const type = stats.isSymbolicLink() ? 'symlink' as const : stats.isFile() ? 'file' as const : stats.isDirectory() ? 'directory' as const : 'other' as const
      return {
        version: entryVersion(stats, displayPath),
        type,
        ...(stats.isFile() ? { size: stats.size } : {}),
      }
    } catch (error: unknown) {
      if (isNotFound(error)) return undefined
      throw mapError(error, 'lstat', displayPath, signal)
    }
  }

  async readText(target: FsTarget, signal?: AbortSignal): Promise<string> {
    await this.requireRegular(target, signal)
    const bytes = await this.readBytesRaw(target, signal, Number.POSITIVE_INFINITY)
    assertNotAborted(signal, 'read')
    return decodeText(bytes, target.displayPath)
  }

  async readBytes(target: FsTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array> {
    const info = await this.requireRegular(target, signal)
    if (info.size !== undefined && info.size > maxBytes) {
      throw new FsError(`cannot read "${target.displayPath}": ${info.size} bytes exceeds the ${maxBytes}-byte limit`, 'FS_TOO_LARGE')
    }
    const bytes = await this.readBytesRaw(target, signal, maxBytes)
    assertNotAborted(signal, 'read')
    return bytes
  }

  /**
   * Read one byte window `[offset, offset + length)` of a regular file — the
   * seam method the 0.1.5 line added to `FileSystem` (UPSTREAM-1). Semantics
   * mirror the upstream implementation exactly: an empty `length` is empty
   * without any I/O, a window starting at or past EOF is empty, a window that
   * runs past EOF comes back short, and the file is never buffered whole —
   * `start`/`end` bound the transfer to the window (ssh2's `end` is inclusive,
   * and a read at/past EOF simply ends the stream, so no `stat`-based clamping
   * is needed).
   */
  async readByteRange(
    target: FsTarget,
    range: { offset: number; length: number },
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    await this.requireRegular(target, signal)
    if (range.length === 0) return new Uint8Array(0)
    const route = this.routeTarget(target)
    const sftp = await route.transport.getSftp()
    const stream = sftp.createReadStream(route.path, {
      start: range.offset,
      end: range.offset + range.length - 1,
    }) as Readable
    try {
      const chunks: Buffer[] = []
      let bytes = 0
      for await (const chunk of stream) {
        assertNotAborted(signal, 'read')
        const buffer = Buffer.from(chunk as Uint8Array)
        chunks.push(buffer)
        bytes += buffer.length
      }
      assertNotAborted(signal, 'read')
      return Buffer.concat(chunks, bytes)
    } catch (error: unknown) {
      throw mapError(error, 'read', target.displayPath, signal)
    }
  }

  async streamText(target: FsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>> {
    await this.requireRegular(target, signal)
    const route = this.routeTarget(target)
    const sftp = await route.transport.getSftp()
    const displayPath = target.displayPath
    const stream = sftp.createReadStream(route.path) as Readable
    return {
      async *[Symbol.asyncIterator](): AsyncGenerator<string> {
        const decoder = new TextDecoder('utf-8', { fatal: true })
        let sampledBytes = 0
        try {
          for await (const chunk of stream) {
            assertNotAborted(signal, 'read')
            const bytes = Buffer.from(chunk as Uint8Array)
            if (sampledBytes < BINARY_SAMPLE_BYTES) {
              const sample = bytes.subarray(0, BINARY_SAMPLE_BYTES - sampledBytes)
              if (sample.includes(0)) throw new FsError(`cannot read "${displayPath}": binary file`, 'FS_NOT_TEXT')
              sampledBytes += sample.length
            }
            try {
              const text = decoder.decode(bytes, { stream: true })
              if (text.length > 0) yield text
            } catch (error: unknown) {
              throw new FsError(`cannot read "${displayPath}": invalid UTF-8 text`, 'FS_NOT_TEXT', { cause: error })
            }
          }
          try {
            decoder.decode()
          } catch (error: unknown) {
            throw new FsError(`cannot read "${displayPath}": invalid UTF-8 text`, 'FS_NOT_TEXT', { cause: error })
          }
        } catch (error: unknown) {
          throw mapError(error, 'read', displayPath, signal)
        }
      },
    }
  }

  async listDir(target: FsTarget, signal?: AbortSignal): Promise<FsDirEntry[]> {
    const info = await this.stat(target, signal)
    if (info === undefined) throw new FsError(`cannot list "${target.displayPath}": not found`, 'FS_NOT_FOUND')
    if (info.type !== 'directory') throw new FsError(`cannot list "${target.displayPath}": not a directory`, 'FS_NOT_DIRECTORY')
    const route = this.routeTarget(target)
    const sftp = await route.transport.getSftp()
    try {
      const listed = await new Promise<Array<{ filename: string; attrs: Stats }>>((resolve, reject) => {
        sftp.readdir(route.path, (error, value) => { if (error !== undefined) reject(error); else resolve(value) })
      })
      assertNotAborted(signal, 'list')
      const targetRoute = parseSshTargetKey(String(target.targetKey))
      const entries: FsDirEntry[] = []
      for (const entry of listed) {
        const childRemotePath = posix.join(route.path, entry.filename)
        const canonical = await this.canonicalPath(childRemotePath, signal, route.transport)
        const childKey = targetRoute.connectionId === undefined ? canonical : sshTargetKey(targetRoute.connectionId, canonical)
        const childDisplayPath = targetRoute.connectionId === undefined ? childRemotePath : sshTargetKey(targetRoute.connectionId, childRemotePath)
        entries.push({
          name: entry.filename,
          type: entryType(entry.attrs),
          target: { targetKey: FsTargetKey(childKey), displayPath: childDisplayPath },
          version: entryVersion(entry.attrs, canonical),
          ...(entry.attrs.isFile() ? { size: entry.attrs.size } : {}),
        })
      }
      return entries.sort((left, right) => left.name.localeCompare(right.name))
    } catch (error: unknown) {
      throw mapError(error, 'list', target.displayPath, signal)
    }
  }

  async writeText(
    target: FsTarget,
    content: string,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
  ): Promise<FsWriteOutcome> {
    return this.withLock(String(target.targetKey), async () => {
      const route = this.routeTarget(target)
      const existing = await this.probe(route.path, target.displayPath, signal, route.transport)
      if (existing !== undefined && !existing.isFile()) {
        throw new FsError(`cannot write "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
      }
      this.checkWriteIntent(existing, expected, target)
      const before = existing === undefined ? null : await this.readForDiff(target, signal)
      const version = await this.writeAtomic(target, content, existing, expected?.kind === 'createIfAbsent', signal)
      return {
        operation: existing === undefined ? 'create' : 'update',
        version,
        before,
        after: normalizeLineEndings(content),
      }
    })
  }

  /**
   * Atomically create or replace one file from exact bytes. No decoding and
   * no newline normalization: the bytes published are the bytes given,
   * including NUL and non-UTF-8. Intent checks match the 0.3.0 local backend
   * (`createIfAbsent` → `FS_NOT_OBSERVED`, a missing `replaceIfVersion` target
   * → "file no longer exists", a mismatched version → `FS_STALE_VERSION`).
   */
  async writeBytes(
    target: FsTarget,
    data: Uint8Array,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
  ): Promise<FsWriteBytesOutcome> {
    return this.withLock(String(target.targetKey), async () => {
      const route = this.routeTarget(target)
      const existing = await this.probe(route.path, target.displayPath, signal, route.transport)
      if (existing !== undefined && !existing.isFile()) {
        throw new FsError(`cannot write "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
      }
      if (expected?.kind === 'replaceIfVersion') {
        if (existing === undefined) {
          throw new FsError(`cannot write "${target.displayPath}": file no longer exists`, 'FS_STALE_VERSION')
        }
        if (entryVersion(existing, route.path) !== expected.version) {
          throw new FsError(`cannot write "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
        }
      } else if (expected?.kind === 'createIfAbsent' && existing !== undefined) {
        throw new FsError(`cannot overwrite existing "${target.displayPath}" without reading it first`, 'FS_NOT_OBSERVED')
      }
      const version = await this.writeAtomic(target, data, existing, expected?.kind === 'createIfAbsent', signal)
      return { operation: existing === undefined ? 'create' : 'update', version }
    })
  }

  async editText(
    target: FsTarget,
    edit: FsEditRequest,
    expected?: { version: ReturnType<typeof FsVersion> },
    signal?: AbortSignal,
  ): Promise<FsEditOutcome> {
    return this.withLock(String(target.targetKey), async () => {
      const route = this.routeTarget(target)
      const existing = await this.probe(route.path, target.displayPath, signal, route.transport)
      if (existing === undefined) {
        throw new FsError(`cannot edit "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
      }
      if (!existing.isFile()) {
        throw new FsError(`cannot edit "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
      }
      if (expected !== undefined && entryVersion(existing, route.path) !== expected.version) {
        throw new FsError(`cannot edit "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
      }
      const raw = await this.readForEdit(target, signal)
      const before = normalizeLineEndings(raw)
      const after = literalEdit(before, edit, target.displayPath)
      const storage = restoreLineEndings(after, detectsCrlf(raw))
      const version = await this.writeAtomic(target, storage, existing, false, signal)
      return { version, before, after }
    })
  }

  private withLock<T>(targetKey: string, operation: () => Promise<T>): Promise<T> {
    return this.withLocks([targetKey], operation)
  }

  /**
   * Acquire distinct keys in lexical order so a two-target move cannot deadlock
   * against another move of the same pair. Same ordering as the host local backend.
   */
  private async withLocks<T>(targetKeys: readonly string[], operation: () => Promise<T>): Promise<T> {
    const ordered = [...new Set(targetKeys)].sort()
    const acquire = async (index: number): Promise<T> => {
      const key = ordered[index]
      if (key === undefined) return operation()
      const prior = this.locks.get(key) ?? Promise.resolve()
      const run = prior.then(() => acquire(index + 1), () => acquire(index + 1))
      const tail = run.then(() => undefined, () => undefined)
      this.locks.set(key, tail)
      try {
        return await run
      } finally {
        if (this.locks.get(key) === tail) this.locks.delete(key)
      }
    }
    return acquire(0)
  }

  /**
   * Apply parsed hunks and publish the result. Version guard and line-ending
   * restoration match `editText`; a miss is `FS_PATCH_MISMATCH`, not a partial write.
   */
  async patchText(
    target: FsTarget,
    hunks: readonly PatchHunk[],
    expected?: { version: ReturnType<typeof FsVersion> },
    signal?: AbortSignal,
  ): Promise<FsEditOutcome> {
    return this.withLock(String(target.targetKey), async () => {
      const existing = await this.requireMutableFile(target, expected, 'patch', signal)
      const raw = await this.readForEdit(target, signal)
      const before = normalizeLineEndings(raw)
      const after = this.patchContent(target, before, hunks)
      const storage = restoreLineEndings(after, detectsCrlf(raw))
      const version = await this.writeAtomic(target, storage, existing, false, signal)
      return { version, before, after }
    })
  }

  /**
   * Remove one regular file. The basis is bounded like the host local backend;
   * a directory is refused rather than walked.
   */
  async deleteFile(
    target: FsTarget,
    expected?: { version: ReturnType<typeof FsVersion> },
    signal?: AbortSignal,
  ): Promise<FsDeleteResult> {
    return this.withLock(String(target.targetKey), async () => {
      const existing = await this.requireMutableFile(target, expected, 'delete', signal)
      const before = await this.readBasis(target, Number(existing.size), signal)
      const route = this.routeTarget(target)
      await this.unlinkFile(route.path, target.displayPath, signal, route.transport)
      return { before }
    })
  }

  /**
   * Publish the source text (optionally patched) at the destination, then remove
   * the source. The two effects are separate: a published destination whose
   * source could not be removed is a final `sourceDeleted: false` outcome.
   * Destination mode follows the source, as on the host local backend.
   */
  async moveFile(
    source: FsTarget,
    destination: FsTarget,
    options: FsMoveOptions,
    signal?: AbortSignal,
  ): Promise<FsMoveResult> {
    if (String(source.targetKey) === String(destination.targetKey)) {
      throw seamFsError(`cannot move "${source.displayPath}" to itself`, 'FS_SAME_TARGET')
    }
    return this.withLocks([String(source.targetKey), String(destination.targetKey)], async () => {
      const sourceInfo = await this.requireMutableFile(source, options.expectedSource, 'move', signal)
      const destRoute = this.routeTarget(destination)
      const existingDest = await this.probe(destRoute.path, destination.displayPath, signal, destRoute.transport)
      if (existingDest !== undefined && !existingDest.isFile()) {
        throw new FsError(`cannot write "${destination.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
      }
      this.checkWriteIntent(existingDest, options.expectedDestination, destination)
      const raw = await this.readForEdit(source, signal)
      const before = normalizeLineEndings(raw)
      const after = options.hunks === undefined ? before : this.patchContent(source, before, options.hunks)
      const storage = restoreLineEndings(after, detectsCrlf(raw))
      const destBefore = existingDest !== undefined && Buffer.byteLength(after, 'utf8') < DIFF_BASIS_MAX_BYTES
        ? await this.readBasis(destination, Number(existingDest.size), signal)
        : null
      const version = await this.writeAtomic(
        destination,
        storage,
        existingDest,
        options.expectedDestination?.kind === 'createIfAbsent',
        signal,
        sourceInfo.mode & 0o777,
      )
      const outcome: FsWriteOutcome = {
        operation: existingDest === undefined ? 'create' : 'update',
        version,
        before: destBefore,
        after,
      }
      const sourceBefore = Buffer.byteLength(before, 'utf8') < DIFF_BASIS_MAX_BYTES ? before : null
      const sourceRoute = this.routeTarget(source)
      try {
        await this.unlinkFile(sourceRoute.path, source.displayPath, signal, sourceRoute.transport)
      } catch (error: unknown) {
        if (!(error instanceof FsError)) throw error
        return {
          sourceBefore,
          destination: outcome,
          sourceDeleted: false,
          sourceFailure: { code: error.code, message: error.message },
        }
      }
      return { sourceBefore, destination: outcome, sourceDeleted: true }
    })
  }

  private patchContent(target: FsTarget, before: string, hunks: readonly PatchHunk[]): string {
    const result = applyHunks(before, hunks)
    if (!result.ok) {
      throw seamFsError(
        `cannot patch "${target.displayPath}": hunk at patch line ${result.failure.hunkLineNumber} (${result.failure.stage}) does not match`,
        'FS_PATCH_MISMATCH',
      )
    }
    return result.after
  }

  private async requireMutableFile(
    target: FsTarget,
    expected: { version: ReturnType<typeof FsVersion> } | undefined,
    verb: string,
    signal?: AbortSignal,
  ): Promise<Stats> {
    const route = this.routeTarget(target)
    const existing = await this.probe(route.path, target.displayPath, signal, route.transport)
    if (existing === undefined) {
      throw new FsError(`cannot ${verb} "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
    }
    if (!existing.isFile()) {
      throw new FsError(`cannot ${verb} "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
    }
    if (expected !== undefined && entryVersion(existing, route.path) !== expected.version) {
      throw new FsError(`cannot ${verb} "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
    }
    return existing
  }

  /** Bounded LF basis. Over-cap, binary, and unreadable files yield null; abort still throws. */
  private async readBasis(target: FsTarget, byteLength: number, signal?: AbortSignal): Promise<string | null> {
    if (byteLength >= DIFF_BASIS_MAX_BYTES) return null
    try {
      return await this.readForDiff(target, signal)
    } catch (error: unknown) {
      if (error instanceof FsError && error.code === 'FS_ABORTED') throw error
      return null
    }
  }

  /** Remove one non-directory path. Callers have already rejected directories. */
  private async unlinkFile(
    path: string,
    displayPath: string,
    signal: AbortSignal | undefined,
    transport: SshTransport,
  ): Promise<void> {
    assertNotAborted(signal, 'delete')
    const sftp = await transport.getSftp()
    try {
      await new Promise<void>((resolve, reject) => {
        sftp.unlink(path, error => {
          if (error != null) reject(error)
          else resolve()
        })
      })
    } catch (error: unknown) {
      throw mapError(error, 'delete', displayPath, signal)
    }
  }

  /**
   * The aggregate SSH transport, resolved lazily through `ctx.get` — property
   * access (`this.ctx.ssh`) needs an inject mapping and throws from a plain
   * plugin fiber, while `ctx.get` reads the service store.
   */
  private ssh(): SshTransport {
    const value = this.ctx.get('ssh') as SshTransport | undefined
    if (value === undefined) throw new Error('fs-ssh: the ssh transport is not mounted')
    return value
  }

  /**
   * Canonical path on the shared SFTP channel.
   *
   * An exec per path is its own SSH session. OpenSSH's default MaxSessions is
   * 10, so resolving a parent workspace (and the nested workspaces inside it)
   * in parallel fills that table and the sidebar terminal's next channel is
   * rejected as `(SSH) Channel open failure: open failed`.
   * A missing leaf still follows `realpath -m`: resolve the longest existing
   * ancestor, then join the absent suffix.
   */
  private async canonicalPath(path: string, signal?: AbortSignal, transport: SshTransport = this.ssh()): Promise<string> {
    const sftp = await transport.getSftp(signal)
    signal?.throwIfAborted()
    const resolved = await canonicalViaSftp(
      candidate => sftpRealpath(sftp, candidate),
      path,
      signal,
    )
    if (!posix.isAbsolute(resolved)) throw new Error('fs-ssh: canonical path is not absolute')
    return resolved
  }

  private async probe(path: string, displayPath: string, signal?: AbortSignal, transport: SshTransport = this.ssh()): Promise<Stats | undefined> {
    assertNotAborted(signal, 'stat')
    const sftp = await transport.getSftp()
    try {
      const stats = await new Promise<Stats>((resolve, reject) => {
        sftp.stat(path, (error, value) => { if (error !== undefined) reject(error); else resolve(value) })
      })
      assertNotAborted(signal, 'stat')
      return stats
    } catch (error: unknown) {
      if (isNotFound(error)) return undefined
      throw mapError(error, 'stat', displayPath, signal)
    }
  }

  private async requireRegular(target: FsTarget, signal?: AbortSignal): Promise<FsInfo> {
    const info = await this.stat(target, signal)
    if (info === undefined) throw new FsError(`cannot read "${target.displayPath}": not found`, 'FS_NOT_FOUND')
    if (info.type !== 'file') throw new FsError(`cannot read "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
    return info
  }

  private async readBytesRaw(target: FsTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array> {
    const route = this.routeTarget(target)
    const sftp = await route.transport.getSftp()
    try {
      const data = await new Promise<Buffer>((resolve, reject) => {
        sftp.readFile(route.path, (error, value) => { if (error !== undefined) reject(error); else resolve(value) })
      })
      assertNotAborted(signal, 'read')
      if (data.length > maxBytes) {
        throw new FsError(`cannot read "${target.displayPath}": content exceeds the ${maxBytes}-byte limit`, 'FS_TOO_LARGE')
      }
      return data
    } catch (error: unknown) {
      throw mapError(error, 'read', target.displayPath, signal)
    }
  }

  private checkWriteIntent(existing: Stats | undefined, expected: FsWriteIntent | undefined, target: FsTarget): void {
    if (expected?.kind === 'createIfAbsent' && existing !== undefined) {
      throw new FsError(`cannot overwrite existing "${target.displayPath}" without reading it first`, 'FS_NOT_OBSERVED')
    }
    if (expected?.kind === 'replaceIfVersion') {
      if (existing === undefined || entryVersion(existing, this.pathOf(target)) !== expected.version) {
        throw new FsError(`cannot write "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
      }
    }
  }

  private async readForDiff(target: FsTarget, signal?: AbortSignal): Promise<string | null> {
    try {
      return normalizeLineEndings(decodeText(await this.readBytesRaw(target, signal, Number.POSITIVE_INFINITY), target.displayPath))
    } catch (error: unknown) {
      if (error instanceof FsError && error.code === 'FS_NOT_TEXT') return null
      throw mapError(error, 'read', target.displayPath, signal)
    }
  }

  private async readForEdit(target: FsTarget, signal?: AbortSignal): Promise<string> {
    return decodeText(await this.readBytesRaw(target, signal, Number.POSITIVE_INFINITY), target.displayPath)
  }

  private async writeAtomic(
    target: FsTarget,
    content: string | Uint8Array,
    existing: Stats | undefined,
    createIfAbsent: boolean,
    signal?: AbortSignal,
    modeBits?: number,
  ): Promise<ReturnType<typeof FsVersion>> {
    assertNotAborted(signal, 'write')
    const route = this.routeTarget(target)
    const targetPath = route.path
    const stagingDirectory = posix.join(posix.dirname(targetPath), `.dsh-${randomUUID()}.tmp`)
    const temporary = posix.join(stagingDirectory, 'content')
    let stagingCreated = false
    try {
      const sftp = await route.transport.getSftp()
      await new Promise<void>((resolve, reject) => {
        sftp.mkdir(stagingDirectory, error => { if (error !== undefined) reject(error); else resolve() })
      })
      stagingCreated = true
      // Text stays a string so ssh2 encodes UTF-8. Bytes go out as a Buffer:
      // a UTF-8 round trip would replace 0xFF/0xFE/0x80 and drop the original.
      const payload = typeof content === 'string' ? content : Buffer.from(content)
      await new Promise<void>((resolve, reject) => {
        sftp.writeFile(temporary, payload, error => { if (error !== undefined) reject(error); else resolve() })
      })
      assertNotAborted(signal, 'write')
      const mode = modeBits ?? (existing === undefined ? 0o600 : existing.mode & 0o777)
      await route.transport.exec(`chmod ${mode.toString(8)} -- ${quoteShellArg(temporary)}`, signal !== undefined ? { signal } : undefined)
      assertNotAborted(signal, 'write')
      if (createIfAbsent) {
        const publication = await route.transport.exec(
          `if ln -T -- ${quoteShellArg(temporary)} ${quoteShellArg(targetPath)}; then printf created; elif test -e ${quoteShellArg(targetPath)} || test -L ${quoteShellArg(targetPath)}; then printf exists; else exit 1; fi`,
          signal !== undefined ? { signal } : undefined,
        )
        if (publication.stdout === 'exists') {
          throw new FsError(`cannot overwrite existing "${target.displayPath}" without reading it first`, 'FS_NOT_OBSERVED')
        }
        if (publication.stdout !== 'created') throw new Error('guarded create returned an invalid publication result')
      } else {
        // R4 ⑦: overwrite publication. Plain SSH_FX_RENAME is not portable:
        // several sftp-servers (OpenSSH for Windows notably) reject replacing
        // an existing target with SSH_FX_FAILURE, breaking every overwrite and
        // edit. Prefer the atomic `posix-rename@openssh.com` extension when the
        // server advertises it (ssh2's `ext_openssh_rename` throws synchronously
        // when unsupported), then fall back to `mv -f` through the remote shell
        // as the same rename(2) semantic the caller expects.
        await overwritePublication(route.transport, temporary, targetPath, signal)
      }
      assertNotAborted(signal, 'write')
      await this.removeStaging(stagingDirectory, route.transport)
      const committed = await this.probe(targetPath, target.displayPath, signal, route.transport)
      if (committed === undefined) throw new FsError(`cannot write "${target.displayPath}": commit produced no file`, 'FS_IO_ERROR')
      return entryVersion(committed, targetPath)
    } catch (error: unknown) {
      if (stagingCreated) await this.removeStaging(stagingDirectory, route.transport)
      throw mapError(error, 'write', target.displayPath, signal)
    }
  }

  private async removeStaging(directory: string, transport: SshTransport = this.ssh()): Promise<void> {
    // R4 ⑦: the staging directory may hold the leftover `content` file when
    // publication failed (plain rmdir then fails SSH_FX_FAILURE and the catch
    // below would silently leak it). `rm -rf` targets ONLY our own random
    // `<dirname>/.dsh-<uuid>.tmp` staging directory — the shape is verified
    // first so a future rename can never point recursion at a foreign path.
    if (!isOwnStagingDirectory(directory)) {
      throw new Error(`fs-ssh: refusing to clean a non-staging directory: ${directory}`)
    }
    const outcome = await transport.exec(stagingCleanupCommand(directory))
    if (outcome.exitCode !== 0) {
      // The target is already committed; a private directory cannot turn that write into a failure.
      this.ctx.logger.warn(`fs-ssh: staging cleanup failed for ${directory}: ${(outcome.stderr || outcome.stdout).trim()}`)
    }
  }
}

/**
 * R4 ⑦: publish one staging file onto its target. The atomic OpenSSH
 * `posix-rename@openssh.com` extension is preferred when advertised; any other
 * server (or a wiring failure of the extension) falls back to the remote
 * `mv -f`, quoted safely.
 */
async function overwritePublication(
  transport: SshTransport,
  temporary: string,
  target: string,
  signal?: AbortSignal,
): Promise<void> {
  try {
    const sftp = await transport.getSftp(signal)
    await new Promise<void>((resolve, reject) => {
      sftp.ext_openssh_rename(temporary, target, error => {
        if (error !== undefined) reject(error)
        else resolve()
      })
    })
    return
  } catch {
    // Synchronous "extension unsupported" or an air-wire failure — both mean
    // the portable `mv` path below is the honest publication attempt.
  }
  const publication = await transport.exec(
    overwritePublicationCommand(temporary, target),
    signal !== undefined ? { signal } : undefined,
  )
  if (publication.exitCode !== 0) {
    throw new Error(publication.stderr || publication.stdout || `rename failed for ${target}`)
  }
}

const STAGING_DIRECTORY_PATTERN = /^\.dsh-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/u

/** R4 ⑦: whether a path names OUR random `.dsh-<uuid>.tmp` staging directory. */
export function isOwnStagingDirectory(directory: string): boolean {
  const name = directory.split(/[\\/]+/).pop() ?? ''
  return STAGING_DIRECTORY_PATTERN.test(name)
}

/** R4 ⑦: the `mv -f` overwrite publication command for one random staging file. */
export function overwritePublicationCommand(temporary: string, target: string): string {
  return `mv -f -- ${quoteShellArg(temporary)} ${quoteShellArg(target)}`
}

/** R4 ⑦: the recursive staging-directory cleanup command (the caller's own random dir). */
export function stagingCleanupCommand(directory: string): string {
  return `rm -rf -- ${quoteShellArg(directory)}`
}

/**
 * Standalone SSH filesystem provider registered as `ctx.fs` — the pure-SSH
 * deployment form (also the engine behind the mixed provider's remote branch).
 * Writes follow the session mode through the remote component (see
 * `confinedWriter`); reads stay on SFTP in every mode.
 */
export class SshFileSystem extends FileSystem {
  static inject = ['ssh']

  private readonly engine: SshFileSystemEngine

  constructor(ctx: Context) {
    super(ctx)
    this.engine = new SshFileSystemEngine(ctx)
    // `writeBytes` is concrete on `FileSystem` from 0.3.0 (the default rejects)
    // and absent before that. A class member needs `override` on 0.3.0
    // (`noImplicitOverride`, TS4114) and must not have it on older families
    // (TS4113). An own property shadows the rejecting default on both.
    const self = this as unknown as {
      writeBytes: (
        target: FsTarget,
        data: Uint8Array,
        expected?: FsWriteIntent,
        signal?: AbortSignal,
        sandboxPolicy?: unknown,
      ) => Promise<FsWriteBytesOutcome>
    }
    self.writeBytes = (target, data, expected, signal, sandboxPolicy) =>
      this.routeWriteBytes(target, data, expected, signal, sandboxPolicy)
  }

  resolve(path: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<FsTarget> {
    return this.engine.resolve(path, opts)
  }

  processPath(target: FsTarget): string {
    return this.engine.processPath(target)
  }

  override processPathFromHostPath(hostPath: string): string | undefined {
    return this.engine.processPathFromHostPath(hostPath)
  }

  fileUrl(target: FsTarget): string {
    return this.engine.fileUrl(target)
  }

  contains(parent: FsTarget, child: FsTarget): boolean {
    return this.engine.contains(parent, child)
  }

  stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined> {
    return this.engine.stat(target, signal)
  }

  lstat(path: string, opts?: { cwd?: string }, signal?: AbortSignal): Promise<FsPathInfo | undefined> {
    return this.engine.lstat(path, opts, signal)
  }

  readText(target: FsTarget, signal?: AbortSignal): Promise<string> {
    return this.engine.readText(target, signal)
  }

  streamText(target: FsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>> {
    return this.engine.streamText(target, signal)
  }

  readBytes(target: FsTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array> {
    return this.engine.readBytes(target, signal, maxBytes)
  }

  /**
   * Deliberately declared WITHOUT `override`: the pre-0.1.5 base class has no
   * `readByteRange`, and `override` on a member that the base does not declare
   * is TS4113 — the plugin must compile against BOTH families (UPSTREAM-1).
   */
  readByteRange(
    target: FsTarget,
    range: { offset: number; length: number },
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    return this.engine.readByteRange(target, range, signal)
  }

  listDir(target: FsTarget, signal?: AbortSignal): Promise<FsDirEntry[]> {
    return this.engine.listDir(target, signal)
  }

  async writeText(
    target: FsTarget,
    content: string,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
    sandboxPolicy?: unknown,
  ): Promise<FsWriteOutcome> {
    const routed = this.confinedWriter(sandboxPolicy)
    return routed === undefined
      ? this.engine.writeText(target, content, expected, signal)
      : routed.writeText(target, content, expected, signal, sandboxPolicy)
  }

  /**
   * Same fence as {@link writeText}: a confined session publishes through the
   * remote component; danger stays on SFTP. Bytes are not re-encoded on either
   * path. Installed as an own property (see the constructor) so this class
   * compiles against hosts that do not declare `writeBytes`.
   */
  private async routeWriteBytes(
    target: FsTarget,
    data: Uint8Array,
    expected: FsWriteIntent | undefined,
    signal: AbortSignal | undefined,
    sandboxPolicy: unknown,
  ): Promise<FsWriteBytesOutcome> {
    const routed = this.confinedWriter(sandboxPolicy)
    return routed === undefined
      ? this.engine.writeBytes(target, data, expected, signal)
      : routed.writeBytes(target, data, expected, signal, sandboxPolicy)
  }

  async editText(
    target: FsTarget,
    edit: FsEditRequest,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: unknown,
  ): Promise<FsEditOutcome> {
    const routed = this.confinedWriter(sandboxPolicy)
    return routed === undefined
      ? this.engine.editText(target, edit, expected, signal)
      : routed.editText(target, edit, expected, signal, sandboxPolicy)
  }

  /**
   * Deliberately without `override`: these three members are abstract on the
   * 0.2.2 `FileSystem` and absent before it. `override` is TS4113 on the older
   * families this plugin still compiles against (same rule as `readByteRange`).
   * Confined sessions go through the remote component; danger stays on SFTP.
   */
  async patchText(
    target: FsTarget,
    hunks: readonly PatchHunk[],
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: unknown,
  ): Promise<FsEditOutcome> {
    const routed = this.confinedWriter(sandboxPolicy)
    return routed === undefined
      ? this.engine.patchText(target, hunks, expected, signal)
      : routed.patchText(target, hunks, expected, signal, sandboxPolicy)
  }

  async deleteFile(
    target: FsTarget,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: unknown,
  ): Promise<FsDeleteResult> {
    const routed = this.confinedWriter(sandboxPolicy)
    return routed === undefined
      ? this.engine.deleteFile(target, expected, signal)
      : routed.deleteFile(target, expected, signal, sandboxPolicy)
  }

  async moveFile(
    source: FsTarget,
    destination: FsTarget,
    options: FsMoveOptions,
    signal?: AbortSignal,
    sandboxPolicy?: unknown,
  ): Promise<FsMoveResult> {
    const routed = this.confinedWriter(sandboxPolicy)
    return routed === undefined
      ? this.engine.moveFile(source, destination, options, signal)
      : routed.moveFile(source, destination, options, signal, sandboxPolicy)
  }

  private routed: CoreRoutingFileSystem | undefined

  /**
   * AUDIT-7: a write obeys the session mode on this row too. With the
   * `coreHub` service the remote component decides (danger still lands on
   * SFTP there); without it a confined write is refused, never sent bare.
   * `undefined` = plain SFTP.
   */
  private confinedWriter(sandboxPolicy: unknown): CoreRoutingFileSystem | undefined {
    const hub = this.ctx.get('coreHub', false) as CoreHub | undefined
    if (hub !== undefined) {
      this.routed ??= new CoreRoutingFileSystem(this.ctx, this.engine, hub)
      return this.routed
    }
    const mode = resolveRemoteSessionMode(this.ctx, sandboxPolicy)
    if (!isConfinedSandboxMode(mode)) return undefined
    throw remoteSandboxUnavailable(
      mode === 'workspace-write' ? 'workspace-write' : 'read-only',
      'the remote component hub is not mounted in this composition',
    )
  }
}

function sftpRealpath(sftp: SFTPWrapper, path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    sftp.realpath(path, (error, value) => {
      if (error != null || value === undefined) reject(error ?? new Error('fs-ssh: SFTP realpath returned no path'))
      else resolve(value)
    })
  })
}

/**
 * `realpath -m` on an SFTP `realpath` lookup: an existing path comes back
 * canonical; a missing leaf keeps the resolved ancestor plus the absent suffix.
 */
async function canonicalViaSftp(
  lookup: (path: string) => Promise<string>,
  path: string,
  signal?: AbortSignal,
): Promise<string> {
  const missing: string[] = []
  let candidate = posix.normalize(path)
  while (true) {
    signal?.throwIfAborted()
    try {
      const real = await lookup(candidate)
      return missing.length === 0 ? real : posix.join(real, ...missing)
    } catch (error) {
      if (!isNotFound(error)) throw error
      const parent = posix.dirname(candidate)
      if (parent === candidate) throw error
      const base = posix.basename(candidate)
      if (base !== '' && base !== '/') missing.unshift(base)
      candidate = parent
    }
  }
}

/** Whether one SFTP/exec error means "path absent". */
function isNotFound(error: unknown): boolean {
  const code = String((error as { code?: unknown }).code ?? '')
  const message = String(error)
  return /NO_SUCH_FILE|ENOENT|no such file|does not exist/i.test(`${code} ${message}`)
}

export default SshFileSystem
