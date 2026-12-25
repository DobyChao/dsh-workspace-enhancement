/**
 * Prompt section / runtime-context placement for this plugin (REQ-I20).
 *
 * Official contributors resolve named slots through
 * `systemPrompt.getSectionOrder` / `getContextOrder`. This plugin is an
 * external contributor, so it sits next to those slots:
 *
 * - `sw-remote` → `TOOL_BASH - 10` (990): immediately before the tool band,
 *   after identity / plan policy.
 * - win32 `tool:bash` → `TOOL_BASH` (1000). POSIX hosts do not register this
 *   name; the official bash plugin owns it there.
 * - `tool:sw-exec` → `TOOL_PWSH + 10` (1020): after official pwsh, before
 *   `TOOL_READ`.
 * - `dsw-session-workspace` → `WORKING_DIRECTORY + 1` (101): the same offset
 *   official `dsh-tool-exec-host` uses for `tool-exec-host:current`.
 *
 * Mocked hosts and older `systemPrompt` faces may omit the getters, and
 * 0.1.7 `CONTEXT_ORDERS` has no `WORKING_DIRECTORY`. A missing getter or a
 * non-finite return uses the 0.3.0 numeric fallback so registration never
 * throws a non-finite order.
 * @module dsh-workspace-enhancement/prompt-orders
 */

/** Duck-typed `ctx.systemPrompt` order lookups. Names stay strings so 0.1.7 types compile. */
export interface PromptOrderFace {
  getSectionOrder?: (name: string) => number
  getContextOrder?: (name: string) => number
}

/** Fallbacks matching `@deepseek-ai/dsh-system-prompt@0.3.0` named orders. */
export const PROMPT_ORDER_FALLBACK = {
  /** `TOOL_BASH` (1000) minus 10. */
  swRemote: 990,
  /** Official `TOOL_BASH`. */
  toolBash: 1000,
  /** Official `TOOL_PWSH` (1010) plus 10. */
  toolSwExec: 1020,
  /** Official `WORKING_DIRECTORY` (100) plus 1. */
  sessionWorkspace: 101,
} as const

function finiteOrder(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function asOrderFace(prompt: unknown): PromptOrderFace | undefined {
  if (prompt === null || typeof prompt !== 'object') return undefined
  return prompt as PromptOrderFace
}

function sectionOrderOf(prompt: unknown, name: string): number | undefined {
  const face = asOrderFace(prompt)
  if (face === undefined || typeof face.getSectionOrder !== 'function') return undefined
  try {
    return finiteOrder(face.getSectionOrder(name))
  } catch {
    return undefined
  }
}

function contextOrderOf(prompt: unknown, name: string): number | undefined {
  const face = asOrderFace(prompt)
  if (face === undefined || typeof face.getContextOrder !== 'function') return undefined
  try {
    return finiteOrder(face.getContextOrder(name))
  } catch {
    return undefined
  }
}

/** `sw-remote` sits just before the official tool-section band. */
export function swRemoteSectionOrder(prompt: unknown): number {
  const bash = sectionOrderOf(prompt, 'TOOL_BASH')
  return bash === undefined ? PROMPT_ORDER_FALLBACK.swRemote : bash - 10
}

/** win32 `tool:bash` shares the official bash slot; POSIX never registers it. */
export function win32BashSectionOrder(prompt: unknown): number {
  return sectionOrderOf(prompt, 'TOOL_BASH') ?? PROMPT_ORDER_FALLBACK.toolBash
}

/** `tool:sw-exec` sits just after official `TOOL_PWSH`. */
export function swExecSectionOrder(prompt: unknown): number {
  const pwsh = sectionOrderOf(prompt, 'TOOL_PWSH')
  return pwsh === undefined ? PROMPT_ORDER_FALLBACK.toolSwExec : pwsh + 10
}

/**
 * Runtime context sits immediately after the official working-directory line,
 * matching `dsh-tool-exec-host`'s `WORKING_DIRECTORY + 1` placement.
 */
export function sessionWorkspaceContextOrder(prompt: unknown): number {
  const cwd = contextOrderOf(prompt, 'WORKING_DIRECTORY')
  return cwd === undefined ? PROMPT_ORDER_FALLBACK.sessionWorkspace : cwd + 1
}
