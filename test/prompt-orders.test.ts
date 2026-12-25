/**
 * REQ-I20: plugin prompt sections and the session-workspace runtime context
 * resolve official named orders, with numeric fallbacks when the host face
 * omits the getters (unit-test doubles, older mocks).
 * @module test/prompt-orders
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  PROMPT_ORDER_FALLBACK,
  sessionWorkspaceContextOrder,
  swExecSectionOrder,
  swRemoteSectionOrder,
  win32BashSectionOrder,
} from '../src/prompt-orders.ts'

const OFFICIAL = {
  getSectionOrder: (name: string): number => {
    if (name === 'TOOL_BASH') return 1000
    if (name === 'TOOL_PWSH') return 1010
    throw new Error(`unexpected section order ${name}`)
  },
  getContextOrder: (name: string): number => {
    if (name === 'WORKING_DIRECTORY') return 100
    throw new Error(`unexpected context order ${name}`)
  },
}

test('REQ-I20: named getters place plugin contributions next to official slots', () => {
  assert.equal(swRemoteSectionOrder(OFFICIAL), 990)
  assert.equal(win32BashSectionOrder(OFFICIAL), 1000)
  assert.equal(swExecSectionOrder(OFFICIAL), 1020)
  assert.equal(sessionWorkspaceContextOrder(OFFICIAL), 101)
})

test('REQ-I20: missing getters fall back to the 0.3.0 numeric orders', () => {
  assert.equal(swRemoteSectionOrder(undefined), PROMPT_ORDER_FALLBACK.swRemote)
  assert.equal(win32BashSectionOrder({}), PROMPT_ORDER_FALLBACK.toolBash)
  assert.equal(swExecSectionOrder({}), PROMPT_ORDER_FALLBACK.toolSwExec)
  assert.equal(sessionWorkspaceContextOrder({}), PROMPT_ORDER_FALLBACK.sessionWorkspace)
  assert.equal(PROMPT_ORDER_FALLBACK.swRemote, 990)
  assert.equal(PROMPT_ORDER_FALLBACK.toolBash, 1000)
  assert.equal(PROMPT_ORDER_FALLBACK.toolSwExec, 1020)
  assert.equal(PROMPT_ORDER_FALLBACK.sessionWorkspace, 101)
})

test('REQ-I20: a non-finite or throwing lookup uses the same fallback', () => {
  const broken = {
    getSectionOrder: (): number => Number.NaN,
    getContextOrder: (): number => {
      throw new Error('WORKING_DIRECTORY unknown')
    },
  }
  assert.equal(swRemoteSectionOrder(broken), 990)
  assert.equal(win32BashSectionOrder(broken), 1000)
  assert.equal(swExecSectionOrder(broken), 1020)
  assert.equal(sessionWorkspaceContextOrder(broken), 101)
})

test('REQ-I20: getters that follow a shifted official table keep the same offsets', () => {
  const shifted = {
    getSectionOrder: (name: string): number => (name === 'TOOL_BASH' ? 2000 : 2010),
    getContextOrder: (): number => 50,
  }
  assert.equal(swRemoteSectionOrder(shifted), 1990)
  assert.equal(win32BashSectionOrder(shifted), 2000)
  assert.equal(swExecSectionOrder(shifted), 2020)
  assert.equal(sessionWorkspaceContextOrder(shifted), 51)
})
