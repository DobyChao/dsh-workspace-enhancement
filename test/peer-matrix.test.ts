/**
 * INFRA-28: verifies static gate coverage of declared peer families in
 * `.github/workflows/upstream.yml`.
 * @module test/peer-matrix
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { auditDeclaredPeerCoverage, extractPinnedFamilies } from '../scripts/lib/peer-matrix.mjs'

const RANGE = '^0.2.2-rc.1 || ^0.3.0-rc.1'

test('auditDeclaredPeerCoverage: moving next/alpha alone does not cover a declared family', () => {
  const workflow = [
    'jobs:',
    '  drift:',
    '    strategy:',
    '      matrix:',
    '        include:',
    '          - channel: next',
    '            tag: next',
    '            family: ""',
    '          - channel: alpha',
    '            tag: alpha',
    '            family: ""',
    '          - channel: pinned-0.2.2-rc.1',
    '            tag: ""',
    '            family: 0.2.2-rc.1',
  ].join('\n')
  const result = auditDeclaredPeerCoverage(RANGE, workflow)
  assert.equal(result.ok, false)
  assert.deepEqual(result.pinned, ['0.2.2-rc.1'])
  assert.deepEqual(result.missing, ['^0.3.0-rc.1'])
})

test('auditDeclaredPeerCoverage: pinned newer same-tuple rc satisfies declared family, ignores comments and wrong families', () => {
  const workflow = [
    'jobs:',
    '  drift:',
    '    strategy:',
    '      matrix:',
    '        include:',
    '          # - channel: pinned-0.2.2-rc.1',
    '          #   family: 0.2.2-rc.1',
    '          - channel: pinned-0.3.0-rc.5',
    '            tag: ""',
    '            family: 0.3.0-rc.5',
    '          - channel: pinned-0.4.0-rc.1',
    '            tag: ""',
    '            family: 0.4.0-rc.1',
  ].join('\n')
  const result = auditDeclaredPeerCoverage(RANGE, workflow)
  assert.equal(result.ok, false)
  assert.deepEqual(result.pinned, ['0.3.0-rc.5', '0.4.0-rc.1'])
  assert.deepEqual(result.missing, ['^0.2.2-rc.1'])
})

test('auditDeclaredPeerCoverage: alpha pinned lane never satisfies an rc peer family', () => {
  const workflow = [
    'jobs:',
    '  drift:',
    '    strategy:',
    '      matrix:',
    '        include:',
    '          - channel: pinned-0.2.2-rc.1',
    '            family: 0.2.2-rc.1',
    '          - channel: pinned-0.3.0-alpha.3',
    '            family: 0.3.0-alpha.3',
  ].join('\n')
  const result = auditDeclaredPeerCoverage(RANGE, workflow)
  assert.equal(result.ok, false)
  assert.deepEqual(result.missing, ['^0.3.0-rc.1'])
})

test('auditDeclaredPeerCoverage: ignores family lines outside the drift job', () => {
  const workflow = [
    'jobs:',
    '  other:',
    '    steps:',
    '      - run: echo',
    '        family: 0.3.0-rc.5',
    '  drift:',
    '    strategy:',
    '      matrix:',
    '        include:',
    '          - channel: pinned-0.2.2-rc.1',
    '            family: 0.2.2-rc.1',
  ].join('\n')
  assert.deepEqual(extractPinnedFamilies(workflow), ['0.2.2-rc.1'])
  assert.deepEqual(auditDeclaredPeerCoverage(RANGE, workflow).missing, ['^0.3.0-rc.1'])
})

test('repository package.json declared peer families are all pinned in upstream.yml', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const workflow = readFileSync(new URL('../.github/workflows/upstream.yml', import.meta.url), 'utf8')
  const peerRange = String(pkg.peerDependencies['@deepseek-ai/dsh-fs'])
  const result = auditDeclaredPeerCoverage(peerRange, workflow)
  assert.equal(result.ok, true, `missing pinned lane(s): ${result.missing.join(', ')}`)
  assert.ok(result.pinned.includes('0.4.0-rc.2'))
  assert.ok(result.pinned.includes('0.3.0-rc.5'))
  assert.ok(result.pinned.includes('0.2.2-rc.1'))
})
