/**
 * `agentproto hook command-guard [--mode observe|configured]`
 *
 * A Claude Code SessionStart hook for sessions the daemon did not spawn
 * (Claude Desktop's Code tab, a plain `claude`): appends to `$CLAUDE_ENV_FILE`,
 * which Claude Code runs before each Bash command, the lines that put the
 * daemon's command guard shims first on PATH. Same shim folder as the daemon's
 * own sessions, never a second one: two guard folders on one PATH would start
 * each other in a loop.
 *
 * Only appends (other hooks write to the same file at the same time), writes
 * nothing on stdout (SessionStart output becomes model context) and always
 * exits 0: a hook must never break the session.
 */
import { appendFileSync, readFileSync } from "node:fs"
import { parseArgs } from "node:util"
import {
  COMMAND_GUARD_CALLER_ENV,
  COMMAND_GUARD_DESKTOP_CALLER,
  COMMAND_GUARD_MODE_ENV,
  COMMAND_GUARD_SESSION_TOP_WAIT_SEC,
  COMMAND_GUARD_TOP_WAIT_ENV,
  GH_PROVENANCE_ENABLE_ENV,
  commandGuardInstalled,
  usableShimDir,
} from "@agentproto/runtime/command-guard-env"

export const COMMAND_GUARD_HOOK_COMMAND = "agentproto hook command-guard"
/** Accepted so hooks already installed keep working; both values write the same
 * block. The shim reads its mode from the host config file only, so the hook has
 * no mode to set — and no mode export to leave behind. */
export const COMMAND_GUARD_HOOK_MODES = ["observe", "configured"] as const
export type CommandGuardHookMode = (typeof COMMAND_GUARD_HOOK_MODES)[number]

const BEGIN = "# >>> agentproto command guard >>>"
const END = "# <<< agentproto command guard <<<"
/** What every block written before this one appended. It never controlled the
 * shim (mode comes from the host config file), so a block written today removes
 * it instead of setting it: the variable is dead, not a knob. */
const LEGACY_MODE_LINE = `export ${COMMAND_GUARD_MODE_ENV}=observe`

const shellQuote = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`

/** The lines to run before each Bash command. `legacyModeLine`: an earlier block of the same file set the mode variable, so this one unsets it. Pure. */
export function commandGuardEnvBlock(shimDir: string, legacyModeLine = false): string {
  const dir = shellQuote(shimDir)
  return [
    BEGIN,
    // $PATH is read when the line runs; nothing is added when the shims already lead it.
    `case "\${PATH}:" in ${dir}:*) ;; *) export PATH=${dir}"\${PATH:+:\${PATH}}" ;; esac`,
    `export ${COMMAND_GUARD_CALLER_ENV}=${COMMAND_GUARD_DESKTOP_CALLER}`,
    `export ${COMMAND_GUARD_TOP_WAIT_ENV}=${COMMAND_GUARD_SESSION_TOP_WAIT_SEC}`,
    // The folder also holds the daemon's \`gh\` shim: 0 makes it pass everything through.
    `export ${GH_PROVENANCE_ENABLE_ENV}=0`,
    ...(legacyModeLine ? [`unset ${COMMAND_GUARD_MODE_ENV}`] : []),
    END,
    "",
  ].join("\n")
}

export function runHookCommandGuard(args: readonly string[], env: Record<string, string | undefined>): number {
  try {
    const { values } = parseArgs({ args: [...args], options: { mode: { type: "string" } }, allowPositionals: false })
    const mode = COMMAND_GUARD_HOOK_MODES.find(m => m === (values.mode ?? "observe"))
    if (!mode) throw new Error(`--mode must be one of ${COMMAND_GUARD_HOOK_MODES.join(", ")}`)

    const file = env.CLAUDE_ENV_FILE
    // An agentproto session already runs behind the guard, with its own settings.
    if (!file || env.AGENTPROTO_SESSION_ID || !commandGuardInstalled(env)) return 0
    const shimDir = usableShimDir()
    // A PATH entry cannot hold a colon, nor one of these lines a line break.
    if (!shimDir || /[:\n\r]/.test(shimDir)) return 0

    let existing = ""
    try {
      existing = readFileSync(file, "utf8")
    } catch {
      /* not created yet */
    }
    const block = commandGuardEnvBlock(shimDir, existing.includes(LEGACY_MODE_LINE))
    // Fires again on resume, clear and compact. The last block of the file wins.
    const last = existing.lastIndexOf(BEGIN)
    if (last >= 0 && existing.startsWith(block, last)) return 0
    appendFileSync(file, (existing === "" || existing.endsWith("\n") ? "" : "\n") + block)
  } catch (err) {
    process.stderr.write(`agentproto hook command-guard: skipped (${err instanceof Error ? err.message : String(err)})\n`)
  }
  return 0
}
