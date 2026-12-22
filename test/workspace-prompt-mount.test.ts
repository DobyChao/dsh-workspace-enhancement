/**
 * REQ-I6 ② + REQ-I11 的**整体接线**回归：真实挂载 `registerWorkspaceTools`（`sw_status` /
 * `sw_connect` + `sw-remote` section + `dsw-session-workspace` runtime context；`sw_exec` /
 * `tool:bash` 由 exec-tools 另挂），按会话上下文逐段求值，断言验收原句：
 *
 *   「本地会话系统提示不出现本插件文案；远程会话文案全英文且仅在远程事实成立时出现」
 *
 * REQ-I11（ADR-0021 §2.8）把提示拆成两段：
 * - **稳定框架**（远程强调 + AUDIT-6 诚实句）在 `section('sw-remote')`；
 * - **易变状态**（本会话已连接机器清单 + 副根清单）在
 *   `systemPrompt.context('dsw-session-workspace')`——每次 assembly 求值、以耐久
 *   user-role 快照进入对话，所以 `sw_connect`/面板的改动在**同一会话**里可见。
 * 稳定段在「无远程事实 ⇒ 空串」。运行时上下文另有 UX-20：注册表还有当前远程机器
 * 以外的机器时，本地零连接会话也能看到 `ssh://` 文件路由；注册表没有这类机器才零注入。
 *
 * 与 `test/prompt-injection.test.ts` 的区别：那份只挂 `exec-tools` 的两段并逐个
 * 判定纯函数；这份把**整个插件行的宿主注册路径**跑一遍（含 `sw-remote` 的组合逻辑），
 * 是本条需求最容易在集成处回退的地方。
 * @module test/workspace-prompt-mount
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { SshRegistry } from '../src/registry.ts'
import type { SessionConnectionsFace } from '../src/session-remote-context.ts'
import type { SessionSideWorkspaceStore, SideWorkspaceItem } from '../src/session-workspaces.ts'
import { CORE_ARTIFACT_VERSION } from '../src/core-protocol.ts'
import { CORE_COMPAT_HASHES } from '../src/core-artifact.ts'
import { clearCoreEffectCache, rememberCoreEffect } from '../src/remote-component-context.ts'
import { registerWorkspaceTools } from '../src/tools.ts'
import { sshRoutesRoot } from '../src/transport.ts'

interface CapturedEntry {
  name: string
  order: number
  text: unknown
}

interface Mounted {
  sections: CapturedEntry[]
  contexts: CapturedEntry[]
  toolNames: string[]
}

interface RegistryMachine {
  id: string
  username: string
  host: string
}

interface MountOptions {
  /** The side-workspace store accessor (absent ⇒ no attachments). */
  sides?: () => SessionSideWorkspaceStore | undefined
  /** The connected-machine store accessor (absent ⇒ no session connections). */
  connections?: () => SessionConnectionsFace | undefined
  /** Registry rows. Defaults to `c1`, which the implicit-main-machine union trusts. */
  machines?: readonly RegistryMachine[]
  /** `listMachines` throws, so the file-route block must be omitted. */
  listMachinesThrows?: boolean
  /** Official named-order lookups. Absent ⇒ registration uses numeric fallbacks. */
  orders?: {
    getSectionOrder?: (name: string) => number
    getContextOrder?: (name: string) => number
  }
}

/** Mount the whole workspace tool surface on a fake host context. */
function mount(options: MountOptions = {}): Mounted {
  const sections: CapturedEntry[] = []
  const contexts: CapturedEntry[] = []
  const toolNames: string[] = []
  const machines = options.machines ?? [{ id: 'c1', username: 'root', host: '10.0.0.5' }]
  const registry = (): SshRegistry => ({
    // A cwd route is trusted only when `get` finds that id (REQ-I11 implicit main machine).
    get: (id: string) => {
      const found = machines.find(machine => machine.id === id)
      if (found === undefined) return undefined
      return {
        id,
        endpoint: `${found.username}@${found.host}`,
        spec: { id, host: found.host, port: 22, username: found.username },
      }
    },
    getActive: () => null,
    listMachines: () => {
      if (options.listMachinesThrows === true) throw new Error('registry unreadable')
      return { machines: machines.map(machine => ({ ...machine })), currentId: null }
    },
  }) as unknown as SshRegistry
  const ctx = {
    // No `settings` service → hostLocaleOf falls back to en (the normal case).
    // `sessionConnections`/`sideWorkspaces` are optional services for the tools;
    // the accessors under test are passed in explicitly.
    get: () => undefined,
    tools: { register: (definition: { name: string }) => { toolNames.push(definition.name); return () => {} } },
    systemPrompt: {
      section: (section: CapturedEntry) => { sections.push(section); return () => {} },
      context: (context: CapturedEntry) => { contexts.push(context); return () => {} },
      ...(options.orders ?? {}),
    },
    effect: () => {},
  }
  registerWorkspaceTools(
    ctx as unknown as Context,
    registry,
    options.sides ?? (() => undefined),
    options.connections ?? (() => undefined),
  )
  return { sections, contexts, toolNames }
}

/** The assembly context face the text providers read: `{ scope: agent }`. */
function assemblyContext(cwd: string | undefined, sessionId: string): { scope: object } {
  return {
    scope: {
      id: sessionId,
      session: { header: { ...(cwd !== undefined ? { cwd } : {}), id: sessionId } },
    },
  }
}

function textOf(entry: CapturedEntry, context: { scope?: object }): string {
  const provider = entry.text
  return typeof provider === 'function' ? (provider as (c: { scope?: object }) => string)(context) : String(provider)
}

function sideItem(): SideWorkspaceItem {
  return { id: 'sw-1', kind: 'local', rootKey: join(sshRoutesRoot(), '..', 'side'), label: 'side' }
}

function sideStore(): () => SessionSideWorkspaceStore {
  return () => ({ listFor: (id: string) => (id === 's1' ? [sideItem()] : []) }) as unknown as SessionSideWorkspaceStore
}

/** A read-only store double: session `s1` has `c1` connected, others have none. */
function connStore(byId: Record<string, string[]>): () => SessionConnectionsFace {
  const listFor = (id: string): readonly string[] => byId[id] ?? []
  return () => ({
    listFor,
    set: () => [],
    connect: () => [],
    disconnect: () => false,
  }) as unknown as SessionConnectionsFace
}
/** Every non-empty text one registration surface would inject for one session. */
function injectedTexts(entries: CapturedEntry[], context: { scope?: object }): string[] {
  return entries.map(entry => textOf(entry, context)).filter(text => text !== '')
}

/** The sections every host gets; `tool:bash` is win32-only (official bash owns it on POSIX). */
const BASE_SECTIONS = ['sw-remote', 'tool:sw-exec']
const EXPECTED_SECTIONS = process.platform === 'win32' ? [...BASE_SECTIONS, 'tool:bash'] : BASE_SECTIONS

test('mount: sw_status and sw_connect are always registered (tools are not session-scoped)', () => {
  const mounted = mount()
  for (const name of ['sw_status', 'sw_connect']) {
    assert.ok(mounted.toolNames.includes(name), `${name} must always be registered`)
  }
  assert.equal(mounted.toolNames.includes('sw_pick_workspace'), false)
})

test('mount: the volatile-state contribution is registered as dsw-session-workspace', () => {
  const mounted = mount()
  assert.deepEqual(mounted.contexts.map(context => context.name), ['dsw-session-workspace'])
  // Fake host has no getContextOrder: REQ-I20 fallback is WORKING_DIRECTORY+1.
  assert.equal(mounted.contexts[0]?.order, 101)
})

test('REQ-I20: mount without order getters uses the 0.3.0 fallbacks', () => {
  const mounted = mount()
  const swRemote = mounted.sections.find(section => section.name === 'sw-remote')
  const swExec = mounted.sections.find(section => section.name === 'tool:sw-exec')
  assert.equal(swRemote?.order, 990)
  assert.equal(swExec?.order, 1020)
  assert.equal(mounted.contexts[0]?.order, 101)
  const bash = mounted.sections.find(section => section.name === 'tool:bash')
  if (process.platform === 'win32') {
    assert.equal(bash?.order, 1000)
  } else {
    // POSIX: official bash owns `tool:bash`; this plugin must not register it.
    assert.equal(bash, undefined)
  }
})

test('REQ-I20: mount with official getters follows TOOL_BASH / TOOL_PWSH / WORKING_DIRECTORY', () => {
  const mounted = mount({
    orders: {
      getSectionOrder: (name: string) => {
        if (name === 'TOOL_BASH') return 1000
        if (name === 'TOOL_PWSH') return 1010
        throw new Error(`unexpected section ${name}`)
      },
      getContextOrder: (name: string) => {
        if (name === 'WORKING_DIRECTORY') return 100
        throw new Error(`unexpected context ${name}`)
      },
    },
  })
  assert.equal(mounted.sections.find(section => section.name === 'sw-remote')?.order, 990)
  assert.equal(mounted.sections.find(section => section.name === 'tool:sw-exec')?.order, 1020)
  assert.equal(mounted.contexts[0]?.order, 101)
  const bash = mounted.sections.find(section => section.name === 'tool:bash')
  if (process.platform === 'win32') assert.equal(bash?.order, 1000)
  else assert.equal(bash, undefined)
})

test('mount: a LOCAL session with a registered machine sees the file route, and no stable section', () => {
  const mounted = mount()
  assert.deepEqual(mounted.sections.map(section => section.name).sort(), [...EXPECTED_SECTIONS].sort())
  const local = assemblyContext('C:\\Users\\me\\proj', 's1')
  assert.deepEqual(injectedTexts(mounted.sections, local), [])
  // UX-20: zero connections, but the registry lists c1, so the runtime context
  // tells the model how to read that machine. sw_exec framing stays off.
  const contexts = injectedTexts(mounted.contexts, local)
  assert.equal(contexts.length, 1)
  assert.ok(contexts[0]?.includes('**Registered machines**:'), contexts[0])
  assert.ok(contexts[0]?.includes('- `c1` — root@10.0.0.5'), contexts[0])
  assert.ok(contexts[0]?.includes('`ssh://<id>/<absolute posix path>`'), contexts[0])
  assert.ok(contexts[0]?.includes('Commands still use sw_exec'), contexts[0])
  assert.ok(contexts[0]?.includes('sw_connect replaces the whole connected set'), contexts[0])
  assert.ok(contexts[0]?.includes('only when the user\'s task needs that machine'), contexts[0])
  assert.ok(!contexts[0]?.includes('connect that machine to this session first'), contexts[0])
  assert.ok(!contexts[0]?.includes('current remote machine is not in this list'), contexts[0])
  assert.ok(!contexts[0]?.includes('Machines connected to this session'), contexts[0])
  assert.ok(!/[\p{Script=Han}]/u.test(contexts[0] ?? ''), contexts[0])
  // A missing cwd is local too, and still sees the registry.
  assert.deepEqual(injectedTexts(mounted.sections, assemblyContext(undefined, 's1')), [])
  const missing = injectedTexts(mounted.contexts, assemblyContext(undefined, 's1'))
  assert.equal(missing.length, 1)
  assert.ok(missing[0]?.includes('`ssh://<id>/<absolute posix path>`'), missing[0])
})

test('mount: a LOCAL session whose registry is empty gets ZERO plugin text', () => {
  const mounted = mount({ machines: [] })
  const local = assemblyContext('C:\\Users\\me\\proj', 's1')
  assert.deepEqual(injectedTexts(mounted.sections, local), [])
  assert.deepEqual(injectedTexts(mounted.contexts, local), [])
  assert.deepEqual(injectedTexts(mounted.sections, assemblyContext(undefined, 's1')), [])
  assert.deepEqual(injectedTexts(mounted.contexts, assemblyContext(undefined, 's1')), [])
})

test('mount: a REMOTE session gets every section, in English only', () => {
  const mounted = mount()
  const texts = injectedTexts(mounted.sections, assemblyContext('ssh://c1/srv/work', 's1'))
  assert.equal(texts.length, EXPECTED_SECTIONS.length,
    `expected ${EXPECTED_SECTIONS.join(' + ')}, got ${String(texts.length)} non-empty section(s)`)
  const joined = texts.join('\n')
  assert.ok(joined.includes('remote SSH workspace'))
  assert.ok(joined.includes('Call sw_status first to orient on the current remote machine and connection health, or when an sw_* call fails.'))
  assert.ok(joined.includes('sw_exec executes a command on the specified server'))
  if (process.platform === 'win32') {
    assert.ok(joined.includes('The bash tool runs `bash -c` on this session\'s remote Linux workspace'))
  }
  // No Chinese may reach the model on any of the three surfaces.
  assert.ok(!/[\p{Script=Han}]/u.test(joined), `model-facing text must be English only: ${joined}`)
  // REQ-I11 §2.8: the stable section carries the FRAMING only — the volatile
  // lists live in the runtime context. Here that context carries exactly the
  // implicit main machine (`c1`, the cwd's route) and nothing else.
  assert.ok(!joined.includes('Machines connected to this session'))
  assert.ok(!joined.includes('Side workspace'))
  const contextTexts = injectedTexts(mounted.contexts, assemblyContext('ssh://c1/srv/work', 's1'))
  assert.equal(contextTexts.length, 1)
  assert.ok(contextTexts[0]?.includes('- `c1` — root@10.0.0.5'), contextTexts[0])
  // UX-20: c1 is the current machine, and it is the only registered one.
  // The file-route sentence must not appear, and the current path stays POSIX.
  assert.ok(!contextTexts[0]?.includes('Registered machines'), contextTexts[0])
  assert.ok(!contextTexts[0]?.includes('ssh://<id>/'), contextTexts[0])
  assert.ok(contextTexts[0]?.includes('`/srv/work`'), contextTexts[0])
  assert.ok(!joined.includes('Registered machines'))
  assert.ok(!joined.includes('ssh://<id>/'))
})

test('mount: a side workspace alone (local cwd) renders through the runtime context', () => {
  const mounted = mount({ sides: sideStore() })
  const local = assemblyContext('C:\\Users\\me\\proj', 's1')
  // The stable framing stays silent for a local cwd (no remote route)...
  const swRemote = mounted.sections.find(section => section.name === 'sw-remote')
  assert.ok(swRemote !== undefined)
  assert.equal(textOf(swRemote, local), '')
  // ...while the volatile list is the single place the side root is rendered.
  const injected = injectedTexts(mounted.contexts, local)
  assert.equal(injected.length, 1)
  assert.equal(injected[0]?.split('Side workspace **side**').length, 2)
  assert.equal(injected[0]?.split('Extra workspaces linked to this session').length, 2)
  // `tool:sw-exec` still turns on for a side-root session (REQ-I6 ② axis).
  const swExec = mounted.sections.find(section => section.name === 'tool:sw-exec')
  assert.ok(swExec !== undefined)
  assert.notEqual(textOf(swExec, local), '')
  // Another session has no side root. The registry still lists c1, so the
  // file-route note is present and the side list is not. Stable sections stay off.
  const other = injectedTexts(mounted.contexts, assemblyContext('C:\\Users\\me\\proj', 's2'))
  assert.equal(other.length, 1)
  assert.ok(other[0]?.includes('`ssh://<id>/<absolute posix path>`'), other[0])
  assert.ok(!other[0]?.includes('Side workspace'), other[0])
  assert.deepEqual(injectedTexts(mounted.sections, assemblyContext('C:\\Users\\me\\proj', 's2')), [])
})

test('mount: a connected machine alone (local cwd, no side root) turns the remote world on', () => {
  const mounted = mount({ connections: connStore({ s1: ['c1'] }) })
  const local = assemblyContext('C:\\Users\\me\\proj', 's1')
  // REQ-I11: ≥1 connected machine is a remote fact for the tool prompt gate.
  const swExec = mounted.sections.find(section => section.name === 'tool:sw-exec')
  assert.ok(swExec !== undefined)
  assert.notEqual(textOf(swExec, local), '')
  // The connection list is rendered by the runtime context exactly once.
  const injected = injectedTexts(mounted.contexts, local)
  assert.equal(injected.length, 1)
  assert.equal(injected[0]?.split('Machines connected to this session').length, 2)
  assert.ok(injected[0]?.includes('`c1`'))
  // c1 is already connected, so it is not repeated as a file-route target.
  assert.ok(!injected[0]?.includes('Registered machines'), injected[0])
  assert.ok(!injected[0]?.includes('`ssh://<id>/<absolute posix path>`'), injected[0])
  // No connection on s2: sw_exec framing stays off. The registry file-route
  // note is still there, and it is not the connected-machine list.
  const other = injectedTexts(mounted.contexts, assemblyContext('C:\\Users\\me\\proj', 's2'))
  assert.equal(other.length, 1)
  assert.ok(other[0]?.includes('Registered machines'), other[0])
  assert.ok(!other[0]?.includes('Machines connected to this session'), other[0])
  assert.deepEqual(injectedTexts(mounted.sections, assemblyContext('C:\\Users\\me\\proj', 's2')), [])
})

test('mount: a REMOTE session lists the main machine once (context), never twice', () => {
  const mounted = mount({ connections: connStore({ s1: ['c2'] }) })
  const remote = assemblyContext('ssh://c1/srv/work', 's1')
  const contexts = injectedTexts(mounted.contexts, remote)
  assert.equal(contexts.length, 1)
  // Implicit main machine first, then the stored set.
  const list = contexts[0] ?? ''
  assert.ok(list.includes('`c1`'))
  assert.ok(list.includes('`c2`'))
  assert.ok(list.indexOf('`c1`') < list.indexOf('`c2`'))
  const sections = injectedTexts(mounted.sections, remote).join('\n')
  assert.ok(!sections.includes('Machines connected to this session'),
    'the machine list must not be duplicated in the stable section')
  assert.ok(!sections.includes('Registered machines'),
    'the file-route list must not be duplicated in the stable section')
})

test('mount: a remote session lists other registered machines for the ssh:// file route', () => {
  const mounted = mount({
    machines: [
      { id: 'c1', username: 'root', host: '10.0.0.5' },
      { id: 'c2', username: 'u', host: '10.0.0.6' },
    ],
  })
  const remote = assemblyContext('ssh://c1/srv/work', 's1')
  const context = injectedTexts(mounted.contexts, remote).join('\n')
  assert.ok(context.includes('`/srv/work`'), context)
  assert.ok(context.includes('do not prefix it with `ssh://`'), context)
  const registered = context.slice(context.indexOf('**Registered machines**:'))
  assert.ok(registered.startsWith('**Registered machines**:'), context)
  const registeredBlock = registered.split('**Remote component')[0] ?? registered
  assert.ok(registeredBlock.includes('- `c2` — u@10.0.0.6'), registeredBlock)
  assert.ok(!registeredBlock.includes('`c1`'), registeredBlock)
  assert.ok(registeredBlock.includes('`ssh://<id>/<absolute posix path>`'), registeredBlock)
  const sections = injectedTexts(mounted.sections, remote).join('\n')
  assert.ok(!sections.includes('Registered machines'))
  assert.ok(!sections.includes('ssh://<id>/'))
})

test('UX-20: a registry read failure omits the file-route block and does not throw', () => {
  const mounted = mount({ listMachinesThrows: true })
  const context = mounted.contexts.find(entry => entry.name === 'dsw-session-workspace')
  assert.ok(context !== undefined)
  const local = assemblyContext('C:\\Users\\me\\proj', 's1')
  assert.doesNotThrow(() => textOf(context, local))
  assert.equal(textOf(context, local), '')
})

test('UX-20: a registry read failure with a connection or a remote cwd still assembles', () => {
  const connected = mount({
    listMachinesThrows: true,
    connections: connStore({ s1: ['c1'] }),
  })
  const connectedContext = connected.contexts.find(entry => entry.name === 'dsw-session-workspace')
  assert.ok(connectedContext !== undefined)
  const local = assemblyContext('C:\\Users\\me\\proj', 's1')
  assert.doesNotThrow(() => textOf(connectedContext, local))
  const localText = textOf(connectedContext, local)
  assert.ok(!localText.includes('Registered machines'), localText)
  assert.ok(!localText.includes('Machines connected to this session'), localText)

  const remoteMount = mount({ listMachinesThrows: true })
  const remoteContext = remoteMount.contexts.find(entry => entry.name === 'dsw-session-workspace')
  assert.ok(remoteContext !== undefined)
  const remote = assemblyContext('ssh://c1/srv/work', 's1')
  assert.doesNotThrow(() => textOf(remoteContext, remote))
  const remoteText = textOf(remoteContext, remote)
  assert.ok(remoteText.includes('`/srv/work`'), remoteText)
  assert.ok(!remoteText.includes('Registered machines'), remoteText)
  assert.ok(!remoteText.includes('Machines connected to this session'), remoteText)
})

test('mount: a cached component probe is part of the context provider text (BUG-29)', () => {
  clearCoreEffectCache()
  rememberCoreEffect('c1', { ok: true, version: CORE_ARTIFACT_VERSION, sha256: CORE_COMPAT_HASHES[0] })
  try {
    const mounted = mount()
    const text = injectedTexts(mounted.contexts, assemblyContext('ssh://c1/srv/work', 's1')).join('\n')
    assert.match(text, /- `c1`: in effect/)
    assert.equal(text.split('Remote component').length, 2)
  } finally {
    clearCoreEffectCache()
  }
})
