/**
 * `agentproto tool-modes <list|set|unset> [args]`
 *
 * The per-target execution mode an app tool call runs under (`tools.modes` in
 * `~/.agentproto/config.json`, see `@agentproto/runtime`'s `tool-mode/index.ts`).
 * The daemon reads the record on every app tool call, so a change applies on
 * the next call without reloading or restarting anything.
 *
 *   list                [--json]      every pinned target and its mode
 *   set <target> <mode>               pin one target (`app:<appId>/<toolId>`,
 *                                     `action:<action>` or `policy:<name>`)
 *                                     to `auto` | `approve` | `bypass`; the
 *                                     deprecated `human` spelling is accepted
 *                                     and stored as `approve`. `--approver`
 *                                     (`human` | `agent` | `any`) only rides
 *                                     on `approve`
 *   unset <target>                    remove a target's pin
 *
 * The operator runs this command, and only the operator: a session caller can
 * never pin a mode on itself (the MCP twin, `tool_modes_set`, refuses one).
 */

import { parseArgs } from "node:util"
import {
  loadConfig,
  ConfigUnreadableError,
  updateConfig,
  setConfigKey,
  CONFIG_FILE_PATH,
} from "@agentproto/runtime/config"
import {
  TOOL_APPROVERS,
  TOOL_EXECUTION_MODES,
  TOOL_MODES_CONFIG_KEY,
  isToolApprover,
  isToolExecutionMode,
  isToolModeTarget,
  toolModesFromConfig,
  type ToolApprover,
  type ToolExecutionMode,
  type ToolModeSetting,
} from "@agentproto/runtime"

const USAGE = `agentproto tool-modes: pin how an app tool call runs

Usage:
  agentproto tool-modes list [--json]
  agentproto tool-modes set <target> <auto|approve|bypass> [--approver human|agent|any]
  agentproto tool-modes unset <target>

Targets and modes:
  target  "app:<appId>/<toolId>"  one app-bundled tool
          "action:<action>"       every tool declared as performing that action
          "policy:<name>"         every tool whose approval class references
                                  that policy; a pin there wins over the
                                  policy's own answer
  mode    "auto"                  runs without a prompt; the action gate still decides
          "approve"               the approval engine decides; --approver may name
                                  who answers (default human)
          "bypass"                runs without a prompt, ignoring the action gate's
                                  ask verdict (a deny verdict is still applied)
          "human"                 deprecated alias of "approve", read as "approve"
                                  with approver "human"

Examples:
  agentproto tool-modes set app:example-books/post-entry approve
  agentproto tool-modes set app:example-books/post-entry approve --approver agent
  agentproto tool-modes set action:example-books:create bypass
  agentproto tool-modes list --json
`

export async function runToolModes(args: readonly string[]): Promise<number> {
  try {
    return await runToolModesInner(args)
  } catch (err) {
    if (err instanceof ConfigUnreadableError) {
      process.stderr.write(`agentproto tool-modes: ${err.message}\n`)
      return 1
    }
    throw err
  }
}

async function runToolModesInner(args: readonly string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h") || args.length === 0) {
    process.stdout.write(USAGE)
    return args.length === 0 ? 2 : 0
  }
  const sub = args[0]
  const rest = args.slice(1)
  switch (sub) {
    case "list":
      return runList(rest)
    case "set":
      return runSet(rest)
    case "unset":
      return runUnset(rest)
    default:
      process.stderr.write(`agentproto tool-modes: unknown sub-verb "${sub}".\n\n${USAGE}`)
      return 2
  }
}

function readModes(cfg: Awaited<ReturnType<typeof loadConfig>>): Record<string, ToolModeSetting> {
  return toolModesFromConfig(cfg) ?? {}
}

async function runList(args: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    options: { json: { type: "boolean", default: false } },
    allowPositionals: true,
  })
  const cfg = await loadConfig()
  const modes = readModes(cfg)
  const lines = Object.entries(modes).sort(([a], [b]) => a.localeCompare(b))
  if (values.json) {
    process.stdout.write(`${JSON.stringify(Object.fromEntries(lines), null, 2)}\n`)
    return 0
  }
  if (lines.length === 0) {
    process.stdout.write(`no pinned execution mode; every app tool call falls back to the tool's own declared approval class (${CONFIG_FILE_PATH()})\n`)
    return 0
  }
  for (const [target, line] of lines) {
    const approver = line.approver !== undefined ? ` (approver: ${line.approver})` : ""
    process.stdout.write(`${target} ${line.mode}${approver}${line.channels !== undefined ? ` channels=${line.channels.join(",")}` : ""}${line.urgency !== undefined ? ` urgency=${line.urgency}` : ""}${line.ttlMs !== undefined ? ` ttlMs=${line.ttlMs}` : ""}${line.onUndelivered !== undefined ? ` onUndelivered=${line.onUndelivered}` : ""}\n`)
  }
  return 0
}

async function runSet(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    options: { approver: { type: "string" } },
    allowPositionals: true,
  })
  const [target, mode] = positionals
  if (target === undefined || mode === undefined || positionals.length !== 2) {
    process.stderr.write(USAGE)
    return 2
  }
  if (!isToolModeTarget(target)) {
    process.stderr.write(
      `agentproto tool-modes: "${target}" is not a target id. Expected "app:<appId>/<toolId>" ` +
        `for one app tool, "action:<action>" for every tool declared as performing that action, ` +
        `or "policy:<name>" for every tool whose approval class references that policy.\n`,
    )
    return 2
  }
  // The deprecated alias is accepted on write and stored as its canonical mode.
  const canonical = mode === "human" ? "approve" : mode
  if (!isToolExecutionMode(canonical)) {
    process.stderr.write(`agentproto tool-modes: "${mode}" is not a mode. Expected one of ${TOOL_EXECUTION_MODES.join(", ")}.\n`)
    return 2
  }
  let approver: ToolApprover | undefined
  if (values.approver !== undefined) {
    if (!isToolApprover(values.approver)) {
      process.stderr.write(`agentproto tool-modes: "${values.approver}" is not an approver. Expected one of ${TOOL_APPROVERS.join(", ")}.\n`)
      return 2
    }
    if (canonical !== "approve") {
      process.stderr.write(`agentproto tool-modes: --approver only rides on "approve", not on "${canonical}".\n`)
      return 2
    }
    approver = values.approver
  }
  await writeMode(target, canonical, approver)
  process.stdout.write(`${target} ${canonical}${approver !== undefined ? ` (approver: ${approver})` : ""}\n`)
  return 0
}

async function runUnset(args: readonly string[]): Promise<number> {
  const [target] = args
  if (target === undefined || args.length > 1) {
    process.stderr.write(USAGE)
    return 2
  }
  if (!isToolModeTarget(target)) {
    process.stderr.write(`agentproto tool-modes: "${target}" is not a target id.\n`)
    return 2
  }
  await writeMode(target, undefined)
  process.stdout.write(`${target} unset\n`)
  return 0
}

async function writeMode(target: string, mode: ToolExecutionMode | undefined, approver?: ToolApprover): Promise<void> {
  await updateConfig((cfg) => {
    const modes = readModes(cfg)
    if (mode === undefined) delete modes[target]
    else modes[target] = { mode, ...(approver !== undefined ? { approver } : {}) }
    return { config: setConfigKey(cfg, TOOL_MODES_CONFIG_KEY, modes), value: undefined }
  })
}
