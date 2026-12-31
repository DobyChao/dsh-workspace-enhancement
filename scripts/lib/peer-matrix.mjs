/**
 * Static check helper: verifies that every declared peer family alternative in
 * `package.json` is covered by an explicit pinned `family: <ver>` lane in
 * `.github/workflows/upstream.yml`.
 *
 * Moving channels (`next` / `alpha`) are forward drift probes and never exempt
 * any declared support family from having its own pinned regression lane.
 */
import { satisfiesPeerRange } from '../upstream-signals.mjs'

/**
 * Extract pinned `family: <ver>` values from active (non-comment) lines inside
 * the `drift` job's `matrix.include` entries.
 * @param {string} workflowSource
 * @returns {string[]}
 */
export function extractPinnedFamilies(workflowSource) {
  const pinned = []
  let inDrift = false
  for (const line of workflowSource.split(/\r?\n/)) {
    if (/^\s*#/.test(line)) continue
    if (/^  [A-Za-z_][\w-]*:\s*$/.test(line)) {
      inDrift = /^  drift:\s*$/.test(line)
      continue
    }
    if (!inDrift) continue
    const match = /^\s+family:\s*['"]?([0-9]+\.[0-9]+\.[0-9]+(?:-[^\s'"]+)?)['"]?(?:\s+#.*)?\s*$/.exec(line)
    if (match !== null) pinned.push(match[1])
  }
  return pinned
}

/**
 * Check whether every `||` alternative in `peerRange` has at least one pinned
 * `family:` lane in `workflowSource` that satisfies that alternative under npm
 * default semver rules.
 * @param {string} peerRange
 * @param {string} workflowSource
 * @returns {{ ok: boolean, alternatives: string[], pinned: string[], missing: string[] }}
 */
export function auditDeclaredPeerCoverage(peerRange, workflowSource) {
  const alternatives = String(peerRange)
    .split('||')
    .map(part => part.trim())
    .filter(Boolean)
  const pinned = extractPinnedFamilies(workflowSource)
  const missing = alternatives.filter(alt => !pinned.some(ver => satisfiesPeerRange(ver, alt)))
  return {
    ok: alternatives.length > 0 && missing.length === 0,
    alternatives,
    pinned,
    missing,
  }
}
