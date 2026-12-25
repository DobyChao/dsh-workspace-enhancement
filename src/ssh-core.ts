/**
 * Shared SSH connection mechanics for dsh-workspace-enhancement.
 *
 * One copy of the ProxyJump-chain open, host-key verification, exec channel
 * collection, remote-environment read (with cache), SFTP caching, and shell
 * quoting helpers that the aggregate `ctx.ssh` runtime and the registry-owned
 * `SshConnection` both need. The connection-world contracts (`SshTransport`,
 * `ExecOutcome`, `JumpConfig`, `SshConnectionSpec`) are unchanged; this module
 * only removes the duplicated implementations of `runtime.ts` and
 * `connection.ts`, which are thin shells around {@link SshSession} now.
 * @module dsh-workspace-enhancement/ssh-core
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, posix } from 'node:path'
import { Client } from 'ssh2'
import type { ClientChannel, ConnectConfig, SFTPWrapper } from 'ssh2'

/** Collected result of one control-plane command. */
export interface ExecOutcome {
  /** Exit code; null when the command died from a signal. */
  exitCode: number | null
  /** Terminating signal; null on normal exit. */
  signal: string | null
  /** Collected standard output. */
  stdout: string
  /** Collected standard error. */
  stderr: string
}

/** One connection hop after auth and defaults are resolved. */
export interface ResolvedConnectionHost {
  host: string
  port: number
  username: string
  password?: string
  privateKey?: string | Buffer
  passphrase?: string
  agent?: string
  readyTimeout: number
  keepaliveInterval: number
  keepaliveCountMax: number
}

/**
 * Quote one argument for a POSIX login shell: single quotes with the only
 * escaping a single-quoted string needs. Identical in spirit to the E2B
 * adapter's helper so both remote providers share one quoting rule.
 * @param value - exact argument value to preserve.
 * @returns a single shell word with no interpolation.
 */
export function quoteShellArg(value: string): string {
  return `'${value.replaceAll('\'', '\'"\'"\'')}'`
}

/**
 * Wrap a remote command so it runs from the configured working directory.
 * @param cwd - absolute remote working directory.
 * @param command - the remote command to run there.
 * @returns the `cd`-guarded command text.
 */
export function wrapCwd(cwd: string, command: string): string {
  return `cd -- ${quoteShellArg(cwd)} && ${command}`
}

/** OpenSSH's default identity probe order, used when no auth is configured. */
const DEFAULT_IDENTITY_FILES = ['.ssh/id_ed25519', '.ssh/id_ecdsa', '.ssh/id_rsa']

/**
 * The first existing OpenSSH default identity, mirroring the ssh client's own
 * probe: a hop with no password, key, or agent configured would otherwise be
 * rejected by every server because ssh2 never tries default key files.
 */
export function defaultIdentity(): string | undefined {
  for (const candidate of DEFAULT_IDENTITY_FILES) {
    const expanded = join(homedir(), candidate)
    if (existsSync(expanded)) return readFileSync(expanded, 'utf8')
  }
  return undefined
}

/**
 * Reads an identity value that is either PEM content or a local identity-file
 * path. A missing file must not leak its local path into a user-facing message
 * — the raw ENOENT text is replaced by a sanitized one here because the
 * `ctx.ssh` construction path (resolveHost/resolveJump) has no connect-rewrap
 * layer to clean it. The error object is kept (code/name preserved).
 */
export function resolvePrivateKey(value: string): string | Buffer {
  if (value.includes('-----BEGIN')) return value
  try {
    return readFileSync(value, 'utf8')
  } catch (error) {
    if (error instanceof Error) error.message = 'dsw: cannot read private key: <redacted>'
    throw error
  }
}

/**
 * Build the host-key verifier for strict checking: accept only a key whose
 * SHA256 fingerprint or raw base64 encoding matches a known-hosts entry.
 * @param knownHosts - configured trusted fingerprints or keys.
 * @returns a verifier accepting exactly the matching keys.
 */
export function hostVerifierFor(knownHosts: readonly string[]): (key: Buffer) => boolean {
  return (key: Buffer): boolean => {
    const fingerprint = `SHA256:${createHash('sha256').update(key).digest('base64')}`
    const raw = key.toString('base64')
    return knownHosts.some((entry) => {
      // A known_hosts line is "<host> <keytype> <token>"; the token is the field that varies.
      const token = entry.trim().split(/\s+/).at(-1) ?? ''
      return token === fingerprint || token === raw
    })
  }
}

/**
 * Shape the ssh2 connection config for one hop, without the jump socket.
 * Host-key verification and the default-identity probe apply per hop, so a
 * jump chain is verified at every boundary it crosses. A caller-supplied
 * per-hop verifier (TOFU) wins over the static known-hosts list; `strict`
 * falls back to {@link hostVerifierFor} otherwise.
 */
export function toConnectConfig(
  host: ResolvedConnectionHost,
  strict: boolean,
  knownHosts: readonly string[],
  hostVerifier?: (host: ResolvedConnectionHost, key: Buffer) => boolean,
): ConnectConfig {
  const config: ConnectConfig = {
    host: host.host,
    port: host.port,
    username: host.username,
    readyTimeout: host.readyTimeout,
    keepaliveInterval: host.keepaliveInterval,
    keepaliveCountMax: host.keepaliveCountMax,
  }
  if (host.password !== undefined) config.password = host.password
  if (host.privateKey !== undefined) config.privateKey = host.privateKey
  if (host.passphrase !== undefined) config.passphrase = host.passphrase
  if (host.agent !== undefined) config.agent = host.agent
  if (hostVerifier !== undefined) {
    const hop = host
    config.hostVerifier = (key: Buffer) => hostVerifier(hop, key)
  } else if (strict) {
    config.hostVerifier = hostVerifierFor(knownHosts)
  }
  if (config.password === undefined && config.privateKey === undefined && config.agent === undefined) {
    const identity = defaultIdentity()
    if (identity !== undefined) config.privateKey = identity
  }
  return config
}

/** Resolve once the client reaches its ready state. */
export function connectReady(client: Client, config: ConnectConfig): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onReady = (): void => { cleanup(); resolve() }
    const onError = (error: Error): void => { cleanup(); reject(error) }
    const cleanup = (): void => {
      client.removeListener('ready', onReady)
      client.removeListener('error', onError)
    }
    client.once('ready', onReady)
    client.once('error', onError)
    client.connect(config)
  })
}

/** Open a direct-tcpip channel through one already-connected hop. */
export function forwardThrough(client: Client, host: string, port: number): Promise<ClientChannel> {
  return new Promise<ClientChannel>((resolve, reject) => {
    client.forwardOut('127.0.0.1', 0, host, port, (error, channel) => {
      if (error !== undefined) reject(error)
      else resolve(channel)
    })
  })
}

/**
 * Open the whole jump chain: each hop connects after the previous one, and the
 * last client is the target. On failure the already-opened clients are ended
 * (the original error owns the failure) and it is rethrown.
 * @param hostVerifier - optional per-hop verifier (TOFU); wins over strict.
 * @param onClient - optional callback run with each client immediately after
 * construction, BEFORE its connect attempt — the seam where a session owner
 * attaches lifecycle listeners so no window exists in which an emitted
 * `'error'` would be unobserved (an unobserved ssh2 `'error'` crashes the
 * host process).
 * @returns the opened clients, target last.
 */
export async function openChain(
  hosts: readonly ResolvedConnectionHost[],
  strict: boolean,
  knownHosts: readonly string[],
  hostVerifier?: (host: ResolvedConnectionHost, key: Buffer) => boolean,
  onClient?: (client: Client) => void,
): Promise<Client[]> {
  const clients: Client[] = []
  try {
    for (let index = 0; index < hosts.length; index += 1) {
      const host = hosts[index] as ResolvedConnectionHost
      const previous = clients[index - 1]
      const client = new Client()
      onClient?.(client)
      clients.push(client)
      const config = toConnectConfig(host, strict, knownHosts, hostVerifier)
      if (previous === undefined) {
        await connectReady(client, config)
      } else {
        const socket = await forwardThrough(previous, host.host, host.port)
        await connectReady(client, { ...config, sock: socket })
      }
    }
    return clients
  } catch (error) {
    for (const client of clients.reverse()) {
      try {
        client.end()
      } catch (_alreadyEnded) {
        // Best-effort teardown of the partial chain; the original error owns the failure.
      }
    }
    throw error
  }
}

/**
 * Run one control-plane command on an authenticated client with collected
 * output. Used by adapters for executable lookup, canonical-path resolution,
 * and the remote-environment probe, not for user work.
 * @param client - the authenticated target client.
 * @param text - remote command text (already shell-quoted by the caller).
 * @param opts - optional cancellation.
 * @returns the collected exit facts and output.
 */
export function execChannel(client: Client, text: string, opts?: { signal?: AbortSignal }): Promise<ExecOutcome> {
  return new Promise<ExecOutcome>((resolve, reject) => {
    // Buffer whole chunks and decode once: SSH data events may split a
    // multi-byte UTF-8 character across two callbacks, so per-chunk
    // decoding would corrupt it.
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let settled = false
    let channel: ClientChannel | undefined
    const finish = (exitCode: number | null, signal: string | null): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve({
        exitCode,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      })
    }
    const onAbort = (): void => {
      // Closing the channel ends the remote command; its close event reports the outcome.
      channel?.close()
    }
    const cleanup = (): void => { opts?.signal?.removeEventListener('abort', onAbort) }
    client.exec(text, { pty: false }, (error, stream) => {
      if (error !== undefined) { cleanup(); reject(error); return }
      channel = stream
      stream.on('data', (data: Buffer) => { stdoutChunks.push(data) })
      stream.stderr.on('data', (data: Buffer) => { stderrChunks.push(data) })
      stream.on('close', (code: number | null, signal: string | null) => { finish(code, signal) })
    })
    if (opts?.signal?.aborted === true) { onAbort(); return }
    opts?.signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Open a long-lived remote exec whose stdout is NOT collected into a string.
 * The framed core RPC (REQ-I5) lives on this duplex; {@link execChannel}
 * would swallow the protocol bytes.
 */
export function startExec(
  client: Client,
  text: string,
  opts?: {
    signal?: AbortSignal | undefined
    /** Drain exec stderr (ssh2 otherwise buffers it and can stall or drop the channel). */
    onStderr?: ((chunk: Buffer) => void) | undefined
  },
): Promise<ClientChannel> {
  return new Promise<ClientChannel>((resolve, reject) => {
    let settled = false
    let channel: ClientChannel | undefined
    const onAbort = (): void => { channel?.close() }
    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      opts?.signal?.removeEventListener('abort', onAbort)
      reject(error)
    }
    client.exec(text, { pty: false }, (error, stream) => {
      if (error !== undefined) {
        fail(error)
        return
      }
      channel = stream
      // Always drain stderr: unread stderr is a known ssh2 stall, and jail
      // failures (`dsh-core: jail: …`) are written here, not stdout.
      stream.stderr.on('data', (chunk: Buffer) => { opts?.onStderr?.(chunk) })
      if (settled) {
        stream.close()
        return
      }
      if (opts?.signal?.aborted === true) {
        stream.close()
        const reason = opts.signal.reason
        fail(reason instanceof Error ? reason : new Error('aborted'))
        return
      }
      settled = true
      // The serve outlives one tool call (ADR-0024 idle 10 min). Do not close
      // the channel when the opener's AbortSignal later fires.
      opts?.signal?.removeEventListener('abort', onAbort)
      resolve(stream)
    })
    if (opts?.signal?.aborted === true) {
      const reason = opts.signal.reason
      fail(reason instanceof Error ? reason : new Error('aborted'))
      return
    }
    opts?.signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Parse the NUL-delimited name/value stream produced by a remote `env -0`. */
export function parseRemoteEnvironment(stdout: string): Record<string, string> {
  const environment: Record<string, string> = {}
  for (const entry of stdout.split('\0')) {
    if (entry.length === 0) continue
    const separator = entry.indexOf('=')
    if (separator <= 0) continue
    environment[entry.slice(0, separator)] = entry.slice(separator + 1)
  }
  return environment
}

/**
 * Map a caller-supplied working directory onto a remote host. The harness
 * hands providers the session cwd, which is a local path when the harness
 * runs on the developer machine; a local absolute path (Windows drive, UNC)
 * or a relative path has no meaning on the remote host, so it is redirected
 * to the configured remote cwd. A POSIX absolute path is a remote path and
 * passes through unchanged.
 * @param fallback - the transport's default remote working directory.
 * @param cwd - the caller-supplied working directory, or `undefined` for the default.
 * @returns the remote working directory to execute in.
 */
export function resolveRemoteCwd(fallback: string, cwd: string | undefined): string {
  if (cwd === undefined) return fallback
  if (cwd.startsWith('ssh://')) {
    throw new Error('dsw: ssh:// working directories must be routed through ctx.subprocess or ctx.fs; ctx.ssh cannot choose a registry connection')
  }
  if (posix.isAbsolute(cwd)) return cwd
  if (/^[A-Za-z]:[\\/]/.test(cwd) || cwd.startsWith('//') || cwd.startsWith('\\\\')) return fallback
  return posix.resolve(fallback, cwd)
}

/** Options shared by every session owner (runtime service or registry connection). */
export interface SshSessionOptions {
  /** Error message when an operation runs after dispose. */
  disposedMessage?: string
  /** Optional rewriter of a failed chain open (the registry rewraps ssh2 transport codes). */
  connectErrorRewriter?: (error: unknown) => unknown
  /** Owner label embedded in the remote-environment failure message. */
  label?: string
  /**
   * Map a caller-supplied working directory onto this session's remote host.
   */
  resolveRemoteCwd?: (cwd: string | undefined) => string
  /**
   * Optional per-hop host-key verifier (TOFU); when set it wins over the
   * static `strict`/`knownHosts` pair on every hop of the chain.
   */
  hostVerifier?: (host: ResolvedConnectionHost, key: Buffer) => boolean
  /**
   * Optional async host enrichment run before the chain opens (e.g. resolving
   * a keychain-backed password). The resolved hops replace the configured ones
   * for this attempt only; nothing is persisted.
   */
  resolveHosts?: (hosts: readonly ResolvedConnectionHost[]) => Promise<readonly ResolvedConnectionHost[]>
  /**
   * Optional message redactor for errors leaving this session (connect
   * rewrap, environment-read failure). Applies to the transited message text
   * only — the error object's shape (name, code, cause) is preserved.
   */
  redactMessage?: (message: string) => string
}

/**
 * Observe one opened chain client for transport-level death. ssh2 emits a
 * bare `'error'` (e.g. a post-auth ECONNRESET) on the Client; with no
 * listener attached Node turns it into an uncaught exception that kills the
 * host process. The `'close'` event covers silent socket death without an
 * error. Both are terminal for the chain.
 * @param client - a client returned by (or handed to) {@link openChain}.
 * @param onDead - called at most once per client; the error is present for
 * the `'error'` path and absent for a clean/silent close.
 */
export function watchChainClient(client: Client, onDead: (error?: Error) => void): void {
  client.on('error', (error: Error) => { onDead(error) })
  client.on('close', () => { onDead() })
}

/**
 * One authenticated SSH session state shared by the aggregate runtime and the
 * registry-owned connections: the opened jump chain, the lazily shared SFTP
 * channel, and the cached remote login environment, plus disposal. Order and
 * failure semantics match the connection owner both callers used before the
 * extraction (target channel closed before the jump clients, partial chain
 * ended on failure, SFTP invalidated on close/end).
 */
export class SshSession {
  private clients: Client[] = []
  private ready: Promise<Client> | undefined
  private sftp: SFTPWrapper | undefined
  private sftpOpening: Promise<SFTPWrapper> | undefined
  private remoteEnvironment: Promise<Record<string, string>> | undefined
  private disposed = false
  private connected = false
  /** Bumped on every chain open; death events from stale chains are ignored. */
  private generation = 0

  constructor(
    private readonly hosts: readonly ResolvedConnectionHost[],
    private readonly strict: boolean,
    private readonly knownHosts: readonly string[],
    private readonly options: SshSessionOptions = {},
  ) {}

  /**
   * Return the shared live connection after the jump chain and auth succeed.
   * @param signal - caller lifetime; absent for the service runtime (unchanged API).
   * @returns the authenticated target client.
   * @throws when connection, jump, or authentication fails, or when disposing.
   */
  async getClient(signal?: AbortSignal): Promise<Client> {
    signal?.throwIfAborted()
    if (this.disposed) throw new Error(this.disposedMessage())
    if (this.ready === undefined) {
      const attempt = this.open()
      this.ready = attempt
      // A FAILED attempt is never cached: an auth stub, a bounced port, or a
      // VM that came back online must be able to retry on the next call (the
      // failed-connection-cache root fix). The rejection still propagates to
      // every caller awaiting this attempt; the next caller starts fresh.
      void attempt.catch(() => {
        if (this.ready === attempt) this.ready = undefined
      })
    }
    let client: Client
    try {
      client = await this.ready
    } catch (error) {
      throw this.rewrapConnect(error)
    }
    signal?.throwIfAborted()
    if (this.disposed) throw new Error(this.disposedMessage())
    return client
  }

  /**
   * Return the shared SFTP channel, opened lazily once per connection. A
   * closed connection invalidates it so the next call reopens. A failed open
   * is never cached: the next caller retries. Concurrent callers share one
   * in-flight attempt. The caller's abort signal is not baked into that
   * shared attempt (same rule as {@link getClient}).
   * @param signal - caller lifetime; absent for the service runtime.
   * @returns the live SFTP wrapper.
   */
  async getSftp(signal?: AbortSignal): Promise<SFTPWrapper> {
    signal?.throwIfAborted()
    if (this.disposed) throw new Error(this.disposedMessage())
    if (this.sftp !== undefined) return this.sftp
    if (this.sftpOpening === undefined) {
      const attempt = this.openSftp()
      this.sftpOpening = attempt
      // A FAILED open is never cached: a bounced subsystem or a remote that
      // came back must retry on the next call. The identity check keeps a
      // late failure from clearing a newer attempt.
      void attempt.catch(() => {
        if (this.sftpOpening === attempt) this.sftpOpening = undefined
      })
    }
    const sftp = await this.sftpOpening
    signal?.throwIfAborted()
    if (this.disposed) {
      this.endSftp(sftp)
      throw new Error(this.disposedMessage())
    }
    if (this.sftp === undefined) this.sftp = sftp
    return sftp
  }

  /**
   * Return the remote login environment, read once per connection and cached.
   * The login environment is stable for the connection lifetime, so adapters
   * avoid one control command per spawned process.
   * @param signal - caller lifetime; absent for the service runtime.
   * @returns the remote environment as name/value entries.
   */
  getRemoteEnvironment(signal?: AbortSignal): Promise<Record<string, string>> {
    if (this.disposed) return Promise.reject(new Error(this.disposedMessage()))
    this.remoteEnvironment ??= this.readRemoteEnvironment(signal)
    return this.remoteEnvironment
  }

  /**
   * Run one control-plane command with collected output. Used by adapters for
   * executable lookup and canonical-path resolution, not for user work.
   * @param command - remote command text (already shell-quoted by the caller).
   * @param opts - optional working-directory override and cancellation.
   * @returns the collected exit facts and output.
   */
  async exec(command: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<ExecOutcome> {
    opts?.signal?.throwIfAborted()
    const client = await this.getClient(opts?.signal)
    const cwdMapper = this.options.resolveRemoteCwd
    const resolvedCwd = opts?.cwd !== undefined
      ? (cwdMapper !== undefined ? cwdMapper(opts.cwd) : opts.cwd)
      : undefined
    const text = resolvedCwd !== undefined ? wrapCwd(resolvedCwd, command) : command
    const outcome = await execChannel(client, text, opts)
    opts?.signal?.throwIfAborted()
    return outcome
  }

  /** Release the chain and the shared SFTP channel (idempotent). */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.connected = false
    const sftp = this.sftp
    this.sftp = undefined
    this.sftpOpening = undefined
    if (sftp !== undefined) this.endSftp(sftp)
    const clients = this.clients
    this.clients = []
    // End the target first so its channel closes before the jump sockets it rode.
    for (const client of clients.reverse()) {
      try {
        client.end()
      } catch (_alreadyEnded) {
        // A client that already ended is already quiescent.
      }
    }
  }

  private disposedMessage(): string {
    return this.options.disposedMessage ?? 'SSH service is disposing'
  }

  private endSftp(sftp: SFTPWrapper): void {
    try {
      sftp.end()
    } catch (_alreadyEnded) {
      // A closed SFTP channel is already quiescent.
    }
  }

  /** Whether the chain reached ready and has not been disposed or invalidated. */
  isConnected(): boolean {
    return this.connected && !this.disposed
  }

  private rewrapConnect(error: unknown): unknown {
    const rewrapped = this.options.connectErrorRewriter !== undefined ? this.options.connectErrorRewriter(error) : error
    if (rewrapped instanceof Error && this.options.redactMessage !== undefined) {
      rewrapped.message = this.options.redactMessage(rewrapped.message)
    }
    return rewrapped
  }

  private async openSftp(): Promise<SFTPWrapper> {
    const client = await this.getClient()
    if (this.disposed) throw new Error(this.disposedMessage())
    const sftp = await new Promise<SFTPWrapper>((resolve, reject) => {
      client.sftp((error, value) => {
        if (error !== undefined) reject(error)
        else resolve(value)
      })
    })
    if (this.disposed) {
      this.endSftp(sftp)
      throw new Error(this.disposedMessage())
    }
    const invalidate = (): void => {
      this.sftp = undefined
      this.sftpOpening = undefined
    }
    sftp.on('close', invalidate)
    sftp.on('end', invalidate)
    return sftp
  }

  private async readRemoteEnvironment(signal?: AbortSignal): Promise<Record<string, string>> {
    const { exitCode, stdout } = await this.exec('env -0', signal === undefined ? undefined : { signal })
    if (exitCode !== 0) {
      const suffix = this.options.label === undefined ? '' : ` of "${this.options.label}"`
      throw new Error(this.options.redactMessage === undefined
        ? `dsw: cannot read the remote environment${suffix}`
        : this.options.redactMessage(`dsw: cannot read the remote environment${suffix}`))
    }
    return parseRemoteEnvironment(stdout)
  }

  private async open(): Promise<Client> {
    const hosts = this.options.resolveHosts === undefined
      ? this.hosts
      : await this.options.resolveHosts(this.hosts)
    const generation = ++this.generation
    const clients = await openChain(
      hosts,
      this.strict,
      this.knownHosts,
      this.options.hostVerifier,
      // Attached before the connect attempt (issue BUG-5): from this moment
      // every `'error'` is observed, so a post-auth ECONNRESET can never
      // reach Node as an uncaught exception. See {@link handleChainDeath}
      // for the guard.
      (client) => {
        watchChainClient(client, (error) => { this.handleChainDeath(generation, error) })
      },
    )
    this.clients = clients
    this.connected = true
    return clients[clients.length - 1] as Client
  }

  /**
   * Death handler for one opened chain client of the given generation. Only
   * the current generation owns the session state: a failed connect attempt
   * is torn down by openChain itself, a superseding open has already bumped
   * the generation, and a dispose ends the clients deliberately — all three
   * are ignored here.
   */
  private handleChainDeath(generation: number, error?: Error): void {
    if (this.disposed || generation !== this.generation) return
    this.invalidate(error)
  }

  /**
   * Drop every cached artifact of a dead connection so the next call reopens:
   * the ready promise, the shared SFTP channel (its own close/end handlers
   * also self-invalidate), and the cached login environment. The dead clients
   * are dropped too — a terminal `'error'`/`'close'` already ended them.
   */
  private invalidate(error?: Error): void {
    if (!this.connected) return
    this.connected = false
    this.ready = undefined
    this.sftp = undefined
    this.sftpOpening = undefined
    this.remoteEnvironment = undefined
    this.clients = []
    void error
  }
}
