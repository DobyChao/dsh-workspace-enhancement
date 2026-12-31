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
  stripJsComments,
} from '../scripts/upstream-desktop.mjs'

test('checkDesktopTemplate: passes silently when PROFILE_TEMPLATES.web is used in code', () => {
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

test('checkDesktopTemplate: rejects PROFILE_TEMPLATES.web appearing only in comments', () => {
  const source = [
    '// Previously initialized from PROFILE_TEMPLATES.web',
    '/* legacy: PROFILE_TEMPLATES.web */',
    'const bundles = PROFILE_TEMPLATES.desktop.bundles',
  ].join('\n')
  const result = checkDesktopTemplate(source)
  assert.equal(result.ok, false)
  assert.match(renderReport(result), /COMPOSITION FORK/)
})

test('checkDesktopTemplate: rejects PROFILE_TEMPLATES.web appearing only in string literals', () => {
  const source = [
    'const note = "previously used PROFILE_TEMPLATES.web"',
    "const doc = 'see PROFILE_TEMPLATES.web'",
    'const tmpl = `migrated off PROFILE_TEMPLATES.web`',
    'const bundles = PROFILE_TEMPLATES.desktop.bundles',
  ].join('\n')
  const result = checkDesktopTemplate(source)
  assert.equal(result.ok, false)
  assert.match(renderReport(result), /COMPOSITION FORK/)
})

test('stripJsComments: preserves URLs inside string literals while stripping comments', () => {
  const stripped = stripJsComments('const u = "https://example.com"; // drop me\nconst t = PROFILE_TEMPLATES.web')
  assert.ok(stripped.includes('https://example.com'))
  assert.ok(!stripped.includes('drop me'))
  assert.ok(WEB_TEMPLATE_INVARIANT.test(stripped))
})
