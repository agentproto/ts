/** Sandbox boot block of a spawn (extracted from session-spawn.ts, behaviour unchanged). */

import { loadAdapterSpawnSandboxConfig, type SandboxMode } from "@agentproto/command-sandbox"
import { type DefaultsAdapterAuthConfig, type ResolvedAuthSpec, type AuthEcho } from "../../config/spawn-defaults.js"
import { readHostLoginJson } from "../../accounts/codex-profile-login.js"
import { buildLoginCopy, type BoxLoginDecl } from "../../accounts/box-login-bridge.js"
import { type SandboxSecretResolver } from "../../sandbox/secret-resolver.js"
import { type AuthProfile } from "@agentproto/auth"
import { join } from "node:path"
import { getMcpCredentialDeps } from "../../mcp/credential-deps.js"
import { type SandboxAgentSessionHost, type SandboxSpec } from "@agentproto/sandbox"
import { readSandboxLedger, recordSandboxOrigin, recordSandboxState, upsertSandboxLedger, type SandboxLedgerEntry } from "../../sandbox/ledger.js"
import { sandboxAdapterBootPackages, sandboxInstallAdapterPackages } from "../../sandbox/adapters.js"
import type { SandboxSpecInput } from "../session-spawn.js"
import { commandSandboxUnreadableSchema } from "../field-schemas.js"

/**
 * `installPackages` a sandbox spec already declares, normalized to non-empty
 * strings. `SandboxDefinition.config` is provider-opaque (`{}`) — the e2b/box
 * providers read `installPackages` defensively at boot, so the runtime reads
 * it defensively here too (no shape guarantee to lean on).
 */
export function sandboxDeclaredInstallPackages(spec: SandboxSpec): string[] {
  const cfg = spec.config
  if (!("installPackages" in cfg) || !Array.isArray(cfg.installPackages)) return []
  const declared: string[] = []
  for (const entry of cfg.installPackages) {
    if (typeof entry === "string" && entry.length > 0) declared.push(entry)
  }
  return declared
}

/**
 * PLAN-C — `env.autoPassthrough` (opt-in). When the spec sets the flag AND the
 * spawn's own billing-credential resolution produced a credential (the same
 * `ResolvedAuthSpec` the driver applies), the credential's env-var NAME
 * (`setEnv`) is added to `spec.env.passthrough` so the value reaches the box
 * through the EXISTING passthrough mechanism (host secrets broker → box env).
 * Names only: the value itself is never read into this module — the broker is
 * probed for RESOLVABILITY only so a credential the host process cannot
 * actually supply degrades to a warning (the flag is a convenience, not a
 * contract — it must not turn an otherwise-working spawn into a boot
 * failure). Billing credential only: GITHUB_TOKEN and other business vars
 * stay the job of an explicit `env.passthrough` (union, deduped — the
 * caller's explicit entries are kept verbatim, never dropped). File-based
 * (`externalCredential`) logins inject no bearer anywhere, so they are
 * skipped: the box's CLI reads its OWN login file.
 *
 * The slug is probed here AND resolved again by `@agentproto/sandbox`'s
 * `resolveSandboxSecretsEnv` (via the same `secrets.resolver` below) — two
 * broker round-trips per auto-passthrough spawn. Deliberate: the probe must
 * run BEFORE the spec is finalized (injection is a spec edit, not an env
 * edit), while the second resolution is the sandbox package's own env build;
 * sharing the resolved value would mean caching a credential VALUE in this
 * module, which the name-only contract forbids. Acceptable while the broker
 * is a local/env read; revisit with a cache only if the broker ever becomes
 * network-backed.
 *
 * Keychain-only credentials: a profile-backed credential (`credentialRef`)
 * usually is NOT in the daemon env. `autoRef` (the profile's keychain slot)
 * is registered in `refs` under the credential's env-var name, so the layered
 * `resolve` finds it there and the box gets it anyway. An env value still
 * wins; an unresolvable name degrades to the same warning as before.
 */
export async function withSandboxAuthAutoPassthrough(
  spec: SandboxSpec,
  authSpec: ResolvedAuthSpec | undefined,
  secrets: {
    resolve: SandboxSecretResolver
    refs: Map<string, string>
    autoRef: string | undefined
  },
): Promise<SandboxSpec> {
  if (!spec.env?.autoPassthrough) return spec
  const declared = spec.env.passthrough ?? []
  const eligible =
    authSpec !== undefined &&
    authSpec.credential !== undefined &&
    authSpec.setEnv !== "" &&
    !authSpec.externalCredential
  if (!eligible) return spec
  const name = authSpec.setEnv
  if (declared.includes(name)) return spec
  if (secrets.autoRef !== undefined && !secrets.refs.has(name)) {
    secrets.refs.set(name, secrets.autoRef)
  }
  const resolvable = (await secrets.resolve(name)) !== null
  if (!resolvable) {
    console.warn(
      `[agent_start] sandbox env.autoPassthrough: the resolved billing credential env var ` +
        `"${name}" is not resolvable in the host process — not injecting it ` +
        "(the flag is a convenience, not a contract).",
    )
    return spec
  }
  return {
    ...spec,
    env: { ...spec.env, passthrough: [name, ...declared] },
  }
}

/**
 * `Sandbox boxes lose their template-baked `@agentproto/adapter-*` packages
 * the moment the boot-time CLI update replaces the global npm install. The
 * e2b/box providers already install `config.installPackages` in the SAME
 * `npm i -g` as the CLI update (and declaring a non-empty list re-enables the
 * boot install), but nothing on the runtime side ever declared them — so an
 * interactive `--sandbox e2b` spawn with a non-baked adapter failed with
 * "adapter could not be resolved". Inject the spawned adapter's own package
 * (plus `SANDBOX_ADAPTER_BOOT_PACKAGES` extras) ahead of boot. Purely
 * additive: a caller-declared pin for the adapter suppresses the `@latest`
 * injection (the caller's version wins), and a no-sandbox spawn never
 * reaches this path at all.
 */
export function withSandboxAdapterPackages(spec: SandboxSpec, adapter: string): SandboxSpec {
  const declared = sandboxDeclaredInstallPackages(spec)
  const injected = sandboxAdapterBootPackages(adapter, declared)
  if (injected.length === 0) return spec
  return {
    ...spec,
    config: { ...spec.config, installPackages: [...injected, ...declared] },
  }
}

/**
 * PLAN-F — semantic `config.installHarnesses` slugs (AIP-36). Harness slugs the caller
 * wants pre-installed in the box BEYOND the spawned adapter #1232 already
 * auto-injects — the "spawn a second agent in this box without reinstalling"
 * case. Each slug expands to `@agentproto/adapter-<slug>@latest` plus its
 * `SANDBOX_ADAPTER_BOOT_PACKAGES` extras (see `sandboxInstallAdapterPackages`)
 * and merges into `config.installPackages` with dedupe, so caller-declared
 * pins keep winning. Order: the #1232 auto-injection, the caller's existing
 * `installPackages` pins (verbatim, relative order preserved), then the
 * `installHarnesses` expansions. Purely additive — a spec without the field
 * passes through unchanged.
 */
export function withSandboxInstallHarnesses(spec: SandboxSpec): SandboxSpec {
  const slugs: string[] = []
  for (const slug of spec.config.installHarnesses ?? []) {
    if (typeof slug === "string" && slug.length > 0) slugs.push(slug)
  }
  if (slugs.length === 0) return spec
  const current = sandboxDeclaredInstallPackages(spec)
  const expanded = sandboxInstallAdapterPackages(slugs, current)
  if (expanded.length === 0) return spec
  return {
    ...spec,
    config: { ...spec.config, installPackages: [...current, ...expanded] },
  }
}

/**
 * Transport-class device-spawn failures worth ONE automatic retry — the E2E
 * channel to a paired host can flap (the Noise handshake succeeds, the NEXT
 * message never arrives; a revoked/tombstone close; a mid-stream reset), the
 * exact field-observed shape that surfaced as a bare `Request timed out`
 * after the whole MCP timeout, with no retry. These are all fast, retryable
 * transport faults, NOT the host daemon's own rejection of the spawn (e.g.
 * `adapter_not_found`), which must fail immediately without a retry. Matched
 * on the message because every hop (host-registry → device bridge → MCP
 * client) re-wraps the cause in a plain `Error`.
 */
export const DEVICE_TRANSPORT_ERROR_RE =
  /device_unreachable|transport closed|handshake timed out|did not send hello|closed the channel after handshake|socket hang up|other side closed|ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|fetch failed/i

/** See {@link DEVICE_TRANSPORT_ERROR_RE}. */
export function isDeviceTransportError(err: unknown): boolean {
  return DEVICE_TRANSPORT_ERROR_RE.test(err instanceof Error ? err.message : String(err))
}

/** Back-off between the two device-spawn attempts (one retry). */
export const DEVICE_SPAWN_RETRY_DELAY_MS = 2_000

/**
 * Final failure of a device spawn after the retry budget is spent — carries
 * the target + attempt count so the caller can return a 4xx naming both.
 */
export class DeviceSpawnUnreachableError extends Error {
  readonly target: string
  readonly attempts: number
  constructor(target: string, attempts: number, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause)
    super(
      `agent_start: could not reach paired device "${target}" over its host channel after ` +
        `${attempts} attempt${attempts === 1 ? "" : "s"} — the host channel may be flapping; ` +
        `retry in a few seconds and check \`agentproto devices status ${target}\`. ` +
        `Last error: ${detail}`,
    )
    this.name = "DeviceSpawnUnreachableError"
    this.target = target
    this.attempts = attempts
  }
}

/** Target fingerprint/name of a `device:<target>` sandbox slug, else undefined. */
export function deviceTargetOf(sandbox: string | SandboxSpecInput): string | undefined {
  const slug = typeof sandbox === "string" ? sandbox : sandbox.provider
  return slug.startsWith("device:") ? slug.slice("device:".length) : undefined
}

/**
 * Wrap a device spawn's E2E `host.start()` in ONE automatic retry with a
 * short back-off when the failure is transport-class (see
 * `isDeviceTransportError`). A non-transport failure (the host's own
 * `agent_start` rejecting the adapter, a bad model id, …) is rethrown
 * unchanged so it keeps its existing classification. On a spent budget the
 * failure is rethrown as a `DeviceSpawnUnreachableError` naming the target,
 * the attempts, and the retry guidance.
 */
export async function startDeviceSessionWithRetry(
  host: SandboxAgentSessionHost,
  args: Parameters<SandboxAgentSessionHost["start"]>[0],
  target: string,
): Promise<Awaited<ReturnType<SandboxAgentSessionHost["start"]>>> {
  const attempts = 2
  let lastErr: unknown
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await host.start(args)
    } catch (err) {
      lastErr = err
      if (!isDeviceTransportError(err)) throw err
      if (attempt < attempts) {
        await new Promise(resolve => setTimeout(resolve, DEVICE_SPAWN_RETRY_DELAY_MS))
      }
    }
  }
  throw new DeviceSpawnUnreachableError(target, attempts, lastErr)
}

/** The box's own `agent_start` outlived its budget. */
export class AgentStartTimeoutError extends Error {
  readonly timeoutMs: number
  constructor(timeoutMs: number) {
    super(`the box's agent_start did not return within ${timeoutMs}ms`)
    this.name = "AgentStartTimeoutError"
    this.timeoutMs = timeoutMs
  }
}

/** Settle with `start`, or reject once `timeoutMs` passes. The underlying call
 *  is not cancellable; the caller destroys the box, which ends it. */
export function startWithinBudget<T>(start: Promise<T>, timeoutMs: number | undefined): Promise<T> {
  if (timeoutMs === undefined) return start
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new AgentStartTimeoutError(timeoutMs)), timeoutMs)
    start.then(
      value => {
        clearTimeout(timer)
        resolve(value)
      },
      err => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

export const BOX_DIAGNOSTICS_COMMAND =
  'tail -n 40 "$HOME/.agentproto-daemon.log" 2>&1; echo "--- processes"; ' +
  "ps -eo pid,etime,pcpu,args 2>&1 | grep -E 'npm|npx|opencode|claude' | grep -v grep | head -n 10"
export const BOX_DIAGNOSTICS_BUDGET_MS = 8_000
export const BOX_DIAGNOSTICS_MAX_CHARS = 4_000

/** Best-effort tail of the box daemon log plus the adapter-related processes,
 *  read after a failed `agent_start` and before the box is destroyed. Never
 *  throws and never takes longer than its budget. */
export async function boxStartDiagnostics(exec: NonNullable<SandboxAgentSessionHost["exec"]>): Promise<string | undefined> {
  try {
    let timer: ReturnType<typeof setTimeout> | undefined
    const budget = new Promise<undefined>(resolve => {
      timer = setTimeout(() => resolve(undefined), BOX_DIAGNOSTICS_BUDGET_MS)
    })
    const ran = exec({ command: BOX_DIAGNOSTICS_COMMAND, timeoutMs: BOX_DIAGNOSTICS_BUDGET_MS }).catch(() => undefined)
    const result = await Promise.race([ran, budget])
    if (timer) clearTimeout(timer)
    if (!result) return undefined
    const text = `${result.stdout}${result.stderr}`.trim()
    return text ? text.slice(-BOX_DIAGNOSTICS_MAX_CHARS) : undefined
  } catch {
    return undefined
  }
}

/**
 * BOX-LOGIN BRIDGE — read the host's login file, build the redacted copy, and
 * upload it into the box at its home-relative path. Any failure resolves to
 * `{ok: false, message}` (never throws) so the caller degrades to today's
 * fail-loud verify: a bridge that cannot run must not be the thing that kills
 * the spawn, and must NEVER leave a box that spawned unauthenticated — hence
 * the caller stamps `loginFile` only on an `ok: true`. Messages name the FILE
 * or the recipe; no token value ever appears in one (see
 * `box-login-bridge.ts`'s result messages, and the caught-error guards here).
 */
export async function uploadBoxLoginCopy(opts: {
  decl: BoxLoginDecl
  /** The provider's `defaultCwd` — the box home the relative path joins onto. */
  homeDir: string
  writeFile: (path: string, data: Uint8Array) => Promise<void>
  /** Host login home of a profile with its own (`AuthProfile.codexHome`): the
   *  copy is read from `<hostLoginHome>/auth.json` instead of the recipe's
   *  default file. The box path is unchanged. */
  hostLoginHome?: string
}): Promise<{ ok: true; boxPath: string; digest: string } | { ok: false; message: string }> {
  let raw: string
  try {
    raw = await readHostLoginJson(opts.decl, opts.hostLoginHome)
  } catch {
    return {
      ok: false,
      message:
        `box login bridge: the "${opts.decl.recipe}" login file could not be read on the host — ` +
        "the sandbox will verify its own login as before.",
    }
  }
  const copy = buildLoginCopy(opts.decl, raw)
  if (!copy.ok) return { ok: false, message: copy.message }
  const boxPath = join(opts.homeDir, copy.path)
  try {
    await opts.writeFile(boxPath, new TextEncoder().encode(copy.body))
  } catch (err) {
    return {
      ok: false,
      message:
        `box login bridge: writing "${boxPath}" into the sandbox failed — ` +
        `${err instanceof Error ? err.message : String(err)}`,
    }
  }
  return { ok: true, boxPath, digest: copy.digest }
}

/**
 * A resolved host profile is intentionally translated back to the narrow
 * per-spawn auth shape accepted by the sandbox daemon.  The profile reference
 * itself is host-local; only its selected credential can cross this boundary.
 */
export function sandboxAuthFromResolved(auth: ResolvedAuthSpec, echo?: AuthEcho): DefaultsAdapterAuthConfig {
  return {
    mode: auth.mode,
    ...(auth.mode === "api-key"
      ? auth.credential !== undefined
        ? { apiKey: auth.credential }
        : {}
      : auth.credential !== undefined
        ? { token: auth.credential }
        : {}),
    ...sandboxSubaccountScope(auth, echo),
  }
}

/**
 * A pinned sub-account's scoping (the env var its bearer rides in, the
 * provider's extra env, the login-less data home) lives only in the host's
 * resolved spec — the box has no profile and no provider to re-derive it.
 * Forward it beside the credential so the box's own driver applies it exactly
 * as the local one does: it layers `extraEnv` over its lean inline config
 * rather than replacing it. Plain-key profiles forward nothing extra.
 */
export function sandboxSubaccountScope(
  auth: ResolvedAuthSpec,
  echo: AuthEcho | undefined,
): Pick<DefaultsAdapterAuthConfig, "credentialEnv" | "extraEnv" | "isolateDataHome"> {
  if (auth.credential === undefined || auth.externalCredential) return {}
  const subaccount = echo?.credentialSource === "subaccount"
  return {
    ...(subaccount && auth.setEnv !== "" ? { credentialEnv: auth.setEnv } : {}),
    ...(auth.extraEnv ? { extraEnv: auth.extraEnv } : {}),
    ...(auth.isolateDataHome === false ? { isolateDataHome: false } : {}),
  }
}

/**
 * The concrete provider a failed boot's box lives on, when the provider tagged
 * the error (a composite like `auto` does); otherwise the requested slug.
 * Keeps failed-boot ledger rows resolvable by `sandbox gc`.
 */
export function failedBootProvider(err: unknown, requested: string): string {
  if (typeof err === "object" && err !== null) {
    const provider = (err as { provider?: unknown }).provider
    if (typeof provider === "string" && provider !== "") return provider
  }
  return requested
}

/**
 * Stamp a FAILED boot/reconnect into the sandbox ledger with the actual
 * teardown outcome (`paused`/`stopped`). Preserves the existing row's
 * metadata when one is already on disk (a reconnect failure's row predates
 * this spawn); upserts a fresh row when the failure happened before the
 * boot-time stamp ran. Best-effort — never throws.
 */
export function markFailedBootLedger(opts: {
  sandboxId: string
  provider: string
  /** "booted" records a box whose cleanup FAILED, so GC can still see and
   *  reap it (a fresh row; an existing row keeps its state). */
  state: "paused" | "stopped" | "booted"
  /** Origin host session, so a row created here is GC-able once it ends. */
  originSessionId?: string
  /** AIP-36 shared-box amendment — when a FAILED ATTACH leaves survivors
   *  live AND the box was only PAUSED (they can `reuse`-attach back), the
   *  surviving refcount must not be erased by this stamp. A killed box is
   *  terminal for everyone — the flag stays off and the list clears. */
  keepAttachedSessions?: boolean
  label?: string
  cwd?: string
}): void {
  try {
    const ts = new Date().toISOString()
    const prior = readSandboxLedger().find(e => e.sandboxId === opts.sandboxId)
    if (prior) {
      if (opts.state === "booted") {
        if (opts.originSessionId && !prior.originSessionId) {
          recordSandboxOrigin(opts.sandboxId, opts.originSessionId)
        }
      } else {
        recordSandboxState(opts.sandboxId, opts.state, undefined, opts.keepAttachedSessions)
      }
      return
    }
    const entry: SandboxLedgerEntry = {
      sandboxId: opts.sandboxId,
      provider: opts.provider,
      state: opts.state,
      createdAt: ts,
      updatedAt: ts,
      ...(opts.originSessionId ? { originSessionId: opts.originSessionId } : {}),
      ...(opts.label ? { label: opts.label } : {}),
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
    }
    upsertSandboxLedger(entry)
  } catch {
    // Best-effort, always — a ledger failure must not mask the spawn error.
  }
}

/**
 * `SandboxSecretsConfig.resolver` — resolves an AIP-36 env slug through the
 * host's secrets broker (`mcp/credential-deps.ts`), never `process.env`
 * directly. Returns null (not a thrown error) on any failure or when no
 * broker is wired — `@agentproto/sandbox`'s own `resolveSandboxSecretsEnv`
 * is what turns a null into the loud "missing secret" failure, so a
 * provider that genuinely needs the slug still fails the boot instead of
 * silently running with an empty value.
 */
export async function resolveSandboxSecret(slug: string): Promise<string | null> {
  const { resolveSandboxSecret: resolve } = getMcpCredentialDeps()
  if (!resolve) return null
  try {
    return await resolve(slug)
  } catch (err) {
    console.warn(
      `[agent_start] sandbox secret resolution failed for "${slug}": ` +
        `${err instanceof Error ? err.message : String(err)}`,
    )
    return null
  }
}

/**
 * The adapter confinement the driver will actually apply to a LOCAL spawn at
 * `cwd`, for the descriptor's `commandSandbox` echo: an explicit
 * `agent_start.commandSandbox` wins, else the workspace's
 * `.agentproto/command-sandbox.json` `adapterSpawn.mode` (the same
 * precedence `wrapAgentCliSpawn` applies, same reader). `undefined` means
 * nobody engaged the axis. A config-read failure is not a spawn failure: the
 * echo is informational, the driver re-reads the file itself.
 */
export async function resolveEffectiveCommandSandbox(
  requested: SandboxMode | undefined,
  cwd: string,
): Promise<SandboxMode | undefined> {
  if (requested !== undefined) return requested
  try {
    return (await loadAdapterSpawnSandboxConfig(cwd)).mode
  } catch {
    return undefined
  }
}

export function harnessDeprecationPrefix(harness: string): string {
  return `harness "${harness}" is deprecated; `
}

/**
 * Why a `commandSandboxWrites` / `commandSandboxUnreadable` request cannot be
 * honored, or `undefined`. Both only exist inside a host confinement, so they
 * are refused (never dropped) next to `commandSandbox: "off"`, a `sandbox` box
 * or a `cloud` agent. The "no mode at all" case is refused by the driver at
 * spawn, where the workspace config's mode is known.
 */
export function commandSandboxWritesProblem(input: {
  commandSandbox?: SandboxMode
  commandSandboxWrites?: unknown
  commandSandboxUnreadable?: unknown
  sandbox?: unknown
  cloud?: unknown
}): string | undefined {
  const asked = input.commandSandboxWrites !== undefined ? "commandSandboxWrites" : input.commandSandboxUnreadable !== undefined ? "commandSandboxUnreadable" : undefined
  if (asked === undefined) return undefined
  if (input.commandSandboxWrites !== undefined && input.commandSandboxWrites !== "workspace") {
    return `agent_start: commandSandboxWrites must be "workspace" (got ${JSON.stringify(input.commandSandboxWrites)}).`
  }
  const u = input.commandSandboxUnreadable
  if (u !== undefined && !commandSandboxUnreadableSchema.safeParse(u).success) {
    return "agent_start: commandSandboxUnreadable must be 1 to 64 absolute paths (or \"~/…\") of at most 4096 characters."
  }
  if (input.commandSandbox === "off") {
    return `agent_start: ${asked} cannot be combined with commandSandbox "off".`
  }
  if (input.sandbox !== undefined || input.cloud !== undefined) {
    return `agent_start: ${asked} confines this host's own process and cannot be combined with \`sandbox\` or \`cloud\`.`
  }
  return undefined
}
