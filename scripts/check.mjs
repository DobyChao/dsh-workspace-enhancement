#!/usr/bin/env node
/**
 * scripts/check.mjs — static constraint gate.
 *
 * Runs before every build/test cycle and inside CI (`npm run check`). Zero
 * runtime deps; the dictionary import is delegated to `node --import tsx`
 * (a devDependency). Exits non-zero on any failed check.
 *
 *  1. zh/en dictionary key sets are strictly equal, no duplicate keys, and every
 *     `{name}` template parameter name matches between languages.
 *  2. No CJK string literal outside `src/locale/**` (comments/logs are stripped).
 *  3. No secrets / real host identities anywhere in the shipped or documented
 *     surface; no hardcoded loopback in `src/**` / `lib/**`.
 *  4. package.json version equals package-lock.json version.
 *  5. No `.only(` / `.skip(` focused tests left in `test/**`.
 *  6. Host-shared `@deepseek-ai/*` packages are peerDependencies (never
 *     dependencies), all on ONE rc family — the 2026-08-30 dependency split.
 *  7. CHANGELOG.md has a section for the current package version.
 *  8. docs/status.md (the single state snapshot) reports the current version.
 *  9. README.md and README.zh.md keep the same top-level structure.
 * 10. HEAD commit subject follows Conventional Commits.
 * 11. No stray build/test artifacts in the repository root.
 * 12. docs/backlog.md: id + status, section↔status, §2 P0→P3, note length cap.
 *     docs/decisions/queue.md: recommendation + cost + reversible deadline (INFRA-24).
 *
 * Plus one non-fatal diagnostic (never fails the run):
 *
 * 13. `lib/` is not older than `src/` — the linked dev install loads `lib/`, so
 *     a stale build silently keeps old code running (WARN only; see INFRA-11).
 * 15. `dsh-better-sidebar` is an optional peer and is never value-imported
 *     (REQ-A6). `import type` is allowed; the client `inject` list must not
 *     name the service (that would refuse to mount when the peer is absent).
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { runCapture } from './lib/run.mjs'
import { auditBacklog } from './lib/backlog.mjs'
import { auditDecisionQueue } from './lib/decision-queue.mjs'
import { eachDistCoreSha, readArtifactMeta } from './core-artifact.mjs'

const ROOT = dirname(fileURLToPath(new URL('.', import.meta.url)))
const HAN = /[\p{Script=Han}]/u
const failures = []

function check(name, ok, detail = '') {
  console.log(`[check.mjs] ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures.push(name)
}

function* walk(dir, ext, skip) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (skip.some(s => entry.name === s)) continue
    if (entry.isDirectory()) yield* walk(full, ext, skip)
    else if (ext.some(e => entry.name.endsWith(e))) yield full
  }
}

const read = path => readFileSync(resolve(ROOT, path), 'utf-8')
const rel = file => file.slice(ROOT.length).replace(/^[\\/]+/, '').replace(/\\/g, '/')
const pkg = JSON.parse(read('package.json'))

// ---- 1. dictionary key-set balance (native TS transform, no tsx) -----------
try {
  const run = runCapture(process.execPath, ['--experimental-transform-types', 'scripts/lib/dict-audit.mjs'], { cwd: ROOT })
  if (run.status !== 0) {
    throw new Error(run.stderr.trim().split('\n').slice(-2).join(' ') || `dict-audit exit ${run.status}`)
  }
  const r = JSON.parse(run.stdout.trim().split('\n').pop())
  check('dictionary key sets equal', r.zh === r.en && r.onlyZh.length === 0 && r.onlyEn.length === 0,
    `zh=${r.zh} en=${r.en} onlyZh=${JSON.stringify(r.onlyZh)} onlyEn=${JSON.stringify(r.onlyEn)}`)
  check('dictionary has no duplicate keys', r.duplicates.length === 0, JSON.stringify(r.duplicates))
  check('dictionary template parameters match zh/en', r.templateMismatch.length === 0,
    JSON.stringify(r.templateMismatch))
} catch (error) {
  check('dictionary key balance parseable', false, String(error.message || error))
}

// ---- 2. no CJK string literals outside src/locale/** -----------------------
/**
 * Strips comments (line `//`, block) and then reports CJK code points. String
 * literals are NOT stripped: a Han character inside a literal outside the
 * dictionary is exactly the hardcode this gate forbids.
 */
function codeWithoutComments(source) {
  let out = ''
  let i = 0
  let state = 'code'
  while (i < source.length) {
    const c = source[i]
    const next = source[i + 1]
    if (state === 'code') {
      if (c === '/' && next === '/') { state = 'line'; i += 2; continue }
      if (c === '/' && next === '*') { state = 'block'; i += 2; continue }
      out += c
      i += 1
      continue
    }
    if (state === 'line') {
      if (c === '\n') { state = 'code'; out += c }
      i += 1
      continue
    }
    if (state === 'block') {
      if (c === '*' && next === '/') { state = 'code'; i += 2; continue }
      if (c === '\n') out += c
      i += 1
      continue
    }
  }
  return out
}

const cjkHits = []
for (const file of walk(resolve(ROOT, 'src'), ['.ts', '.tsx'], ['locale', 'node_modules'])) {
  const code = codeWithoutComments(readFileSync(file, 'utf-8'))
  let line = 1
  let from = 0
  for (let idx = code.indexOf('\n'); idx !== -1; idx = code.indexOf('\n', from)) {
    if (HAN.test(code.slice(from, idx))) cjkHits.push(`${rel(file)}:${line}`)
    from = idx + 1
    line += 1
  }
  const last = code.slice(from)
  if (from === 0) {
    if (HAN.test(code)) cjkHits.push(`${rel(file)}:1`)
  } else if (HAN.test(last)) {
    cjkHits.push(`${rel(file)}:${line}`)
  }
}
check('no CJK string literal outside src/locale/**', cjkHits.length === 0, cjkHits.slice(0, 8).join(', '))

// ---- 3. secrets / real host identities -------------------------------------
// These must never appear anywhere a user or contributor can read.
const SECRET_PATTERNS = [
  ['real lab host identity (uuz@)', /uuz@/i],
  ['private key material', /BEGIN (RSA|OPENSSH|DSA|EC) PRIVATE/],
  ['ssh-rsa key blob', /ssh-rsa AAAA/],
]
// Hardcoding a loopback endpoint in the shipped runtime is a smell; docs and
// scripts may legitimately mention the lab address.
const HARDCODED_LOOPBACK = /127\.0\.0\.1/
const LOOPBACK_ALLOWED = [
  /forwardOut\('127\.0\.0\.1'/, // ProxyJump source address constant (ssh2 API)
]
const DOC_SURFACE = [
  'README.md', 'README.zh.md', 'CHANGELOG.md', 'AGENTS.md', 'CONTRIBUTING.md',
  'SECURITY.md', 'docs', 'src', 'lib', 'scripts', '.github', 'e2e',
]
const secretHits = []
// The scanner itself necessarily contains the patterns it looks for.
const SCANNER_SELF = 'scripts/check.mjs'
for (const area of DOC_SURFACE) {
  const full = resolve(ROOT, area)
  if (!existsSync(full)) continue
  const files = full.endsWith('.md') ? [full]
    : walk(full, ['.md', '.ts', '.tsx', '.js', '.mjs', '.css', '.yml', '.yaml'], ['node_modules', 'locale', 'artifacts'])
  for (const file of files) {
    if (rel(file) === SCANNER_SELF) continue
    readFileSync(file, 'utf-8').split(/\r?\n/).forEach((line, i) => {
      for (const [label, re] of SECRET_PATTERNS) {
        if (re.test(line)) secretHits.push(`${label} in ${rel(file)}:${i + 1}`)
      }
      if (area === 'src' || area === 'lib') {
        if (HARDCODED_LOOPBACK.test(line) && !LOOPBACK_ALLOWED.some(re => re.test(line))) {
          secretHits.push(`hardcoded loopback in ${rel(file)}:${i + 1}`)
        }
      }
    })
  }
}
check('no secrets / real hosts on the public surface', secretHits.length === 0, secretHits.slice(0, 8).join(', '))

// ---- 4. version consistency -------------------------------------------------
try {
  const lock = JSON.parse(read('package-lock.json'))
  check('package.json version equals package-lock.json version',
    pkg.version === lock.version, `pkg=${pkg.version} lock=${lock.version}`)
} catch (error) {
  check('package version parse', false, String(error.message || error))
}

// ---- 5. no focused tests ----------------------------------------------------
let focused = 0
if (existsSync(resolve(ROOT, 'test'))) {
  for (const file of walk(resolve(ROOT, 'test'), ['.ts'], ['node_modules'])) {
    const m = readFileSync(file, 'utf-8').match(/\.(only|skip)\s*\(/g)
    if (m) { focused += m.length; console.log(`[check.mjs] focused test marker in ${rel(file)}`) }
  }
}
check('no focused (.only/.skip) tests', focused === 0, `${focused} marker(s)`)

// ---- 6. host-shared packages: peerDependencies, one declared range ---------
/**
 * Three rules, bound together:
 *
 *  - every host-shared package is a PEER (never a dependency) — a second copy
 *    would shadow the host singleton (service identity is module-level);
 *  - all peers declare ONE identical range, and all devDependencies declare ONE
 *    identical range that is one of that range's `||` alternatives. A union peer
 *    range is how a dual-family claim is expressed (UPSTREAM-1:
 *    `^0.1.2-rc.1 || ^0.1.5-rc.1`) while dev keeps installing one concrete family
 *    for CI;
 *  - a multi-alternative peer range must be probed: every alternative has to be
 *    named in `.github/workflows/upstream.yml`, so a support claim can never
 *    outrun its verification (2026-09-10: the host package's `latest` was already
 *    0.1.5-rc.1 while we still claimed only the 0.1.2 line).
 */
const peer = pkg.peerDependencies ?? {}
const deps = pkg.dependencies ?? {}
const dev = pkg.devDependencies ?? {}
const isHostFamily = name => name.startsWith('@deepseek-ai/dsh-')
const hostInDeps = Object.keys(deps).filter(isHostFamily)
check('host-shared packages are never dependencies', hostInDeps.length === 0, hostInDeps.join(', '))

/** One range string per group; a leading range operator is not part of identity. */
const coreOf = range => String(range).replace(/^[\^~>=<\s]+/, '')
function rangesOf(source) {
  const seen = new Map()
  for (const [name, range] of Object.entries(source)) {
    if (!isHostFamily(name)) continue
    const core = coreOf(range)
    if (!seen.has(core)) seen.set(core, [])
    seen.get(core).push(name)
  }
  return seen
}
const peerRanges = rangesOf(peer)
const devRanges = rangesOf(dev)
const describe = map => [...map.entries()].map(([core, names]) => `${core}: ${names.length} pkg`).join(' | ')

check('@deepseek-ai/dsh-* peers declare one range', peerRanges.size === 1, describe(peerRanges))
check('@deepseek-ai/dsh-* devDependencies declare one range', devRanges.size === 1, describe(devRanges))

const peerCore = [...peerRanges.keys()][0] ?? ''
const devCore = [...devRanges.keys()][0] ?? ''
// A union range spells each alternative with its own operator
// (`^0.1.7-rc.2 || ^0.2.0-rc.1 || ^0.2.1-rc.1 || ^0.2.2-rc.1 || ^0.3.0-rc.1`). The FAMILY identity of an
// alternative is the bare version, so strip the operator per alternative
// (UPSTREAM-10) — the workflow probe check greps for the bare family string.
// Host boot (dsh-app-boot) satisfies peers with includePrerelease; npm/pnpm
// does not, so each rc tuple still needs its own alternative.
const peerFamilies = peerCore.split('||')
  .map(part => part.trim().replace(/^[\^~>=<\s]+/, ''))
  .filter(Boolean)
check('devDependencies range is one of the peer range alternatives',
  devCore === '' || peerFamilies.includes(devCore),
  `dev=${devCore || '(none)'} peer=${peerCore || '(none)'}`)

const nonRcPeers = Object.entries(peer)
  .filter(([name, range]) => isHostFamily(name) && !String(range).includes('-rc.'))
  .map(([name, range]) => `${name}@${range}`)
check('peer ranges use the rc channel', nonRcPeers.length === 0, nonRcPeers.join(', '))

if (peerFamilies.length > 1) {
  try {
    const workflow = read('.github/workflows/upstream.yml')
    const missing = peerFamilies.filter(family => !workflow.includes(family))
    check('every declared peer family is probed in upstream.yml', missing.length === 0,
      missing.length === 0
        ? `${peerFamilies.length} families: ${peerFamilies.join(' | ')}`
        : `declared as supported but never probed: ${missing.join(', ')}`)
  } catch (error) {
    check('upstream.yml readable for the family probe check', false, String(error.message || error))
  }
}

// ---- 7. CHANGELOG covers the current version -------------------------------
try {
  const changelog = read('CHANGELOG.md')
  const escaped = pkg.version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  check('CHANGELOG.md documents the current version',
    new RegExp(`^##\\s*\\[?${escaped}\\]?`, 'm').test(changelog), `version=${pkg.version}`)
} catch (error) {
  check('CHANGELOG.md readable', false, String(error.message || error))
}

// ---- 8. the state snapshot is not stale ------------------------------------
try {
  const status = read('docs/status.md')
  check('docs/status.md reports the current version',
    status.includes(pkg.version), `version=${pkg.version} — run \`npm run status\``)
} catch (error) {
  check('docs/status.md exists', false, `${String(error.message || error)} — run \`npm run status\``)
}

// ---- 9. README language parity --------------------------------------------
try {
  const headings = path => (read(path).match(/^##\s+/gm) ?? []).length
  const en = headings('README.md')
  const zh = headings('README.zh.md')
  check('README.md and README.zh.md keep the same structure', en === zh && en > 0,
    `en=${en} zh=${zh} level-2 headings`)
} catch (error) {
  check('READMEs readable', false, String(error.message || error))
}

// ---- 10. Conventional Commits on HEAD --------------------------------------
try {
  // --no-merges: a PR checkout has a synthetic merge commit as HEAD.
  const git = runCapture('git', ['log', '-1', '--no-merges', '--format=%s'], { cwd: ROOT })
  if (git.status !== 0) throw new Error(git.stderr.trim() || `git exit ${git.status}`)
  const subject = git.stdout.trim()
  const ok = /^(feat|fix|docs|test|chore|refactor|perf|build|ci|revert)(\([a-z0-9._-]+\))?!?:\s.{1,}$/.test(subject)
  check('HEAD commit follows Conventional Commits', ok,
    ok
      ? subject.slice(0, 90)
      : `${subject.slice(0, 90)} — a squash merge uses the PR TITLE as the subject; rename the PR or amend the commit`)
} catch (error) {
  check('git log readable', false, String(error.message || error))
}

// ---- 11. no stray artifacts in the repository root -------------------------
// Directory listing (not existsSync): on Windows `resolve(root,'nul')` resolves
// to the NUL device and existsSync reports a phantom file.
const FORBIDDEN_ROOT = ['nul', 'smoke-install.txt', 'dsh-ssh-connections.json.bak']
const rootEntries = new Set(readdirSync(ROOT))
const stray = FORBIDDEN_ROOT.filter(name => rootEntries.has(name))
check('repository root has no stray artifacts', stray.length === 0, stray.join(', '))

// ---- 11b. workflow files: top-level keys are unique -------------------------
// 2026-09-28 lesson (UPSTREAM-10): the tag-watch insertion opened a SECOND
// top-level `jobs:` mapping; GitHub rejects the whole workflow file, so neither
// the daily tag watch nor the weekly drift ran — and ci.yml never validates
// upstream.yml, so master carried the broken file for hours. A column-0 key
// scan catches the duplicate-key class without a YAML dependency: block
// scalars nest indented and comments carry a leading `#`, so column-0
// `key:` lines are structural.
for (const file of walk('.github/workflows', ['.yml'], [])) {
  const keys = []
  for (const line of read(file).split('\n')) {
    if (line.startsWith('#') || line.trim() === '') continue
    const match = /^([A-Za-z_][\w-]*):/.exec(line)
    if (match !== null) keys.push(match[1])
  }
  const duplicated = keys.filter((key, index) => keys.indexOf(key) !== index)
  check(`workflow top-level keys unique (${file.replaceAll('\\', '/')})`, duplicated.length === 0,
    [...new Set(duplicated)].join(', '))
}

// ---- 12. backlog layout (section ↔ status, note cap, §2 priority order,
// ----      table continuity + consecutive blank lines — INFRA-22) ----
// A literal `|` inside the note cell (it must be written `\|`) silently splits
// the row into extra columns; a blank line inside a table splits the TABLE and
// every later row renders as loose text. Rules live in scripts/lib/backlog.mjs
// so `npm run status` and this gate cannot drift.
try {
  const result = auditBacklog(read('docs/backlog.md'))
  check(
    'docs/backlog.md layout',
    result.ok && result.rows > 0,
    result.ok ? `${result.rows} row(s)` : result.errors.slice(0, 4).join('; '),
  )
} catch (error) {
  check('docs/backlog.md readable', false, String(error.message || error))
}

try {
  const queueErrors = auditDecisionQueue(read('docs/decisions/queue.md'))
  check('decision queue deadlines', queueErrors.length === 0, queueErrors.join('; '))
} catch (error) {
  check('decision queue readable', false, String(error.message || error))
}

// ---- 13. local build artifacts are not older than their sources -------------
/**
 * `lib/` is gitignored, and the development install of this plugin is a `link:`
 * into this working tree, so a stale `lib/` keeps an OLD plugin running in the
 * GUI even after the source was fixed: on 2026-09-09 the 3080 instance was
 * running a build made six hours before the REQ-I6 merge. Deliberately a WARN
 * and never a failure — mtimes are a heuristic (a rebuild skips byte-identical
 * outputs, so an old mtime does not always mean stale code), and CI checks out
 * without `lib/` at all. See backlog INFRA-11.
 */
const libDir = resolve(ROOT, 'lib')
if (existsSync(libDir)) {
  const newest = (dir, exts) => {
    let value = 0
    for (const file of walk(resolve(ROOT, dir), exts, ['node_modules'])) {
      value = Math.max(value, statSync(file).mtimeMs)
    }
    return value
  }
  const built = newest('lib', ['.js'])
  const source = newest('src', ['.ts', '.tsx'])
  if (built > 0 && source > built) {
    console.log('[check.mjs] WARN  lib/ is older than src/ — run `npm run build`:'
      + ` the linked dev install loads lib/, not src/ (src ${new Date(source).toISOString()},`
      + ` build ${new Date(built).toISOString()})`)
  }
}

// ---- 14. the core artifact/vendor manifests have exactly one source ---------
/**
 * `core/artifact.json` (first-party tarball) and `core/vendor.json` (official
 * third-party pins) are the single sources; `src/core-artifact.ts` and
 * `src/core-vendor-pins.ts` are generated from them. A stale projection builds
 * `dsh-core-<old>-linux-x64.tar.gz` while `coreArtifactName()` looks for another
 * name, or fetches a tool the deploy path then cannot find. Cheap (no Go, no
 * pack), so it runs here.
 */
try {
  const sync = runCapture(process.execPath,
    [resolve(ROOT, 'scripts', 'sync-core-manifest.mjs'), '--check'], { cwd: ROOT })
  check('generated core manifests match core/artifact.json + core/vendor.json',
    sync.status === 0,
    sync.status === 0 ? '' : (sync.stderr.trim() || sync.stdout.trim()).slice(0, 200))
  // REQ-I17 provenance gate: the fence only runs binaries registered in
  // compatHashes, so a BUILT dist binary that is not registered is a core
  // bump that forgot its own hash — it must never ship. Skipped when no
  // local tarball exists (CI static runs before the build); pack-smoke
  // re-enforces it at pack time where the tarball is guaranteed.
  for (const built of eachDistCoreSha()) {
    check(`built core binary (${built.arch}) is registered in compatHashes`,
      readArtifactMeta().compatHashes.includes(built.sha), built.sha)
  }
} catch (error) {
  check('core manifest sources readable', false, String(error.message || error))
}

// ---- 15. optional better-sidebar peer: no value import (REQ-A6) ------------
const sidebarRange = peer['dsh-better-sidebar']
const sidebarMeta = pkg.peerDependenciesMeta?.['dsh-better-sidebar']
const sidebarInDeps = deps['dsh-better-sidebar'] !== undefined
  || pkg.optionalDependencies?.['dsh-better-sidebar'] !== undefined
check('dsh-better-sidebar is an optional peer',
  sidebarRange !== undefined && sidebarMeta?.optional === true && !sidebarInDeps,
  `peer=${sidebarRange ?? '(missing)'} optional=${sidebarMeta?.optional === true} deps=${sidebarInDeps}`)

const valueImports = []
const valueImportPattern = /(?:^|[^\w])(?:import|export)\s+(?!type\b)[^;]*?\sfrom\s+['"]dsh-better-sidebar(?:\/[^'"]*)?['"]|require\(\s*['"]dsh-better-sidebar(?:\/[^'"]*)?['"]\s*\)|import\(\s*['"]dsh-better-sidebar(?:\/[^'"]*)?['"]\s*\)/g
for (const file of walk(resolve(ROOT, 'src'), ['.ts', '.tsx'], ['node_modules'])) {
  const code = codeWithoutComments(readFileSync(file, 'utf-8'))
  if (valueImportPattern.test(code)) valueImports.push(rel(file))
  valueImportPattern.lastIndex = 0
}
check('no value-import of dsh-better-sidebar', valueImports.length === 0, valueImports.join(', '))

try {
  const clientEntry = read('src/client/index.ts')
  const injectList = /export const inject = \[([\s\S]*?)\]/u.exec(clientEntry)
  const names = injectList === null ? '' : injectList[1]
  const hard = /['"]betterSidebar['"]/.test(names)
  check('client inject does not hard-require betterSidebar',
    injectList !== null && !hard,
    injectList === null ? 'inject list missing' : hard ? 'betterSidebar is in inject' : '')
} catch (error) {
  check('client inject readable', false, String(error.message || error))
}

// ---- result ----------------------------------------------------------------
console.log(failures.length === 0
  ? '[check.mjs] ALL PASS'
  : `[check.mjs] ${failures.length} FAILURE(S): ${failures.join(' | ')}`)
process.exit(failures.length === 0 ? 0 : 1)
