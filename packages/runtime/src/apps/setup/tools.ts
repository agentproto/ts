/**
 * `app_setup_status` (read) and `app_setup_run` (write): run an installed
 * app's AIP-53 `setup[]` steps through the shared engine, plus the readiness
 * summary `app_list` shows next to each app.
 */

import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { listAuthProfiles } from "@agentproto/auth"
import { loadAppHandle, type AppSetupStep } from "@agentproto/app"
import { makeSetupLedger, type SetupLedger } from "@agentproto/provider-kit"
import type { AppRegistry, InstalledApp } from "../registry.js"
import { appDataDir } from "../data.js"
import { assertServed, callerScopes, type CallerScope, type CallerScopes } from "../../permissions/caller-scope.js"
import { makeTelegramBotCredsStore, type TelegramBotCredsStore } from "../../messaging/telegram-bot-creds.js"
import { runAppSetup } from "./engine.js"
import { makeSecretSlotStore, protectedFieldDeps } from "./protected-field.js"
import { appSetupRunSchema, appSetupStatusSchema, parseSetupRunInput } from "./input.js"
import { makeAppSetupStore, withSetupLock, type AppSetupKey } from "./ledger.js"
import { SetupInputError, type SetupDeps, type SetupInput, type SetupRunResult } from "./types.js"

// The one registration site of the per-app read-only external plane and of the setup plane.
export { registerAppExternalTools } from "../external.js"

export interface RegisterAppSetupToolsOptions {
  appRegistry: AppRegistry
  /** Whose node scope decides which apps exist. Missing or refused: every tool refuses. */
  callerScope?: CallerScope
  scopes?: CallerScopes
  /** Runs a daemon tool for `check.tool`; read-only host tools only. */
  dispatchTool?: (name: string, args: Record<string, unknown>) => Promise<unknown>
  /** Ledger store; defaults to `~/.agentproto/setup` (honours `AGENTPROTO_HOME`). */
  ledger?: SetupLedger
  workspaceId?: string
  userId?: string
  /** Host capabilities, overridable (tests). */
  deps?: SetupDeps
  /** Where a bot token slot lands (the daemon's own store by default). */
  telegramCreds?: TelegramBotCredsStore
}

const DEFAULT_WORKSPACE_ID = "default"
const DEFAULT_USER_ID = "local"

function keyFor(appId: string, o: { workspaceId?: string; userId?: string }): AppSetupKey {
  return { appId, workspaceId: o.workspaceId ?? DEFAULT_WORKSPACE_ID, userId: o.userId ?? DEFAULT_USER_ID }
}

/**
 * The host tools a `check.tool` may call: a short, explicit list of read-only
 * status tools that answer about the host itself. Never the app tools (a check
 * could recurse into setup), and never a tool that reads session, config,
 * memory or app data (an `expect` would turn it into a probe outside the
 * caller's scope).
 */
export const CHECK_SAFE_TOOLS: readonly string[] = ["daemon_health", "harness_list", "adapter_list", "tunnel_status"]

function defaultDeps(opts: { dispatchTool?: RegisterAppSetupToolsOptions["dispatchTool"]; telegramCreds?: TelegramBotCredsStore }): SetupDeps {
  const allowed = new Set(CHECK_SAFE_TOOLS)
  return {
    listAuthProfiles: async () => (await listAuthProfiles()).map(p => ({ id: p.id, ...(p.disabled ? { disabled: true } : {}) })),
    protectedField: protectedFieldDeps(makeSecretSlotStore(opts.telegramCreds ?? makeTelegramBotCredsStore())),
    ...(opts.dispatchTool ? { callTool: opts.dispatchTool, toolAllowed: (id: string) => allowed.has(id) } : {}),
    runCommand: cmd =>
      new Promise((resolve, reject) => {
        const child = spawn("sh", ["-c", cmd], { stdio: "ignore", timeout: 30_000 })
        child.once("error", reject)
        // A timeout or a signal is no exit code: it must never match a declared one.
        child.once("close", (code, signal) =>
          code === null ? reject(new Error(`command ended by ${signal ?? "a signal"} (timeout 30s)`)) : resolve({ exitCode: code }),
        )
      }),
  }
}

/** The steps an installed app declares; undefined when it declares none. */
export async function readSetupSteps(app: Pick<InstalledApp, "dir">): Promise<readonly AppSetupStep[] | undefined> {
  let text: string
  try {
    text = await readFile(join(app.dir, ".agentproto", "APP.md"), "utf8")
  } catch {
    return undefined
  }
  if (!/^setup:/m.test(text)) return undefined
  const handle = await loadAppHandle(app.dir)
  return handle.setup && handle.setup.length > 0 ? handle.setup : undefined
}

export async function runFor(
  app: InstalledApp,
  steps: readonly AppSetupStep[],
  input: SetupInput,
  opts: Pick<RegisterAppSetupToolsOptions, "ledger" | "workspaceId" | "userId" | "deps" | "dispatchTool" | "telegramCreds">,
): Promise<SetupRunResult> {
  const store = makeAppSetupStore(keyFor(app.appId, opts), opts.ledger ?? makeSetupLedger())
  const deps = opts.deps ?? defaultDeps(opts)
  const exec = (): Promise<SetupRunResult> =>
    runAppSetup({ appId: app.appId, ...(app.version !== undefined ? { appVersion: app.version } : {}), steps, store, deps, input })
  return input.dryRun === true ? exec() : withSetupLock(store.slug, exec)
}

/**
 * The readiness `app_list` shows: a dry evaluation of the ledger and the
 * cheap local probes. Checks are left out (they run only in the setup tools),
 * so a failing check never shows here; the count says how many were not run.
 */
export async function appSetupSummary(
  app: InstalledApp,
  opts: Pick<RegisterAppSetupToolsOptions, "ledger" | "workspaceId" | "userId" | "deps"> = {},
): Promise<{ state: "ready" | "required"; pending: string[]; checks?: number } | undefined> {
  try {
    const steps = await readSetupSteps(app)
    if (!steps) return undefined
    const evaluated = steps.filter(s => s.kind !== "check")
    const result = await runFor(app, evaluated, { dryRun: true }, { ...opts, deps: opts.deps ?? { ...defaultDeps({}), runCommand: undefined } })
    const checks = steps.length - evaluated.length
    return { state: result.state, pending: result.pending, ...(checks > 0 ? { checks } : {}) }
  } catch {
    return undefined
  }
}

/** `app_list` rows, each with its setup summary when the app declares setup. */
export async function withAppSetupState<T extends InstalledApp & { dirMissing?: boolean }>(rows: T[]): Promise<(T & { setup?: NonNullable<Awaited<ReturnType<typeof appSetupSummary>>> })[]> {
  return Promise.all(
    rows.map(async row => {
      if (row.dirMissing === true) return row
      const setup = await appSetupSummary(row)
      return setup ? { ...row, setup } : row
    }),
  )
}

function errorResult(error: string, code?: string): { content: { type: "text"; text: string }[]; isError: true } {
  return { content: [{ type: "text", text: JSON.stringify({ error, ...(code ? { code } : {}) }) }], isError: true }
}

export function registerAppSetupTools(server: McpServer, opts: RegisterAppSetupToolsOptions): void {
  const scopes = opts.scopes ?? callerScopes
  const visibleApp = (appId: string): InstalledApp | undefined => {
    assertServed(opts.callerScope)
    const app = opts.appRegistry.getApp(appId)
    if (!app) return undefined
    return scopes.pathVisible(opts.callerScope, app.dir) && scopes.pathVisible(opts.callerScope, appDataDir(app)) ? app : undefined
  }

  const handle = async (tool: string, raw: unknown, dryRunOnly: boolean) => {
    const parsed = parseSetupRunInput(dryRunOnly ? { ...(raw as object), dryRun: true } : raw)
    if (!parsed.ok) return errorResult(`${tool}: ${parsed.error}`)
    const app = visibleApp(parsed.appId)
    if (!app) return errorResult(`${tool}: no installed app "${parsed.appId}".`)
    let steps: readonly AppSetupStep[] | undefined
    try {
      steps = await readSetupSteps(app)
    } catch (err) {
      return errorResult(`${tool}: cannot read the app's setup: ${err instanceof Error ? err.message : String(err)}`)
    }
    if (!steps) return emptyResult(app.appId, parsed.input.dryRun === true || dryRunOnly)
    try {
      return await runFor(app, steps, parsed.input, opts)
    } catch (err) {
      if (err instanceof SetupInputError) return errorResult(`${tool}: ${err.message}`)
      throw err
    }
  }

  // Registered with the strict zod object itself (not a bare shape), so a field
  // the schema does not know is refused instead of stripped.
  const respond = (value: unknown): { content: { type: "text"; text: string }[]; isError?: true } =>
    value !== null && typeof value === "object" && (value as { isError?: unknown }).isError === true
      ? (value as { content: { type: "text"; text: string }[]; isError: true })
      : { content: [{ type: "text", text: JSON.stringify(value) }] }

  server.registerTool(
    "app_setup_status",
    {
      description:
        "Read where an installed app's setup stands (AIP-53 `setup[]`): per step its status " +
        "(`done`, `skipped`, `declined`, `not-applicable`, `pending`, `failed`), what a pending step needs, " +
        "and `state: ready | required`. Evaluates the ledger and the live probes without recording anything. " +
        "A `check` step is evaluated live (a `cmd` check is not run here). Never returns a secret.",
      inputSchema: appSetupStatusSchema as never,
    },
    (async (input: unknown) => respond(await handle("app_setup_status", input, true))) as never,
  )

  server.registerTool(
    "app_setup_run",
    {
      description:
        "Run an installed app's setup steps (AIP-53 `setup[]`), one, some (`only`) or all, and record the outcome in " +
        "the app's setup ledger. Answers are injected: `answers {<stepId>: value}` for a `prompt` or `choice`, `true` " +
        "to confirm an `external` step; `yes` applies every default; `decline` declines optional steps; `force` re-runs " +
        "recorded steps; `dryRun` records nothing. Handles `prompt` (a secret is typed in a page the daemon serves, never passed here), `choice`, `external`, `check` and " +
        "`auth-profile`; any other step kind fails with `setup_unsupported_step` and the other steps still run. " +
        "A command-bearing step needs `allowSetupCmd`. Never returns or records a secret.",
      inputSchema: appSetupRunSchema as never,
    },
    (async (input: unknown) => respond(await handle("app_setup_run", input, false))) as never,
  )
}

function emptyResult(appId: string, dryRun: boolean): SetupRunResult {
  return { appId, state: "ready", dryRun, steps: [], pending: [], errors: [], answers: {} }
}

/** Hash of a workspace path, for hosts that key the ledger by workspace. */
export function workspaceKey(path: string): string {
  return createHash("sha256").update(path).digest("hex").slice(0, 12)
}
