/**
 * BUG-33: a failed SFTP open must not stay cached. The next getSftp() retries
 * and can succeed; concurrent callers still share one in-flight open; dispose
 * ends a channel that finishes after teardown; a late failure of an older
 * attempt must not clear a newer one; one caller's abort must not poison the
 * shared open.
 * @module test/bug-33-sftp-retry
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { SshSession } from '../src/ssh-core.ts'
import type { Client as ClientType, SFTPWrapper } from 'ssh2'

type SftpCallback = (error: Error | undefined, sftp: SFTPWrapper) => void

interface FakeSftp extends EventEmitter {
  ended: number
  end(): void
}

function fakeSftp(): FakeSftp {
  const wrapper = new EventEmitter() as FakeSftp
  wrapper.ended = 0
  wrapper.end = () => {
    wrapper.ended += 1
    wrapper.emit('close')
  }
  return wrapper
}

function exposed(session: SshSession): {
  connected: boolean
  sftp: unknown
  sftpOpening: unknown
  open: () => Promise<ClientType>
} {
  return session as unknown as never
}

/** Let getSftp reach the stubbed client.sftp() after the chain open resolves. */
async function waitUntil(ready: () => boolean): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    if (ready()) return
    await Promise.resolve()
  }
  throw new Error('timed out waiting for the SFTP open to start')
}

/** Session whose chain open returns a client with a controllable `sftp()`. */
function sessionWithSftp(openSftp: (cb: SftpCallback) => void): SshSession {
  const session = new SshSession([{ host: 'h', port: 22, username: 'u' }], false, [])
  const client = {
    sftp: openSftp,
    end() { /* chain teardown in tests is a no-op */ },
    on() { return client },
  }
  const inner = exposed(session)
  inner.open = () => {
    inner.connected = true
    return Promise.resolve(client as unknown as ClientType)
  }
  return session
}

test('BUG-33: a failed SFTP open is retried on the next getSftp and can succeed', async () => {
  let opens = 0
  const live = fakeSftp()
  const session = sessionWithSftp((cb) => {
    opens += 1
    if (opens === 1) cb(new Error('sftp channel open failed'), undefined as unknown as SFTPWrapper)
    else cb(undefined, live as unknown as SFTPWrapper)
  })

  await assert.rejects(() => session.getSftp(), /sftp channel open failed/)
  assert.equal(exposed(session).sftpOpening, undefined)
  const recovered = await session.getSftp()
  assert.equal(recovered, live)
  assert.equal(opens, 2)
})

test('BUG-33: concurrent getSftp callers share one in-flight open', async () => {
  let opens = 0
  let release: SftpCallback | undefined
  const live = fakeSftp()
  const session = sessionWithSftp((cb) => {
    opens += 1
    release = cb
  })

  const first = session.getSftp()
  const second = session.getSftp()
  await waitUntil(() => release !== undefined)
  assert.equal(opens, 1)
  release!(undefined, live as unknown as SFTPWrapper)
  assert.equal(await first, live)
  assert.equal(await second, live)
  assert.equal(opens, 1)
})

test('BUG-33: dispose during an in-flight open ends the late channel and clears the cache', async () => {
  let release: SftpCallback | undefined
  const live = fakeSftp()
  const session = sessionWithSftp((cb) => { release = cb })

  const pending = session.getSftp()
  await waitUntil(() => release !== undefined)
  session.dispose()
  assert.equal(exposed(session).sftpOpening, undefined)
  release!(undefined, live as unknown as SFTPWrapper)
  await assert.rejects(() => pending, /disposing/)
  assert.equal(live.ended, 1)
  assert.equal(exposed(session).sftp, undefined)
  await assert.rejects(() => session.getSftp(), /disposing/)
})

test('BUG-33: dispose after a failed open leaves no cached SFTP promise', async () => {
  const session = sessionWithSftp((cb) => {
    cb(new Error('sftp channel open failed'), undefined as unknown as SFTPWrapper)
  })
  await assert.rejects(() => session.getSftp(), /sftp channel open failed/)
  session.dispose()
  assert.equal(exposed(session).sftpOpening, undefined)
  assert.equal(exposed(session).sftp, undefined)
})

test('BUG-33: a late failure of an older open does not clear a newer attempt', async () => {
  let opens = 0
  const pending: SftpCallback[] = []
  const live = fakeSftp()
  const session = sessionWithSftp((cb) => {
    opens += 1
    pending.push(cb)
  })

  const first = session.getSftp()
  const sibling = session.getSftp()
  await waitUntil(() => pending.length === 1)
  pending[0]!(new Error('first open failed'), undefined as unknown as SFTPWrapper)
  await assert.rejects(() => first, /first open failed/)

  const retry = session.getSftp()
  await waitUntil(() => pending.length === 2)
  assert.equal(opens, 2)
  await assert.rejects(() => sibling, /first open failed/)
  pending[1]!(undefined, live as unknown as SFTPWrapper)
  assert.equal(await retry, live)
  assert.equal(await session.getSftp(), live)
  assert.equal(opens, 2)
})

test('BUG-33: one caller aborting does not fail a concurrent waiter or the next retry', async () => {
  let opens = 0
  let release: SftpCallback | undefined
  const live = fakeSftp()
  const session = sessionWithSftp((cb) => {
    opens += 1
    release = cb
  })

  const abort = new AbortController()
  const aborted = session.getSftp(abort.signal)
  const waiter = session.getSftp()
  await waitUntil(() => release !== undefined)
  abort.abort()
  release!(undefined, live as unknown as SFTPWrapper)
  await assert.rejects(() => aborted, (error: unknown) => {
    return error instanceof Error && error.name === 'AbortError'
  })
  assert.equal(await waiter, live)
  assert.equal(await session.getSftp(), live)
  assert.equal(opens, 1)
})
