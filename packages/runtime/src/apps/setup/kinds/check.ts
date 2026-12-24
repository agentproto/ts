import type { AppSetupCheckStep } from "@agentproto/app"
import type { StepKind } from "./types.js"

function subset(expected: unknown, actual: unknown): boolean {
  if (expected !== null && typeof expected === "object" && !Array.isArray(expected)) {
    if (actual === null || typeof actual !== "object" || Array.isArray(actual)) return false
    return Object.entries(expected as Record<string, unknown>).every(([k, v]) => subset(v, (actual as Record<string, unknown>)[k]))
  }
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && expected.length === actual.length && expected.every((v, i) => subset(v, actual[i]))
  }
  return Object.is(expected, actual)
}

/** A tool result may arrive as MCP content; read its JSON text when it does. */
function unwrap(result: unknown): { error: boolean; value: unknown } {
  if (result !== null && typeof result === "object" && Array.isArray((result as { content?: unknown }).content)) {
    const r = result as { isError?: boolean; content: { type?: string; text?: string }[] }
    const text = r.content.find(c => c.type === "text" && typeof c.text === "string")?.text
    let value: unknown = text
    if (text !== undefined) {
      try {
        value = JSON.parse(text)
      } catch {
        value = text
      }
    }
    return { error: r.isError === true, value }
  }
  return { error: false, value: result }
}

/**
 * `check`: a read-only readiness probe, re-evaluated on every pass and never
 * recorded as done. A `cmd` check runs app-supplied code, so it needs the
 * caller's explicit consent; a `tool` check is limited to host tools the host
 * admits for this purpose.
 */
export const checkKind: StepKind<AppSetupCheckStep> = {
  async run(ctx) {
    const { step, deps, input } = ctx
    const blocking = (step.severity ?? "required") === "required"
    const fail = (message: string) => ({ status: "failed" as const, code: "setup_failed" as const, message, live: true, blocking })

    if (step.check.cmd) {
      const { run, exit_code = 0 } = step.check.cmd
      if (input.allowSetupCmd !== true) {
        return { status: "pending", reason: "running this command needs explicit consent (allowSetupCmd)", code: "setup_consent_required", command: run }
      }
      if (input.dryRun === true) return { status: "pending", reason: "dry-run: would run the command", command: run }
      if (!deps.runCommand) return fail("the host cannot run commands.")
      let exitCode: number
      try {
        exitCode = (await deps.runCommand(run)).exitCode
      } catch (err) {
        return fail(`command failed to start: ${err instanceof Error ? err.message : String(err)}`)
      }
      return exitCode === exit_code ? { status: "done", live: true } : fail(`command exited ${exitCode}, expected ${exit_code}.`)
    }

    const tool = step.check.tool
    if (!tool) return fail("the check declares neither cmd nor tool.")
    if (!deps.callTool || !deps.toolAllowed) return fail("the host cannot call tools for checks.")
    if (!deps.toolAllowed(tool.id)) return fail(`tool '${tool.id}' is not allowed in a setup check (read-only host tools only).`)
    let out: { error: boolean; value: unknown }
    try {
      out = unwrap(await deps.callTool(tool.id, { ...(tool.args ?? {}) }))
    } catch (err) {
      return fail(`tool '${tool.id}' failed: ${err instanceof Error ? err.message : String(err)}`)
    }
    if (out.error) return fail(`tool '${tool.id}' returned an error.`)
    if (tool.expect !== undefined && !subset(tool.expect, out.value)) return fail(`tool '${tool.id}' result does not contain the expected values.`)
    return { status: "done", live: true }
  },
}
