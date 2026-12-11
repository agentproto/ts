/**
 * Release-update command — the IO that turns a decided prompt into a command
 * to USERS, never an auto-run. All decision logic lives in
 * releaseUpdate.logic.ts (no vscode) + releaseCheck.logic.ts; this file only:
 *  - shows the "update available" prompt with Update now / Later / Not now;
 *  - persists the snooze (Later / Not now) in globalState;
 *  - runs the Update-now plan:
 *      - `tarball`   → `npm i -g @agentproto/cli@<latest>` then a clean
 *                      daemon restart, both with progress + result surfaced;
 *      - `workspace` → open a visible terminal that runs ONE `&&`-chained line
 *                      (absolute `cd` derived from the daemon's entry, pull,
 *                      rebuild, restart): a failed step stops the chain.
 *  - after a successful tarball update, triggers a re-check so the indicator
 *    returns to `current`.
 *
 * Execution only ever happens via the `update` branch of decideUpdateFlow —
 * `later` and `not-now` produce no plan, so nothing can run without an
 * explicit Update now (see releaseUpdate.logic.test.ts).
 */

import { execFile } from "node:child_process"

import * as vscode from "vscode"

import { compareVersions } from "@agentproto/runtime/release-check"

import {
  decideUpdateFlow,
  decideUpdatePrompt,
  type ReleaseSnooze,
  type UpdateDecision,
  type UpdatePlan,
  type UpdatePromptInput,
} from "../services/releaseUpdate.logic.js"

/** globalState key for the persisted snooze. */
const SNOOZE_KEY = "releaseUpdate.snooze"

/** Read the persisted snooze from globalState (best-effort; missing/malformed
 *  → no snooze). */
export function readSnooze(ctx: vscode.ExtensionContext): ReleaseSnooze | null {
  const raw: unknown = ctx.globalState.get(SNOOZE_KEY)
  if (!raw || typeof raw !== "object") return null
  const s = raw as ReleaseSnooze
  if (s.kind === "later" && typeof s.untilMs === "number") return s
  if (s.kind === "version" && typeof s.version === "string") return s
  return null
}

async function writeSnooze(
  ctx: vscode.ExtensionContext,
  snooze: ReleaseSnooze | null,
): Promise<void> {
  await ctx.globalState.update(SNOOZE_KEY, snooze)
}

export interface ReleaseUpdateDeps {
  ctx: vscode.ExtensionContext
  /** Re-run the release check + repaint the indicator (after a successful
   *  update, so it flips back to `current`). */
  refresh: () => void
  /** Release poll TTL (ms) — used to size the "Later" snooze window. */
  ttlMs: number
  /** Re-read the LIVE daemon's version + entry file (`/health`). The release
   *  check can be a poll old (cache) and the daemon may have been rebuilt or
   *  updated since; null when unreachable. */
  readDaemon: () => Promise<{ version: string | null; entry: string | null } | null>
}

/**
 * Decide + show the release-update prompt. Returns the effective decision
 * (or null when silent: no update / unknown / snoozed). No-ops without an
 * actual update.
 */
export async function showReleaseUpdatePrompt(
  deps: ReleaseUpdateDeps,
  input: UpdatePromptInput,
): Promise<UpdateDecision | null> {
  const decision = decideUpdatePrompt({ ...input, snooze: readSnooze(deps.ctx) })
  if (decision.kind !== "prompt") return null

  // The check may be stale (cached localVersion, daemon rebuilt since): confirm
  // against the live daemon before showing anything.
  const live = await deps.readDaemon()
  if (live?.version && compareVersions(decision.latest, live.version) <= 0) return null

  const msg = `agentproto v${decision.localVersion} → update to v${decision.latest}`
  const chosen = await vscode.window.showInformationMessage(
    msg,
    { modal: false, detail: updateDetail(decision.target) },
    "Update now",
    "Later",
    "Not now",
  )

  const asDecision: UpdateDecision | undefined =
    chosen === "Update now" ? "update" : chosen === "Later" ? "later" : chosen === "Not now" ? "not-now" : undefined

  const now = Date.now()
  if (!asDecision) {
    // Dismissed (esc / close) — behave like "Later": don't nag before the
    // next TTL.
    await writeSnooze(deps.ctx, { kind: "later", untilMs: now + deps.ttlMs })
    return null
  }

  // The notification can sit open for a long time: re-check on click so a
  // daemon updated meanwhile isn't "updated" again.
  const liveNow = asDecision === "update" ? await deps.readDaemon() : live
  if (asDecision === "update" && liveNow?.version && compareVersions(decision.latest, liveNow.version) <= 0) {
    void vscode.window.showInformationMessage(
      `agentproto: already up to date (v${liveNow.version}).`,
    )
    deps.refresh()
    return asDecision
  }

  const flow = decideUpdateFlow(asDecision, decision.latest, now, deps.ttlMs, decision.target, liveNow?.entry)
  await writeSnooze(deps.ctx, flow.snooze)
  if (flow.plan) await runUpdatePlan(flow.plan, decision.latest, deps)

  return asDecision
}

/** Human detail line for the prompt, so the user knows what Update now means. */
function updateDetail(target: "tarball" | "workspace"): string | undefined {
  if (target === "tarball") {
    return "Update now installs the release and restarts the daemon."
  }
  return "Update now opens a terminal that pulls, rebuilds and restarts the daemon from your agentproto checkout; it stops at the first failing step."
}

async function runUpdatePlan(
  plan: UpdatePlan,
  latest: string,
  deps: ReleaseUpdateDeps,
): Promise<void> {
  if (plan.kind === "workspace") {
    if (!plan.root || plan.commands.length === 0) {
      void vscode.window.showErrorMessage(
        "agentproto: can't locate the agentproto checkout this daemon runs from, so nothing was run. " +
          "Update it manually (git pull, pnpm --filter @agentproto/cli build, agentproto daemon restart).",
      )
      return
    }
    openWorkspaceUpdateTerminal(plan)
    // The terminal runs async; re-check once it had time to restart the daemon.
    setTimeout(() => deps.refresh(), 60_000)
    return
  }
  const err = await runTarballUpdate(plan, latest, deps)
  if (err) {
    void vscode.window.showErrorMessage(
      `agentproto: update failed — ${err} The daemon may still run the previous version.`,
    )
    return
  }
  setTimeout(() => deps.refresh(), 1500)
}

/** Workspace update: a visible terminal rooted at the checkout, running one
 *  `&&`-chained line (a failed pull never reaches build/restart). */
function openWorkspaceUpdateTerminal(plan: Extract<UpdatePlan, { kind: "workspace" }>): void {
  const terminal = vscode.window.createTerminal({
    name: plan.label,
    cwd: plan.root ?? undefined,
    location: { viewColumn: vscode.ViewColumn.Active },
  })
  terminal.show()
  for (const cmd of plan.commands) terminal.sendText(cmd, true)
}

/** Tarball update: `npm i -g @agentproto/cli@<latest>`, `daemon restart`, then
 *  verify the daemon really reports the new version. Returns an error message,
 *  or null on success. */
async function runTarballUpdate(
  plan: Extract<UpdatePlan, { kind: "tarball" }>,
  latest: string,
  deps: ReleaseUpdateDeps,
): Promise<string | null> {
  try {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "agentproto: installing the release and restarting the daemon…",
        cancellable: false,
      },
      () => execUpdateSteps([plan.installCommand, plan.restartCommand]),
    )
  } catch (e) {
    return e instanceof Error ? e.message : String(e)
  }
  // Wait for the restarted daemon to answer with the new version.
  let running: string | null = null
  for (let i = 0; i < 20; i++) {
    running = (await deps.readDaemon())?.version ?? null
    if (running && compareVersions(running, latest) >= 0) {
      void vscode.window.showInformationMessage(
        `agentproto: updated to v${running} and the daemon was restarted.`,
      )
      return null
    }
    await new Promise(r => setTimeout(r, 1000))
  }
  return running
    ? `the daemon still reports v${running} after the install (expected v${latest}).`
    : "the daemon did not come back after the restart."
}

/** Run the plan's shell commands in order via `sh -c`, surfacing the last
 *  output. Each is a single user-authored command string (e.g. a npm install
 *  or a daemon restart); this is the ONE place a `tarball` plan executes. */
async function execUpdateSteps(commands: string[]): Promise<void> {
  for (const cmd of commands) {
    await new Promise<void>((resolve, reject) => {
      execFile("/bin/sh", ["-c", cmd], { timeout: 300_000 }, (err, stdout, stderr) => {
        const tail = [stdout, stderr].filter(Boolean).join("\n").trim()
        if (err) {
          reject(new Error(`\`${cmd}\` failed${tail ? `: ${tail}` : ""}`))
          return
        }
        resolve()
      })
    })
  }
}

export type { UpdateDecision, UpdatePromptInput }