/**
 * Read-only DISCOVERY SCANNER — `auth_discover_credentials`.
 *
 * Probes the well-known local locations where the CLIs and gateways this host
 * knows about write their credentials (Claude Code's OAuth item, Codex
 * login file, the Hermes `config.yaml`, and the provider API-key env vars) and
 * reports what it FINDS — so onboarding can offer to import a credential the
 * user already has, instead of making them paste it again.
 *
 * It is a scanner, not a resolver. Two invariants make it money-safe, and the
 * suite in `accounts/__tests__/credential-discovery.test.ts` is written against both:
 *
 *  1. NEVER return (or log) a discovered secret's VALUE. Every probe answers a
 *     BOOLEAN "is a non-empty credential present here?" via {@link jsonFieldPresent}
 *     / a presence check — the value is never bound into a result, only a
 *     non-secret `hint` locator ("OPENROUTER_API_KEY in ~/.hermes/config.yaml").
 *     This mirrors `verifyLocalLoginPresent`'s discard-the-value discipline in
 *     `claude-code-oauth-source.ts`, taken one step further: we never hold the
 *     plaintext at all. One probe is weaker: the macOS Keychain one checks that
 *     the item EXISTS, not what it holds, because checking the content would
 *     mean extracting the secret. An empty or stale item is therefore reported
 *     as found, and the session start is what fails if it holds no usable login.
 *
 *  2. NEVER throw on a malformed/unreadable source. A single corrupt file must
 *     not sink the whole scan — each probe is wrapped so a parse error / bad
 *     permission becomes a per-source `warn`+skip (same "malformed → empty, not
 *     fatal" spirit as `loadProviders`). A MISSING file is normal "not found",
 *     not even a warning.
 *
 * The source recipes (Keychain service name, file paths, jsonPaths) mirror the
 * builtin provision recipes in
 * `@agentproto/secrets/provision/recipe` (`claudeCodeOauthRecipe`,
 * `codexRecipe`) so discovery and provisioning agree on where a
 * credential lives.
 *
 * PHASE 1 (this file) is pure discovery: it reports EVERYTHING it finds, with
 * provenance. Cross-referencing against already-imported profiles (the
 * "found-but-not-*imported*" filter, keyed on a future AuthProfile `origin`
 * field) is Phase 2 and is deliberately not done here.
 */

import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, posix, win32 } from "node:path"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import {
  createAuthProfile,
  HERMES_CONFIG_KEYS,
  hermesConfigRef,
  hermesHomeDir,
  linkAuthProfile,
  listAuthProfiles,
  readYamlKeyValue,
  type CreateAuthProfileInput,
  type CreatedAuthProfile,
  type ProfileProvisionDeps,
} from "@agentproto/auth"

export { readYamlKeyValue } from "@agentproto/auth"

/** Where a discovered credential came from. Stable, non-secret provenance. */
export type CredentialOrigin =
  | "claude-code"
  | "hermes-config"
  | "env"
  | "codex"

/** One found-but-not-imported credential. Carries provenance and a non-secret
 *  locator only — NEVER the credential value. */
export interface DiscoveredCredential {
  /** Billing endpoint / vendor the credential is for (anthropic, openai, …). */
  endpoint: string
  /** Auth method the credential installs as. */
  method: "oauth-bearer" | "api-key"
  /** Where it was found. */
  origin: CredentialOrigin
  /** Non-secret human locator — e.g. "OPENROUTER_API_KEY in ~/.hermes/config.yaml".
   *  Says WHERE the secret is, never WHAT it is. */
  hint: string
  /** Codex only: the absolute login home, when the credential was found in a
   *  profile's own home rather than the default one. A path, never a secret. */
  codexHome?: string
}

/**
 * Injectable I/O so the scanner is unit-testable without touching the real
 * home dir / Keychain. Defaults reach for the real host.
 */
export interface CredentialDiscoveryDeps {
  /** Home directory (`~` expands to this). Default: `os.homedir()`. */
  homeDir?: string
  /** Process env to probe. Default: `process.env`. */
  env?: Record<string, string | undefined>
  /** Read a file's text. MUST throw a Node-style error with `.code === "ENOENT"`
   *  for a missing file (the default `readFileSync` does). Default: real fs. */
  readFile?: (path: string) => string
  /** Does the macOS Keychain hold a generic-password item for this service?
   *  Presence only, the value is never asked for. Default:
   *  {@link keychainItemPresent} on darwin, always false elsewhere. */
  keychainHas?: (service: string) => boolean
  /** Returns the raw value of a Keychain item, throws when it is absent. Used
   *  only when `keychainHas` is not given: a non-empty value means present.
   *  @deprecated Use {@link keychainHas}, which never handles the secret. */
  keychainLookup?: (service: string) => string
  /** Platform gate for the Keychain probe. Default: `process.platform`. */
  platform?: NodeJS.Platform
  /** Non-secret warning sink for a malformed/unreadable source. Default: no-op. */
  warn?: (message: string) => void
  /** Extra Codex login homes to probe (a profile's `codexHome`; `~/` accepted),
   *  each reported with its path. The default home (`$CODEX_HOME` when absolute,
   *  else `~/.codex`) is always probed and never reported twice. */
  codexHomes?: readonly string[]
}

interface ResolvedDeps {
  homeDir: string
  env: Record<string, string | undefined>
  readFile: (path: string) => string
  keychainHas: (service: string) => boolean
  platform: NodeJS.Platform
  warn: (message: string) => void
  codexHomes: readonly string[]
}

/** A Node fs error for a file that does not exist — a normal "not found", not a
 *  malformed-source warning. */
function isMissingFile(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "ENOENT"
  )
}

function expandHome(homeDir: string, p: string): string {
  if (p === "~") return homeDir
  if (p.startsWith("~/")) return homeDir.replace(/\/$/, "") + "/" + p.slice(2)
  return p
}

/**
 * Is there a non-empty STRING at `path` in this JSON text? Returns a boolean —
 * it deliberately NEVER returns the value, so a discovered secret can't leak
 * through it. Throws only if the text isn't parseable JSON (a malformed
 * source), which the caller turns into a warn+skip.
 */
export function jsonFieldPresent(raw: string, path: string): boolean {
  let cur: unknown = JSON.parse(raw)
  for (const part of path.split(".")) {
    if (cur == null || typeof cur !== "object") return false
    cur = (cur as Record<string, unknown>)[part]
  }
  return typeof cur === "string" && cur.length > 0
}

/**
 * Does the Hermes `config.yaml` carry a non-empty value for `key`? Presence
 * only — returns a boolean, NEVER the value (the discovery invariant).
 */
export function yamlKeyPresent(raw: string, key: string): boolean {
  return readYamlKeyValue(raw, key) !== undefined
}

/** claude-code OAuth item, and its file fallback — mirrors `claudeCodeOauthRecipe`. */
const CLAUDE_CODE_KEYCHAIN = "Claude Code-credentials"
const CLAUDE_CODE_JSON_PATH = "claudeAiOauth.accessToken"
const CLAUDE_CODE_FILE = "~/.claude/.credentials.json"

/** File-based OAuth logins — mirror `codexRecipe`. */
const CODEX_DEFAULT_FILE = "~/.codex/auth.json"
const FILE_OAUTH_PROBES: ReadonlyArray<{
  origin: CredentialOrigin
  endpoint: string
  file: string
  jsonPath: string
}> = [
  { origin: "codex", endpoint: "openai", file: CODEX_DEFAULT_FILE, jsonPath: "tokens.access_token" },
]

/** The Hermes config, and how to show it: `~/…` (`~\\…` on Windows) under the
 *  home directory. */
function hermesConfigFile(d: ResolvedDeps): { path: string; shown: string } {
  const { join, sep } = d.platform === "win32" ? win32 : posix
  const path = join(hermesHomeDir(d), "config.yaml")
  const home = join(d.homeDir, sep)
  return { path, shown: path.startsWith(home) ? `~${sep}${path.slice(home.length)}` : path }
}

/** Provider API-key env vars — presence only. */
const ENV_KEYS: ReadonlyArray<{ env: string; endpoint: string }> = [
  { env: "OPENROUTER_API_KEY", endpoint: "openrouter" },
  { env: "MOONSHOT_API_KEY", endpoint: "moonshot" },
  { env: "OPENAI_API_KEY", endpoint: "openai" },
  { env: "ANTHROPIC_API_KEY", endpoint: "anthropic" },
  { env: "DEEPSEEK_API_KEY", endpoint: "deepseek" },
  { env: "XAI_API_KEY", endpoint: "xai" },
]

/**
 * Is there a Keychain item for `service`? Asks `security` without `-w`, so the
 * secret is never extracted (and macOS never prompts for access to it), and
 * drops its output: an absent item is the normal state on a fresh machine.
 */
export function keychainItemPresent(
  service: string,
  exec: (file: string, args: string[], opts: { stdio: "ignore" }) => unknown = execFileSync,
): boolean {
  try {
    exec("security", ["find-generic-password", "-s", service], { stdio: "ignore" })
    return true
  } catch {
    return false
  }
}

function defaultReadFile(path: string): string {
  return readFileSync(path, "utf8")
}

function resolveDeps(deps: CredentialDiscoveryDeps): ResolvedDeps {
  const platform = deps.platform ?? process.platform
  const { keychainLookup } = deps
  return {
    homeDir: deps.homeDir ?? homedir(),
    env: deps.env ?? process.env,
    readFile: deps.readFile ?? defaultReadFile,
    keychainHas:
      deps.keychainHas ??
      (keychainLookup
        ? (service) => keychainLookup(service).length > 0
        : platform === "darwin"
          ? keychainItemPresent
          : () => false),
    platform,
    warn: deps.warn ?? (() => {}),
    codexHomes: deps.codexHomes ?? [],
  }
}

/**
 * Scan the known local credential locations and report what's present, with
 * provenance and a non-secret locator. Read-only, and safe against a corrupt
 * or unreadable source (per-source warn+skip). NEVER returns a secret value.
 */
export function discoverCredentials(
  deps: CredentialDiscoveryDeps = {},
): DiscoveredCredential[] {
  const d = resolveDeps(deps)
  const found: DiscoveredCredential[] = []

  probeClaudeCode(d, found)
  for (const probe of FILE_OAUTH_PROBES) probeFileOauth(d, probe, found)
  probeCodexHomes(d, found)
  probeHermes(d, found)
  probeEnv(d, found)

  return found
}

function probeClaudeCode(d: ResolvedDeps, out: DiscoveredCredential[]): void {
  // One login, reported once, naming every place it was found: Keychain first
  // (macOS), then the file, the order of the recipe's source chain. The file is
  // probed even after a Keychain hit, since that hit says nothing of the content.
  const places: string[] = []
  if (keychainHasItem(d, CLAUDE_CODE_KEYCHAIN)) {
    places.push(`login in macOS Keychain ("${CLAUDE_CODE_KEYCHAIN}")`)
  }
  if (claudeCodeFileHasToken(d)) places.push(`OAuth token in ${CLAUDE_CODE_FILE}`)
  if (places.length === 0) return
  out.push({
    endpoint: "anthropic",
    method: "oauth-bearer",
    origin: "claude-code",
    hint: `Claude Code ${places.join(" and ")}`,
  })
}

/** An error counts as "absent": the default probe never throws, an injected one
 *  may, and one failing source must not sink the scan. */
function keychainHasItem(d: ResolvedDeps, service: string): boolean {
  if (d.platform !== "darwin") return false
  try {
    return d.keychainHas(service)
  } catch {
    return false
  }
}

function claudeCodeFileHasToken(d: ResolvedDeps): boolean {
  try {
    return jsonFieldPresent(d.readFile(expandHome(d.homeDir, CLAUDE_CODE_FILE)), CLAUDE_CODE_JSON_PATH)
  } catch (err) {
    if (!isMissingFile(err)) {
      d.warn(`skipping ${CLAUDE_CODE_FILE}: ${errText(err)}`)
    }
    return false
  }
}

function probeFileOauth(
  d: ResolvedDeps,
  probe: { origin: CredentialOrigin; endpoint: string; file: string; jsonPath: string },
  out: DiscoveredCredential[],
): void {
  const file = probe.origin === "codex" ? defaultCodexAuthFile(d) : probe.file
  try {
    const raw = d.readFile(expandHome(d.homeDir, file))
    if (jsonFieldPresent(raw, probe.jsonPath)) {
      out.push({
        endpoint: probe.endpoint,
        method: "oauth-bearer",
        origin: probe.origin,
        hint: `${probe.origin} OAuth token in ${file}`,
      })
    }
  } catch (err) {
    if (!isMissingFile(err)) {
      d.warn(`skipping ${file}: ${errText(err)}`)
    }
  }
}

/** Codex's default login file: `$CODEX_HOME/auth.json` when that is absolute
 *  (as codex itself reads it), else `~/.codex/auth.json`. */
function defaultCodexAuthFile(d: ResolvedDeps): string {
  const fromEnv = d.env.CODEX_HOME
  return fromEnv && isAbsolute(fromEnv) ? `${fromEnv.replace(/[\\/]$/, "")}/auth.json` : CODEX_DEFAULT_FILE
}

/** Absolute `<home>/auth.json` of a (possibly `~/`) codex home. */
function codexHomeAuthFile(d: ResolvedDeps, home: string): string {
  return `${expandHome(d.homeDir, home).replace(/\/$/, "")}/auth.json`
}

function probeCodexHomes(d: ResolvedDeps, out: DiscoveredCredential[]): void {
  const defaultFile = expandHome(d.homeDir, defaultCodexAuthFile(d))
  const seen = new Set<string>([defaultFile])
  for (const home of d.codexHomes) {
    const file = codexHomeAuthFile(d, home)
    if (seen.has(file)) continue
    seen.add(file)
    try {
      if (jsonFieldPresent(d.readFile(file), "tokens.access_token")) {
        out.push({
          endpoint: "openai",
          method: "oauth-bearer",
          origin: "codex",
          codexHome: file.slice(0, -"/auth.json".length),
          hint: `codex OAuth token in ${file}`,
        })
      }
    } catch (err) {
      if (!isMissingFile(err)) d.warn(`skipping ${file}: ${errText(err)}`)
    }
  }
}

function probeHermes(d: ResolvedDeps, out: DiscoveredCredential[]): void {
  const { path, shown } = hermesConfigFile(d)
  let raw: string
  try {
    raw = d.readFile(path)
  } catch (err) {
    if (!isMissingFile(err)) d.warn(`skipping ${shown}: ${errText(err)}`)
    return
  }
  for (const { key, endpoint } of HERMES_CONFIG_KEYS) {
    try {
      if (yamlKeyPresent(raw, key)) {
        out.push({
          endpoint,
          method: "api-key",
          origin: "hermes-config",
          hint: `${key} in ${shown}`,
        })
      }
    } catch (err) {
      d.warn(`skipping ${key} in ${shown}: ${errText(err)}`)
    }
  }
}

function probeEnv(d: ResolvedDeps, out: DiscoveredCredential[]): void {
  for (const { env, endpoint } of ENV_KEYS) {
    const value = d.env[env]
    if (value && value.trim().length > 0) {
      out.push({
        endpoint,
        method: "api-key",
        origin: "env",
        hint: `${env} in the environment`,
      })
    }
  }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

// ─────────────────────────────────────────────────────────────────────────
// IMPORT — materialize a discovered credential into a named auth profile.
//
// Discovery only LOCATES a credential; import wires a profile to the place it
// already lives (a login source, or a link to the key in the Hermes config).
// Only an environment variable, which has no lasting home to point at, is
// COPIED into agentproto's own storage. The two invariants that keep it
// money-safe:
//
//  - The method is bound by ORIGIN, never by caller input, so a subscription
//    bearer can never be materialized as an api-key (and vice-versa) — "never
//    mix a bearer into an api-key env". `createAuthProfile` also enforces the
//    method/source/credential exclusivity a second time.
//  - The COPY path reads the plaintext at the daemon ONLY to hand it straight
//    to `createAuthProfile`, which stores it and returns a fingerprint. The
//    secret is never placed in a return value or a log — fail loud (throw)
//    rather than proceed on anything ambiguous.
// ─────────────────────────────────────────────────────────────────────────

/** Raised when an import can't proceed (unknown origin/endpoint, or nothing to
 *  import). Distinct type so the MCP surface can map it to a clean error. */
export class CredentialImportError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "CredentialImportError"
  }
}

/** The source-backed origins and the spawn-valid `source` + endpoint each
 *  materializes as. `claude-code-oauth` resolves a fresh bearer at spawn;
 *  `codex` is an EXTERNAL file-based login the CLI reads itself — its
 *  source is verified (`verifyLocalLoginPresent`) but injects no bearer
 *  (session-spawn.ts external branch). */
const SOURCE_BACKED_ORIGINS: Record<string, { source: string; endpoint: string }> = {
  "claude-code": { source: "claude-code-oauth", endpoint: "anthropic" },
  codex: { source: "codex", endpoint: "openai" },
}

/** How a chosen `{ origin, endpoint }` becomes a profile. Discriminated: a
 *  `source`-backed oauth-bearer, an api-key LINKED to the file that holds it,
 *  or an api-key COPIED from the environment. */
export type ImportMaterialization =
  | { method: "oauth-bearer"; endpoint: string; source: string }
  | {
      method: "api-key"
      endpoint: string
      link: { via: "hermes"; key: string }
      /** @deprecated Read `link`: the key is not copied any more. Same content,
       *  kept for callers written when it was. */
      copy: { via: "hermes"; key: string }
    }
  | { method: "api-key"; endpoint: string; copy: { via: "env"; key: string } }

/**
 * Decide how to materialize a profile for a discovered `{ origin, endpoint }`.
 * PURE — no I/O, no secret. Throws {@link CredentialImportError} for an unknown
 * origin, or an endpoint that origin doesn't serve. The method is fixed by
 * origin here, which is what forbids a bearer↔api-key mix.
 */
export function planCredentialImport(
  origin: string,
  endpoint: string,
): ImportMaterialization {
  const wanted = endpoint.trim()
  const sourceBacked = SOURCE_BACKED_ORIGINS[origin]
  if (sourceBacked) {
    if (wanted && wanted !== sourceBacked.endpoint) {
      throw new CredentialImportError(
        `origin "${origin}" authenticates ${sourceBacked.endpoint}, not "${wanted}"`,
      )
    }
    return { method: "oauth-bearer", endpoint: sourceBacked.endpoint, source: sourceBacked.source }
  }
  if (origin === "env") {
    const entry = ENV_KEYS.find((e) => e.endpoint === wanted)
    if (!entry) {
      throw new CredentialImportError(
        `no known env var maps to endpoint "${wanted}" for origin "env"`,
      )
    }
    return { method: "api-key", endpoint: wanted, copy: { via: "env", key: entry.env } }
  }
  if (origin === "hermes-config") {
    const entry = HERMES_CONFIG_KEYS.find((h) => h.endpoint === wanted)
    if (!entry) {
      throw new CredentialImportError(
        `no known key of the Hermes config maps to endpoint "${wanted}"`,
      )
    }
    const located = { via: "hermes" as const, key: entry.key }
    return { method: "api-key", endpoint: wanted, link: located, copy: located }
  }
  throw new CredentialImportError(`unknown credential origin "${origin}"`)
}

/**
 * Resolve the plaintext for an api-key COPY. Returns a SECRET — the caller
 * hands it straight to `createAuthProfile` and never echoes it. Fails LOUD
 * ({@link CredentialImportError}) when the located value is absent/blank rather
 * than importing an empty credential.
 */
function resolveCopyValue(
  copy: { via: "env"; key: string },
  d: ResolvedDeps,
): string {
  const value = d.env[copy.key]?.trim()
  if (!value) {
    throw new CredentialImportError(`no ${copy.key} in the environment to import`)
  }
  return value
}

/** Default profile id for an import — `<origin>-<endpoint>` (both are
 *  slug-safe already). A caller may override. */
function defaultImportId(origin: string, endpoint: string): string {
  return `${origin}-${endpoint}`
}

export interface ImportCredentialArgs {
  /** Discovery origin to import from. */
  origin: string
  /** Billing endpoint to import (must be one the origin serves). */
  endpoint: string
  /** Optional explicit profile id; defaults to `<origin>-<endpoint>`. */
  id?: string
  /** Optional human label. */
  label?: string
  /** Codex only: import the login found in this home (absolute or `~/…`) as a
   *  profile carrying `codexHome`, instead of the default login. */
  codexHome?: string
  /** Origin `hermes-config` only: the profile already exists and holds its own
   *  copy of the key. Link it to the Hermes config in place (same id, label,
   *  curation and budget) and remove the copy. Refuses if the two keys differ. */
  replaceCopy?: boolean
}

/**
 * Import a discovered credential into a named auth profile end-to-end.
 *
 * Guards against fabricating a profile: it re-runs discovery and refuses unless
 * the requested `{ origin, endpoint }` is ACTUALLY present right now — discovery
 * having once located a value is not license to import it. Then materializes via
 * the single validated create path ({@link createAuthProfile}), stamping
 * `origin` so the UI can badge it. Returns the non-secret {@link
 * CreatedAuthProfile} (fingerprint, never the credential).
 *
 * `provisionDeps` is the profile/credential storage (a real keychain in prod, a
 * `MemoryStore` in tests); `ioDeps` is the discovery I/O (env / files /
 * keychain-read), injectable for the same reason.
 */
export async function importDiscoveredCredential(
  args: ImportCredentialArgs,
  provisionDeps: ProfileProvisionDeps,
  ioDeps: CredentialDiscoveryDeps = {},
): Promise<CreatedAuthProfile> {
  const plan = planCredentialImport(args.origin, args.endpoint)
  const codexHome = args.codexHome?.trim() || undefined
  if (codexHome !== undefined && args.origin !== "codex") {
    throw new CredentialImportError(`codexHome only applies to origin "codex", not "${args.origin}"`)
  }

  // Only import what discovery currently sees — never fabricate a profile.
  const discovered = discoverCredentials({
    ...ioDeps,
    ...(codexHome !== undefined ? { codexHomes: [...(ioDeps.codexHomes ?? []), codexHome] } : {}),
  })
  const wantedHome = codexHome !== undefined ? codexHomeAuthFile(resolveDeps(ioDeps), codexHome).slice(0, -"/auth.json".length) : undefined
  // The default home is reported by the default probe, without a `codexHome`.
  const wantsDefaultHome =
    wantedHome !== undefined &&
    expandHome(resolveDeps(ioDeps).homeDir, defaultCodexAuthFile(resolveDeps(ioDeps))) === `${wantedHome}/auth.json`
  const present = discovered.some(
    (c) =>
      c.origin === args.origin &&
      c.endpoint === plan.endpoint &&
      (wantedHome === undefined ||
        (wantsDefaultHome ? c.codexHome === undefined : c.codexHome === wantedHome)),
  )
  if (!present) {
    throw new CredentialImportError(
      `nothing to import — no ${args.origin} credential for ${plan.endpoint} was discovered`,
    )
  }

  const id = args.id?.trim() || defaultImportId(args.origin, plan.endpoint)
  const label = args.label?.trim()

  if (args.replaceCopy) {
    if (!("link" in plan)) {
      throw new CredentialImportError(`replacing a copy only applies to origin "hermes-config", not "${args.origin}"`)
    }
    const existing = await provisionDeps.getProfile(id)
    if (!existing || existing.origin !== args.origin || existing.endpoint !== plan.endpoint) {
      throw new CredentialImportError(`no profile "${id}" imported from ${args.origin} for ${plan.endpoint}`)
    }
    const d = resolveDeps(ioDeps)
    const { path, shown } = hermesConfigFile(d)
    let value: string | undefined
    try {
      value = readYamlKeyValue(d.readFile(path), plan.link.key)
    } catch (err) {
      throw new CredentialImportError(`cannot read ${shown} to link ${plan.link.key}: ${errText(err)}`)
    }
    return linkAuthProfile(id, hermesConfigRef(plan.link.key), value, provisionDeps)
  }

  const base: CreateAuthProfileInput = {
    id,
    endpoint: plan.endpoint,
    method: plan.method,
    origin: args.origin,
    ...(label ? { label } : {}),
  }

  if (plan.method === "oauth-bearer") {
    return createAuthProfile(
      { ...base, source: plan.source, ...(codexHome !== undefined ? { codexHome } : {}) },
      provisionDeps,
    )
  }
  if ("link" in plan) {
    return createAuthProfile({ ...base, linkedRef: hermesConfigRef(plan.link.key) }, provisionDeps)
  }
  // api-key COPY — resolve the plaintext at the daemon, hand it straight to the
  // store, never return it.
  const credential = resolveCopyValue(plan.copy, resolveDeps(ioDeps))
  return createAuthProfile({ ...base, credential }, provisionDeps)
}

function text(value: string | object): {
  content: Array<{ type: "text"; text: string }>
} {
  return {
    content: [
      {
        type: "text",
        text: typeof value === "string" ? value : JSON.stringify(value),
      },
    ],
  }
}

function errorText(message: string): {
  content: Array<{ type: "text"; text: string }>
  isError: true
} {
  return { content: [{ type: "text", text: message }], isError: true }
}

export function registerCredentialDiscoveryTools(server: McpServer): void {
  // ── auth_discover_credentials ─────────────────────────────────
  server.tool(
    "auth_discover_credentials",
    "Read-only scan of the known local credential locations (Claude Code's " +
      "Keychain/OAuth file, Codex login file, the Hermes `config.yaml`, " +
      "and the provider API-key env vars). Reports which credentials are " +
      "PRESENT and where they came from, so onboarding can offer to import one " +
      "you already have. Returns only non-secret provenance — `{ endpoint, " +
      "method, origin, hint }` — and NEVER the credential value; the `hint` is " +
      "a locator, not the secret. A malformed or unreadable source is skipped, " +
      "never fatal; a missing file is a normal 'not found'.",
    {},
    async () => {
      try {
        const warnings: string[] = []
        const codexHomes = (await listAuthProfiles()).flatMap((p) => (p.codexHome ? [p.codexHome] : []))
        const credentials = discoverCredentials({ warn: (m) => warnings.push(m), codexHomes })
        return text({
          credentials,
          ...(warnings.length ? { warnings } : {}),
        })
      } catch (err) {
        return errorText(`auth_discover_credentials failed: ${errText(err)}`)
      }
    },
  )
}
