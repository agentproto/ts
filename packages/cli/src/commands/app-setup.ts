/**
 * `agentproto app setup <appId> [--only <id>]... [--force] [--dry-run] [--yes]
 *  [--answer <id>=<value>]... [--decline <id>]... [--allow-setup-cmd]`
 *
 * Runs an installed app's AIP-53 `setup[]` steps through the running daemon
 * (`app_setup_run`). The command is a thin shell over the tool: it builds the
 * tool's input and validates it with the tool's own schema, so the two accept
 * and refuse the same inputs. It never prompts; answers are flags.
 *
 * Exit code: 0 when the app is `ready`, 1 when setup is still `required` or
 * the call failed, 2 for a usage error.
 */

import { parseArgs } from "node:util"
import { parseSetupRunInput } from "@agentproto/runtime/app-setup-input"

const USAGE = `agentproto app setup <appId> [options]

Run an installed app's setup steps (AIP-53 setup[]).

Options:
  --only <id>          Run only this step (repeatable), in declared order.
  --force              Re-run steps already recorded; ignores skip_if and probes.
  --dry-run            Report what would run; record nothing.
  --yes                Apply every default; never grants command consent.
  --answer <id>=<v>    Answer a prompt or choice step (repeatable); "true" or
                       "false" answers a boolean prompt and confirms an external step.
  --decline <id>       Decline an optional step (repeatable).
  --allow-setup-cmd    Consent to run app-supplied commands (check.cmd, skip_if.cmd).
  -h, --help           Show this help.`

export type DaemonCall = (verb: string, tool: string, args: Record<string, unknown>) => Promise<{ code: number; texts: string[] }>

/** Turns `--answer id=value` flags into the tool's `answers` map. */
function parseAnswers(raw: readonly string[]): Record<string, string | boolean> | string {
  const out: Record<string, string | boolean> = {}
  for (const item of raw) {
    const eq = item.indexOf("=")
    if (eq <= 0) return `--answer needs <stepId>=<value>, got '${item}'.`
    const id = item.slice(0, eq)
    const value = item.slice(eq + 1)
    out[id] = value === "true" ? true : value === "false" ? false : value
  }
  return out
}

export async function runAppSetupCommand(args: readonly string[], call: DaemonCall): Promise<number> {
  let parsed
  try {
    parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      strict: true,
      options: {
        help: { type: "boolean", short: "h" },
        only: { type: "string", multiple: true },
        force: { type: "boolean" },
        "dry-run": { type: "boolean" },
        yes: { type: "boolean" },
        answer: { type: "string", multiple: true },
        decline: { type: "string", multiple: true },
        "allow-setup-cmd": { type: "boolean" },
      },
    })
  } catch (err) {
    process.stderr.write(`agentproto app setup: ${err instanceof Error ? err.message : String(err)}\n${USAGE}\n`)
    return 2
  }
  const { values, positionals } = parsed
  if (values.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  if (positionals.length !== 1) {
    process.stderr.write(`agentproto app setup: exactly one <appId> is required.\n${USAGE}\n`)
    return 2
  }
  const answers = parseAnswers(values.answer ?? [])
  if (typeof answers === "string") {
    process.stderr.write(`agentproto app setup: ${answers}\n`)
    return 2
  }
  const raw: Record<string, unknown> = {
    appId: positionals[0],
    ...(values.only ? { only: values.only } : {}),
    ...(values.force ? { force: true } : {}),
    ...(values["dry-run"] ? { dryRun: true } : {}),
    ...(values.yes ? { yes: true } : {}),
    ...(Object.keys(answers).length > 0 ? { answers } : {}),
    ...(values.decline ? { decline: values.decline } : {}),
    ...(values["allow-setup-cmd"] ? { allowSetupCmd: true } : {}),
  }
  // Same contract as the tool: refuse here what the daemon would refuse.
  const checked = parseSetupRunInput(raw)
  if (!checked.ok) {
    process.stderr.write(`agentproto app setup: ${checked.error}\n`)
    return 2
  }
  const { code, texts } = await call("setup", "app_setup_run", raw)
  if (code !== 0) return code
  const text = texts[0] ?? "{}"
  process.stdout.write(`${text}\n`)
  try {
    return (JSON.parse(text) as { state?: string }).state === "ready" ? 0 : 1
  } catch {
    return 1
  }
}
