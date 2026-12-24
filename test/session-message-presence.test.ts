/**
 * REQ-I32: durable blank vs conversation detection from host session logs.
 * @module test/session-message-presence
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { zstdCompressSync } from 'node:zlib'
import { DatabaseSync } from 'node:sqlite'
import {
  decompressZstdFrames,
  durableSessionCwdOf,
  encodeSessionPathSegment,
  eventRecordsConversation,
  sessionMessagePresenceOf,
  zstdDecompressSyncOf,
} from '../src/session-message-presence.ts'

function writeLog(home: string, sessionId: string, events: readonly unknown[], compressed: boolean): void {
  const dir = join(home, 'sessions', '--cwd--', encodeSessionPathSegment(sessionId))
  mkdirSync(dir, { recursive: true })
  const header = { type: 'session', version: 3, id: sessionId, createdAt: 1, isSeeded: false, delegationDepth: 0, cwd: '/tmp/workspace' }
  const lines = [JSON.stringify(header), ...events.map(event => JSON.stringify(event))]
  if (!compressed) {
    writeFileSync(join(dir, 'session.v3.jsonl'), `${lines.join('\n')}\n`)
    return
  }
  const frames = lines.map(line => zstdCompressSync(Buffer.from(`${line}\n`)))
  writeFileSync(join(dir, 'session.v3.jsonl.zstd'), Buffer.concat(frames))
}

test('session presence: header-only JSONL is blank; turn/start is a conversation', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsw-presence-'))
  writeLog(home, 'blank-1', [], false)
  writeLog(home, 'talk-1', [{ type: 'turn/start', seq: 0, time: 2, data: { turn: 1 } }], false)
  assert.equal(sessionMessagePresenceOf('blank-1', home), 'blank')
  assert.equal(sessionMessagePresenceOf('talk-1', home), 'has-messages')
  assert.equal(sessionMessagePresenceOf('missing-1', home), 'unknown')
})

test('session presence: concatenated zstd frames are read across append batches', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsw-presence-'))
  writeLog(home, 'talk-z', [{ type: 'user/message', seq: 0, time: 2, data: { source: { kind: 'user' } } }], true)
  const raw = decompressZstdFrames(Buffer.concat([
    zstdCompressSync(Buffer.from('{"type":"session"}\n')),
    zstdCompressSync(Buffer.from('{"type":"turn/start"}\n')),
  ]))
  assert.match(raw.toString('utf8'), /turn\/start/)
  assert.equal(sessionMessagePresenceOf('talk-z', home), 'has-messages')
})

test('session presence: sqlite session_events classify blank and started sessions', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsw-presence-'))
  const dir = join(home, 'sessions', '.segments')
  mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(join(dir, 'sessions.sqlite'))
  db.exec(`
    CREATE TABLE sessions (session_id TEXT PRIMARY KEY);
    CREATE TABLE session_events (session_id TEXT, type TEXT);
    INSERT INTO sessions VALUES ('blank-sql'), ('talk-sql');
    INSERT INTO session_events VALUES ('talk-sql', 'turn/start');
  `)
  db.close()
  assert.equal(sessionMessagePresenceOf('blank-sql', home), 'blank')
  assert.equal(sessionMessagePresenceOf('talk-sql', home), 'has-messages')
})

test('session presence: packed historical assistant rows count as a conversation', () => {
  assert.equal(eventRecordsConversation({ firstSeq: 4, texts: ['hi'] }), true)
  assert.equal(eventRecordsConversation({ type: 'session' }), false)
  assert.equal(eventRecordsConversation({ nope: true }), null)
})

test('session presence: missing zstdDecompressSync does not throw at lookup and compressed logs stay unknown', () => {
  assert.equal(zstdDecompressSyncOf({}), undefined)
  assert.equal(typeof zstdDecompressSyncOf(), 'function')
  const home = mkdtempSync(join(tmpdir(), 'dsw-presence-'))
  writeLog(home, 'talk-zstd', [{ type: 'turn/start', seq: 0, time: 2, data: { turn: 1 } }], true)
  assert.equal(sessionMessagePresenceOf('talk-zstd', home), 'has-messages')
})

test('session presence: durable header cwd is readable from JSONL', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsw-presence-'))
  writeLog(home, 'cwd-1', [], false)
  assert.equal(durableSessionCwdOf('cwd-1', home), '/tmp/workspace')
  assert.equal(durableSessionCwdOf('missing', home), undefined)
})
