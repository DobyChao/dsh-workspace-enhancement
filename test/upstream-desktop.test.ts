/**
 * UPSTREAM-11 / INFRA-28: stateless desktop composition invariant tests.
 * @module test/upstream-desktop
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DESKTOP_TEMPLATE_PATH,
  WEB_TEMPLATE_INVARIANT,
  checkDesktopTemplate,
  renderReport,
} from '../scripts/upstream-desktop.mjs'

test('checkDesktopTemplate: passes silently when PROFILE_TEMPLATES.web is present', () => {
  const result = checkDesktopTemplate('const bundles = PROFILE_TEMPLATES.web.bundles')
  assert.equal(result.ok, true)
  assert.equal(result.path, DESKTOP_TEMPLATE_PATH)
  assert.equal(renderReport(result), '')
})

test('checkDesktopTemplate: flags a composition fork when PROFILE_TEMPLATES.web disappears', () => {
  const result = checkDesktopTemplate('const bundles = PROFILE_TEMPLATES.desktop.bundles')
  assert.equal(result.ok, false)
  const report = renderReport(result)
  assert.match(report, /COMPOSITION FORK/)
  assert.match(report, /PROFILE_TEMPLATES\.web/)
  assert.ok(report.includes(DESKTOP_TEMPLATE_PATH))
})

test('WEB_TEMPLATE_INVARIANT: matches the web template identifier', () => {
  assert.ok(WEB_TEMPLATE_INVARIANT.test('initProfile(PROFILE_TEMPLATES.web)'))
  assert.ok(!WEB_TEMPLATE_INVARIANT.test('initProfile(PROFILE_TEMPLATES.desktop)'))
})
