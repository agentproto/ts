/**
 * `agentproto auth reauth <profile|parent>`: log the PARENT account behind a
 * profile in again, verify the result, say what it changed.
 *
 * A login belongs to the parent (a console login, a Claude login, …), never to a
 * sub-account: one reauth fixes every sub-account profile under it. The login
 * itself stays interactive (run with inherited stdio); everything around it,
 * the before/after reads, the verification and the report, is automated. The
 * per-source work lives in a `ReauthAdapter` (see `./register.ts`).
 */

import { spawn } from "node:child_process"
import { mkdirSync } from "node:fs"
import { createInterface } from "node:readline/promises"
import { parseArgs } from "node:util"
import {
  deriveAuthState,
  isHeadlessHost,
  listAuthProfiles,
  LoginOperationError,
  resolveReauthTarget,
  type ParentAccountInfo,
  type ReauthLoginPlan,
  type ReauthVerification,
  type StagedLogin,
} from "@agentproto/auth"
import { registerBuiltinReauthAdapters } from "./register.js"

export const REAUTH_USAGE = `agentproto auth reauth — log a profile's parent account in again

Usage:
  agentproto auth reauth <profile|parent> [--check] [--headless|--browser] [--json]

<profile>  an auth profile id: the parent account behind its source is logged in
           again (a sub-account profile re-logs its PARENT: the login belongs to
           the parent, so one reauth fixes every sub-account under it, and
           switching sub-account never needs a re-login).
<parent>   a source name instead (opencode-console, claude-code-oauth,
           codex): logs that parent in again.

The provider's own login runs interactively (browser sign-in); the rest is
automated: the stored login is read before and after, the result is verified
and the report says what was checked, what could not be, and what else the
login changed (for instance the provider's active account). Other stored
accounts are not touched.

  --check   read-only: show the parent account, its expiry and state, and the
            login command that would run. Exits 1 when the login is expired or
            missing.
  --headless  use the login that needs no browser on this machine, when the
            provider has one (Codex: a code to enter from any device). The
            default over SSH and on a Linux machine without a display.
  --browser use the browser login even there.
  --json    machine-readable report on stdout (the login's own output goes to
            stderr).

Exit codes: 0 verified, 1 login or verification failed, 2 usage error,
3 a manual step is needed (re-run with --check afterwards).
`

export interface ReauthRunDeps {
  /** Run the provider's login with the terminal attached. Resolves its exit code. */
  runLogin?: (plan: Extract<ReauthLoginPlan, { kind: "command" }>, opts: { json: boolean }) => Promise<number>
  /** Wait for the operator to finish a manual login. false ⇒ no terminal to ask on. */
  confirmManual?: (instructions: string) => Promise<boolean>
  now?: () => number
}

let testDeps: ReauthRunDeps | undefined
export function setReauthRunDepsForTests(deps: ReauthRunDeps | undefined): void {
  testDeps = deps
}

const out = (s: string) => process.stdout.write(s)
const err = (s: string) => process.stderr.write(s)

function defaultRunLogin(
  plan: Extract<ReauthLoginPlan, { kind: "command" }>,
  opts: { json: boolean },
): Promise<number> {
  if (plan.ensureDir !== undefined) mkdirSync(plan.ensureDir, { recursive: true, mode: 0o700 })
  return new Promise(resolve => {
    const child = spawn(plan.command, plan.args, {
      stdio: ["inherit", opts.json ? 2 : "inherit", "inherit"],
      ...(plan.env ? { env: { ...process.env, ...plan.env } } : {}),
    })
    child.on("error", e => {
      err(
        (e as NodeJS.ErrnoException).code === "ENOENT"
          ? `agentproto auth reauth: \`${plan.command}\` is not installed or not on PATH; install it, then re-run.\n`
          : `agentproto auth reauth: could not run \`${plan.command}\`: ${e.message}\n`,
      )
      resolve(127)
    })
    child.on("exit", (code, signal) => resolve(code ?? (signal ? 128 : 1)))
  })
}

async function defaultConfirmManual(instructions: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false
  err(`${instructions}\n`)
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  try {
    await rl.question("Press Enter once you have logged in (Ctrl-C to abort)... ")
    return true
  } finally {
    rl.close()
  }
}

const iso = (ms: number | undefined) => (ms === undefined ? null : new Date(ms).toISOString())

/** What leaves this process about a parent: never a fingerprint or a token. */
function publicParent(info: ParentAccountInfo, now: number) {
  return {
    ...(info.id !== undefined ? { id: info.id } : {}),
    ...(info.label !== undefined ? { label: info.label } : {}),
    loggedIn: info.loggedIn,
    expiresAt: iso(info.expiresAtMs),
    state: !info.loggedIn && !info.undetermined ? "expired" : info.selfRefreshing || info.undetermined ? "unknown" : deriveAuthState(info.expiresAtMs, now),
    ...(info.activeAccountId !== undefined ? { activeAccountId: info.activeAccountId } : {}),
    ...(info.note !== undefined ? { note: info.note } : {}),
  }
}

function describeParent(p: ReturnType<typeof publicParent>): string {
  if (!p.loggedIn) return `${p.state === "unknown" ? "login unreadable" : "not logged in"}${p.note ? ` (${p.note})` : ""}`
  const who = p.label ?? p.id ?? "an account"
  return `${who}, ${p.expiresAt ? `session expires ${p.expiresAt}` : "no expiry known"} [${p.state}]${p.note ? ` (${p.note})` : ""}`
}

export async function runAuthReauth(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    strict: true,
    allowPositionals: true,
    options: {
      check: { type: "boolean" },
      json: { type: "boolean" },
      headless: { type: "boolean" },
      browser: { type: "boolean" },
    },
  })
  const json = values.json === true
  const arg = positionals[0]
  if (arg === undefined || positionals.length > 1) {
    err(`agentproto auth reauth: expected exactly one <profile|parent>.\n\n${REAUTH_USAGE}`)
    return 2
  }
  if (values.headless && values.browser) {
    err("agentproto auth reauth: --headless and --browser are opposites, pass one.\n")
    return 2
  }
  await registerBuiltinReauthAdapters()
  const deps = testDeps ?? {}
  const now = deps.now ?? Date.now
  let resolved
  try {
    resolved = await resolveReauthTarget(arg)
  } catch (e) {
    if (!(e instanceof LoginOperationError)) throw e
    err(`agentproto auth reauth: ${e.message}\n`)
    return 2
  }
  const { adapter, target } = resolved
  const profile = target.profile
  const allProfiles = await listAuthProfiles()
  const affectedFor = async (info: ParentAccountInfo): Promise<string[]> => {
    const own = profile ? [profile.id] : []
    if (adapter.affectedProfiles) {
      // A source with sub-accounts says exactly which profiles the re-logged-in
      // parent owns; never "every profile of the source".
      const owned = await adapter.affectedProfiles({ target, before: info, profiles: allProfiles })
      return [...own, ...owned.filter(id => !own.includes(id))]
    }
    // Default: profiles share a login only when they share its location (`codexHome`).
    const siblings = allProfiles
      .filter(
        p =>
          p.source === adapter.source &&
          p.id !== profile?.id &&
          p.codexHome === profile?.codexHome,
      )
      .map(p => p.id)
    return [...own, ...siblings]
  }

  const before = await adapter.inspect(target)
  const affected = await affectedFor(before)
  const headless = values.headless === true || (values.browser !== true && isHeadlessHost())
  const plan = adapter.plan(target, before, { headless })
  const beforePublic = publicParent(before, now())
  const planPublic =
    plan.kind === "command"
      ? {
          kind: "command" as const,
          command: [
            ...Object.entries(plan.env ?? {}).map(([k, v]) => `${k}=${v}`),
            plan.command,
            ...plan.args,
          ].join(" "),
          description: plan.description,
        }
      : { kind: "manual" as const, instructions: plan.instructions }

  if (values.check) {
    const dead = beforePublic.state === "expired"
    if (json) {
      out(JSON.stringify({ target: arg, source: adapter.source, parent: beforePublic, login: planPublic, profiles: affected }, null, 2) + "\n")
    } else {
      out(
        `${adapter.displayName} (parent account): ${describeParent(beforePublic)}\n` +
          `login: ${planPublic.kind === "command" ? planPublic.command : "manual"}\n` +
          (plan.kind === "manual" ? `${plan.instructions}\n` : "") +
          (affected.length > 0 ? `profiles under this parent (fixed by one login): ${affected.join(", ")}\n` : "") +
          (dead ? `run: agentproto auth reauth ${arg}\n` : ""),
      )
    }
    return dead ? 1 : 0
  }

  const say = json ? err : out
  say(`Re-login for ${adapter.displayName} (the parent account${profile ? ` behind profile "${profile.id}"` : ""}).\n`)
  say(`Before: ${describeParent(beforePublic)}\n`)

  let ran: boolean
  let exitCode = 0
  let staged: StagedLogin | undefined
  if (plan.kind === "command") {
    try {
      staged = await plan.stage?.()
    } catch (e) {
      err(`agentproto auth reauth: ${e instanceof Error ? e.message : String(e)}\n`)
      return 1
    }
    if (staged) say("The login is made aside: what is stored now stays until the new one is checked.\n")
    say(`Running: ${planPublic.kind === "command" ? planPublic.command : ""}  (${plan.description})\n`)
    exitCode = await (deps.runLogin ?? defaultRunLogin)(
      staged ? { ...plan, env: { ...plan.env, ...staged.env } } : plan,
      { json },
    )
    ran = true
    if (exitCode !== 0) {
      await staged?.discard().catch(() => {})
      err(
        `agentproto auth reauth: the login command exited ${exitCode}; nothing was verified, the stored login ` +
          `${staged ? "is" : "may be"} unchanged.\n`,
      )
      if (json) out(JSON.stringify({ target: arg, source: adapter.source, ran, exitCode, verification: null, parent: { before: beforePublic } }, null, 2) + "\n")
      return 1
    }
  } else {
    const confirmed = await (deps.confirmManual ?? defaultConfirmManual)(plan.instructions)
    ran = false
    if (!confirmed) {
      err(`${plan.instructions}\nThen check it: agentproto auth reauth ${arg} --check\n`)
      if (json) out(JSON.stringify({ target: arg, source: adapter.source, ran, exitCode: null, verification: null, login: planPublic, parent: { before: beforePublic } }, null, 2) + "\n")
      return 3
    }
  }

  const verification: ReauthVerification = await adapter.verify(staged?.target ?? target, before)
  if (staged) {
    try {
      if (verification.status !== "failed") verification.sideEffects.push(...(await staged.install({ replace: true })))
    } catch (e) {
      verification.status = "failed"
      verification.problems.push(e instanceof LoginOperationError ? e.message : "the new login could not be put in place")
    } finally {
      await staged.discard().catch(() => {})
    }
    if (verification.status === "failed") verification.sideEffects.push("none: the new login was discarded, what was stored before is unchanged")
  }
  const afterPublic = verification.parent ? publicParent(verification.parent, now()) : undefined

  // A login may move provider state that must stay as it was (opencode's own
  // active account). Put it back after the login completed, and report it.
  if (adapter.restore) {
    const restored = await adapter.restore({ target, before, ...(verification.parent ? { after: verification.parent } : {}) })
    for (const line of Array.isArray(restored) ? restored : restored ? [restored] : []) {
      verification.sideEffects.push(line)
    }
  }

  // Ownership can only be read after the refreshed login is stored, so the
  // final list is recomputed against the post-login state.
  const affectedAfter = await affectedFor(verification.parent ?? before)

  if (json) {
    out(
      JSON.stringify(
        {
          target: arg,
          source: adapter.source,
          ran,
          exitCode,
          parent: { before: beforePublic, ...(afterPublic ? { after: afterPublic } : {}) },
          verification: {
            status: verification.status,
            checked: verification.checked,
            notChecked: verification.notChecked,
            problems: verification.problems,
            sideEffects: verification.sideEffects,
          },
          profiles: affectedAfter,
        },
        null,
        2,
      ) + "\n",
    )
  } else {
    out(`After:  ${afterPublic ? describeParent(afterPublic) : "unknown"}\n`)
    out(`Verification: ${verification.status.toUpperCase()}\n`)
    for (const c of verification.checked) out(`  checked:     ${c}\n`)
    for (const c of verification.notChecked) out(`  not checked: ${c}\n`)
    for (const c of verification.problems) out(`  PROBLEM:     ${c}\n`)
    for (const c of verification.sideEffects) out(`  side effect: ${c}\n`)
    if (affectedAfter.length > 0) out(`Profiles under this parent: ${affectedAfter.join(", ")}\n`)
    if (adapter.scopeNote) out(`${adapter.scopeNote}\n`)
  }
  return verification.status === "failed" ? 1 : 0
}
