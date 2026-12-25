/**
 * REQ-I11（ADR-0021 §2.2/§2.4/§2.5）单测：会话级机器连接的工具面与执行门。
 *
 * 覆盖：
 * 1. 可达性探测（`probeMachine`/`probeMachines`，有界、纯数据结果）；
 * 2. `sw_connect(machines: [])` 清空本会话连接；
 * 3. 未知 id 报错并列出已知 id，且不动存储；
 * 4. 部分不可达：可达者入库、不可达者如实报告且不入库；
 * 5. 全部不可达：抛错且**存储不变**（原子性）；
 * 6. 会话 id 无法解析：fail closed（不改存储 / 拒绝执行）；
 * 7. `sw_connect` 参数面只允许 `machines`（SEC-5：凭据永不作为模型工具参数）；
 * 8. `sw_status` 的「本会话已连接机器」一行；
 * 9. 隐式主机器（cwd 路由）视为已连接，读取时并集、不写回；
 * 10. `sw_exec` 会话门：无连接拒绝、已注册未连接报错并列出已连接 id、
 *     未知 id 保持既有「未知服务器」文案、隐式主机器放行；
 * 11. 提示面：`dsw-session-workspace` 运行时上下文贡献（ADR-0021 §2.8）
 *     对本地零连接会话返回空串，否则列出已连接机器 + 副根。
 *
 * 纯函数直接测；工具面用假 ctx + 假注册表跑 `execute`（无网络、无真 SSH）。
 * @module test/session-connection-tools
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { ExecOutcome } from '../src/ssh-core.ts'
import {
  MACHINE_PROBE_TIMEOUT_MS,
  connectedMachinesOf,
  probeMachine,
  probeMachines,
  registerSwExec,
  requireConnectedServer,
} from '../src/exec-tools.ts'
import type { ProbeRegistryFace } from '../src/exec-tools.ts'
import { sshRoutePlaceholder } from '../src/transport.ts'
import { connectedMachineFact, registerWorkspaceTools, renderRegisteredFileRoutes, renderSessionWorkspaceContext } from '../src/tools.ts'
import type { CoreProvisionOutcome } from '../src/core-provision.ts'
import type { SessionConnectionsFace } from '../src/session-remote-context.ts'
import { CORE_COMPAT_HASHES } from '../src/core-protocol.ts'
import { sshRoutesRoot } from '../src/transport.ts'

/* --------------------------------------------------------------- 测试替身 */

const SESSION = 's1'

/** Minimal connection spec double (the fields the tool layer reads). */
function specOf(id: string): Record<string, unknown> {
  const row = MACHINE_TABLE.find(machine => machine.id === id)
  return {
    id,
    label: id,
    host: row?.host ?? '10.0.0.9',
    port: 22,
    username: row?.username ?? 'root',
    workspace: row?.workspace ?? `/srv/${id}`,
  }
}

/**
 * One live-connection double: reachable unless `failure` is set. Carries the
 * `spec`/`endpoint` leaves `resolveSwExecServer`/`defaultRemoteDir` read.
 */
function conn(id: string, failure?: string): {
  id: string
  endpoint: string
  spec: Record<string, unknown>
  exec: (command: string) => Promise<ExecOutcome>
} {
  return {
    id,
    endpoint: `${String(specOf(id).username)}@${String(specOf(id).host)}`,
    spec: specOf(id),
    exec: async (): Promise<ExecOutcome> => {
      if (failure !== undefined) throw new Error(failure)
      return { exitCode: 0, signal: null, stdout: 'ok\n', stderr: '' }
    },
  }
}

/** A registry double over a fixed machine table (id → live connection). */
function registryOf(machines: Record<string, ReturnType<typeof conn>>): ProbeRegistryFace {
  return { get: (id: string) => machines[id] }
}

/** The machine table the fake `SshRegistry` reports (id + endpoint facts). */
const MACHINE_TABLE = [
  { id: 'c1', label: 'c1', host: '10.0.0.5', port: 22, username: 'root', workspace: '/srv/c1' },
  { id: 'c2', label: 'c2', host: '10.0.0.6', port: 22, username: 'dev', workspace: '/srv/c2' },
]

/** A fake `SshRegistry` for the tool layer (only the used methods exist). */
function fakeRegistry(overrides: Record<string, unknown> = {}): unknown {
  return {
    listMachines: () => ({ machines: MACHINE_TABLE, currentId: null }),
    // `sw_status` renders the whole registry snapshot.
    status: () => ({
      host: '10.0.0.5', port: 22, username: 'root', connected: false, workspace: '/srv/c1',
      currentId: 'c1', activeSource: 'machine', hostKeyMode: 'accept-new', hostKeyKnown: false,
      hostKeyEntry: null, machines: MACHINE_TABLE, backend: 'plain',
    }),
    getActive: () => null,
    get: (id: string) => (id === 'c1' || id === 'c2' ? conn(id) : undefined),
    ...overrides,
  }
}

/** An in-memory `SessionMachineConnections` double. */
class FakeStore {
  readonly sessions = new Map<string, string[]>()

  listFor(sessionId: string): readonly string[] {
    return [...(this.sessions.get(sessionId) ?? [])]
  }

  set(sessionId: string, ids: readonly unknown[]): string[] {
    const list = ids.map(id => String(id)).filter(id => id !== '')
    if (list.length === 0) this.sessions.delete(sessionId)
    else this.sessions.set(sessionId, list)
    return [...list]
  }

  connect(sessionId: string, id: string): string[] {
    const kept = this.listFor(sessionId).filter(entry => entry !== id)
    this.sessions.set(sessionId, [...kept, id])
    return [...this.listFor(sessionId)]
  }

  disconnect(sessionId: string, id: string): boolean {
    const list = this.listFor(sessionId)
    if (!list.includes(id)) return false
    this.set(sessionId, list.filter(entry => entry !== id))
    return true
  }
}

/** A read-only store face for a fixed session→ids map. */
function readOnlyStore(byId: Record<string, string[]>): SessionConnectionsFace {
  return {
    listFor: (sessionId: string) => byId[sessionId] ?? [],
    set: () => [],
    connect: () => [],
    disconnect: () => false,
  }
}

/** One captured fake host context. */
interface FakeCtx {
  ctx: Context
  tools: ToolDefinition[]
  sections: Array<{ name: string; text: unknown }>
  contexts: Array<{ name: string; text: unknown }>
}

/**
 * Build the fake host context the tools register against.
 * @param subprocessError - when set, `ctx.get('subprocess')` throws it: the
 *   marker that proves routing did NOT reach the spawn seam.
 * @param sessionMode - when set, `ctx.get('sandboxPolicy')` resolves to that
 *   mode — the face `resolveRemoteSessionMode` reads (REQ-I27 retired the ALS
 *   overlay, so a danger session is simulated through the service).
 */
function fakeHostCtx(subprocessError?: string, sessionMode?: string): FakeCtx {
  const tools: ToolDefinition[] = []
  const sections: Array<{ name: string; text: unknown }> = []
  const contexts: Array<{ name: string; text: unknown }> = []
  const ctx = {
    get: (name: string) => {
      if (name === 'subprocess' && subprocessError !== undefined) throw new Error(subprocessError)
      if (name === 'sandboxPolicy' && sessionMode !== undefined) {
        return { resolve: () => ({ mode: sessionMode }) }
      }
      return undefined
    },
    tools: { register: (definition: ToolDefinition) => { tools.push(definition); return () => {} } },
    systemPrompt: {
      section: (section: { name: string; text: unknown }) => { sections.push(section); return () => {} },
      context: (context: { name: string; text: unknown }) => { contexts.push(context); return () => {} },
    },
    effect: () => {},
  }
  return { ctx: ctx as unknown as Context, tools, sections, contexts }
}

/** The `sw_connect` definition of one mount (throws when it is not registered). */
function toolOf(mounted: FakeCtx, name: string): ToolDefinition {
  const definition = mounted.tools.find(tool => tool.name === name)
  assert.ok(definition !== undefined, `${name} must be registered`)
  return definition
}

/** The run context the tools read (`agent` is the per-session scope carrier). */
interface RunContextFace {
  agent?: unknown
  signal: AbortSignal
}

/** Build one tool run context. */
function runContext(sessionId: string | undefined, cwd?: string): RunContextFace {
  const agent = sessionId === undefined
    ? {}
    : { id: sessionId, session: { header: { ...(cwd !== undefined ? { cwd } : {}), id: sessionId } } }
  return { agent, signal: new AbortController().signal }
}

/** `ToolDefinition.execute` is `(args: unknown, exec) => Promise<unknown>` on the wire. */
type ExecFn = (args: unknown, exec: unknown) => Promise<unknown>

/** Execute one tool and return its text value. */
async function runTool(definition: ToolDefinition, args: unknown, exec: RunContextFace): Promise<string> {
  const value = await (definition.execute as unknown as ExecFn)(args, exec)
  return (value as { text: string }).text
}

/** Mount `registerWorkspaceTools` over one store accessor. */
function mountWorkspaceTools(
  store: () => SessionConnectionsFace | undefined,
  registry: unknown = fakeRegistry(),
  provisionCore?: (id: string, signal?: AbortSignal) => Promise<CoreProvisionOutcome>,
  sessionMode?: string,
): FakeCtx {
  const mounted = fakeHostCtx(undefined, sessionMode)
  registerWorkspaceTools(mounted.ctx, () => registry as never, () => undefined, store, provisionCore)
  return mounted
}

/* ---------------------------------------------------- 1) 可达性探测（纯函数） */

test('probeMachine: reachable / unknown id / thrown error / non-zero exit are pure data', async () => {
  assert.equal(MACHINE_PROBE_TIMEOUT_MS, 8_000)
  const reachable = await probeMachine(registryOf({ c1: conn('c1') }), 'c1')
  assert.equal(reachable.id, 'c1')
  assert.equal(reachable.ok, true)
  assert.equal(reachable.detail, '')
  assert.ok(reachable.latencyMs >= 0)

  const missing = await probeMachine(registryOf({}), 'c9')
  assert.equal(missing.ok, false)
  assert.match(missing.detail, /unknown machine id "c9"/)

  const broken = await probeMachine(registryOf({ c1: conn('c1', 'connection reset') }), 'c1')
  assert.equal(broken.ok, false)
  assert.equal(broken.detail, 'connection reset')

  const nonZero = await probeMachine({
    get: () => ({ exec: async (): Promise<ExecOutcome> => ({ exitCode: 7, signal: null, stdout: '', stderr: 'boom' }) }),
  }, 'c1')
  assert.equal(nonZero.ok, false)
  assert.equal(nonZero.detail, 'boom')
})

test('probeMachines: the requested order is preserved (sequential, bounded each)', async () => {
  const results = await probeMachines(registryOf({ c1: conn('c1'), c2: conn('c2', 'down') }), ['c2', 'c1'])
  assert.deepEqual(results.map(result => [result.id, result.ok]), [['c2', false], ['c1', true]])
})

/* ------------------------------------------- 2) sw_connect：替换语义与原子性 */

test('sw_connect: `machines: []` clears the session connections', async () => {
  const store = new FakeStore()
  store.set(SESSION, ['c1', 'c2'])
  const mounted = mountWorkspaceTools(() => store as unknown as SessionConnectionsFace)
  const text = await runTool(toolOf(mounted, 'sw_connect'), { machines: [] }, runContext(SESSION))
  assert.equal(text, 'Disconnected every machine from this session.')
  assert.deepEqual(store.listFor(SESSION), [])
})

test('sw_connect: an unknown id errors with the known list and touches nothing', async () => {
  const store = new FakeStore()
  store.set(SESSION, ['c1'])
  const mounted = mountWorkspaceTools(() => store as unknown as SessionConnectionsFace)
  await assert.rejects(
    runTool(toolOf(mounted, 'sw_connect'), { machines: ['c9'] }, runContext(SESSION)),
    /unknown machine id\(s\): c9 — known: c1, c2/,
  )
  assert.deepEqual(store.listFor(SESSION), ['c1'])
})

test('sw_connect: unreachable machines are reported and left out, reachable ones are stored', async () => {
  const store = new FakeStore()
  const mounted = mountWorkspaceTools(
    () => store as unknown as SessionConnectionsFace,
    fakeRegistry({ get: (id: string) => (id === 'c1' ? conn('c1') : conn(id, 'no route to host')) }),
  )
  const text = await runTool(toolOf(mounted, 'sw_connect'), { machines: ['c2', 'c1'] }, runContext(SESSION))
  assert.match(text, /^Machines connected to this session:/)
  assert.ok(text.includes('- c1 (root@10.0.0.5): reachable, connected'), text)
  assert.ok(text.includes('- c2: unreachable — no route to host (not connected)'), text)
  assert.deepEqual(store.listFor(SESSION), ['c1'])
})

test('sw_connect: all-unreachable THROWS and leaves the store unchanged (atomicity)', async () => {
  const store = new FakeStore()
  store.set(SESSION, ['c1'])
  const mounted = mountWorkspaceTools(
    () => store as unknown as SessionConnectionsFace,
    fakeRegistry({ get: (id: string) => conn(id, `${id} is down`) }),
  )
  await assert.rejects(
    runTool(toolOf(mounted, 'sw_connect'), { machines: ['c1', 'c2'] }, runContext(SESSION)),
    (error: Error) => {
      assert.match(error.message, /^sw_connect: no requested machine was reachable/)
      assert.ok(error.message.includes('- c1: unreachable — c1 is down (not connected)'), error.message)
      assert.ok(error.message.includes('- c2: unreachable — c2 is down (not connected)'), error.message)
      return true
    },
  )
  assert.deepEqual(store.listFor(SESSION), ['c1'], 'a failed switch must never half-apply')
})

test('sw_connect: an unresolvable session id fails closed', async () => {
  const store = new FakeStore()
  const mounted = mountWorkspaceTools(() => store as unknown as SessionConnectionsFace)
  await assert.rejects(
    runTool(toolOf(mounted, 'sw_connect'), { machines: ['c1'] }, runContext(undefined)),
    /cannot resolve this session id — refusing to change connection state/,
  )
  assert.deepEqual(store.listFor(SESSION), [])
})

test('sw_connect: the parameter face is exactly one required string array (SEC-5)', () => {
  const mounted = mountWorkspaceTools(() => undefined)
  const parameters = toolOf(mounted, 'sw_connect').parameters as {
    properties: Record<string, { type?: string; items?: { type?: string } }>
    required?: string[]
  }
  assert.deepEqual(Object.keys(parameters.properties), ['machines'])
  assert.equal(parameters.properties.machines?.type, 'array')
  assert.equal(parameters.properties.machines?.items?.type, 'string')
  assert.deepEqual(parameters.required, ['machines'])
  // No credential material may reappear on the model's parameter surface.
  for (const forbidden of ['password', 'passphrase', 'privateKeyPath', 'host', 'username', 'port', 'save']) {
    assert.equal(parameters.properties[forbidden], undefined, `${forbidden} must not be a tool parameter`)
  }
})

/* ------------------------------------------------------- 3) sw_status 连接行 */

test('sw_status: prints the session connected machines (ids + endpoint), or the none text', async () => {
  const store = new FakeStore()
  store.set(SESSION, ['c2'])
  const mounted = mountWorkspaceTools(() => store as unknown as SessionConnectionsFace)
  const text = await runTool(toolOf(mounted, 'sw_status'), {}, runContext(SESSION))
  assert.ok(text.includes('Machines connected to this session: c2 (dev@10.0.0.6)'), text)
  // The registry-wide facts survive the addition (REQ-I11 keeps them all).
  assert.ok(text.includes('Remote host:'), text)
  assert.ok(text.includes('Host key:'), text)
  const none = await runTool(toolOf(mounted, 'sw_status'), {}, runContext('s2'))
  assert.ok(none.includes('Machines connected to this session: (none — call sw_connect first)'), none)
})

/* --------------------------------------------------- 4) 隐式主机器与并集 */

test('connectedMachinesOf: the cwd route machine is implicit, read-only, and merged first', () => {
  const registry = registryOf({ c1: conn('c1'), c2: conn('c2') })
  assert.deepEqual(connectedMachinesOf('ssh://c1/srv/work', SESSION, () => ['c2'], registry), {
    sessionId: SESSION,
    ids: ['c1', 'c2'],
    implicit: 'c1',
  })
  // The implicit machine is never written back: the input list is untouched.
  const stored = ['c2']
  connectedMachinesOf('ssh://c1/srv/work', SESSION, () => stored, registry)
  assert.deepEqual(stored, ['c2'])
  // A local cwd has no implicit machine; the stored set stands alone.
  assert.deepEqual(connectedMachinesOf('C:\\proj', SESSION, () => ['c2'], registry).ids, ['c2'])
  // A route to an id the registry does not know is NOT an implicit connection.
  assert.equal(connectedMachinesOf('ssh://c9/srv', SESSION, () => [], registry).implicit, null)
  // An unresolvable session id is an honest `null`, not an empty session.
  assert.equal(connectedMachinesOf('ssh://c1/srv', undefined, () => [], registry).sessionId, null)
})

/* ------------------------------------------------------ 5) sw_exec 会话门（纯函数） */

test('requireConnectedServer: no connection ⇒ "call sw_connect first"', () => {
  assert.throws(
    () => requireConnectedServer({ sessionId: SESSION, ids: [], implicit: null }, undefined, ['c1']),
    /no machine is connected to this session — call sw_connect/,
  )
})

test('requireConnectedServer: an unresolvable session id fails closed', () => {
  assert.throws(
    () => requireConnectedServer({ sessionId: null, ids: [], implicit: null }, 'c1', ['c1']),
    /cannot resolve this session id — refusing to execute \(fail closed\)/,
  )
})

test('requireConnectedServer: registered-but-not-connected lists the connected ids', () => {
  assert.throws(
    () => requireConnectedServer({ sessionId: SESSION, ids: ['c1'], implicit: null }, 'c2', ['c1', 'c2']),
    /server "c2" is not connected to this session \(connected here: c1\)/,
  )
})

test('requireConnectedServer: an unknown id keeps the registry "unknown server" wording', () => {
  assert.throws(
    () => requireConnectedServer({ sessionId: SESSION, ids: ['c1'], implicit: null }, 'c9', ['c1', 'c2']),
    /unknown server "c9" — known: c1, c2/,
  )
})

test('requireConnectedServer: the implicit main machine passes, and an omitted server passes', () => {
  requireConnectedServer({ sessionId: SESSION, ids: ['c1'], implicit: 'c1' }, 'c1', ['c1'])
  requireConnectedServer({ sessionId: SESSION, ids: ['c1'], implicit: 'c1' }, undefined, ['c1'])
})

/* ------------------------------------------------------ 6) sw_exec 会话门（工具面） */

/** Mount `sw_exec` with a connected-machine accessor and a spawn marker. */
function mountSwExec(
  store: SessionConnectionsFace,
  options: { subprocessMarker?: string; registry?: unknown } = {},
): FakeCtx {
  const mounted = fakeHostCtx(options.subprocessMarker)
  registerSwExec(mounted.ctx, () => (options.registry ?? fakeRegistry()) as never, {
    connections: () => store,
  })
  return mounted
}

test('sw_exec tool: refuses with no session connection', async () => {
  const mounted = mountSwExec(readOnlyStore({}), { subprocessMarker: 'SPAWN-REACHED' })
  await assert.rejects(
    runTool(toolOf(mounted, 'sw_exec'), { command: 'ls', description: 'list' }, runContext(SESSION, 'C:\\proj')),
    /no machine is connected to this session — call sw_connect\(machines: \[\.\.\.\]\) first/,
  )
})

test('sw_exec tool: refuses a registered-but-not-connected server and lists the connected ids', async () => {
  const mounted = mountSwExec(readOnlyStore({ [SESSION]: ['c1'] }), { subprocessMarker: 'SPAWN-REACHED' })
  await assert.rejects(
    runTool(toolOf(mounted, 'sw_exec'), { command: 'ls', description: 'list', server: 'c2' }, runContext(SESSION, 'C:\\proj')),
    /server "c2" is not connected to this session \(connected here: c1\)/,
  )
})

test('sw_exec tool: the session remote machine is refused in favour of bash', async () => {
  const mounted = mountSwExec(readOnlyStore({}), { subprocessMarker: 'SPAWN-REACHED' })
  await assert.rejects(
    runTool(toolOf(mounted, 'sw_exec'), { command: 'ls', description: 'list' }, runContext(SESSION, 'ssh://c1/srv/work')),
    /uses the bash tool/,
  )
})

test('sw_exec tool: another connected machine still reaches the spawn seam', async () => {
  const mounted = mountSwExec(readOnlyStore({ [SESSION]: ['c2'] }), { subprocessMarker: 'SPAWN-REACHED' })
  await assert.rejects(
    runTool(toolOf(mounted, 'sw_exec'), { command: 'ls', description: 'list', server: 'c2' }, runContext(SESSION, 'ssh://c1/srv/work')),
    /SPAWN-REACHED/,
  )
})

test('sw_exec tool: an unknown server id keeps the "unknown server" wording', async () => {
  const mounted = mountSwExec(readOnlyStore({ [SESSION]: ['c1'] }), { subprocessMarker: 'SPAWN-REACHED' })
  await assert.rejects(
    runTool(toolOf(mounted, 'sw_exec'), { command: 'ls', description: 'list', server: 'c9' }, runContext(SESSION, 'C:\\proj')),
    /unknown server "c9" — known: c1, c2/,
  )
})

test('sw_exec tool: a `ssh://` workdir naming an unconnected machine is refused too', async () => {
  const mounted = mountSwExec(readOnlyStore({ [SESSION]: ['c1'] }), { subprocessMarker: 'SPAWN-REACHED' })
  await assert.rejects(
    runTool(
      toolOf(mounted, 'sw_exec'),
      { command: 'ls', description: 'list', server: 'c1', workdir: 'ssh://c2/srv' },
      runContext(SESSION, 'C:\\proj'),
    ),
    /server "c2" is not connected to this session \(connected here: c1\)/,
  )
})

/* ------------------------------------------------------------------ 7) 提示面 */

test('renderSessionWorkspaceContext: empty for a session with no connections and no sides', () => {
  assert.equal(renderSessionWorkspaceContext([], []), '')
})

test('renderSessionWorkspaceContext: lists connected machines and side roots, English only', () => {
  const text = renderSessionWorkspaceContext(
    [connectedMachineFact('c1', { username: 'root', host: '10.0.0.5' })],
    [{ id: 'sw-1', kind: 'local', rootKey: join(sshRoutesRoot(), '..', 'side'), label: 'side' }],
  )
  assert.ok(text.includes('Machines connected to this session'))
  assert.ok(text.includes('- `c1` — root@10.0.0.5'), text)
  assert.ok(text.includes('Side workspace **side**'))
  assert.ok(!/[\p{Script=Han}]/u.test(text), 'model-facing text must be English only')
})

test('renderSessionWorkspaceContext: a machine with no registry fact falls back to its id label', () => {
  assert.ok(renderSessionWorkspaceContext([connectedMachineFact('c9', undefined)], []).includes('conn-c9'))
})

test('renderSessionWorkspaceContext: an unreachable machine is marked honestly', () => {
  const text = renderSessionWorkspaceContext([{ id: 'c1', endpoint: 'root@10.0.0.5', reachable: false }], [])
  assert.ok(text.includes('was unreachable at connect time'), text)
})

test('renderSessionWorkspaceContext: current directory pairs the remote path with its placeholder', () => {
  const text = renderSessionWorkspaceContext([], [], '', 'ssh://c1/home/uuz/eee')
  assert.ok(text.includes('`/home/uuz/eee`'), text)
  assert.ok(text.includes(sshRoutePlaceholder('c1', '/home/uuz/eee')), text)
  assert.ok(text.includes('Current directory'), text)
  assert.ok(text.includes('follows a machine switch'), text)
  assert.ok(text.includes('routing alias only'), text)
  assert.ok(text.includes('grep, glob, and file tools'), text)
  assert.ok(!/[\p{Script=Han}]/u.test(text), 'model-facing text must be English only')
})

test('renderSessionWorkspaceContext: a machine switch rewrites the current directory pair', () => {
  const first = renderSessionWorkspaceContext([], [], '', 'ssh://c1/home/uuz/eee')
  const second = renderSessionWorkspaceContext([], [], '', 'ssh://c2/srv/other')
  assert.ok(first.includes('`/home/uuz/eee`'))
  assert.ok(!first.includes('/srv/other'))
  assert.ok(second.includes('`/srv/other`'))
  assert.ok(second.includes(sshRoutePlaceholder('c2', '/srv/other')))
  assert.ok(!second.includes('/home/uuz/eee'))
})

test('renderSessionWorkspaceContext: a side root on the current machine is a POSIX path', () => {
  const text = renderSessionWorkspaceContext(
    [],
    [
      { id: 'sw-1', kind: 'remote', rootKey: 'ssh://c1/home/uuz/other', label: 'other' },
      { id: 'sw-2', kind: 'remote', rootKey: 'ssh://c2/srv/away', label: 'away' },
    ],
    '',
    'ssh://c1/home/uuz/eee',
  )
  assert.ok(text.includes('`/home/uuz/other` on this machine'), text)
  assert.ok(!text.includes('ssh://c1/'), text)
  assert.ok(text.includes('`ssh://c2/srv/away`'), text)
})

test('renderSessionWorkspaceContext: a local cwd adds no directory pair', () => {
  const text = renderSessionWorkspaceContext(
    [connectedMachineFact('c1', { username: 'root', host: '10.0.0.5' })],
    [],
    '',
    'C:\\Users\\me\\proj',
  )
  assert.ok(!text.includes('Current directory'), text)
  assert.ok(text.includes('`c1`'), text)
})

test('UX-20: a local session with registered machines states the ssh:// file route', () => {
  const text = renderSessionWorkspaceContext(
    [],
    [],
    '',
    'C:\\Users\\me\\proj',
    [connectedMachineFact('c1', { username: 'root', host: '10.0.0.5' })],
  )
  assert.ok(text.includes('**Registered machines**:'), text)
  assert.ok(text.includes('- `c1` — root@10.0.0.5'), text)
  assert.ok(text.includes('official read, edit, glob, and grep tools'), text)
  assert.ok(text.includes('`ssh://<id>/<absolute posix path>`'), text)
  assert.ok(text.includes('Do not connect just to read or edit files'), text)
  assert.ok(!text.includes('Do not connect first'), text)
  assert.ok(text.includes('Open one only when the user\'s task needs that machine'), text)
  assert.ok(text.includes('saved credentials'), text)
  assert.ok(text.includes('accept-new'), text)
  assert.ok(text.includes('records its host key'), text)
  assert.ok(text.includes('including a read, may deploy the remote component'), text)
  assert.ok(text.includes('falls back to SFTP when the component cannot be opened or deployed'), text)
  assert.ok(!text.includes('only if that deploy fails'), text)
  assert.ok(text.includes('Commands still use sw_exec'), text)
  assert.ok(text.includes('sw_connect replaces the whole connected set'), text)
  assert.ok(!text.includes('connect that machine to this session first'), text)
  assert.ok(!text.includes('current remote machine is not in this list'), text)
  assert.ok(!text.includes('Machines connected to this session'), text)
  assert.ok(!text.includes('Current directory'), text)
  assert.ok(!/[\p{Script=Han}]/u.test(text), 'model-facing text must be English only')
})

test('UX-20: the file-route sentence is absent when nothing besides the current machine is registered', () => {
  assert.equal(renderRegisteredFileRoutes([]), '')
  assert.equal(renderRegisteredFileRoutes([
    connectedMachineFact('local', { username: 'me', host: 'localhost' }),
  ]), '')
  const onlyCurrent = renderSessionWorkspaceContext(
    [],
    [],
    '',
    'ssh://c1/home/uuz/eee',
    [connectedMachineFact('c1', { username: 'u', host: 'h' })],
  )
  assert.ok(!onlyCurrent.includes('Registered machines'), onlyCurrent)
  assert.ok(!onlyCurrent.includes('ssh://<id>/'), onlyCurrent)
  assert.ok(onlyCurrent.includes('`/home/uuz/eee`'), onlyCurrent)
  assert.ok(onlyCurrent.includes('grep, glob, and file tools'), onlyCurrent)
})

test('UX-20: another registered machine gets the ssh:// route; the current machine stays POSIX', () => {
  const text = renderSessionWorkspaceContext(
    [],
    [
      { id: 'sw-1', kind: 'remote', rootKey: 'ssh://c1/home/uuz/other', label: 'other' },
      { id: 'sw-2', kind: 'remote', rootKey: 'ssh://c2/srv/away', label: 'away' },
    ],
    '',
    'ssh://c1/home/uuz/eee',
    [
      connectedMachineFact('c1', { username: 'u', host: 'h1' }),
      connectedMachineFact('c2', { username: 'u', host: 'h2' }),
    ],
  )
  assert.ok(text.includes('`/home/uuz/other` on this machine'), text)
  assert.ok(text.includes('Use this POSIX path; do not prefix it with `ssh://`.'), text)
  assert.ok(!text.includes('ssh://c1/'), text)
  const registered = text.slice(text.indexOf('**Registered machines**:'))
  assert.ok(registered.startsWith('**Registered machines**:'), text)
  assert.ok(registered.includes('- `c2` — u@h2'), registered)
  assert.ok(!registered.includes('`c1`'), registered)
  assert.ok(registered.includes('`ssh://<id>/<absolute posix path>`'), registered)
  assert.ok(registered.includes('current remote machine is not in this list'), registered)
  assert.ok(text.includes('`ssh://c2/srv/away`'), text)
})

test('UX-20: a connected machine is left out of the file-route list', () => {
  const text = renderSessionWorkspaceContext(
    [connectedMachineFact('c1', { username: 'root', host: '10.0.0.5' })],
    [],
    '',
    'C:\\Users\\me\\proj',
    [
      connectedMachineFact('c1', { username: 'root', host: '10.0.0.5' }),
      connectedMachineFact('c2', { username: 'u', host: '10.0.0.6' }),
    ],
  )
  assert.ok(text.includes('- `c1` — root@10.0.0.5'), text)
  const registered = text.slice(text.indexOf('**Registered machines**:'))
  assert.ok(registered.startsWith('**Registered machines**:'), text)
  assert.ok(registered.includes('- `c2` — u@10.0.0.6'), registered)
  assert.ok(!registered.includes('`c1`'), registered)
  assert.ok(registered.includes('sw_connect replaces the whole connected set'), registered)
  assert.ok(!text.includes('connect that machine to this session first'), text)
  assert.ok(!text.includes('current remote machine is not in this list'), text)
})

/* --------------------- REQ-I21: core provision inside the tool surface ----- */

/** One canned provision outcome builder. */
function outcomeOf(id: string, patch: Partial<CoreProvisionOutcome>): CoreProvisionOutcome {
  return { id, skipped: true, deployed: false, declined: false, version: undefined, detail: undefined, ...patch }
}

test('REQ-I21 sw_connect: every reachable machine is provisioned and the outcome rides the report', async () => {
  const store = new FakeStore()
  const calls: string[] = []
  const outcomes: Record<string, CoreProvisionOutcome> = {
    c1: outcomeOf('c1', { skipped: false, deployed: true, version: '0.2.2-test' }),
    c2: outcomeOf('c2', {}),
  }
  const mounted = mountWorkspaceTools(
    () => store as unknown as SessionConnectionsFace,
    fakeRegistry({ get: (id: string) => (id === 'c2' ? conn(id, 'cable cut') : conn(id)) }),
    async (id) => { calls.push(id); return outcomes[id] ?? outcomeOf(id, {}) },
  )
  const text = await runTool(toolOf(mounted, 'sw_connect'), { machines: ['c1', 'c2'] }, runContext(SESSION))
  assert.deepEqual(calls, ['c1'], 'only the REACHABLE machine is provisioned')
  assert.ok(text.includes('remote component: deployed 0.2.2-test (fenced tools ready)'), text)
  assert.equal(text.split('remote component:').length - 1, 1, `the unreachable machine gets no core line: ${text}`)
  assert.deepEqual(store.listFor(SESSION), ['c1'])
})

test('REQ-I21 sw_connect: a current core and a failed deploy render their own lines, connect still succeeds', async () => {
  const store = new FakeStore()
  const outcomes: Record<string, CoreProvisionOutcome> = {
    c1: outcomeOf('c1', { skipped: false, deployed: false, version: '0.2.2-test' }),
    c2: outcomeOf('c2', { skipped: false, deployed: false, version: undefined, detail: 'connection refused' }),
  }
  const mounted = mountWorkspaceTools(
    () => store as unknown as SessionConnectionsFace,
    fakeRegistry(),
    async (id) => outcomes[id] ?? outcomeOf(id, {}),
  )
  const text = await runTool(toolOf(mounted, 'sw_connect'), { machines: ['c1', 'c2'] }, runContext(SESSION))
  assert.ok(text.includes('remote component: 0.2.2-test (already current, nothing deployed)'), text)
  assert.ok(text.includes('remote component: deploy failed — connection refused'), text)
  assert.match(text, /re-run sw_connect to retry/)
  assert.deepEqual(store.listFor(SESSION), ['c1', 'c2'], 'a failed provision never fails the connect')
})

test('REQ-I21 sw_connect: a provision that THROWS becomes a failed-outcome line (the tool must not die)', async () => {
  const store = new FakeStore()
  const mounted = mountWorkspaceTools(
    () => store as unknown as SessionConnectionsFace,
    fakeRegistry(),
    async () => { throw new Error('ssh dead mid-deploy') },
  )
  const text = await runTool(toolOf(mounted, 'sw_connect'), { machines: ['c1'] }, runContext(SESSION))
  assert.ok(text.includes('remote component: deploy failed — ssh dead mid-deploy'), text)
  assert.deepEqual(store.listFor(SESSION), ['c1'])
})

test('REQ-I21 sw_connect: a DECLINED deploy keeps the disk state and says so', async () => {
  const store = new FakeStore()
  const mounted = mountWorkspaceTools(
    () => store as unknown as SessionConnectionsFace,
    fakeRegistry(),
    async (id) => outcomeOf(id, { skipped: false, declined: true, version: '0.0.1-old' }),
  )
  const text = await runTool(toolOf(mounted, 'sw_connect'), { machines: ['c1'] }, runContext(SESSION))
  assert.ok(text.includes('remote component: deploy was not approved (left at 0.0.1-old'), text)
  assert.deepEqual(store.listFor(SESSION), ['c1'], 'the machine stays connected — only the deploy was declined')
})

test('BUG-26 sw_connect: a danger-full-access session still provisions the remote component', async () => {
  const store = new FakeStore()
  let provisioned = 0
  const mounted = mountWorkspaceTools(
    () => store as unknown as SessionConnectionsFace,
    fakeRegistry(),
    async (id) => {
      provisioned += 1
      return outcomeOf(id, { skipped: false, deployed: true, version: '0.2.2-test' })
    },
    'danger-full-access',
  )
  const text = await runTool(toolOf(mounted, 'sw_connect'), { machines: ['c1'] }, runContext(SESSION))
  assert.equal(provisioned, 1, 'danger sessions deploy too: the core is the better path even with --sandbox off')
  assert.ok(text.includes('remote component: deployed 0.2.2-test (fenced tools ready)'), text)
  assert.deepEqual(store.listFor(SESSION), ['c1'], 'the connect itself is unaffected')
})

/** A fenced machine row for the sw_status core-line tests. */
function fencedRegistry(version: string | null): unknown {
  const machines = [MACHINE_TABLE[0], MACHINE_TABLE[1]]
  const connection = {
    ...conn('c1'),
    exec: async (command: string): Promise<ExecOutcome> => {
      if (command.includes('dsh-core version')) {
        if (version === null) return { exitCode: 127, signal: null, stdout: '', stderr: 'No such file or directory' }
        return { exitCode: 0, signal: null, stdout: `${JSON.stringify({ version, arch: 'x86_64', proto: 1, caps: [] })}\n`, stderr: '' }
      }
      if (command.startsWith('sha256sum')) {
        return { exitCode: 0, signal: null, stdout: `${CORE_COMPAT_HASHES[0]}  dsh-core\n`, stderr: '' }
      }
      return { exitCode: 0, signal: null, stdout: 'ok\n', stderr: '' }
    },
  }
  return fakeRegistry({ listMachines: () => ({ machines, currentId: null }), get: (id: string) => (id === 'c1' ? connection : conn(id)) })
}

async function statusTextOf(registry: unknown): Promise<string> {
  const store = new FakeStore()
  store.set(SESSION, ['c1'])
  const mounted = mountWorkspaceTools(() => store as unknown as SessionConnectionsFace, registry)
  return runTool(toolOf(mounted, 'sw_status'), {}, runContext(SESSION))
}

test('REQ-I21 sw_status: a fenced connected machine reports its core version state', async () => {
  const stale = await statusTextOf(fencedRegistry('0.0.1-old'))
  assert.ok(stale.includes('remote component (c1): 0.0.1-old, this plugin ships'), stale)
  assert.ok(stale.includes('re-run sw_connect to redeploy'), stale)

  const missing = await statusTextOf(fencedRegistry(null))
  assert.ok(missing.includes('remote component (c1): not installed — re-run sw_connect to deploy'), missing)

  const healthy = await statusTextOf(fencedRegistry('0.2.2'))
  assert.ok(healthy.includes('remote component (c1): 0.2.2 — current'), healthy)

  // Version-gate width: patch drift reports the ACTUAL version as current.
  const drifted = await statusTextOf(fencedRegistry('0.2.9'))
  assert.ok(drifted.includes('remote component (c1): 0.2.9 — current'), drifted)
})

test('REQ-I21 sw_status: field-less machines get a core line too (confinement is session-side)', async () => {
  // 2026-09-30 lab fix: the machine remoteSandbox field must not gate the
  // report — the user's session fenced workspace-write on an 'off'-fielded
  // machine. The fake conn answers the version probe with junk, so the honest
  // line here is the probe-failed shape.
  const text = await statusTextOf(fakeRegistry())
  assert.ok(text.includes('remote component (c1): probe failed —'), text)
})
