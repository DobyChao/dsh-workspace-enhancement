/**
 * REQ-I32: decide whether a session has already started a conversation.
 *
 * Host `sessionListMetadata.blank` starts true and flips on the first
 * `turn/start`. After a host restart that fact lives in the durable session
 * log (`<dsh home>/sessions`), not in plugin memory. When the log cannot be
 * read with confidence, the result is `unknown` and callers must leave the
 * session's side directories unchanged.
 *
 * @module dsh-workspace-enhancement/session-message-presence
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import * as zlib from 'node:zlib'
import { DatabaseSync } from 'node:sqlite'
import type { Context } from '@deepseek-ai/cordis'

/** Confirmed blank, confirmed started, or not safe to classify. */
export type SessionMessagePresence = 'blank' | 'has-messages' | 'unknown'

/** Node 22.8–22.14 do not export `zstdDecompressSync`; a static named import throws at load. */
export function zstdDecompressSyncOf(
  mod: { zstdDecompressSync?: unknown } = zlib,
): ((buffer: Buffer) => Buffer) | undefined {
  return typeof mod.zstdDecompressSync === 'function'
    ? mod.zstdDecompressSync as (buffer: Buffer) => Buffer
    : undefined
}

const ZSTD_MAGIC = 0xfd2fb528

/** Event types that mean the session is no longer a blank conversation. */
const CONVERSATION_EVENT_TYPES = new Set([
  'turn/start',
  'user/message',
  'assistant/message',
  'assistant/attempt',
  'tool/call',
  'tool/result',
])

/**
 * Encode a session id as the JSONL backend's single path segment.
 * Safe code units stay literal; every other unit becomes `~XXXX`.
 */
export function encodeSessionPathSegment(raw: string): string {
  if (raw.length === 0) throw new Error('cannot encode an empty path segment')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
  }
  return out
}

/** True when one decoded event (or packed historical row) records conversation. */
export function eventRecordsConversation(value: unknown): boolean | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (typeof record.type === 'string') {
    if (record.type === 'session') return false
    return CONVERSATION_EVENT_TYPES.has(record.type)
  }
  // Released v0/v1 packed Assistant-delta rows carry `firstSeq` and no `type`.
  // Those rows only exist after a turn has started.
  if (typeof record.firstSeq === 'number') return true
  return null
}

/**
 * Classify one session from the live store, then from durable host storage.
 * `dshHome` is the directory that holds `sessions/` and the plugin state file.
 */
export function sessionMessagePresenceOf(
  sessionId: string,
  dshHome: string,
  ctx?: Context,
): SessionMessagePresence {
  const sid = sessionId.trim()
  if (sid === '') return 'unknown'
  const live = liveSessionPresence(sid, ctx)
  if (live !== undefined) return live
  return durableSessionPresence(sid, dshHome)
}

/**
 * Durable cwd from the host session header, used when the live session is not
 * loaded. Returns undefined when the log cannot be read with confidence.
 */
export function durableSessionCwdOf(sessionId: string, dshHome: string): string | undefined {
  const sid = sessionId.trim()
  if (sid === '') return undefined
  const sessionsRoot = join(dshHome, 'sessions')
  const sqlite = sqliteSessionCwd(sid, join(sessionsRoot, '.segments', 'sessions.sqlite'))
  if (sqlite !== undefined) return sqlite === '' ? undefined : sqlite
  return jsonlSessionCwd(sid, sessionsRoot)
}

/** Read a live Cordis session when the host has already loaded it. */
function liveSessionPresence(sessionId: string, ctx: Context | undefined): SessionMessagePresence | undefined {
  if (ctx === undefined || typeof ctx.get !== 'function') return undefined
  const sessions = ctx.get('sessions', false) as { get?: (id: string) => unknown } | undefined
  if (sessions === undefined || typeof sessions.get !== 'function') return undefined
  let session: unknown
  try {
    session = sessions.get(sessionId)
  } catch {
    return undefined
  }
  if (session === undefined || session === null) return undefined
  const events = eventsOfLiveSession(session)
  if (events === null) return undefined
  return presenceOfEvents(events)
}

/** Duck-typed event snapshot across host families (`snapshotEvents` / `ownEvents` / `events`). */
function eventsOfLiveSession(session: unknown): readonly unknown[] | null {
  if (typeof session !== 'object' || session === null) return null
  const record = session as {
    snapshotEvents?: () => unknown
    ownEvents?: () => unknown
    events?: unknown
  }
  try {
    if (typeof record.snapshotEvents === 'function') {
      const events = record.snapshotEvents()
      return Array.isArray(events) ? events : null
    }
    if (typeof record.ownEvents === 'function') {
      const events = record.ownEvents()
      return Array.isArray(events) ? events : null
    }
    if (Array.isArray(record.events)) return record.events
  } catch {
    return null
  }
  return null
}

function durableSessionPresence(sessionId: string, dshHome: string): SessionMessagePresence {
  const sessionsRoot = join(dshHome, 'sessions')
  const sqlite = sqliteSessionPresence(sessionId, join(sessionsRoot, '.segments', 'sessions.sqlite'))
  if (sqlite !== undefined) return sqlite
  return jsonlSessionPresence(sessionId, sessionsRoot)
}

/**
 * SQLite provider: `session_events.type` is stored even for cold-archived rows,
 * so a conversation check does not need to decode event payloads.
 * @returns undefined when this backend is absent or does not know the session.
 */
function sqliteSessionPresence(sessionId: string, dbPath: string): SessionMessagePresence | undefined {
  if (!existsSync(dbPath)) return undefined
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    const row = db.prepare('SELECT 1 AS ok FROM sessions WHERE session_id = ?').get(sessionId) as { ok?: number } | undefined
    if (row === undefined) return undefined
    const hit = db.prepare(
      `SELECT 1 AS ok FROM session_events
       WHERE session_id = ? AND type IN ('turn/start', 'user/message', 'assistant/message', 'assistant/attempt', 'tool/call', 'tool/result')
       LIMIT 1`,
    ).get(sessionId) as { ok?: number } | undefined
    return hit === undefined ? 'blank' : 'has-messages'
  } catch {
    return 'unknown'
  } finally {
    try {
      db?.close()
    } catch {
      // Closing a failed read must not hide the unknown result.
    }
  }
}

function sqliteSessionCwd(sessionId: string, dbPath: string): string | undefined {
  if (!existsSync(dbPath)) return undefined
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    const row = db.prepare('SELECT cwd FROM sessions WHERE session_id = ?').get(sessionId) as { cwd?: unknown } | undefined
    if (row === undefined) return undefined
    return typeof row.cwd === 'string' ? row.cwd : ''
  } catch {
    return undefined
  } finally {
    try {
      db?.close()
    } catch {
      // Ignore close failures; the caller falls through to JSONL.
    }
  }
}

function jsonlSessionCwd(sessionId: string, sessionsRoot: string): string | undefined {
  if (!existsSync(sessionsRoot)) return undefined
  let encoded: string
  try {
    encoded = encodeSessionPathSegment(sessionId)
  } catch {
    return undefined
  }
  const logPath = findJsonlLog(sessionsRoot, encoded)
  if (logPath === null) return undefined
  try {
    const text = readJsonlText(logPath)
    const first = text.split('\n').find(line => line.trim() !== '')
    if (first === undefined) return undefined
    const parsed = JSON.parse(first) as { type?: unknown; cwd?: unknown }
    if (parsed.type !== 'session') return undefined
    return typeof parsed.cwd === 'string' && parsed.cwd.trim() !== '' ? parsed.cwd : undefined
  } catch {
    return undefined
  }
}

/** JSONL provider: find the session directory by encoded id and scan the newest generation. */
function jsonlSessionPresence(sessionId: string, sessionsRoot: string): SessionMessagePresence {
  if (!existsSync(sessionsRoot)) return 'unknown'
  let encoded: string
  try {
    encoded = encodeSessionPathSegment(sessionId)
  } catch {
    return 'unknown'
  }
  const logPath = findJsonlLog(sessionsRoot, encoded)
  if (logPath === null) return 'unknown'
  try {
    const text = readJsonlText(logPath)
    return presenceOfJsonl(text)
  } catch {
    return 'unknown'
  }
}

function findJsonlLog(sessionsRoot: string, encodedId: string): string | null {
  let projects: string[]
  try {
    projects = readdirSync(sessionsRoot)
  } catch {
    return null
  }
  for (const project of projects) {
    if (project === '.segments') continue
    const sessionDir = join(sessionsRoot, project, encodedId)
    let stat
    try {
      stat = statSync(sessionDir)
    } catch {
      continue
    }
    if (!stat.isDirectory()) continue
    const selected = newestGenerationLog(sessionDir)
    if (selected !== null) return selected
  }
  return null
}

/** Highest `session.vN.jsonl(.zstd)` wins; version 0 keeps the untagged name. */
function newestGenerationLog(sessionDir: string): string | null {
  let names: string[]
  try {
    names = readdirSync(sessionDir)
  } catch {
    return null
  }
  let bestVersion = -1
  let bestPath: string | null = null
  let bestCompressed = false
  for (const name of names) {
    const parsed = parseGenerationName(name)
    if (parsed === null) continue
    if (parsed.version > bestVersion || (parsed.version === bestVersion && parsed.compressed && !bestCompressed)) {
      bestVersion = parsed.version
      bestPath = join(sessionDir, name)
      bestCompressed = parsed.compressed
    }
  }
  return bestPath
}

function parseGenerationName(name: string): { version: number; compressed: boolean } | null {
  const compressed = name.endsWith('.jsonl.zstd')
  const raw = name.endsWith('.jsonl')
  if (!compressed && !raw) return null
  const stem = compressed ? name.slice(0, -'.jsonl.zstd'.length) : name.slice(0, -'.jsonl'.length)
  if (stem === 'session') return { version: 0, compressed }
  const match = /^session\.v([1-9][0-9]*)$/.exec(stem)
  if (match === null) return null
  return { version: Number(match[1]), compressed }
}

function readJsonlText(path: string): string {
  const bytes = readFileSync(path)
  if (path.endsWith('.jsonl.zstd')) {
    const inflate = zstdDecompressSyncOf()
    if (inflate === undefined) throw new Error('zstd session log cannot be read on this Node runtime')
    return decompressZstdFrames(bytes, inflate).toString('utf8')
  }
  return bytes.toString('utf8')
}

/**
 * JSONL logs are concatenated checksummed Zstandard frames (one per append).
 * Node's one-shot decoder only expands the first frame, so each frame is
 * located and inflated separately. A torn tail is ignored.
 */
export function decompressZstdFrames(
  buffer: Buffer,
  inflate: (buffer: Buffer) => Buffer = (() => {
    const fn = zstdDecompressSyncOf()
    if (fn === undefined) throw new Error('zstd session log cannot be read on this Node runtime')
    return fn
  })(),
): Buffer {
  const parts: Buffer[] = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) break
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`corrupt Zstandard session log: invalid frame magic at byte ${offset}`)
    }
    offset += 4
    if (offset === buffer.length) break
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 24) !== 0) {
      throw new Error(`corrupt Zstandard session log: reserved frame-header bit at byte ${offset - 1}`)
    }
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 32) !== 0
    const checksum = (descriptor & 4) !== 0
    const dictionaryFlag = descriptor & 3
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) break
    offset += remainingHeaderBytes
    let complete = true
    for (;;) {
      if (buffer.length - offset < 3) {
        complete = false
        break
      }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 3
      const blockSize = blockHeader >>> 3
      if (blockType === 3) {
        throw new Error(`corrupt Zstandard session log: reserved block type at byte ${offset - 3}`)
      }
      const payloadBytes = blockType === 1 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) {
        complete = false
        break
      }
      offset += payloadBytes
      if (lastBlock) break
    }
    if (!complete) break
    if (checksum) {
      if (buffer.length - offset < 4) break
      offset += 4
    }
    parts.push(inflate(buffer.subarray(start, offset)))
  }
  if (parts.length === 0) throw new Error('corrupt Zstandard session log: no complete frame')
  return Buffer.concat(parts)
}

function presenceOfJsonl(text: string): SessionMessagePresence {
  const lines = text.split('\n')
  let sawHeader = false
  for (const line of lines) {
    if (line.trim() === '') continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line) as unknown
    } catch {
      return 'unknown'
    }
    const conversation = eventRecordsConversation(parsed)
    if (conversation === null) return 'unknown'
    if (!sawHeader) {
      const record = parsed as { type?: unknown }
      if (record.type !== 'session') return 'unknown'
      sawHeader = true
      continue
    }
    if (conversation) return 'has-messages'
  }
  return sawHeader ? 'blank' : 'unknown'
}

function presenceOfEvents(events: readonly unknown[]): SessionMessagePresence {
  for (const event of events) {
    const conversation = eventRecordsConversation(event)
    if (conversation === null) return 'unknown'
    if (conversation) return 'has-messages'
  }
  return 'blank'
}
