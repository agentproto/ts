/**
 * first-run (setup only) — the proof it works: spawn the best available
 * harness on the daemon, run one short prompt, stream the reply, stop the
 * session. `detect` only reads the setup ledger, so a passed test isn't
 * re-offered on every `setup`.
 */

import { appIdAliases } from "@agentproto/apps"
import { resolveDaemonPort } from "../../daemon-target.js"
import { onboardingLedgerPath, parseOnboardingLedger } from "../ledger.js"
import type { OnboardingStep, StepCheck } from "../types.js"
import { agentsStep } from "./agents.js"
import { readText } from "./_util.js"

export const FIRST_RUN_PROMPT = "Say hello and list the agentproto tools you can see, in 3 lines."
/** Canonical id; the old `@agentik/session-chat` stays accepted through the
 *  `RENAMED_APPS` table (a daemon that has not migrated still has it). */
export const CONTROL_CENTER_APP = "@agentproto/session-chat"
const PANEL_APP = "@agentproto/sessions-panel"

/** The id to link for the Control Center: the one it is installed under
 *  (new id or its old alias), else the builtin panel. */
export function controlCenterAppId(appInstalled: (appId: string) => boolean): string {
  return appIdAliases(CONTROL_CENTER_APP).find(id => appInstalled(id)) ?? PANEL_APP
}

/** Most-capable-first; the first usable one is the test harness. */
const PREFERRED_HARNESSES = ["claude-code", "codex", "opencode", "antigravity", "claude-sdk", "grok-cli", "hermes", "pi"]

export function pickHarness(agentChecks: readonly StepCheck[]): string | null {
  const usable = agentChecks
    .filter((c) => c.status === "ok" && c.id !== "agents.none" && c.id !== "agents.not-installed")
    .map((c) => c.id.slice("agents.".length))
  return PREFERRED_HARNESSES.find((s) => usable.includes(s)) ?? usable[0] ?? null
}

/**
 * Why no test session is offered (no harness passed its checks), with the
 * fix of each harness that is almost ready (e.g. Claude Code without
 * `claude` on PATH), or the install command when none is installed.
 */
export function firstRunBlockedReason(agentChecks: readonly StepCheck[]): string {
  const fixes = agentChecks
    .filter((c) => c.status !== "ok" && c.status !== "skipped" && c.fix)
    .map((c) => `  ${c.title}: ${c.detail ?? "not ready"} → ${c.fix}`)
  const lines = [
    "No test session: no agent harness is ready to run here yet.",
    ...(fixes.length > 0 ? fixes : ["  Install one: agentproto install opencode (free models, no account), or agentproto install claude-code"]),
    "Then give it a credential (see `agentproto auth --help`) and run `agentproto setup` again.",
  ]
  return lines.join("\n")
}

export const firstRunStep: OnboardingStep = {
  id: "first-run",
  title: "First run",
  required: false,
  async detect(ctx) {
    const ledger = parseOnboardingLedger(await readText(ctx, onboardingLedgerPath(ctx.homedir)), "")
    const entry = ledger.steps["first-run"]
    return entry?.status === "ok"
      ? [{ id: "first-run.session", title: "Test session", status: "ok", detail: `passed ${entry.at}` }]
      : [{ id: "first-run.session", title: "Test session", status: "warn", detail: "not run yet" }]
  },
  async noActionReason(checks, ctx, previous) {
    if (checks.every((c) => c.status === "ok")) return null
    const agentChecks = previous.get("agents") ?? (await agentsStep.detect(ctx))
    return pickHarness(agentChecks) ? null : firstRunBlockedReason(agentChecks)
  },
  async plan(checks, ctx, previous) {
    if (checks.every((c) => c.status === "ok")) return []
    const agentChecks = previous.get("agents") ?? (await agentsStep.detect(ctx))
    const harness = pickHarness(agentChecks)
    if (!harness) return []
    const config = await ctx.sources.loadConfig()
    let port = 18790
    try {
      port = resolveDaemonPort({ env: process.env, ...(typeof config.daemon?.port === "number" ? { configPort: config.daemon.port } : {}) }).port
    } catch {
      port = config.daemon?.port ?? 18790
    }
    return [
      {
        id: "first-run.session",
        title: `Run a 20-second test session on ${harness}`,
        default: true,
        streamsOutput: true,
        async apply(io) {
          io.log.step(`${harness} › ${FIRST_RUN_PROMPT}`)
          const result = await io.verbs.firstRun(harness, FIRST_RUN_PROMPT, (line) => io.log.message(line))
          const app = controlCenterAppId(id => io.verbs.appInstalled(id))
          const url = `http://127.0.0.1:${port}/apps/${app}/ui`
          return result.ok
            ? { ok: true, detail: `session ran and closed — watch sessions at ${url}`, notes: [`Control Center: ${url}`] }
            : { ok: false, detail: result.error ?? "the test session failed" }
        },
      },
    ]
  },
}
