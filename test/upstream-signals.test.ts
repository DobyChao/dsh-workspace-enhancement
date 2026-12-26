/**
 * INFRA-28: stateless upstream host signal tests (latest-in-peer + official SSH adoption).
 * @module test/upstream-signals
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  adoptedSshPackages,
  evaluateSignals,
  renderReport,
  satisfiesPeerRange,
} from '../scripts/upstream-signals.mjs'

const RANGE = '^0.2.2-rc.1 || ^0.3.0-rc.1'

test('satisfiesPeerRange: accepts same-tuple newer rc and rejects newer minor/alpha', () => {
  assert.equal(satisfiesPeerRange('0.2.2-rc.5', RANGE), true)
  assert.equal(satisfiesPeerRange('0.3.0-rc.4', RANGE), true)
  assert.equal(satisfiesPeerRange('0.3.0', RANGE), true)
  assert.equal(satisfiesPeerRange('0.3.0-alpha.1', RANGE), false)
  assert.equal(satisfiesPeerRange('0.3.1-rc.1', RANGE), false)
  assert.equal(satisfiesPeerRange('0.4.0-rc.1', RANGE), false)
  assert.equal(satisfiesPeerRange('0.2.1-rc.2', RANGE), false)
})

test('evaluateSignals: passes silently when latest is covered and no SSH package is bundled', () => {
  const result = evaluateSignals({
    peerRange: RANGE,
    latestVersion: '0.3.0-rc.4',
    hostManifests: {
      latest: { version: '0.3.0-rc.4', dependencies: { '@deepseek-ai/dsh-base': '0.3.0-rc.4' } },
      next: { version: '0.3.0-rc.5', dependencies: { '@deepseek-ai/dsh-base': '0.3.0-rc.5' } },
    },
  })
  assert.equal(result.ok, true)
  assert.equal(renderReport(result), '')
})

test('evaluateSignals: flags when latest moves outside declared peer range', () => {
  const result = evaluateSignals({
    peerRange: RANGE,
    latestVersion: '0.4.0-rc.1',
    hostManifests: {
      latest: { version: '0.4.0-rc.1', dependencies: {} },
    },
  })
  assert.equal(result.ok, false)
  assert.equal(result.issues[0]?.kind, 'latest-outside-peer')
  assert.match(renderReport(result), /0\.4\.0-rc\.1/)
})

test('evaluateSignals: flags when official SSH packages enter default host composition', () => {
  const result = evaluateSignals({
    peerRange: RANGE,
    latestVersion: '0.3.0-rc.4',
    hostManifests: {
      latest: { version: '0.3.0-rc.4', dependencies: {} },
      next: { version: '0.3.0-rc.5', optionalDependencies: { '@deepseek-ai/dsh-ssh': '0.3.0-rc.5' } },
    },
  })
  assert.equal(result.ok, false)
  assert.equal(result.issues[0]?.kind, 'ssh-adopted')
  assert.deepEqual(adoptedSshPackages(result.issues.length > 0 ? { optionalDependencies: { '@deepseek-ai/dsh-ssh': '1' } } : {}), ['@deepseek-ai/dsh-ssh'])
  assert.match(renderReport(result), /@deepseek-ai\/dsh-ssh/)
})
