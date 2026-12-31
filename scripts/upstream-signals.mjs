#!/usr/bin/env node
/**
 * Stateless upstream signal probe (INFRA-28).
 *
 * Replaces the baseline-diff `tag-watch` (#64) and `scope-watch` (#66) scripts
 * with two zero-baseline structural invariants:
 *   1. `@deepseek-ai/dsh@latest` is covered by the plugin's declared
 *      `peerDependencies` range (new installs will not hit ERESOLVE / peer skip).
 *   2. None of the four official SSH runtime packages (`ADR-0026` / `ADR-0029`)
 *      have entered `@deepseek-ai/dsh@latest` or `@deepseek-ai/dsh@next` default
 *      dependencies.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runCapture } from './lib/run.mjs'

const root = dirname(fileURLToPath(new URL('../package.json', import.meta.url)))

export const HOST_PACKAGE = '@deepseek-ai/dsh'
export const SSH_PACKAGES = [
  '@deepseek-ai/dsh-ssh',
  '@deepseek-ai/dsh-fs-ssh',
  '@deepseek-ai/dsh-subprocess-ssh',
  '@deepseek-ai/dsh-sandbox-ssh',
]
const DEP_FIELDS = ['dependencies', 'optionalDependencies', 'peerDependencies']

/** @param {string} raw */
function parseSemver(raw) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(raw).trim())
  if (m === null) return null
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] === undefined ? [] : m[4].split('.').map(part => (/^\d+$/.test(part) ? Number(part) : part)),
  }
}

/** Standard semver prerelease identifier comparison. */
function comparePre(a, b) {
  if (a.length === 0 && b.length === 0) return 0
  if (a.length === 0) return 1
  if (b.length === 0) return -1
  const len = Math.max(a.length, b.length)
  for (let i = 0; i < len; i += 1) {
    if (i >= a.length) return -1
    if (i >= b.length) return 1
    if (a[i] === b[i]) continue
    if (typeof a[i] === 'number' && typeof b[i] === 'number') return a[i] - b[i]
    if (typeof a[i] === 'number') return -1
    if (typeof b[i] === 'number') return 1
    return String(a[i]).localeCompare(String(b[i]))
  }
  return 0
}

/**
 * Check whether `version` satisfies one `^x.y.z[-pre]` alternative using npm's
 * default semver rules (a prerelease version only matches an alternative that
 * names the exact same `[major, minor, patch]` tuple with a prerelease tag).
 * @param {string} version
 * @param {string} range
 * @returns {boolean}
 */
export function satisfiesPeerRange(version, range) {
  const v = parseSemver(version)
  if (v === null) return false
  for (const part of String(range).split('||')) {
    const trimmed = part.trim()
    if (trimmed === '') continue
    const caret = trimmed.startsWith('^')
    const base = parseSemver(trimmed.replace(/^[\^~>=<\s]+/, ''))
    if (base === null) continue
    const sameTuple = v.major === base.major && v.minor === base.minor && v.patch === base.patch
    if (v.pre.length > 0) {
      if (base.pre.length > 0 && sameTuple && comparePre(v.pre, base.pre) >= 0) return true
      continue
    }
    if (!caret) {
      if (sameTuple && base.pre.length === 0) return true
      continue
    }
    // Stable version against caret range
    if (v.major !== base.major) continue
    if (base.major > 0) {
      if (v.minor > base.minor || (v.minor === base.minor && v.patch >= base.patch)) return true
    } else if (base.minor > 0) {
      if (v.minor === base.minor && v.patch >= base.patch) return true
    } else if (v.minor === 0 && v.patch === base.patch) {
      return true
    }
  }
  return false
}

/** Extract official SSH packages present in a host manifest's dep blocks. */
export function adoptedSshPackages(manifest) {
  const found = new Set()
  for (const field of DEP_FIELDS) {
    for (const name of Object.keys(manifest?.[field] ?? {})) {
      if (SSH_PACKAGES.includes(name)) found.add(name)
    }
  }
  return [...found].sort()
}

/**
 * Evaluate both stateless invariants.
 * @param {{ peerRange: string, latestVersion: string, hostManifests: Record<string, { version?: string, dependencies?: object, optionalDependencies?: object, peerDependencies?: object }> }} input
 */
export function evaluateSignals({ peerRange, latestVersion, hostManifests }) {
  const issues = []
  if (!satisfiesPeerRange(latestVersion, peerRange)) {
    issues.push({
      kind: 'latest-outside-peer',
      detail: `${HOST_PACKAGE}@latest (${latestVersion}) is outside declared peer range \`${peerRange}\``,
    })
  }
  for (const [tag, manifest] of Object.entries(hostManifests)) {
    const ssh = adoptedSshPackages(manifest)
    if (ssh.length > 0) {
      issues.push({
        kind: 'ssh-adopted',
        detail: `${HOST_PACKAGE}@${tag} (${manifest?.version ?? 'unknown'}) now includes official SSH package(s): ${ssh.join(', ')}`,
      })
    }
  }
  return { ok: issues.length === 0, issues }
}

/** @param {{ ok: boolean, issues: Array<{ kind: string, detail: string }> }} result */
export function renderReport(result) {
  if (result.ok) return ''
  return [
    'Stateless upstream host signal triggered (`scripts/upstream-signals.mjs`).',
    '',
    ...result.issues.map(issue => `- **${issue.kind}**: ${issue.detail}`),
    '',
    'Action: check `docs/compatibility.md` (and `ADR-0029` if official SSH packages entered the default host composition).',
  ].join('\n')
}

function npmRun(args) {
  const fromEnv = process.env.npm_execpath
  const bin = dirname(process.execPath)
  const candidates = [
    ...(fromEnv !== undefined && fromEnv !== '' ? [fromEnv] : []),
    join(bin, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(bin, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ]
  const cli = candidates.find(path => existsSync(path))
  if (cli !== undefined) {
    return runCapture(process.execPath, [cli, ...args], { cwd: root, timeoutMs: 120_000 })
  }
  if (process.platform !== 'win32') {
    return runCapture('npm', args, { cwd: root, timeoutMs: 120_000 })
  }
  return {
    status: null,
    error: new Error('npm CLI not found (npm_execpath unset and npm-cli.js not beside node)'),
    stdout: '',
    stderr: '',
  }
}

function npmViewJson(args) {
  const run = npmRun(['view', ...args, '--json'])
  if (run.error !== undefined || run.status !== 0 || run.stdout.trim() === '') {
    throw new Error(`npm view ${args.join(' ')} failed: ${run.error?.message ?? (run.stderr.trim() || `exit ${run.status}`)}`)
  }
  const parsed = JSON.parse(run.stdout)
  // npm >= 12 may wrap single-package `npm view --json` output in a 1-element array.
  return Array.isArray(parsed) ? (parsed[0] ?? {}) : parsed
}

function writeGithubOutput(name, value) {
  const target = process.env.GITHUB_OUTPUT
  if (target === undefined || target === '') return
  writeFileSync(target, `${name}=${value}\n`, { flag: 'a' })
}

function main() {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const peerRange = String(pkg.peerDependencies?.['@deepseek-ai/dsh-fs'] ?? '')
  const tags = npmViewJson([HOST_PACKAGE, 'dist-tags'])
  const latestVersion = String(tags.latest ?? '')
  const hostManifests = {}
  for (const tag of ['latest', 'next']) {
    if (typeof tags[tag] !== 'string') continue
    hostManifests[tag] = npmViewJson([`${HOST_PACKAGE}@${tag}`, 'version', ...DEP_FIELDS])
  }
  const result = evaluateSignals({ peerRange, latestVersion, hostManifests })
  if (result.ok) {
    console.log(`upstream signals: ok (latest=${latestVersion} within ${peerRange}; no official SSH in default host)`)
    writeGithubOutput('signal', 'passed')
    return
  }
  const report = renderReport(result)
  console.log(report)
  const reportDir = join(root, '.tmp')
  mkdirSync(reportDir, { recursive: true })
  writeFileSync(join(reportDir, 'upstream-signals-report.md'), `${report}\n`)
  writeGithubOutput('signal', 'failed')
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
}
