/**
 * `tool_modes_get` / `tool_modes_set`: the one MCP surface for the per-target
 * execution modes an app tool call runs under (`tool-mode/index.ts`).
 *
 * The settings live in the daemon configuration's `tools.modes` record, keyed
 * by target id (`app:<appId>/<toolId>` for one app tool, `action:<action>` for
 * every tool declared as performing that action, `policy:<name>` for every
 * tool whose approval class references that policy). Reads and writes go
 * straight to `~/.agentproto/config.json` and are picked up on the next call,
 * without reloading or restarting anything.
 *
 * Every write is operator-only: a session caller is refused (`operator_only`).
 * This is the one hard line of the `bypass` mode: only the daemon's owner may
 * pin it.
 *
 * Registered by `config-tools.ts`'s `registerConfigTools`, next to
 * `config_get`/`config_set`, on the root `/mcp` server only: a scoped child
 * orchestrator can never reconfigure the daemon it runs on.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"

import { loadConfig, loadConfigStrict, ConfigUnreadableError, ConfigLockError, ConfigChangedError, updateConfig, saveConfig, getConfigKey, setConfigKey, CONFIG_FILE_PATH, type AgentprotoConfig } from "../config/config.js"
import type { RuntimeEvents } from "../events.js"
import { isSessionPrincipal, type ConfigWriteCaller } from "../config/principal.js"
import {
  TOOL_MODES_CONFIG_KEY,
  TOOL_APPROVERS,
  TOOL_EXECUTION_MODES,
  isToolApprover,
  isToolExecutionMode,
  isToolModeTarget,
  toolModesFromConfig,
  type ToolApprover,
  type ToolExecutionMode,
  type ToolModeSetting,
} from "./index.js"

export interface ToolModeToolsDeps {
  /** Defaults to the real `loadConfig`: tests inject a stub bound to a
   *  temp-dir path so nothing here ever touches the real `~/.agentproto`. */
  loadCfg?: () => Promise<AgentprotoConfig>
  /** Defaults to the real `saveConfig`. */
  saveCfg?: (next: AgentprotoConfig) => Promise<void>
  /** Defaults to `CONFIG_FILE_PATH()`: the path returned as `path`. */
  configPath?: () => string
  /** The daemon-wide event bus a write announces itself on. */
  events?: RuntimeEvents
}

export interface ToolModesGetInput {
  target?: string
}

export interface ToolModesGetOutput {
  path: string
  /** target id → settings line. Absent entries fall back to each tool's own default. */
  modes: Record<string, ToolModeSetting>
}

export type ToolModesSetErrorCode = "invalid_input" | "operator_only" | "invalid_target" | "invalid_mode" | "invalid_config" | "write_failed"

export type ToolModesSetResult =
  | { ok: true; target: string; mode?: ToolExecutionMode; unset?: boolean }
  | { ok: false; error: ToolModesSetErrorCode; message: string }

export async function toolModesGet(input: ToolModesGetInput, deps: ToolModeToolsDeps = {}): Promise<ToolModesGetOutput> {
  const loadCfg = deps.loadCfg ?? loadConfig
  const path = deps.configPath ? deps.configPath() : CONFIG_FILE_PATH()
  const cfg = await loadCfg()
  // The same validated, alias-normalized read the resolution applies, so a
  // stored `human` mode reads back as `approve` with approver `human`.
  const modes = toolModesFromConfig(cfg) ?? {}
  if (input.target === undefined) return { path, modes }
  const value = modes[input.target]
  return { path, modes: value === undefined ? {} : { [input.target]: value } }
}

export async function toolModesSet(
  input: { target: string; mode?: ToolExecutionMode | "human"; approver?: ToolApprover; unset?: boolean },
  deps: ToolModeToolsDeps = {},
  caller?: ConfigWriteCaller,
): Promise<ToolModesSetResult> {
  const hasMode = input.mode !== undefined
  const wantsUnset = input.unset === true
  if (hasMode === wantsUnset) {
    return { ok: false, error: "invalid_input", message: "tool_modes_set: give exactly one of `mode` or `unset: true`." }
  }
  // Every target here decides who may run an app tool without a prompt;
  // a session never writes one, the operator does.
  if (isSessionPrincipal(caller)) {
    return {
      ok: false,
      error: "operator_only",
      message: `tool_modes_set: "${input.target}" decides who may run a tool without a prompt; only the operator may change it.`,
    }
  }
  if (!isToolModeTarget(input.target)) {
    return {
      ok: false,
      error: "invalid_target",
      message:
        `tool_modes_set: "${input.target}" is not a target id. Expected "app:<appId>/<toolId>" for one app tool, ` +
        `"action:<action>" for every tool declared as performing that action, "policy:<name>" for every tool ` +
        `whose approval class references that policy, or "<alias>/<tool>" for one imported MCP tool.`,
    }
  }
  // `human` normalizes to its `approve` alias on write; it is never stored.
  const mode = input.mode === "human" ? "approve" : input.mode
  if (!wantsUnset && !isToolExecutionMode(mode)) {
    return {
      ok: false,
      error: "invalid_mode",
      message: `tool_modes_set: expected one of ${TOOL_EXECUTION_MODES.map(m => `"${m}"`).join(", ")}.`,
    }
  }
  if (!wantsUnset && input.approver !== undefined) {
    if (mode !== "approve") {
      return {
        ok: false,
        error: "invalid_input",
        message: "tool_modes_set: `approver` only rides on `approve`.",
      }
    }
    if (!isToolApprover(input.approver)) {
      return {
        ok: false,
        error: "invalid_input",
        message: `tool_modes_set: expected one of ${TOOL_APPROVERS.map(a => `"${a}"`).join(", ")}.`,
      }
    }
  }
  const withChange = (cfg: AgentprotoConfig): AgentprotoConfig => {
    const modes = { ...((getConfigKey(cfg, TOOL_MODES_CONFIG_KEY) as Record<string, ToolModeSetting> | undefined) ?? {}) }
    if (wantsUnset) delete modes[input.target]
    else modes[input.target] = { mode: mode!, ...(input.approver !== undefined ? { approver: input.approver } : {}) }
    return setConfigKey(cfg, TOOL_MODES_CONFIG_KEY, modes)
  }
  if (deps.loadCfg === undefined && deps.saveCfg === undefined) {
    // The real write: under the configuration lock, over the bytes it read (see `config/config-lock.ts`).
    try {
      await updateConfig(cfg => ({ config: withChange(cfg), value: undefined }), deps.configPath ? { path: deps.configPath() } : {})
    } catch (err) {
      if (err instanceof ConfigUnreadableError) return { ok: false, error: "invalid_config", message: `tool_modes_set: ${err.message}` }
      if (err instanceof ConfigLockError || err instanceof ConfigChangedError) return { ok: false, error: "write_failed", message: `tool_modes_set: ${err.message}` }
      throw err
    }
    deps.events?.emit({ type: "config:changed", at: new Date().toISOString(), keys: [TOOL_MODES_CONFIG_KEY], applied: "hot" })
    return wantsUnset ? { ok: true, target: input.target, unset: true } : { ok: true, target: input.target, mode: mode! }
  }
  const loadCfg = deps.loadCfg ?? (() => loadConfigStrict(undefined, { forWrite: true }))
  const saveCfg = deps.saveCfg ?? saveConfig

  let cfg: AgentprotoConfig
  try {
    cfg = await loadCfg()
  } catch (err) {
    // A config.json that exists but cannot be read is refused, as `config_set` does: a structured result, nothing written.
    if (err instanceof ConfigUnreadableError) return { ok: false, error: "invalid_config", message: `tool_modes_set: ${err.message}` }
    throw err
  }
  await saveCfg(withChange(cfg))

  deps.events?.emit({
    type: "config:changed",
    at: new Date().toISOString(),
    keys: [TOOL_MODES_CONFIG_KEY],
    applied: "hot",
  })

  return wantsUnset
    ? { ok: true, target: input.target, unset: true }
    : { ok: true, target: input.target, mode: mode! }
}

function text(value: object): { content: Array<{ type: "text"; text: string }> } {
  return { content: [{ type: "text", text: JSON.stringify(value) }] }
}

function errorText(message: string): {
  content: Array<{ type: "text"; text: string }>
  isError: true
} {
  return { content: [{ type: "text", text: message }], isError: true }
}

export function registerToolModeTools(server: McpServer, deps: ToolModeToolsDeps = {}, caller?: ConfigWriteCaller): void {
  server.tool(
    "tool_modes_get",
    "Read the per-target execution modes pinned over app tool calls " +
      "(`tools.modes` in `~/.agentproto/config.json`). Each key is a target id: " +
      "`app:<appId>/<toolId>` for one app tool, `action:<action>` for every tool " +
      "declared as performing that action, or `policy:<name>` for every tool whose " +
      "approval class references that policy. Each value is that target's settings line: " +
      "its `mode`: `auto` (runs without a prompt; the action gate still decides), `approve` " +
      "(the approval engine decides; a stored `human` mode reads as this mode's deprecated " +
      "alias with approver `human`), or `bypass` (runs without a prompt and ignores " +
      "the action gate's ask verdict; a deny verdict is still applied). A target with " +
      "no entry falls back to the tool's own declared approval class. Give `target` to " +
      "read one entry; omit it for every entry. Changes apply on the next tool call.",
    {
      target: z
        .string()
        .optional()
        .describe("One target id to read (e.g. \"app:example-books/post-entry\" or \"policy:example-books-publish\"). Omit for every entry."),
    },
    async ({ target }) => text(await toolModesGet({ target }, deps)),
  )

  server.tool(
    "tool_modes_set",
    "Pin ONE target's execution mode over app tool calls: give `target` " +
      "(`app:<appId>/<toolId>`, `action:<action>` or `policy:<name>`) and exactly one of `mode` " +
      "(`auto` | `approve` | `bypass`) or `unset: true`. Written to the daemon " +
      "configuration's `tools.modes` record and picked up on the next tool call, " +
      "without a restart. `auto` runs the call without a prompt while the action " +
      "gate still decides; `approve` always asks through the approval engine " +
      "(`approver`: `human` by default, `agent` or `any`, read by a later step); " +
      "`bypass` runs the call without a prompt and ignores the action gate's ask " +
      "verdict (a deny verdict is still applied). On a `policy:<name>` target the " +
      "pinned mode wins over the approval policy's own answer: `approve` asks even " +
      "when the policy allows, `bypass` runs even when the policy would ask. A stored `human` mode reads as " +
      "the deprecated alias of `approve`. Operator-only: a session caller is refused.",
    {
      target: z.string().describe("Target id, e.g. \"app:example-books/post-entry\", \"action:example-books:create\" or \"policy:example-books-publish\"."),
      mode: z
        .enum([...TOOL_EXECUTION_MODES, "human"] as const)
        .optional()
        .describe("The mode to pin. Mutually exclusive with `unset`. The deprecated `human` spelling is accepted and stored as `approve`."),
      approver: z
        .enum(TOOL_APPROVERS)
        .optional()
        .describe("Who may answer an `approve` call: `human` (default), `agent` or `any`. Only with `approve`."),
      unset: z.boolean().optional().describe("Remove the target's pin. Mutually exclusive with `mode`."),
    },
    async ({ target, mode, approver, unset }) => {
      const result = await toolModesSet({ target, mode, approver, unset }, deps, caller)
      if (!result.ok) {
        return errorText(`tool_modes_set failed [${result.error}]: ${result.message}`)
      }
      return text(result)
    },
  )
}
