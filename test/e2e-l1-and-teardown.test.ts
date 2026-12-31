/**
 * Regression guards for headless teardown (`SshRegistry` disposes live SSH
 * chains when the Cordis context stops) and the `scripts/e2e-l1/` harness
 * (`profile.mjs` mounts `dsh-client-connection` and disables `session-title-llm`;
 * `fake-model.mjs` diverts auxiliary non-tool requests away from scripted steps).
 * @module test/e2e-l1-and-teardown
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { SshRegistry } from '../src/registry.ts'
import { isAuxiliaryRequest } from '../scripts/e2e-l1/fake-model.mjs'
import { materialize } from '../scripts/e2e-l1/profile.mjs'

test('SshRegistry disposes cached live connections when its Cordis fiber disposes', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-sw-teardown-'))
  try {
    const ctx = new Context()
    const fiber = ctx.plugin(SshRegistry, {
      machinesFile: join(home, 'remote-workspaces', 'machines.json'),
      stateFile: join(home, 'dsh-ssh-connections.json'),
      knownHostsFile: join(home, 'remote-workspaces', 'known_hosts.json'),
      secretsDir: join(home, 'remote-workspaces', '.secrets'),
    })
    await fiber.await()
    const registry = ctx.get('sshRegistry', false) as SshRegistry | undefined
    assert.ok(registry !== undefined, 'SshRegistry should register on ctx')
    await registry.saveMachine({ host: 'example.invalid', username: 'alice' })
    const liveConn = registry.get('c1')
    assert.ok(liveConn !== undefined, 'registry.get("c1") should cache a live SshConnection')

    let disposed = 0
    const origDispose = liveConn.dispose.bind(liveConn)
    liveConn.dispose = () => {
      disposed += 1
      origDispose()
    }

    await fiber.dispose()
    assert.equal(disposed, 1, 'fiber.dispose() must dispose cached live SSH connections')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('e2e-l1 profile mounts client-connection, disables session-title-llm, and omits legacy plaintext apiKey', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-e2e-profile-'))
  try {
    const { placeholderCwd } = materialize({
      home,
      pluginDir: process.cwd(),
      modelPort: 45678,
      machine: {
        id: 'c1',
        host: '127.0.0.1',
        port: 2222,
        username: 'tester',
        privateKeyPath: '/tmp/dummy.key',
        workspace: '/tmp/ws',
      },
    })
    assert.match(placeholderCwd.replaceAll('\\', '/'), /\/dsw-routes\/c1\/tmp\/ws$/)
    const patch = readFileSync(join(home, 'profiles', 'l1', 'cordis.patch.yml'), 'utf8')
    assert.match(patch, /id:\s*session-title-llm[\s\S]*disabled:\s*true/)
    assert.match(patch, /name:\s*['"]@deepseek-ai\/dsh-client-connection['"]/)
    const settings = readFileSync(join(home, 'settings.yaml'), 'utf8')
    assert.match(settings, /baseURL:\s*http:\/\/127\.0\.0\.1:45678/)
    assert.equal(/apiKey:/u.test(settings), false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('e2e-l1 fake-model classifies tool-less auxiliary calls without touching agent turns', () => {
  assert.equal(isAuxiliaryRequest({ messages: [{ role: 'user', content: 'title?' }] }), true)
  assert.equal(isAuxiliaryRequest({ tools: [], messages: [] }), true)
  assert.equal(isAuxiliaryRequest({ tools: [{ name: 'bash' }], messages: [] }), false)
})
