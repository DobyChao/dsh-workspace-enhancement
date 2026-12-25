#!/usr/bin/env node
/**
 * Stateless desktop composition invariant probe (UPSTREAM-11 / INFRA-28).
 *
 * The desktop packages are private and never touch npm, so drift channels cannot
 * see them. Instead of maintaining a sha256 baseline file, this probe checks the
 * single structural invariant that our zero-code desktop compatibility relies on:
 * `apps/desktop/src/project-manager.ts` on `deepseek-ai/deepseek-harness` still
 * initializes the desktop profile from `PROFILE_TEMPLATES.web`.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = dirname(fileURLToPath(new URL('../package.json', import.meta.url)))

export const DESKTOP_TEMPLATE_PATH = 'apps/desktop/src/project-manager.ts'
export const WEB_TEMPLATE_INVARIANT = /PROFILE_TEMPLATES\.web/

const RAW_URL = `https://raw.githubusercontent.com/deepseek-ai/deepseek-harness/master/${DESKTOP_TEMPLATE_PATH}`

/** @param {string} source */
export function checkDesktopTemplate(source) {
  const ok = WEB_TEMPLATE_INVARIANT.test(source)
  return {
    ok,
    path: DESKTOP_TEMPLATE_PATH,
    reason: ok ? '' : `\`${DESKTOP_TEMPLATE_PATH}\` no longer references \`PROFILE_TEMPLATES.web\``,
  }
}

/** @param {{ ok: boolean, path: string, reason: string }} result */
export function renderReport(result) {
  if (result.ok) return ''
  return [
    '**COMPOSITION FORK (UPSTREAM-11):** the desktop profile template invariant broke.',
    '',
    `- File: \`${result.path}\``,
    `- Reason: ${result.reason}`,
    '',
    'Re-run the desktop survey (`docs/notes/upstream11-desktop-survey.md`) and verify `/api/dsw`, client slots, and `cordis.patch.yml` on desktop.',
  ].join('\n')
}

function writeGithubOutput(name, value) {
  const target = process.env.GITHUB_OUTPUT
  if (target === undefined || target === '') return
  writeFileSync(target, `${name}=${value}\n`, { flag: 'a' })
}

async function main() {
  const response = await fetch(RAW_URL, { redirect: 'follow' })
  if (!response.ok) throw new Error(`fetch ${DESKTOP_TEMPLATE_PATH} failed: HTTP ${response.status}`)
  const result = checkDesktopTemplate(await response.text())
  if (result.ok) {
    console.log('desktop watch: PROFILE_TEMPLATES.web invariant holds')
    writeGithubOutput('signal', 'passed')
    return
  }
  const report = renderReport(result)
  console.log(report)
  const reportDir = join(root, '.tmp')
  mkdirSync(reportDir, { recursive: true })
  writeFileSync(join(reportDir, 'upstream-desktop-report.md'), `${report}\n`)
  writeGithubOutput('signal', 'failed')
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
