/**
 * Regression guard for `CoreSubprocessHandle` async `CORE_MISSING` fallback:
 * callers such as DSH's `LocalBashExecutor.executeArgv` capture
 * `handle.collected.stdout` and `handle.collected.stderr` synchronously right
 * after `spawn()`, before `hub.require()` settles. The collected container and
 * both stream readers must keep stable object identity and forward reads
 * (including non-zero byte offsets) to the fallback handle once it activates.
 * @module test/core-process-fallback-readers
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { SubprocessHandle, SubprocessOutcome, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { CoreSubprocessHandle } from '../src/core-process.ts'
import type { CoreHub } from '../src/core-hub.ts'
import { SshOutputCollector } from '../src/output.ts'
import { CoreMissingError } from '../src/remote-policy.ts'
import type { SshSubprocessHandle } from '../src/process.ts'

function collectSpec(): SubprocessSpawnSpec {
  return {
    argv: ['bash', '-lc', 'echo out; echo err >&2; exit 7'],
    cwd: '/tmp',
    stdio: {
      stdin: 'ignore',
      stdout: { maxBytes: 64 * 1024 },
      stderr: { maxBytes: 64 * 1024 },
    },
  }
}

function delayedMissingHub(): { hub: CoreHub; release: () => void } {
  let rejectRequire: ((error: unknown) => void) | undefined
  const pending = new Promise<never>((_resolve, reject) => {
    rejectRequire = reject
  })
  const hub = {
    require: () => pending,
    peek: () => undefined,
    hold: () => () => {},
    status: async () => ({ ok: false, detail: 'missing' }),
    close: () => {},
  } as unknown as CoreHub
  return {
    hub,
    release: () => { rejectRequire?.(new CoreMissingError('core not deployed')) },
  }
}

test('early-captured stdout/stderr readers observe full fallback output, offsets, and non-zero exit', async () => {
  const spillDir = mkdtempSync(join(tmpdir(), 'dsh-core-fallback-'))
  try {
    const { hub, release } = delayedMissingHub()
    const fbOut = new SshOutputCollector(64 * 1024, undefined, 'stdout', spillDir)
    const fbErr = new SshOutputCollector(64 * 1024, undefined, 'stderr', spillDir)
    let resolveDone: ((outcome: SubprocessOutcome) => void) | undefined
    const fbDone = new Promise<SubprocessOutcome>((resolve) => { resolveDone = resolve })
    let fallbackSpawned = false

    const fallbackHandle: SubprocessHandle = {
      pid: 4242,
      stdin: undefined,
      stdout: undefined,
      stderr: undefined,
      control: undefined,
      collected: { stdout: fbOut, stderr: fbErr },
      done: fbDone,
      terminate: () => {},
      waitForExit: async () => { await fbDone; return true },
    }

    const handle = new CoreSubprocessHandle(
      hub,
      'c1',
      '/tmp',
      collectSpec(),
      spillDir,
      undefined,
      'danger-full-access',
      () => {
        fallbackSpawned = true
        return fallbackHandle as unknown as SshSubprocessHandle
      },
    )

    // Synchronous capture right after spawn(), before hub.require() rejects.
    const earlyCollected = handle.collected
    const earlyStdout = earlyCollected.stdout
    const earlyStderr = earlyCollected.stderr
    assert.ok(earlyStdout !== undefined, 'stdout reader should exist synchronously')
    assert.ok(earlyStderr !== undefined, 'stderr reader should exist synchronously')
    assert.equal(fallbackSpawned, false)
    assert.deepEqual(earlyStdout.readFrom(0), { text: '', nextOffset: 0, lossy: false })
    assert.deepEqual(earlyStderr.readFrom(0), { text: '', nextOffset: 0, lossy: false })

    // Trigger async CORE_MISSING fallback and stream chunks into the fallback handle.
    release()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(fallbackSpawned, true)

    // Identity stability: early and late references are the same objects.
    assert.strictEqual(handle.collected, earlyCollected)
    assert.strictEqual(handle.collected.stdout, earlyStdout)
    assert.strictEqual(handle.collected.stderr, earlyStderr)

    fbOut.push(Buffer.from('hello '))
    fbErr.push(Buffer.from('warn1\n'))

    const outFirst = earlyStdout.readFrom(0)
    assert.equal(outFirst.text, 'hello ')
    assert.equal(outFirst.nextOffset, 6)
    assert.equal(outFirst.lossy, false)

    const errFirst = earlyStderr.readFrom(0)
    assert.equal(errFirst.text, 'warn1\n')
    assert.equal(errFirst.nextOffset, 6)
    assert.equal(errFirst.lossy, false)

    fbOut.push(Buffer.from('world\n'))
    fbErr.push(Buffer.from('boom\n'))
    resolveDone?.({ exitCode: 7, signal: null })

    const outcome = await handle.done
    assert.deepEqual(outcome, { exitCode: 7, signal: null })

    // Incremental reads using prior nextOffset work through early-captured readers.
    const outDelta = earlyStdout.readFrom(outFirst.nextOffset)
    assert.equal(outDelta.text, 'world\n')
    assert.equal(outDelta.nextOffset, 12)
    assert.equal(outDelta.lossy, false)

    const errDelta = earlyStderr.readFrom(errFirst.nextOffset)
    assert.equal(errDelta.text, 'boom\n')
    assert.equal(errDelta.nextOffset, 11)
    assert.equal(errDelta.lossy, false)

    // Full reads from offset 0 match between early and late readers.
    assert.deepEqual(earlyStdout.readFrom(0), handle.collected.stdout!.readFrom(0))
    assert.deepEqual(earlyStderr.readFrom(0), handle.collected.stderr!.readFrom(0))
    assert.equal(earlyStdout.readFrom(0).text, 'hello world\n')
    assert.equal(earlyStderr.readFrom(0).text, 'warn1\nboom\n')
  } finally {
    rmSync(spillDir, { recursive: true, force: true })
  }
})

test('terminate requested before async CORE_MISSING fallback forwards to the fallback handle', async () => {
  const spillDir = mkdtempSync(join(tmpdir(), 'dsh-core-fallback-term-'))
  try {
    const { hub, release } = delayedMissingHub()
    let fallbackTerminated = 0
    const fallbackHandle: SubprocessHandle = {
      pid: 4243,
      stdin: undefined,
      stdout: undefined,
      stderr: undefined,
      control: undefined,
      collected: {
        stdout: new SshOutputCollector(1024, undefined, 'stdout', spillDir),
        stderr: new SshOutputCollector(1024, undefined, 'stderr', spillDir),
      },
      done: Promise.resolve({ exitCode: null, signal: 'SIGTERM' }),
      terminate: () => { fallbackTerminated += 1 },
      waitForExit: async () => true,
    }

    const handle = new CoreSubprocessHandle(
      hub,
      'c1',
      '/tmp',
      collectSpec(),
      spillDir,
      undefined,
      'danger-full-access',
      () => fallbackHandle as unknown as SshSubprocessHandle,
    )

    handle.terminate()
    release()
    const outcome = await handle.done
    assert.equal(fallbackTerminated, 1)
    assert.deepEqual(outcome, { exitCode: null, signal: 'SIGTERM' })
  } finally {
    rmSync(spillDir, { recursive: true, force: true })
  }
})
