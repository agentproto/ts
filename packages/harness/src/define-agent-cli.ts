import { spawn, type ChildProcess } from "node:child_process"
import { filterAgentEnv, resolveAgentEnvFilterMode, routeKeyNames } from "./agent-env-filter.js"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { devNull, tmpdir } from "node:os"
import { delimiter, dirname, isAbsolute, join } from "node:path"
import type { Readable } from "node:stream"
import { localServiceSettings } from "@agentproto/command-sandbox"
import { createDoctype } from "@agentproto/doctype"
import { agentCliFrontmatterSchema } from "./schema.js"
import {
  createAcpProtocolArm,
  createPlanModePermissionHandler,
  type AcpPermissionHandler,
  type RulesLook,
} from "./protocol/acp-client.js"
import { createPrintSession } from "./protocol/print-arm.js"
import { createProprietaryProtocolArm } from "./protocol/proprietary.js"
import { withAppSettingSources } from "./protocol/setting-sources.js"
import { composeSpawn, RuntimeConfigError } from "./manifest/compose.js"
import { resolveConfinedReadPaths, willConfineAgentCliSpawn, wrapAgentCliSpawn } from "./command-sandbox-wrap.js"
import {
  CHROME_HEADLESS_SHELL_INSTALL_HINT,
  findSandboxChromeHeadlessShell,
  sandboxChromeEnv,
  sandboxChromeGuidance,
} from "./sandbox-chrome.js"
import { CREDENTIAL_DATA_SUBDIR, claimStateHome, isolatedCredentialDataHome, prepareIsolatedStateHome, startOnStateHome } from "./state-home.js"
import { linkSharedToolCaches, sharedToolCachePaths } from "./shared-tool-caches.js"
import { recordSessionCachePaths } from "./session-cache-manifest.js"
import { agentCliSupportsHostContextIsolation, hostContextExcludes } from "./host-context.js"
import { resolveSmallModelEnv } from "./small-model.js"
import { appSessionEnv } from "./app-session-env.js"
import { assertAppSessionCredential, insideRoots, prepareAppSessionHome, type AppSessionHome } from "./app-session-home.js"
import {
  mergeOpencodePermission,
  OPENCODE_SPAWN_ENFORCED_POSTURES,
  opencodeBuiltinAgents,
  opencodePermissionForPosture,
  readOpencodeConfigs,
  withOpencodeAskLines,
  type OpencodeAskReport,
} from "./opencode-permission.js"
import { CODEX_CONFIG_ENV, codexGuardedPathConfig } from "./codex-shell-path.js"
import { applySessionSkills, readSessionSkillsMetadata } from "./session-skills.js"
import {
  NATIVE_MEMORY_DIR,
  nativeMemoryUnavailable,
  projectNativeMemory,
  readNativeMemorySnapshot,
  writeNativeMemorySnapshot,
} from "./native-memory.js"
import {
  assertNativeToolsOff,
  claudeWithoutNativeTools,
  codexHomeWithoutNativeTools,
  codexWithoutNativeTools,
  isOpencodeAgentWithoutNativeTools,
  opencodeWithoutNativeTools,
  withNativeToolsOffHint,
} from "./native-tools-off.js"
import { terminateChildTree } from "./process-tree.js"
import { assertStartTimeoutMs, createStartBudget, DEFAULT_START_TIMEOUT_MS } from "./start-timeout.js"
import { registerChildPid, unregisterChildPid } from "./child-registry.js"
import { installedProgram, operatorProgram } from "./user-program.js"
import { outsideHidden } from "./confined-node-paths.js"
import { findPinnedPackage, resolveInstalledLaunch, resolveNpxFastPath } from "./npx-fast-path.js"
import { resolveWindowsBatchSpawn, windowsBatchShellOption } from "./win32-spawn.js"
import {
  applyModelCommand,
  createArmSessionControls,
  parseStderrStreamError,
  promptTurn,
  type ArmSessionControls,
} from "./session-controls.js"
import type {
  AgentCliProgram,
  AgentCliClient,
  AgentCliDefinition,
  AgentCliHandle,
  AgentCliRuntime,
  AgentCliRuntimeSession,
  AgentCliStartOptions,
  SetModelResult,
  StreamEvent,
} from "./types.js"

export const defineHarness = createDoctype<AgentCliDefinition, AgentCliHandle>(
  {
    aip: 45,
    name: "agent-cli",
    readIdentity: (def) => def.id,
    validate(def: AgentCliDefinition) {
      const result = agentCliFrontmatterSchema.safeParse(def)
      if (!result.success) {
        throw new Error(
          `defineAgentCli (AIP-45): ${result.error.issues
            .map((i) => `${i.path.join(".")}: ${i.message}`)
            .join("; ")}`,
        )
      }

      const data = result.data

      if (data.protocol === "acp" && !data.acp) {
        throw new Error(
          "defineAgentCli (AIP-45): `acp` ref is required when protocol=acp",
        )
      }
      if (data.protocol === "mcp" && !data.mcp) {
        throw new Error(
          "defineAgentCli (AIP-45): `mcp` block is required when protocol=mcp",
        )
      }
      if (data.protocol === "proprietary" && !data.harness) {
        throw new Error(
          "defineAgentCli (AIP-45): `harness` package is required when protocol=proprietary",
        )
      }

      if (
        data.session?.mode === "resumable" &&
        data.capabilities?.resumable !== true
      ) {
        throw new Error(
          "defineAgentCli (AIP-45): session.mode=resumable requires capabilities.resumable: true",
        )
      }

      if (
        data.models?.apply === "arg" &&
        !data.models.bin_args_template?.length
      ) {
        throw new Error(
          "defineAgentCli (AIP-45): models.apply=\"arg\" requires models.bin_args_template",
        )
      }
    },
    build(def: AgentCliDefinition) {
      return { ...def } as AgentCliHandle
    },
  },
)

/**
 * A manifest `bin: "node"` means "run with the node that's driving THIS
 * process" (the daemon's own `process.execPath`), not "look up `node` on
 * the child's PATH". A bare `spawn("node", ...)` depends on PATH containing
 * a `node` entry — true in an interactive shell (nvm etc.) but NOT
 * guaranteed under launchd, which starts the daemon with a minimal PATH.
 * Resolving to `process.execPath` sidesteps PATH entirely for the one bin
 * value that always means "this runtime".
 *
 * `npx` / `npm` get the same treatment when possible: every Node install
 * layout (nvm, fnm, homebrew, system, Volta) ships them as siblings of the
 * `node` binary, so a daemon whose PATH lacks that dir (launchd again —
 * observed live 2026-08-30 as `spawn npx ENOENT` on a codex `agent_start`)
 * can still resolve them relative to its own `process.execPath`. Falls back
 * to the bare name (PATH lookup, prior behavior) when no sibling exists —
 * e.g. a trimmed container image exposing npx elsewhere on PATH.
 *
 * Every other bin (hermes, opencode, …) is left untouched — those are meant
 * to be resolved off PATH.
 */
export function resolveSpawnBin(
  bin: string,
  deps?: { execPath?: string; exists?: (p: string) => boolean },
): string {
  const execPath = deps?.execPath ?? process.execPath
  if (bin === "node") return execPath
  if (bin === "npx" || bin === "npm") {
    const exists = deps?.exists ?? existsSync
    const sibling = join(
      dirname(execPath),
      process.platform === "win32" ? `${bin}.cmd` : bin,
    )
    if (exists(sibling)) return sibling
  }
  return bin
}

/**
 * Ensure the running node binary's directory is on the child env's PATH.
 * Resolving `npx` to an absolute sibling path (above) is necessary but not
 * sufficient: npx is a `#!/usr/bin/env node` script, so its shebang — and
 * the `node` its target package's own bin shim execs — still resolve off
 * the CHILD's PATH. Under a launchd daemon whose PATH lacks the nvm bin
 * dir, an absolute-path npx would otherwise die right after spawn.
 * APPENDED, not prepended, so an operator-supplied PATH (opts.env) keeps
 * picking its own toolchain first; this only adds a fallback.
 */
function ensureExecDirOnPath(
  env: Record<string, string>,
  execPath: string = process.execPath,
): void {
  const execDir = dirname(execPath)
  const parts = (env.PATH ?? "").split(delimiter).filter(Boolean)
  if (parts.includes(execDir)) return
  env.PATH = [...parts, execDir].join(delimiter)
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

function deepMergeJson(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base }
  for (const [k, v] of Object.entries(over)) {
    const prev = out[k]
    out[k] = isPlainObject(prev) && isPlainObject(v) ? deepMergeJson(prev, v) : v
  }
  return out
}

/** `over` wins; when both parse as JSON objects they are deep-merged, else `over` replaces `base`. */
export function mergeJsonEnvValue(base: string, over: string): string {
  try {
    const a = JSON.parse(base) as unknown
    const b = JSON.parse(over) as unknown
    if (isPlainObject(a) && isPlainObject(b)) return JSON.stringify(deepMergeJson(a, b))
  } catch {
    // not JSON — fall through to replace
  }
  return over
}

/**
 * Append the spawned child's last stderr lines to a spawn failure. Without
 * this a CLI that dies before the protocol handshake (opencode exiting on a
 * config it cannot read, a missing binary, a rejected flag) surfaces only as
 * the transport's opaque "ACP connection closed", which names neither the
 * cause nor the harness. The tail is bounded (the driver already keeps the
 * last `STDERR_KEEP_LINES`); `cause` is preserved for programmatic callers.
 */
export function spawnErrorWithStderr(
  err: unknown,
  stderrLines: readonly string[],
  label: string,
  keep = 20,
): Error {
  const message = err instanceof Error ? err.message : String(err)
  const tail = stderrLines.slice(-keep).map(redactStderrLine).join("\n").trim()
  if (!tail) return err instanceof Error ? err : new Error(message)
  return new Error(
    `${message}\n--- ${label} stderr (last ${Math.min(stderrLines.length, keep)} lines) ---\n${tail}`,
    { cause: err },
  )
}

/** How long a failed start waits for the dead child's last stderr lines. A
 *  descendant that inherited the pipe can keep it open, hence the bound. */
const STDERR_DRAIN_MS = 1_000

/** How long a failed start waits for the protocol arm to close: an arm whose
 *  peer never answered may not answer its close either. */
const FAILED_START_CLOSE_MS = 5_000

function streamClosed(stream: Readable | null | undefined, timeoutMs: number): Promise<void> {
  if (!stream || stream.closed || stream.readableEnded) return Promise.resolve()
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer)
      stream.off("close", done)
      stream.off("end", done)
      resolve()
    }
    const timer = setTimeout(done, timeoutMs)
    stream.once("close", done)
    stream.once("end", done)
  })
}

/** Strip terminal escapes and the common credential shapes a CLI can print
 *  at startup. The tail is meant to explain a spawn failure, not to leak the
 *  operator's keys into a step error / transcript. */
export function redactStderrLine(line: string): string {
  return line
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "[REDACTED]")
    .replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]")
    .replace(
      /\b(api[_-]?key|authorization|x-api-key|access[_-]?token|refresh[_-]?token|token|secret|password)(\s*[:=]\s*)(["']?)[^\s"',;]+/gi,
      "$1$2$3[REDACTED]",
    )
}

export function createAgentCliRuntime(
  definition: AgentCliHandle,
): AgentCliRuntime {
  const driver = {
    /** `cleanups` collects what goes away with the session, or at once when it does not start. */
    async start(opts: AgentCliStartOptions | undefined, cleanups: Array<() => void>): Promise<AgentCliRuntimeSession> {
      // Before anything is spawned: a refusal must leave nothing to clean up.
      if (opts?.startTimeoutMs !== undefined) assertStartTimeoutMs(opts.startTimeoutMs)
      const cwd = opts?.cwd ?? process.cwd()
      // Read the override from the host, before applying per-session env.
      // Only replace the npm launcher; retain the harness's ACP flags.
      const opencodeBin = definition.id === "opencode" && definition.bin === "npx" && definition.bin_args?.[0] === "-y"
        ? process.env.AGENTPROTO_OPENCODE_BIN?.trim()
        : undefined
      if (opencodeBin && (!isAbsolute(opencodeBin) || (process.platform === "win32" && !/\.exe$/i.test(opencodeBin)))) {
        throw new Error("AGENTPROTO_OPENCODE_BIN must be an absolute path to the OpenCode executable (.exe on Windows)")
      }
      const resolvedBin = resolveSpawnBin(opencodeBin || definition.bin)
      // Compose final argv + env from the manifest + per-call config.
      // Mode patches and option patches land BEFORE the host-provided
      // env so an operator-set option can be observed by the CLI even
      // when the manifest also touches the same env key (operator
      // intent wins). Validation runs here too — a misconfigured
      // operator throws RuntimeConfigError before we exec anything.
      // `contextProfile` is the one decomposed axis that still has a
      // manifest-level spawn projection.  Preserve an explicit legacy mode
      // for backwards compatibility; otherwise select the declared context
      // mode (for example claude-code's `lean`) without overloading posture
      // or route into `config.mode` again.
      const contextMode = opts?.contextProfile
        ? (definition.modes ?? []).find(
            mode => mode.id === opts.contextProfile && mode.kind === "context",
          )
        : undefined
      const config =
        opts?.config?.mode || !contextMode
          ? opts?.config
          : { ...opts?.config, mode: contextMode.id }
      const composed = composeSpawn(
        opencodeBin ? { ...definition, bin_args: definition.bin_args!.slice(2) } : definition,
        config,
      )
      const ambientEnv = filterStringEnv(process.env)
      // The daemon's own keys that this spawn's route does not need. The
      // declared env (`opts.env`) and the mode's env come on top, untouched.
      {
        const subscriptions = definition.authSubscription === undefined ? [] : [definition.authSubscription].flat()
        const filtered = filterAgentEnv(ambientEnv, {
          mode: resolveAgentEnvFilterMode(),
          keep: [
            ...routeKeyNames(definition, {
              model: opts?.model,
              routeKey: opts?.auth?.setEnv || undefined,
              subscriptionEnv: subscriptions.flatMap(s => (s.setEnv ? [s.setEnv] : [])),
            }),
            ...(definition.gatewayAuth ? [definition.gatewayAuth.setEnv] : []),
          ],
        })
        if (filtered.flagged.length > 0) {
          // Names only, never values.
          console.warn(
            `[agent-cli] ${definition.id}: env filter ${filtered.mode}: ` +
              `${filtered.mode === "on" ? "removed" : "would remove"} ${filtered.flagged.length} variable(s): ${filtered.flagged.join(", ")}`,
          )
        }
        for (const k of Object.keys(ambientEnv)) delete ambientEnv[k]
        Object.assign(ambientEnv, filtered.env)
      }
      // An app's session does not follow the user's own settings of this CLI.
      const appHomeDecl = opts?.fsZones ? definition.appSessionHome : undefined
      for (const k of appHomeDecl?.unset ?? []) delete ambientEnv[k]
      const env: Record<string, string> = {
        ...ambientEnv,
        ...composed.env,
      }
      // Mode-declared env scrub (AgentCliMode.env_unset): delete AFTER the
      // ambient + mode/option env are merged but BEFORE the host-provided
      // opts.env. A gateway mode (e.g. claude-code's `moonshot`) declares
      // keys that must never reach a non-native Anthropic-compatible endpoint
      // — scrubbing here is the only point where the real key is actually
      // present (compose starts from `{}` and can't delete what isn't there).
      // opts.env is applied after so an operator who explicitly forwards a
      // scrubbed key takes responsibility for it (operator intent wins).
      for (const k of composed.envUnset) delete env[k]

      // `nativeTools: "none"` or `"web-search"`: refused here, before anything is created, when this exact harness cannot do it.
      const nativeTools = opts?.nativeTools
      const nativeToolsOff = nativeTools !== undefined
      if (nativeToolsOff) {
        const probe: Record<string, string> = { ...env, ...opts?.env }
        ensureExecDirOnPath(probe)
        // The copy that will run: an app's session starts the installed package, never the one in npm's cache.
        const installedBin = opts?.fsZones
          ? findPinnedPackage(resolvedBin, composed.binArgs, probe)?.installed?.bin
          : resolveNpxFastPath(resolvedBin, composed.binArgs, probe)?.bin
        assertNativeToolsOff(definition, { env: { ...process.env, ...probe }, ...(installedBin ? { installedBin } : {}) }, nativeTools)
      }
      const nativeToolsOffVia = nativeToolsOff ? definition.capabilities?.nativeToolsOff?.via : undefined

      // Deterministic billing-auth (AgentCliStartOptions.auth). MECHANICAL:
      // the runtime resolver already decided the provider, mode, env var to
      // SET, and vars to SCRUB — this driver imports no catalog/registry and
      // makes no policy choice, it just applies the resolved spec. EXPLICIT
      // credential selection, not scrub-by-absence: the credential is SET from
      // the resolver's named ref, never inferred from what's ambient.
      //
      // ENGAGE when the adapter enforces `always` (claude-code — every spawn,
      // preserving #312 fail-fast) OR the operator explicitly configured auth
      // (`explicit`). An unconfigured `when-configured` adapter (codex/hermes/
      // claude-sdk with no auth) does NOT engage → runs ambient, unchanged.
      const authSpec = opts?.auth
      // Names this spawn decided itself, as opposed to inheriting them. A CLI
      // that loads a dotenv file over its env must not undo these (see
      // `AgentCliStateHomeContext.pinnedEnv`). These may equal the ambient
      // value; every other write is found by comparing, before the spawn.
      const pinnedEnv = new Set<string>([
        ...Object.keys(composed.env),
        ...composed.envUnset,
        ...Object.keys(opts?.env ?? {}),
      ])
      let credentialDataDir: string | undefined
      // A gateway mode (moonshot/openrouter) or an explicit `auth_token`
      // option already injected ANTHROPIC_AUTH_TOKEN into composed.env for
      // Bearer auth against a non-Anthropic endpoint. Billing-auth
      // engagement must not run in that case: an `always`-enforcing adapter
      // (claude-code) would otherwise SET CLAUDE_CODE_OAUTH_TOKEN for
      // subscription mode alongside it — two credentials the claude binary
      // can't reconcile with a gateway ANTHROPIC_BASE_URL, and the resolved
      // spec's own conflictEnv scrub can't remove ANTHROPIC_AUTH_TOKEN
      // either (composed.env's own keys are protected from the blanket
      // scrub below, by design). The gateway's Bearer token wins outright —
      // skip engagement rather than let two auth mechanisms collide.
      //
      // Symmetric case: a `base_url` option (or gateway mode) can also be
      // set WITHOUT an `auth_token` — e.g. the caller forgot it, or it's
      // supplied a different way. `hasGatewayAuthToken` alone doesn't catch
      // this: `engageAuth` would still be true, and since the per-key scrub
      // loop below only deletes keys NOT already in `composed.env` (this
      // spawn's own base_url is protected there, by the same design as
      // above), nothing stops `env[authSpec.setEnv] = authSpec.credential`
      // from injecting a real Anthropic subscription credential
      // (CLAUDE_CODE_OAUTH_TOKEN) into a spawn whose ANTHROPIC_BASE_URL
      // points at a foreign host. An explicit gateway base_url must protect
      // against native creds leaking IN, exactly as an explicit gateway auth
      // token already protects against native creds leaking OUT — skip
      // engagement in both directions.
      const hasGatewayAuthToken = "ANTHROPIC_AUTH_TOKEN" in composed.env
      const hasGatewayBaseUrl = "ANTHROPIC_BASE_URL" in composed.env
      // A gateway route resolved BY THE RUNTIME couples its base_url with the
      // matching api-key credential in ONE spec — `authSpec.baseUrl` is set
      // ONLY on that path (resolveAuthSpec fills it exclusively in the gateway-
      // route branch, which forces api-key; a native/subscription spec never
      // carries a baseUrl). In that case the ANTHROPIC_BASE_URL now in
      // composed.env came from THIS very resolution — routed into the base_url
      // option alongside the credential — so engaging billing-auth is exactly
      // right: it injects the gateway bearer (ANTHROPIC_AUTH_TOKEN) that pairs
      // with it and scrubs the raw provider var. WITHOUT this the credential is
      // silently dropped (the `hasGatewayBaseUrl` skip below swallows it) and
      // the outbound request reaches the gateway UNAUTHENTICATED → the real
      // upstream 401s → "Authentication required" (the P0 bug). The skip guard
      // still fires for the DIFFERENT case it exists for: a base_url set
      // MANUALLY via option paired with a NATIVE spec (no `authSpec.baseUrl`),
      // where engaging would leak a native credential to a foreign host.
      const resolverCoupledGateway = authSpec?.baseUrl !== undefined
      const engageAuth =
        !!authSpec &&
        !hasGatewayAuthToken &&
        (resolverCoupledGateway || !hasGatewayBaseUrl) &&
        (authSpec.enforce === "always" || authSpec.explicit === true)
      if (opts?.appSession || opts?.fsZones) {
        // An app's session gets a closed list of the daemon's variables. What
        // the launch adds below, and `opts.env`, come on top of it.
        const kept = appSessionEnv(definition, {
          env: ambientEnv,
          model: config?.options?.model,
          routeKey: authSpec?.setEnv,
          accountChosen: engageAuth || authSpec?.explicit === true || hasGatewayAuthToken,
        })
        for (const key of Object.keys(env)) if (!Object.hasOwn(kept, key) && !Object.hasOwn(composed.env, key)) delete env[key]
      }
      if (authSpec && engageAuth) {
        // Scrub the conflicting credential(s)/toggles BEFORE setting this
        // mode's own credential. A key this spawn's own mode/option patch
        // explicitly SET (e.g. a gateway preset's ANTHROPIC_BASE_URL) wins
        // over the blanket scrub — composed.env is the record of keys this
        // spawn's own config explicitly assigned.
        for (const key of authSpec.unsetEnv) {
          if (!(key in composed.env)) delete env[key]
          pinnedEnv.add(key)
        }
        // File-based (external) subscription — codex: the CLI reads its
        // OWN local-login file (`~/.codex/auth.json`, …), so there is no bearer
        // to inject and no credential to fail-fast on. The scrub above (the
        // api-key vars) is the whole job: it stops a leftover OPENAI_API_KEY /
        // GEMINI_API_KEY from silently flipping the CLI to api-key billing under
        // a "subscription" label. Money-safe by construction — NOTHING is set
        // into any env var, so an OAuth bearer can never land in an api-key
        // channel. The host already verified the login is present (fail-loud)
        // before resolving this spec.
        // An external subscription stops here: the scrub above is the entire
        // effect (plus, for a profile with its own login home, pointing the
        // adapter's state-home env var at it: a path, never a secret). Only the
        // inject-a-credential path continues below.
        if (authSpec.externalCredential && authSpec.loginHome && definition.stateHome) {
          env[definition.stateHome.env] = authSpec.loginHome
        }
        if (!authSpec.externalCredential) {
        // Fail-fast: the credential is resolved by the HOST from a named
        // config/store ref, never read ambiently — if it didn't resolve,
        // refuse the spawn rather than silently falling back to another or an
        // ambient credential. Checked against the RESOLVED credential, not the
        // merged env, so an unrelated `opts.env` key can't paper over a
        // genuinely missing one. Message NAMES the fix instead of reciting
        // prose (kept short — the old wall-of-text overflowed the VS Code
        // notification box): when `neitherConfigured` is set, `mode` above is
        // an arbitrary fallback pick, not a real signal — a zero-credential
        // user must see BOTH paths, not just the one preference[0] happened
        // to land on (that was the bug: an api-key-only user told to buy a
        // subscription).
        // A resolved CREDENTIAL is what this path injects; the box-login
        // bridge marker (`authSpec.loginFile`, see
        // `AgentCliAuthSubscription.boxLogin`) means the credential is a FILE
        // the host already uploaded into the box — so there is no bearer to
        // inject and, deliberately, NO missing-credential fail-fast either:
        // the file beside the spawn is what bills. Only reachable when the
        // spec's runtime did not also set `externalCredential` (which stops
        // above) — the belt-and-braces that keeps a host/box version skew
        // from failing a spawn whose login file IS present. With NEITHER,
        // today's fail-loud behavior is untouched.
        if (authSpec.credential === undefined && !authSpec.loginFile) {
          const slug = definition.id
          const providerLabel = definition.provider ?? "<provider>"
          // Each path lists the exact commands, in order, that make the
          // host resolve a credential for this harness:
          // - subscription: `defaults.harnesses.<slug>.auth.source =
          //   "claude-code-oauth"` reads the local Claude Code login fresh on
          //   every spawn (so Claude Code must be installed and logged in);
          // - api-key: `auth provider set … --harness <slug>` stores the key
          //   AND writes `defaults.harnesses.<slug>.auth.mode = "api-key"`,
          //   without which the stored key is never consulted.
          // The host re-reads config.json on every spawn: no restart needed.
          const subscriptionSteps =
            `install Claude Code (\`npm i -g @anthropic-ai/claude-code\`), run \`claude\` once and log in, ` +
            `then run \`agentproto config set defaults.harnesses.${slug}.auth.source claude-code-oauth\``
          const apiKeyCommand = `\`agentproto auth provider set ${providerLabel} <api-key> --harness ${slug}\``
          const storeHint = authSpec.ignoredApiKeyInStore
            ? ` (providers.json already has a stored key for ${providerLabel}, ignored until ` +
              `\`agentproto config set defaults.harnesses.${slug}.auth.mode api-key\` turns it on)`
            : ""
          const shellNote = "API keys exported in your shell are never used."
          const supportsSub = !!definition.authSubscription
          const message =
            authSpec.neitherConfigured && supportsSub
              ? `agent-cli '${slug}': no billing credential configured. Set up one of:\n` +
                `  1. Subscription (Claude Pro/Max): ${subscriptionSteps}.\n` +
                `  2. API key: run ${apiKeyCommand}${storeHint}.\n` +
                shellNote
              : authSpec.mode === "subscription"
                ? `agent-cli '${slug}': subscription mode is configured but no subscription credential resolved. ` +
                  `To bill the Pro/Max subscription (not API credits): ${subscriptionSteps}. ${shellNote}`
                : `agent-cli '${slug}': no API key configured. Run ${apiKeyCommand}${storeHint}. ${shellNote}`
          throw new RuntimeConfigError("missing_auth_credential", "opts.auth.credential", message)
        }
        // Everything below is keyed to an INJECTED credential — a login-file
        // spawn has none and must not be steered into a login-less data home
        // (that would HIDE the very file this spawn bills through).
        if (authSpec.credential !== undefined) {
        env[authSpec.setEnv] = authSpec.credential
        pinnedEnv.add(authSpec.setEnv)
        if (authSpec.extraEnv) {
          for (const [key, value] of Object.entries(authSpec.extraEnv)) {
            // A mode (e.g. a lean context profile) may already carry a JSON config
            // under the same key; layer the credential's block over it rather
            // than clobbering it. Ambient env is never merged in.
            env[key] = key in composed.env ? mergeJsonEnvValue(composed.env[key]!, value) : value
            pinnedEnv.add(key)
          }
        }
        // A CLI whose own stored login (opencode's console account in its
        // data dir) overrides an env credential gets a login-less data dir
        // for exactly this credential-injecting spawn, so the credential it
        // was handed is the one that bills.
        if (definition.credentialDataHome && authSpec.isolateDataHome !== false && !appHomeDecl) {
          credentialDataDir = isolatedCredentialDataHome(opts?.configDir)
          env[definition.credentialDataHome.env] = credentialDataDir
        }
        }
        }
      }

      Object.assign(env, opts?.env ?? {})
      // Before anything reads the CLI's config files: from here on, an app's
      // session has its own (see `app-session-home.ts`).
      let appHome: AppSessionHome | undefined
      const mayRead = opts?.fsZones ? insideRoots([cwd, ...opts.fsZones.readOnly, ...opts.fsZones.writable]) : undefined
      if (appHomeDecl && mayRead) {
        assertAppSessionCredential(definition, { auth: authSpec, model: config?.options?.model, env, cwd, mayRead })
        const made = prepareAppSessionHome(appHomeDecl, opts?.configDir)
        appHome = made
        if (made.temporary) cleanups.push(() => rmSync(made.dir, { recursive: true, force: true }))
        Object.assign(env, appHome.env)
        credentialDataDir = definition.credentialDataHome && appHome.env[definition.credentialDataHome.env]
      }
      // After every env layer, so an inline config any of them carries (lean
      // mode, a console-org block, the host's own) is merged into — and a
      // `small_model` it already sets wins. See `small-model.ts`.
      const smallModelEnv = resolveSmallModelEnv(definition.smallModel, {
        model: config?.options?.model,
        ...(config?.options ? { options: config.options } : {}),
        env,
        cwd,
        ...(mayRead ? { mayRead } : {}),
      })
      if (smallModelEnv) Object.assign(env, smallModelEnv)
      // ── System-prompt channel (AgentCliDefinition.systemPrompt) ──────
      // `inline-config` layers the text into the CLI's inline JSON config env
      // var — AFTER the small-model pin above so this merge lands on the final
      // JSON. `shape: "file-list"` writes the text into the session's config
      // dir and appends that file's absolute path to the `key` array (opencode
      // concatenates `instructions` arrays across config layers, so an existing
      // array is extended, never replaced); no config dir ⇒ a private temp
      // dir. `shape: "text"` sets `key` to the text
      // itself, "\n\n"-joined after any existing string value (codex
      // `developer_instructions`) and needs no config dir. An unparseable
      // existing value is left untouched (same stance as `small-model.ts`: the
      // CLI complains about its own broken config) and the dropped text warned.
      // `env-file` writes the same file and points the declared env var at its
      // absolute path (hermes' agentproto plugin reads
      // `AGENTPROTO_SYSTEM_PROMPT_FILE`).
      const systemPromptDecl = definition.systemPrompt
      // ── AIP-72 native memory (section 9 inject, native-dir path) ──────
      // Decided here, before the system-prompt channel, because the fallback
      // rides that channel: a claude-code session whose auto memory is
      // readable gets the items projected into `<configDir>/memory` (below,
      // with the isolated settings.json); otherwise the digest joins the
      // system-prompt text. One channel per session, never both (rule 25).
      const memoryProjection = opts?.memoryProjection
      let projectNativeMemoryItems = false
      let memoryDigestFallback: string | undefined
      if (memoryProjection) {
        const unavailable =
          definition.id !== "claude-code" || definition.capabilities?.memory?.inject !== "native-dir"
            ? "this driver projects native memory for claude-code only"
            : nativeMemoryUnavailable({ cwd, env, ...(opts?.configDir ? { configDir: opts.configDir } : {}) })
        if (unavailable === undefined) {
          projectNativeMemoryItems = true
        } else {
          memoryDigestFallback = memoryProjection.digest
          console.warn(
            `[agent-cli] native memory not projected: ${unavailable}; ` +
              (memoryDigestFallback !== undefined && definition.systemPrompt
                ? "the digest rides the system prompt instead."
                : "no system-prompt digest either."),
          )
        }
      }
      // macOS sessions whose commands run under an OS sandbox (the daemon's
      // or the CLI's own) cannot start the system Chrome app: say what to use
      // instead, and say so loudly when no headless shell is installed.
      const chromeShell = findSandboxChromeHeadlessShell()
      const chromeGuidance = sandboxChromeGuidance({
        confined:
          definition.protocol !== "proprietary" &&
          (await willConfineAgentCliSpawn({ mode: opts?.commandSandbox, cwd, zones: opts?.fsZones })),
        ...(definition.ownSandbox ? { ownSandbox: true } : {}),
        shell: chromeShell,
      })
      if (chromeGuidance && !chromeShell) {
        console.warn(
          `[agent-cli] no chrome-headless-shell under ~/.agentproto/chrome-headless-shell: a sandboxed '${definition.id}' ` +
            `session on macOS has no Chrome it can run. Install it: ${CHROME_HEADLESS_SHELL_INSTALL_HINT}`,
        )
      }
      if (chromeGuidance && !definition.systemPrompt) {
        console.warn(
          `[agent-cli] '${definition.id}' runs under an OS sandbox on macOS but declares no system-prompt channel: ` +
            "the headless-Chrome instruction cannot be delivered (only the env vars are set).",
        )
      }
      const baseSystemPromptText =
        memoryDigestFallback !== undefined && definition.systemPrompt
          ? opts?.appendSystemPrompt !== undefined
            ? `${opts.appendSystemPrompt}\n\n${memoryDigestFallback}`
            : memoryDigestFallback
          : opts?.appendSystemPrompt
      const systemPromptText =
        chromeGuidance && definition.systemPrompt
          ? baseSystemPromptText
            ? `${baseSystemPromptText}\n\n${chromeGuidance}`
            : chromeGuidance
          : baseSystemPromptText
      // Write the system-prompt text to `<config dir>/agentproto-system-prompt.md`
      // — or a private temp dir when the host gave no config dir (removed
      // through `cleanups`) — and return the file's
      // absolute path. Shared by the `inline-config` file-list shape and the
      // `env-file` channel.
      const writeSystemPromptFile = (text: string): string => {
        const dir = opts?.configDir ?? mkdtempSync(join(tmpdir(), "agentproto-system-prompt-"))
        if (!opts?.configDir) cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
        mkdirSync(dir, { recursive: true })
        const file = join(dir, "agentproto-system-prompt.md")
        writeFileSync(file, text)
        return file
      }
      if (systemPromptText && systemPromptDecl?.via === "inline-config") {
        const isFileList = systemPromptDecl.shape === "file-list"
        let payload: string | undefined
        if (isFileList) {
          // The session's config dir when the host gave one; otherwise a
          // private temp dir — the runtime already counted on this channel
          // (no prefix fallback), so the text must land somewhere.
          payload = writeSystemPromptFile(systemPromptText)
        } else {
          payload = systemPromptText
        }
        if (payload !== undefined) {
          const prior = env[systemPromptDecl.env]
          let inline: Record<string, unknown> | undefined
          if (prior === undefined || prior === "") {
            inline = {}
          } else {
            try {
              const parsed: unknown = JSON.parse(prior)
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                inline = parsed as Record<string, unknown>
              }
            } catch {
              // Not JSON — leave the value for the CLI to complain about.
            }
            if (!inline) {
              // The runtime already skipped its prefix fallback for this
              // channel, so a dropped text must at least be said out loud.
              console.warn(
                `[agent-cli] system prompt: ${systemPromptDecl.env} is not a JSON object — ` +
                  "the AGENT.md system-prompt text is not delivered to this session.",
              )
            }
          }
          if (inline) {
            const existing = inline[systemPromptDecl.key]
            inline[systemPromptDecl.key] = isFileList
              ? Array.isArray(existing)
                ? [...existing, payload]
                : [payload]
              : typeof existing === "string" && existing.length > 0
                ? `${existing}\n\n${payload}`
                : payload
            env[systemPromptDecl.env] = JSON.stringify(inline)
          }
        }
      }
      // `env-file`: the same file the file-list shape writes, with the
      // declared env var set to its absolute path (hermes' agentproto plugin
      // reads `AGENTPROTO_SYSTEM_PROMPT_FILE`; one `hermes acp` process per
      // session, so the path always reaches the plugin). `maxChars` is the
      // runtime's budget to check BEFORE the spawn — never a driver-side
      // truncation (a silent cut would change the agent's instructions).
      if (systemPromptText && systemPromptDecl?.via === "env-file") {
        env[systemPromptDecl.env] = writeSystemPromptFile(systemPromptText)
      }
      // Some CLIs gate an interactive question tool (codex's
      // `request_user_input`) behind their own inline JSON config, and only
      // expose it through the held-permission channel. Merged after every
      // other inline-config writer so it lands on the final JSON, and WITHOUT
      // dropping keys already there (the system prompt above). See
      // `permissionHoldConfig`'s doc for the opt-in contract.
      const holdConfig = definition.permissionHoldConfig
      if (opts?.permissionHold && holdConfig) {
        const prior = env[holdConfig.env]
        let current: Record<string, unknown> | undefined
        if (prior === undefined || prior === "") {
          current = {}
        } else {
          try {
            const parsed: unknown = JSON.parse(prior)
            if (isPlainObject(parsed)) current = parsed
          } catch {
            // Not JSON: leave the value for the CLI to complain about.
          }
        }
        if (current) {
          env[holdConfig.env] = JSON.stringify(deepMergeJson(current, holdConfig.entries))
        } else {
          console.warn(
            `[agent-cli] permission-hold config: ${holdConfig.env} is not a JSON object: ` +
              "the permission-hold config entries are not delivered to this session.",
          )
        }
      }
      // opencode advertises no native `bypass`/`accept-edits`/`read-only`
      // mode, so the runtime's only path for those was the advisory prompt
      // preamble. Enforce them instead through the session's own inline
      // config (OPENCODE_CONFIG_CONTENT, the per-session top layer — the
      // user's opencode config files are never touched), the opencode
      // counterpart of claude-code's isolated `permissions.defaultMode`
      // below. Last inline-config write, so it lands on the final JSON. See
      // `opencode-permission.ts` for the mapping and its limits.
      const opencodePermission =
        definition.id === "opencode" ? opencodePermissionForPosture(opts?.posture) : undefined
      if (opencodePermission) {
        env.OPENCODE_CONFIG_CONTENT = mergeOpencodePermission(
          env.OPENCODE_CONFIG_CONTENT,
          opencodePermission,
          "OPENCODE_CONFIG_CONTENT",
        )
      }
      // The daemon's ask lines for an OpenCode session, written into the same inline config, after the posture, so they are the last layer. No line: the value is
      // not touched. The report rides on the session so its fiche can say what was written, what a `deny` kept out, and what could not be done.
      let nativeLinesReport: OpencodeAskReport | undefined
      const askKeys = definition.id === "opencode" ? opts?.nativeSettings?.permissions.ask : undefined
      if (askKeys && askKeys.length > 0) {
        const done = withOpencodeAskLines(env.OPENCODE_CONFIG_CONTENT, askKeys, readOpencodeConfigs(definition.smallModel?.userConfig, cwd, env, mayRead), opencodeBuiltinAgents(composed.binArgs, env))
        if (done.env !== undefined) env.OPENCODE_CONFIG_CONTENT = done.env
        nativeLinesReport = done.report
      }
      // The last layer of all: nothing written above can give a built-in tool back.
      if (nativeToolsOffVia === "opencode-config") opencodeWithoutNativeTools(env, (opts?.mcpServers ?? []).map(s => s.name))
      // After ALL env layers (ambient, mode/option patches, billing-auth,
      // opts.env) so the append lands on the final PATH — see the helper's
      // doc for why even an absolute-path npx needs this.
      ensureExecDirOnPath(env)
      // Pinned `npx -y pkg@x.y.z` already in the npx cache, or installed
      // globally at that version ⇒ exec that bin directly; npm's own pre-run tree scans made spawns wait minutes
      // behind unrelated disk load (see `resolveNpxFastPath`'s doc).
      // An app's session only ever runs the installed package.
      const installed = opts?.fsZones ? resolveInstalledLaunch(definition.id, resolvedBin, composed.binArgs, env) : undefined
      const npxFast = installed ?? resolveNpxFastPath(resolvedBin, composed.binArgs, env)
      // It does not read the operator's git config either, confined or not, and git
      // refuses to run when that file exists and is closed: give it an empty one.
      if ((opts?.appSession || opts?.fsZones) && opts.env?.GIT_CONFIG_GLOBAL === undefined) env.GIT_CONFIG_GLOBAL = devNull
      if (npxFast && "binDir" in npxFast && npxFast.binDir) {
        // Runs AFTER ensureExecDirOnPath, so this only adds to its append —
        // matches what npx itself would have put first on the child's PATH.
        env.PATH = [npxFast.binDir, ...(env.PATH ?? "").split(delimiter).filter(Boolean)].join(delimiter)
      }
      const spawnBin = npxFast?.bin ?? resolvedBin
      let spawnArgs = npxFast?.args ?? composed.binArgs
      // `systemPrompt.via: "argv"`: the flag rides THIS process's argv, so it
      // lands on every spawn — a native-resume cold start recomposes bin_args
      // the same way, so resume is covered by construction. A `proprietary`
      // arm builds its own argv in its client (pi's `client.ts`) and is handed
      // the text through `connect` below instead; it never spawns here.
      if (
        systemPromptText &&
        systemPromptDecl?.via === "argv" &&
        definition.protocol !== "proprietary"
      ) {
        spawnArgs = [...spawnArgs, systemPromptDecl.flag, systemPromptText]
      }
      // Win32 batch-file shims (see `win32-spawn.ts`'s module doc — recap
      // point 10, the Windows-host device-sandbox `spawn EINVAL`): rewrite
      // npm `.cmd` shims to their real node entry (preferred, stays
      // shell:false) BEFORE the arms spawn, so both arms inherit a clean
      // argv; whatever still ends in `.cmd`/`.bat` gets `shell: true`
      // inside the arm via `windowsBatchShellOption`.
      const batchRewrite = resolveWindowsBatchSpawn(spawnBin, spawnArgs)
      const finalBin = batchRewrite?.bin ?? spawnBin
      const finalArgs = batchRewrite?.args ?? spawnArgs

      // Exact-file read grant (`AgentCliStartOptions.additionalReadPaths`):
      // the runtime hands down the exact AGENTS.md path(s) an inherited
      // pointer prompt names (see `session-spawn.ts`'s
      // `additionalReadPathsForAgentsMd`). Derive the child env var adapters
      // read (`AGENTPROTO_ADDITIONAL_READ_PATHS`, a JSON array) HERE, from
      // this one option as the single authority, so BOTH arms — ACP and
      // print — carry it. Read-only by contract; nothing here widens writes.
      if (opts?.additionalReadPaths?.length) {
        env.AGENTPROTO_ADDITIONAL_READ_PATHS = JSON.stringify(opts.additionalReadPaths)
      }

      // claude-code's ACP wrapper never reads `--permission-mode` from argv
      // (the `bin_args_append` above is a no-op against it) — it resolves
      // `permissions.defaultMode` exclusively via `CLAUDE_CONFIG_DIR`/
      // `<cwd>/.claude/settings(.local).json`, merged through the SDK's
      // `resolveSettings`. Point a per-session `CLAUDE_CONFIG_DIR` at a
      // throwaway temp dir carrying just that one field, so a non-default
      // requested mode (e.g. "plan") actually takes effect without ever
      // touching the target repo's own `.claude` directory. A repo that
      // commits its own escalated `permissions.defaultMode` can still
      // defeat this (see resolveClaudeCodePermissionMode's doc) — that's a
      // documented limitation, not a bug in this override.
      const permissionMode = resolveClaudeCodePermissionMode(
        definition,
        opts?.posture,
        config?.mode,
      )
      // Isolation from ambient config must NOT be conditional on a
      // requested posture/mode — a caller that never passes `posture` (the
      // common case: `agent_start` / `spawnAgentSession` with no opinion on
      // permission posture) used to get NO `CLAUDE_CONFIG_DIR` override at
      // all, so the child inherited the DAEMON's own `process.env` and,
      // through it, the operator's real `~/.claude.json` — including every
      // globally-registered MCP server (e.g. an `agentproto` MCP entry
      // pointing right back at this same daemon's `agent_start`, letting an
      // unscoped one-shot worker spawn further unscoped children on its
      // own). Confirmed in production 2026-08-07: a batch worker
      // (`pmlegalhub/tools/fiches/run-lane.sh`) self-spawned dozens of
      // uncontrolled child sessions this way. Verified by reading
      // `@anthropic-ai/claude-agent-sdk`'s bundled `sdk.mjs` directly: the
      // SDK resolves its GLOBAL config file (the one carrying `mcpServers`)
      // as `$CLAUDE_CONFIG_DIR/.claude.json` (falling back to
      // `$CLAUDE_CONFIG_DIR/.config.json` if present) — never the real
      // `~/.claude.json` once `CLAUDE_CONFIG_DIR` is set to anything else.
      // So isolating every claude-code spawn through this path, regardless
      // of whether a posture/mode was requested, closes the leak; only the
      // settings.json CONTENT (permissions.defaultMode) stays conditional
      // on `permissionMode` actually resolving to something.
      const isolateClaudeCodeConfig = definition.id === "claude-code"
      // Hoisted out of the `if` below so it's visible to the commandSandbox
      // wrap further down: bwrap's `--tmpfs /tmp` (`command-sandbox.ts`)
      // would otherwise HIDE this dir on Linux since it's mkdtemp'd under
      // `os.tmpdir()` BEFORE the confined spawn — it must ride along as an
      // extraWritePaths entry, not rely on the workspace bind.
      let claudeConfigDir: string | undefined
      // The projected native memory dir, a confined-spawn write path like
      // the session skills dir.
      let nativeMemoryWritePath: string | undefined
      if (isolateClaudeCodeConfig) {
        // `opts.configDir` (AgentCliStartOptions.configDir) makes the
        // isolated dir PERSISTENT instead of throwaway: the caller picks a
        // stable path (the daemon keys it per session lineage) so the SDK's
        // own conversation store — `projects/<cwd-slug>/<uuid>.jsonl`, the
        // thing `resumeSessionId` needs to find — survives adapter respawns.
        // A fresh mkdtemp per spawn is why a reaped-then-resumed session
        // used to lose native resume: the transcript sat in the previous
        // process's temp dir, and the new one minted an empty dir. The
        // isolation content below is written either way — the ISOLATION
        // invariant lives in the files, not in the dir being temporary.
        if (opts?.configDir) {
          claudeConfigDir = opts.configDir
          mkdirSync(claudeConfigDir, { recursive: true })
        } else {
          claudeConfigDir = mkdtempSync(
            join(tmpdir(), "agentproto-claude-config-"),
          )
        }
        // Explicit empty `mcpServers` rather than just leaving the global
        // config file absent — an absent file falls back to whatever the
        // SDK treats as "fresh install" defaults, which is unspecified and
        // could change; writing it makes the isolation load-bearing on our
        // own content, not on unverified fallback behavior. On a REUSED
        // persistent dir, preserve the SDK's own accumulated state (project
        // trust, onboarding flags — it rewrites this file itself) but
        // RE-ASSERT `mcpServers: {}` every spawn: a session that ran
        // `claude mcp add` mid-conversation must not smuggle that server
        // back into its next respawn — same ambient-leak surface the
        // temp-dir isolation closed (#824).
        const globalConfigPath = join(claudeConfigDir, ".claude.json")
        let priorGlobalConfig: Record<string, unknown> = {}
        try {
          const parsed: unknown = JSON.parse(readFileSync(globalConfigPath, "utf8"))
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            priorGlobalConfig = parsed as Record<string, unknown>
          }
        } catch {
          // absent or unparseable — start from the empty baseline
        }
        writeFileSync(
          globalConfigPath,
          JSON.stringify({ ...priorGlobalConfig, mcpServers: {} }),
        )
        // Isolating CLAUDE_CONFIG_DIR also shadows the operator's real
        // `~/.claude/settings.json` — including `attribution`, the key an
        // operator sets to suppress Claude Code's own default "🤖 Generated
        // with Claude Code" PR-body footer / `Co-authored-by: Claude` commit
        // trailer. A spawned session has no ambient settings.json to fall
        // back to at all once isolated, so it reverts to those CLI defaults
        // regardless of what's configured globally — confirmed on
        // agentproto/ts PR #837, opened after this isolation went
        // unconditional (#824), which carried the footer despite the
        // spawning operator's global settings disabling it. Bake the
        // suppression into every isolated settings.json unconditionally
        // rather than reading the real file back in: that would reopen
        // exactly the ambient-leak surface this isolation exists to close,
        // and make spawn output depend on whatever happens to be in the
        // runner's home dir.
        const isolatedSettings: Record<string, unknown> = {
          attribution: { commit: "", pr: "", sessionUrl: false },
        }
        const isolatedPermissions: Record<string, unknown> = {}
        if (permissionMode) isolatedPermissions.defaultMode = permissionMode
        if (opts?.fsZones?.writable.length) {
          // The OS sandbox already allows these; registering them keeps the
          // harness from prompting on (or refusing) a write it can't tell is
          // in-bounds — the run workspace sits outside the app-dir cwd.
          isolatedPermissions.additionalDirectories = opts.fsZones.writable
        }
        if (opts?.permissionAllow?.length) {
          isolatedPermissions.allow = [...opts.permissionAllow]
        }
        if (Object.keys(isolatedPermissions).length > 0) {
          isolatedSettings.permissions = isolatedPermissions
        }
        if (opts?.isolateHostContext) {
          isolatedSettings.claudeMdExcludes = hostContextExcludes(cwd)
        }
        // Host-projected PreCompact hook: synchronous (Claude Code awaits it
        // before compacting) and `auto` only, a `/compact` the daemon sends
        // already checkpoints first. The file is rewritten whole at each
        // spawn, so a spawn without the option carries no hook.
        if (opts?.preCompactCommand) {
          isolatedSettings.hooks = {
            PreCompact: [
              { matcher: "auto", hooks: [{ type: "command", command: opts.preCompactCommand, timeout: 30 }] },
            ],
          }
        }
        // Pin the auto-memory dir inside the config dir (E62 run 8: the
        // setting replaces the git-root slug dir from any cwd), so the
        // projection never has to re-derive the CLI's path rule.
        // Only a spawn that carries a projection pins the dir: the runtime
        // recomputes it on every respawn of a memory-enabled lineage
        // (restart and lazy resume included), so a spawn without one has
        // memory off and must not read the stale projected items.
        const nativeMemoryDir = projectNativeMemoryItems ? join(claudeConfigDir, NATIVE_MEMORY_DIR) : undefined
        if (nativeMemoryDir) {
          isolatedSettings.autoMemoryDirectory = nativeMemoryDir
          nativeMemoryWritePath = nativeMemoryDir
        } else if (opts?.disableNativeMemory === true && !memoryProjection) {
          // Unbound session, operator asked for no private notes: a lesson the
          // harness would file in a dir that dies with the session goes
          // through the shared memory tools instead.
          isolatedSettings.autoMemoryEnabled = false
        }
        writeFileSync(
          join(claudeConfigDir, "settings.json"),
          JSON.stringify(isolatedSettings),
        )
        if (nativeMemoryDir && memoryProjection) {
          // Project, then persist the snapshot beside the session cache
          // manifest; the daemon diffs against it at turn end and exit.
          // Additive like skills: a failed write warns, never sinks the spawn.
          try {
            const prior = readNativeMemorySnapshot(claudeConfigDir)
            const snapshot = projectNativeMemory(nativeMemoryDir, memoryProjection.items, prior ? { prior } : {})
            writeNativeMemorySnapshot(claudeConfigDir, snapshot)
          } catch (err) {
            console.warn(
              `[agent-cli] native memory: projection into ${nativeMemoryDir} failed: ${
                err instanceof Error ? err.message : String(err)
              }`,
            )
          }
        }
        env.CLAUDE_CONFIG_DIR = claudeConfigDir
      }

      // ── Per-session skill delivery (skill imports) ──────────────────
      // Copy each resolved imported skill into the session's isolated config
      // dir where this adapter's harness discovers it natively. The location
      // (and any env var naming it) comes from the manifest's
      // `metadata.sessionSkills`; an adapter without it gets no delivery.
      // Base dir: the claude-code isolation dir when that exists (its
      // `CLAUDE_CONFIG_DIR` IS the session dir), else the caller's
      // `opts.configDir` (the daemon always passes one for a real spawn).
      const sessionSkillsMeta = readSessionSkillsMetadata(definition.metadata)
      const sessionSkillsBase = claudeConfigDir ?? opts?.configDir
      let sessionSkillsTargetDir: string | undefined
      if (sessionSkillsMeta && opts?.sessionSkills?.length && sessionSkillsBase) {
        const applied = applySessionSkills({
          skills: opts.sessionSkills,
          meta: sessionSkillsMeta,
          baseDir: sessionSkillsBase,
          env,
        })
        sessionSkillsTargetDir = applied.targetDir
        // Delivery is additive — a single broken skill must not sink the spawn.
        for (const warning of applied.warnings) {
          console.warn(`[agent-cli] session skills: ${warning}`)
        }
      }

      // A CLI that keeps mutable state under `$HOME` (codex: `~/.codex`) can't
      // start once the OS sandbox denies `$HOME` — give a confined spawn its
      // own home instead of opening the operator's (see `state-home.ts`).
      const extraWritePaths = claudeConfigDir ? [claudeConfigDir] : []
      if (credentialDataDir) extraWritePaths.push(credentialDataDir)
      if (appHome?.temporary) extraWritePaths.push(appHome.dir)
      if (sessionSkillsTargetDir) extraWritePaths.push(sessionSkillsTargetDir)
      if (nativeMemoryWritePath) extraWritePaths.push(nativeMemoryWritePath)
      // #3164: an app-boundary spawn denies all of $HOME, but every real
      // spawn hands the adapter an isolated configDir under
      // `~/.agentproto/adapter-config/<sessionId>` (its native conversation
      // store, settings, skill links). For adapters that are not claude-code
      // it was never granted, so the confined harness died on EPERM before
      // the ACP handshake and the session ended with no output. Grant that
      // dir as writable — and only that dir, never the whole home — on a
      // confined spawn. Dedupe against a claudeConfigDir that names the same
      // path so we never emit a duplicate bind.
      // A confined spawn denies `$HOME`, but some CLIs still READ their own
      // global config at startup (opencode: ~/.config/opencode, even with
      // OPENCODE_CONFIG_CONTENT set). Those are adapter-declared, READ-only
      // grants, never writes; mutable state belongs in `stateHome`.
      const extraReadPaths = [
        ...(appHome ? [] : resolveConfinedReadPaths(definition.confinedReadPaths, undefined, env)),
        ...(opts?.additionalReadPaths ?? []),
        ...outsideHidden(installed?.readPaths ?? [], opts?.fsZones?.hidden),
      ]
      let confinedSpawn: boolean | undefined
      const willConfine = async (): Promise<boolean> =>
        (confinedSpawn ??=
          definition.protocol !== "proprietary" &&
          (await willConfineAgentCliSpawn({ mode: opts?.commandSandbox, cwd, zones: opts?.fsZones })))
      // The CLI's own login instead of the bearer read out of it (see
      // `AgentCliAuthSubscription.nativeLogin`). Decided here, once it is known
      // whether this spawn can reach that login. A bearer the caller set
      // itself in `opts.env` is not ours to remove.
      const usesOwnLogin =
        authSpec?.nativeLogin !== undefined &&
        engageAuth &&
        !(authSpec.setEnv in (opts?.env ?? {})) &&
        !(await willConfine())
      if (usesOwnLogin && authSpec?.nativeLogin) {
        delete env[authSpec.setEnv]
        for (const [key, value] of Object.entries(authSpec.nativeLogin.env)) {
          env[key] = value
          pinnedEnv.add(key)
        }
      }
      // Which copy of the CLI runs (`AgentCliDefinition.userProgram`): the
      // user's own on the CLI's own login, the wrapper's everywhere else.
      let program: AgentCliProgram | undefined
      const userProgram = definition.userProgram
      if (userProgram) {
        const named =
          env[userProgram.env]?.trim() || (usesOwnLogin ? process.env[userProgram.env]?.trim() : undefined)
        if (named) {
          program = await operatorProgram(userProgram, named, env)
          env[userProgram.env] = named
        } else if (usesOwnLogin && !nativeToolsOff) {
          program = await installedProgram(userProgram, env)
          if (program.source !== "bundled") env[userProgram.env] = program.path
        } else {
          program = {
            source: "bundled",
            reason: nativeToolsOff
              ? "no-native-tools"
              : (await willConfine())
                ? "confined"
                : hasGatewayAuthToken || hasGatewayBaseUrl || resolverCoupledGateway
                  ? "gateway"
                  : authSpec?.mode === "api-key"
                    ? "api-key"
                    : "not-own-login",
          }
        }
        if (program.source !== "bundled") pinnedEnv.add(userProgram.env)
        console.info(
          `[agent-cli] ${definition.id}: ` +
            (program.source === "bundled"
              ? `runs the copy of ${userProgram.label} shipped with its wrapper (${program.reason})`
              : `runs ${userProgram.label} ${program.version} at ${program.path} (${program.source})`),
        )
      }
      // Never let a Seatbelt-confined agent launch the macOS system Chrome
      // bundle (it aborts in TransformProcessType under the profile and pops
      // a crash dialog). Point Chrome consumers at the already-downloaded
      // chrome-headless-shell and grant its directory read access.
      const sandboxChrome = sandboxChromeEnv({
        confined: await willConfine(),
        env,
        ...(definition.ownSandbox ? { ownSandbox: true } : {}),
      })
      if (Object.keys(sandboxChrome.env).length > 0) Object.assign(env, sandboxChrome.env)
      extraReadPaths.push(...sandboxChrome.readPaths)
      // #3164 (cont.): on a confined spawn, grant the isolated adapter-config
      // dir as a writable bind. Gate on confinement so an unconfined adapter
      // keeps its existing "configDir is ignored" contract. bwrap binds an
      // extra write path with --bind-try, which silently skips a missing
      // directory, so create it here — but only when it will actually be used.
      if (opts?.configDir && !extraWritePaths.includes(opts.configDir) && (await willConfine())) {
        try {
          mkdirSync(opts.configDir, { recursive: true })
        } catch {
          // Best-effort: an uncreatable dir just stays unusable.
        }
        extraWritePaths.push(opts.configDir)
      }
      if (definition.confinedWritePaths?.length && (await willConfine())) {
        for (const p of resolveConfinedReadPaths(definition.confinedWritePaths, undefined, env)) {
          if (extraWritePaths.includes(p)) continue
          // bwrap binds with --bind-try, which skips a source missing on the
          // host: create it (best-effort) so the grant never silently vanishes.
          try {
            mkdirSync(p, { recursive: true })
          } catch {
            // An uncreatable dir just stays unusable.
          }
          extraWritePaths.push(p)
        }
      }
      const stateHome =
        nativeToolsOffVia === "codex-config"
          ? codexHomeWithoutNativeTools(definition.stateHome ?? { env: "CODEX_HOME", defaultDir: ".codex" })
          : definition.stateHome
      let started = false
      let releaseStateHome = async (): Promise<void> => {}
      if (stateHome && (stateHome.isolate === "always" || (await willConfine()))) {
        // Before the reuse below stops what the previous spawn left there.
        const claim = opts?.configDir ? claimStateHome(opts.configDir) : undefined
        for (const name of new Set([...Object.keys(env), ...Object.keys(process.env)])) {
          if (env[name] !== process.env[name]) pinnedEnv.add(name)
        }
        pinnedEnv.add(stateHome.env)
        const isolated = await prepareIsolatedStateHome(stateHome, {
          ...(opts?.configDir ? { configDir: opts.configDir } : {}),
          env,
          pinnedEnv,
        }).catch((err: unknown) => {
          claim?.end(false)
          throw err
        })
        Object.assign(env, isolated.env)
        env[stateHome.env] = isolated.dir
        extraWritePaths.push(...isolated.writePaths)
        extraReadPaths.push(...isolated.readPaths)
        if (opts?.configDir && stateHome.disposable) recordSessionCachePaths(opts.configDir, stateHome.disposable)
        releaseStateHome = async () => {
          // A restart starts the new spawn on this home before it closes the
          // old one: what runs there now belongs to the new spawn.
          if (claim && !claim.isLatest()) return
          try {
            await stateHome.release?.(isolated.dir)
            // No host dir means nothing can resume from it, and it may hold a
            // derived config: remove it with the session.
            if (isolated.temporary && stateHome.isolate === "always") {
              rmSync(isolated.dir, { recursive: true, force: true })
            }
          } catch (err) {
            console.warn(
              `[agent-cli] ${definition.id}: could not release ${isolated.dir}: ` +
                `${err instanceof Error ? err.message : String(err)}`,
            )
          }
          claim?.end(started)
        }
      }
      // Codex's login shell would put the real tools back ahead of the command
      // guard's shims. Last inline-config write, and after the state home: the
      // config file it reads is the one this spawn will use.
      const codexConfig = definition.id === "codex" ? codexGuardedPathConfig(opts?.env, env) : undefined
      if (codexConfig !== undefined) env[CODEX_CONFIG_ENV] = codexConfig
      // Codex knows its workspace by its real path: a link to it reads as another directory.
      const sessionCwd = nativeToolsOffVia === "codex-config" ? realpathSync(cwd) : cwd
      if (nativeToolsOffVia === "codex-config") codexWithoutNativeTools(env, sessionCwd)
      // The isolated credential data home is inherited by everything the
      // agent runs, so a tool deriving its cache from it (pnpm's store) would
      // build a fresh one per session. Link those caches back to the
      // operator's location (unconfined spawns only, see
      // `shared-tool-caches.ts`), and record every cache path of the dir so
      // session GC can reclaim them once the session is dead.
      if (credentialDataDir && definition.credentialDataHome) {
        const dataEnv = definition.credentialDataHome.env
        // `opts.env` may have re-pointed the var; then the dir is not in use.
        if (env[dataEnv] === credentialDataDir && !(await willConfine())) {
          linkSharedToolCaches({ dir: credentialDataDir, envVar: dataEnv, ambientEnv: process.env })
        }
        if (opts?.configDir) {
          recordSessionCachePaths(
            opts.configDir,
            [...sharedToolCachePaths(dataEnv), ...(definition.credentialDataHome.disposable ?? [])].map(
              p => `${CREDENTIAL_DATA_SUBDIR}/${p}`,
            ),
          )
        }
      }

      // `fsZones.localPorts` closes this machine's own addresses. Judged on the
      // env the child really gets, inherited variables included: a proxy or a
      // model served here would only fail later, with no clear reason.
      const local = opts?.fsZones?.localPorts ? localServiceSettings(env) : []
      if (local.length > 0) {
        await releaseStateHome()
        throw new Error(
          `agent-cli '${definition.id}': not started: this machine's own addresses are closed to this session, and ` +
            `${local.join(", ")} (from the daemon's environment or the launch) sends it to one of them.`,
        )
      }

      // The print arm spawns a fresh subprocess per turn — no
      // long-lived child, no AgentCliClient connect/events cycle.
      // Short-circuit here so buildProtocolArm is never called for it.
      if (definition.protocol === "print") {
        // Derived-from-model guard, print flavor: hand the arm the
        // explicitly requested model so it can abort a turn whose wire
        // `start` event names a DIFFERENT model — jcode's CLI silently
        // falls back to its own default on an unknown `--model` id, which
        // for a derived-from-model adapter is a different provider on a
        // different bill (same contract as the ACP-arm guard below; see
        // PrintArmOptions.expectedModel).
        const printModel = config?.options?.model
        const session = createPrintSession({
          bin: finalBin,
          baseArgs: finalArgs,
          cwd,
          env,
          ...(opts?.resumeSessionId
            ? { resumeSessionId: opts.resumeSessionId }
            : {}),
          ...(opts?.mcpServers ? { mcpServers: opts.mcpServers } : {}),
          printConfig: definition.print,
          commandSandbox: opts?.commandSandbox,
          ...(opts?.commandSandboxWrites ? { commandSandboxWrites: opts.commandSandboxWrites } : {}),
          ...(opts?.commandSandboxUnreadable ? { commandSandboxUnreadable: opts.commandSandboxUnreadable } : {}),
          ...(opts?.fsZones ? { fsZones: opts.fsZones } : {}),
          ...(extraWritePaths.length ? { extraWritePaths } : {}),
          // READ-only grants, see the ACP arm's wrapAgentCliSpawn call.
          ...(extraReadPaths.length ? { extraReadPaths } : {}),
          ...(definition.routeSelection === "derived-from-model" && printModel
            ? { expectedModel: String(printModel) }
            : {}),
        })
        started = true
        if (!stateHome) return session
        const { close } = session
        // Not a copy: `sessionId` is a getter, filled in by the first turn.
        return Object.assign(session, {
          async close() {
            try {
              await close.call(session)
            } finally {
              await releaseStateHome()
            }
          },
        })
      }

      // `proprietary` arms are not guaranteed to own a subprocess at all
      // (e.g. an in-process SDK integration) — `buildProtocolArm` decides
      // per-protocol whether `child` is required. Skip the spawn entirely
      // for `proprietary` so an in-process arm pays no subprocess cost.
      let child: ChildProcess | undefined
      const stderrBuf: string[] = []
      // Live subscribers to the child's stderr lines — `promptTurn` attaches
      // one for the duration of a turn to surface provider errors that exist
      // only on stderr (opencode's silent `stream error` retry loop). Set
      // below; empty for arms that spawn no child.
      const stderrLineListeners = new Set<(line: string) => void>()
      if (definition.protocol !== "proprietary") {
        // OS-level confinement (`AgentCliStartOptions.commandSandbox`):
        // wraps THIS spawn's argv through the same Seatbelt/bwrap backends
        // `command_execute` already uses (`@agentproto/command-sandbox`),
        // so the adapter's own process tree — not just its reported tool
        // calls — is denied out-of-workspace reads/writes. Off by default;
        // see `wrapAgentCliSpawn`'s doc for the fail-closed contract.
        const [execBin, execArgs] = await wrapAgentCliSpawn(
          finalBin,
          finalArgs,
          {
            mode: opts?.commandSandbox,
            ...(opts?.commandSandboxWrites ? { writeScope: opts.commandSandboxWrites } : {}),
            ...(opts?.commandSandboxUnreadable ? { unreadable: opts.commandSandboxUnreadable } : {}),
            cwd,
            ...(opts?.fsZones ? { zones: opts.fsZones } : {}),
            ...(extraWritePaths.length ? { extraWritePaths } : {}),
            // READ-only exceptions to the confinement boundary, never
            // writes: adapter-declared config paths + exact-file grants.
            ...(extraReadPaths.length ? { extraReadPaths } : {}),
            label: definition.id,
            path: env.PATH,
          },
        ).catch(async (err: unknown) => {
          await releaseStateHome()
          throw err
        })
        const spawned = spawn(execBin, execArgs, {
          cwd,
          env,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          signal: opts?.signal,
          // Win32: a `.cmd`/`.bat` bin that `resolveWindowsBatchSpawn`
          // couldn't rewrite to its node entry needs the shell — Node
          // refuses to spawn batch files directly (CVE-2024-27980, the
          // recap-10 `spawn EINVAL`). POSIX: `{}` — unchanged.
          ...windowsBatchShellOption(execBin),
        })
        child = spawned
        // Track the root so a daemon that dies before its async close path
        // can still tear the whole tree down synchronously (see
        // `child-registry.ts`). Dropped on `exit` so a reused pid is never
        // signalled by a later teardown.
        registerChildPid(spawned.pid)
        spawned.once("exit", () => unregisterChildPid(spawned.pid))

        // Attached synchronously, before any `await` below, so a spawn
        // failure (bad binary, PATH missing the target under a minimal
        // launchd env, …) is always observed by a listener. Node throws
        // an UNHANDLED exception — crashing this ENTIRE process, every
        // session on the box, not just this spawn — when a ChildProcess
        // emits 'error' with nobody listening. Confirmed live 2026-08-11:
        // a launchd-started daemon (PATH without the interactive shell's
        // nvm setup) hit `spawn('node') ENOENT` from an `app_run` →
        // mastra-agent spawn with no 'error' listener anywhere on the
        // chain, taking down every running session. Race 'spawn' vs
        // 'error' and turn a failure into a normal rejection instead —
        // the caller (`session-spawn.ts` / `app_run`) already turns a
        // rejected `start()` into a clean `{ok:false, message}` result.
        let spawnFailure: Error | undefined
        await new Promise<void>(resolve => {
          spawned.once("spawn", () => resolve())
          spawned.once("error", err => {
            spawnFailure = err
            resolve()
          })
        })
        if (spawnFailure) {
          await releaseStateHome()
          const isEnoent =
            (spawnFailure as NodeJS.ErrnoException).code === "ENOENT"
          // Node reports a nonexistent WORKING DIRECTORY as the byte-identical
          // `spawn <bin> ENOENT` it uses for a missing binary — a stale
          // workspace path masquerades as "npx is not installed" and sends
          // whoever reads the error down the wrong trail. Disambiguate here,
          // where the failure is in hand, rather than preflighting every
          // start: the cwd probe only runs on the already-failed path.
          const cwdMissing = isEnoent && !existsSync(cwd)
          const enoentHint = !isEnoent
            ? ""
            : cwdMissing
              ? `\ncwd '${cwd}' does not exist — Node reports a missing working directory with this same ENOENT. Recreate the directory, or pass a valid cwd/workspace (is the workspace path stale, or its worktree removed?).`
              : opencodeBin
                ? "\nThe OpenCode executable set by AGENTPROTO_OPENCODE_BIN was not found."
                : `\n'${execBin}' was not found on the daemon's PATH. If it works in your own terminal, the daemon's environment may be stale — restart the daemon from a shell where \`which ${definition.bin}\` resolves (\`agentproto daemon restart\`).`
          throw new Error(
            `agent-cli '${definition.id}': failed to spawn '${execBin} ${execArgs.join(" ")}': ${spawnFailure.message}${enoentHint}`,
          )
        }
        // The spawn itself succeeded — keep a listener attached for the
        // rest of the child's life so a LATER 'error' (e.g. a broken
        // pipe) never goes unhandled either.
        spawned.on("error", err => {
          stderrBuf.push(`[spawn error] ${err.message}`)
        })

        // Drain child.stderr — without this the kernel pipe buffer
        // (~64 KB on macOS / Linux) eventually fills up and blocks the
        // child mid-write, hanging the entire ACP exchange. Buffer the
        // last few KB so a downstream error event can attach the tail
        // for debugging — adapters like claude-agent-acp print useful
        // context here ("not authenticated", "model gated") that the
        // JSON-RPC reply would otherwise reduce to "Invalid params".
        const STDERR_KEEP_LINES = 80
        child.stderr?.setEncoding("utf8")
        child.stderr?.on("data", (chunk: string) => {
          for (const line of chunk.split(/\r?\n/)) {
            if (!line) continue
            stderrBuf.push(line)
            if (stderrBuf.length > STDERR_KEEP_LINES) stderrBuf.shift()
            for (const listener of stderrLineListeners) listener(line)
          }
        })
      }

      const arm = await buildProtocolArm(
        definition,
        child,
        sessionCwd,
        // The canonical posture is resolved to `permissionMode` above; a
        // `plan` posture must pick the plan-aware permission handler exactly
        // like the legacy `config.mode: "plan"` does. Without this the arm
        // fell back to auto-allow, which approved Claude Code's
        // plan-exit request and let the session write despite `plan`.
        permissionMode === "plan" ? "plan" : config?.mode,
        opts?.permissionHold ?? false,
        opts?.permissionHold ? undefined : opts?.rulesLook,
        // An MCP tool the operator granted by name stays usable in plan.
        permissionMode === "plan" || config?.mode === "plan"
          ? createPlanModePermissionHandler(opts?.permissionAllow)
          : undefined,
        opts?.permissionHold ? opts?.holdRelease : undefined,
        // Set by the host on every session it starts or resumes; only used to name it in a log line.
        opts?.env?.AGENTPROTO_SESSION_ID,
      )
      arm._stderrTail = () => stderrBuf.join("\n")
      arm._onStderrLine = listener => {
        stderrLineListeners.add(listener)
        return () => stderrLineListeners.delete(listener)
      }

      const abortController = new AbortController()
      if (opts?.signal) {
        opts.signal.addEventListener("abort", () => abortController.abort(), {
          once: true,
        })
      }
      // Extract model + effort from the config options so the protocol
      // arm can apply them via ACP session/set_config_option — the ACP
      // wrapper (claude-agent-acp) does not read its own CLI args and
      // forward them to claude, so bin_args_template alone is not
      // sufficient. The compose step still adds them to binArgs as a
      // best-effort fallback for non-ACP arms.
      const optModel = config?.options?.model
      const optEffort = config?.options?.effort
      // Model-selection strategy (AgentCliModels.apply, default "config"):
      //   "config"  → apply via ACP session config (set_config_option) at
      //               connect — works for claude-code.
      //   "command" → the ACP session config is a no-op on this agent
      //               (e.g. hermes silently keeps its own default), so we
      //               DON'T pass model to connect; instead we send a
      //               `/model <id>` control turn after newSession (below).
      //   "arg"     → this CLI takes its model as a CLI argument, already
      //               composed into binArgs by compose.ts before spawn — we DON'T pass
      //               model to connect() at all, same as "command".
      const modelApply = definition.models?.apply ?? "config"
      const configModel =
        optModel && modelApply === "config" ? String(optModel) : undefined
      // Mode-selection strategy (AgentCliMode.apply, default "bin_args"):
      //   "bin_args" → the mode's argv/env patch (already composed above)
      //               is how the CLI picks the mode — no ACP config to send.
      //   "config"   → the CLI has no argv/env surface for this mode (e.g.
      //               opencode's plan/build); compose.ts already skipped its
      //               bin_args/env, so forward the mode id to the ACP arm's
      //               connect({mode}) instead, applied via
      //               session/set_config_option(configId:"mode").
      const requestedModeId = config?.mode
      const requestedModeDecl = requestedModeId
        ? (definition.modes ?? []).find(m => m.id === requestedModeId)
        : undefined
      const configMode =
        requestedModeDecl?.apply === "config" ? requestedModeId : undefined
      // Caller-supplied override wins; otherwise fall back to the
      // manifest's declared default (if any) so an adapter known to drop
      // responses (e.g. hermes) gets watchdog protection without every
      // host having to opt in per spawn.
      const turnIdleTimeoutMs =
        opts?.turnIdleTimeoutMs ?? definition.session?.turn_idle_timeout_ms
      // Which system-prompt channels reach the arm THROUGH connect():
      // `acp-meta` (the arm forwards it as `_meta.systemPrompt.append` on BOTH
      // newSession and loadSession — native-resume re-reads it on every cold
      // spawn) and `argv` on a `proprietary` arm (its client owns the argv and
      // pushes the manifest's flag itself). `inline-config` already landed in
      // `env` above, and a non-proprietary `argv` in the spawn args.
      const connectSystemPrompt =
        systemPromptText !== undefined &&
        (systemPromptDecl?.via === "acp-meta" ||
          (systemPromptDecl?.via === "argv" && definition.protocol === "proprietary"))
          ? systemPromptText
          : undefined
      // Every failed start ends here. The tree goes first: closing the arm can
      // make the direct child exit, and its descendants (the real adapter
      // behind an npx wrapper, a command it is blocked on) would then reparent
      // to init, out of reach.
      const abandonStart = async (): Promise<void> => {
        if (child) {
          await terminateChildTree(child)
          if (!child.killed) child.kill("SIGTERM")
        }
        abortController.abort()
        let closeTimer: ReturnType<typeof setTimeout> | undefined
        await Promise.race([
          arm.close().catch(() => {}),
          new Promise<void>(resolve => {
            closeTimer = setTimeout(resolve, FAILED_START_CLOSE_MS)
          }),
        ])
        clearTimeout(closeTimer)
        // The failed write can be seen before the lines that explain it.
        await streamClosed(child?.stderr, STDERR_DRAIN_MS)
        await releaseStateHome()
      }
      const startBudget = createStartBudget(
        definition.id,
        opts?.startTimeoutMs ?? definition.session?.start_timeout_ms ?? DEFAULT_START_TIMEOUT_MS,
      )
      try {
        await startBudget.within(
          arm.connect({
            cwd: sessionCwd,
            env,
            abortSignal: abortController.signal,
            ...(opts?.resumeSessionId
              ? { resumeSessionId: opts.resumeSessionId }
              : {}),
            ...(opts?.mcpServers ? { mcpServers: opts.mcpServers } : {}),
            ...(configModel ? { model: configModel } : {}),
            ...(optEffort ? { effort: String(optEffort) } : {}),
            ...(configMode ? { mode: configMode } : {}),
            // Channel decision above: `acp-meta` (the arm's `_meta.systemPrompt`)
            // or a `proprietary` arm's own `argv` push.
            ...(connectSystemPrompt !== undefined
              ? { appendSystemPrompt: connectSystemPrompt }
              : {}),
            ...(opts?.onActivity ? { onActivity: opts.onActivity } : {}),
            ...(turnIdleTimeoutMs !== undefined ? { turnIdleTimeoutMs } : {}),
            ...(opts?.permissionHold ? { permissionHold: true } : {}),
            ...(opts?.nativeSettings && definition.id !== "opencode" ? { nativeSettings: opts.nativeSettings } : {}),
            // Both can apply to one session: each adds its own options and keeps the other's.
            sessionMeta: meta => {
              const scoped = opts?.isolateHostContext && agentCliSupportsHostContextIsolation(definition.id) ? withAppSettingSources(meta) : meta
              return nativeToolsOffVia === "claude-options" ? claudeWithoutNativeTools(scoped, nativeTools) : scoped
            },
          }),
          "the protocol handshake",
        )
      } catch (err) {
        // The child died (or the handshake failed) before `start()` resolved;
        // carry its stderr tail into the caller's spawn error so a workflow
        // step names the real cause instead of only the transport's "ACP
        // connection closed".
        await abandonStart()
        const startError = spawnErrorWithStderr(err, stderrBuf, definition.id)
        throw nativeToolsOff ? withNativeToolsOffHint(startError, definition, nativeTools) : startError
      }

      // Derived-from-model guard: when the ACP server REJECTED the
      // connect-time model apply, the session is alive but on the agent's
      // own default model. For a free/fixed-routing adapter that's a
      // tolerable degradation (the route and bill don't change — keep
      // agentproto#186's warn-and-continue). For a
      // routeSelection:"derived-from-model" adapter (opencode, mastracode,
      // hermes, jcode) the model id IS the route: "kept the default" means
      // a DIFFERENT provider on a DIFFERENT bill than the operator named
      // (observed live: opencode spawned with a claude-code-style
      // `…@openrouter` id silently ran anthropic/claude-sonnet-4-5).
      // That's a misroute, not a preference — refuse the spawn loudly,
      // with the server's own reason and the id shape this adapter needs.
      if (
        configModel &&
        definition.routeSelection === "derived-from-model" &&
        arm.modelApplyRejection &&
        // A default nobody asked for, absent from this machine: keep the CLI's
        // own. Any other reason (rate limit, transport) still refuses.
        !(opts?.modelIsDefault && MODEL_NOT_SERVED_RE.test(arm.modelApplyRejection.reason))
      ) {
        const { requested, reason } = arm.modelApplyRejection
        await abandonStart()
        throw derivedModelRefusalError(definition, requested, reason)
      }

      // "command" model strategy: switch the model via a drained `/model
      // <id>` control turn. Best-effort for free/fixed-routing adapters — a
      // failure is warned, never fatal, so the session still starts (on the
      // agent's default model). For a derived-from-model adapter (hermes is
      // the command-apply case today) the SAME guard as the config path
      // above applies: an unacknowledged/failed switch means the session is
      // on a model — and a bill — the operator didn't name, so refuse the
      // spawn instead of continuing silently. `modelIsDefault` does not relax
      // it here, see that option's doc.
      if (optModel && modelApply === "command") {
        // A failed switch is reported, never thrown; only the deadline throws,
        // and it is fatal for every adapter: a CLI that stopped answering here
        // would not answer the first real prompt either.
        const commandResult = await startBudget
          .within(applyModelCommand(arm, String(optModel)), `the '/model ${String(optModel)}' turn`)
          .catch(async (err: unknown) => {
            await abandonStart()
            throw spawnErrorWithStderr(err, stderrBuf, definition.id)
          })
        if (
          !commandResult.applied &&
          definition.routeSelection === "derived-from-model"
        ) {
          await abandonStart()
          throw derivedModelRefusalError(
            definition,
            String(optModel),
            commandResult.reason ?? "model switch not acknowledged",
          )
        }
      }

      // Prefer the protocol-layer session id (ACP, etc.) so the host
      // can persist it for a future native-resume. Fall back to a
      // random UUID for protocols that don't model sessions — keeps
      // the field always-populated for downstream loggers.
      const sessionId = arm.sessionId ?? randomUUID()

      // The turn `cancel()` acts on. `send()` mints a fresh id per turn and
      // dropped it on the floor, which left `cancel()` with nothing to name —
      // see its comment below.
      let currentTurnId: string | undefined

      started = true
      return {
        sessionId,
        pid: child?.pid,
        ...(program ? { program } : {}),
        // Expose the connect-time rejection to the HOST even for adapters the
        // derived-from-model guard does not refuse: the runtime records it on
        // the descriptor so the session stops claiming the requested model.
        ...(arm.modelApplyRejection ? { modelApplyRejection: arm.modelApplyRejection } : {}),
        // Transport liveness, delegated to the arm (see the fields' docs on
        // AgentCliRuntimeSession). An arm that models no long-lived
        // connection reports nothing, which reads as "connected" — there is
        // no stream for it to have lost, and nothing to subscribe to.
        isConnected: () => arm.isConnected?.() ?? true,
        ...(arm.onDisconnect
          ? { onDisconnect: (listener: (err: Error) => void) => arm.onDisconnect!(listener) }
          : {}),
        // Live model/mode/effort switches + the capability read-surface,
        // all pure arm delegation — shared with every host that builds
        // its own session over another transport. See session-controls.ts.
        // Snapshotted after `arm.connect()` above resolved.
        ...withOwnAgentsOnly(createArmSessionControls(arm, definition), nativeToolsOffVia === "opencode-config"),
        ...(spawnEnforcedPostures(definition).length > 0
          ? { spawnEnforcedPostures: spawnEnforcedPostures(definition) }
          : {}),
        send(message): AsyncIterable<StreamEvent> {
          const turnId = randomUUID()
          currentTurnId = turnId
          // opencode's ACP server swallows provider 429/usage-cap errors
          // into an internal retry loop and never resolves `prompt`; its
          // structured `stream error` stderr line is the only signal. Arm
          // the parser for opencode only — other adapters keep the prior
          // behavior untouched.
          const stderrTurnError =
            definition.id === "opencode" ? parseStderrStreamError : undefined
          return promptTurn(arm, turnId, message, stderrTurnError)
        },
        /**
         * Cancel the in-flight turn — the wire equivalent of Ctrl-C at the
         * agent's own TUI, and the primitive the host's interrupt path
         * (`SessionsRegistry.interruptSession`, `{interrupt: true}`) is built
         * on.
         *
         * This used to be `abortController.abort()` alone, which cancelled
         * NOTHING: that controller is the CONNECTION-level signal, handed to
         * `arm.connect({abortSignal})` at spawn, and no arm reads it. So the
         * abort fired into the void while the agent kept working — a turn
         * "cancelled" this way ran happily to completion, and the host's 60s
         * settle-wait then timed out on a turn that was never asked to stop.
         * It only ever LOOKED like it worked for turns that happened to end
         * naturally inside that wait.
         *
         * Both arms have always implemented the real thing — the ACP arm
         * sends `session/cancel`, the print arm SIGTERMs the child — it was
         * simply never called. Call it.
         *
         * Connection-level abort deliberately stays out of this: aborting the
         * connection would end the SESSION, and cancelling a turn must leave
         * it alive and idle for the next prompt. That distinction is the whole
         * point of interrupt-vs-kill.
         */
        async cancel() {
          // No turn has been sent yet — nothing to cancel, and naming a turn
          // that never existed would be a lie to the arm.
          if (currentTurnId === undefined) return
          // Deliberately NOT cleared afterwards: a second cancel re-sends the
          // same id, and both arms are idempotent on it (ACP `session/cancel`
          // for a settled turn is a no-op; SIGTERM to an already-dead child
          // does nothing). Clearing it would instead make a cancel racing a
          // turn-end silently skip the arm — the exact no-op this whole fix
          // exists to remove.
          await arm.cancel(currentTurnId)
        },
        ...(arm.respondPermission
          ? {
              respondPermission(requestId, resolution) {
                return arm.respondPermission!(requestId, resolution)
              },
            }
          : {}),
        ...(arm.onOutOfTurnEvent
          ? {
              onOutOfTurnEvent(listener) {
                return arm.onOutOfTurnEvent!(listener)
              },
            }
          : {}),
        ...(arm.steer
          ? {
              // Snapshotted after `arm.connect()` resolved, like the
              // config/mode read surfaces above.
              steeringSupported: arm.steeringSupported === true,
              steer(content: unknown) {
                return arm.steer!(content)
              },
            }
          : {}),
        ...(nativeLinesReport ? { nativeLinesReport } : {}),
        async close() {
          try {
            await arm.close()
          } finally {
            // The whole tree, not just `child`: that is usually an npx/npm-exec
            // wrapper that may ignore SIGTERM, with the real adapter (and its
            // MCP servers / headless Chrome) running underneath it.
            if (child) await terminateChildTree(child)
            // After the tree: a client still attached could restart what this stops.
            await releaseStateHome()
          }
        },
      }
    },
  }
  const runtime: AgentCliRuntime = {
    definition,
    async start(opts) {
      // One place for every protocol, whichever way the session ends.
      const cleanups: Array<() => void> = []
      const cleanUp = (): void => cleanups.forEach(undo => undo())
      try {
        const session = await driver.start(opts, cleanups)
        if (cleanups.length === 0) return session
        const { close } = session
        // Not a copy: `sessionId` may be a getter.
        return Object.assign(session, {
          async close() {
            try {
              await close.call(session)
            } finally {
              cleanUp()
            }
          },
        })
      } catch (err) {
        cleanUp()
        throw err
      }
    },
  }
  if (definition.stateHome?.isolate !== "always") return runtime
  return {
    ...runtime,
    start: async opts => {
      if (opts?.configDir) return startOnStateHome(opts.configDir, () => runtime.start(opts))
      // Its home is a throwaway one: the conversation cannot be there.
      if (opts?.resumeSessionId) {
        throw new Error(
          `agent-cli '${definition.id}': cannot resume '${opts.resumeSessionId}' without the session's own directory. ` +
            `Each session of this CLI keeps its state in a private ${definition.stateHome?.env}, removed at the end ` +
            "when the host gave none.",
        )
      }
      return runtime.start(opts)
    },
  }
}

/** An OpenCode session without built-in tools stays on the agents whose rules it wrote. */
function withOwnAgentsOnly(controls: ArmSessionControls, only: boolean): ArmSessionControls {
  if (!only) return controls
  return {
    ...controls,
    availableModes: controls.availableModes.filter(mode => isOpencodeAgentWithoutNativeTools(mode.id)),
    setSessionMode: async modeId =>
      isOpencodeAgentWithoutNativeTools(modeId)
        ? controls.setSessionMode(modeId)
        : { applied: false, reason: `this session runs without built-in tools: only "build" and "plan" are available, not "${modeId}"` },
  }
}

async function buildProtocolArm(
  def: AgentCliHandle,
  child: ChildProcess | undefined,
  cwd: string,
  requestedMode?: string,
  permissionHold?: boolean,
  rulesLook?: RulesLook,
  onPermissionRequest?: AcpPermissionHandler,
  holdRelease?: RulesLook,
  daemonSessionId?: string,
): Promise<AgentCliClient> {
  switch (def.protocol) {
    case "acp":
      if (!child) {
        throw new Error("createAgentCliRuntime: acp protocol requires a spawned subprocess")
      }
      return createAcpProtocolArm({
        child,
        cwd,
        clientInfo: { name: def.id, version: def.version },
        requestedMode,
        ...(onPermissionRequest ? { onPermissionRequest } : {}),
        ...(permissionHold ? { permissionHold: true } : {}),
        ...(rulesLook ? { rulesLook } : {}),
        ...(holdRelease ? { holdRelease } : {}),
        ...(daemonSessionId ? { daemonSessionId } : {}),
        ...(def.capabilities?.steeringViaConcurrentPrompt
          ? { concurrentPromptSteering: true }
          : {}),
      })
    case "mcp":
      throw new Error("createAgentCliRuntime: mcp protocol arm not yet implemented")
    case "proprietary":
      if (!def.harness) {
        // defineHarness's validate() already enforces this for manifests
        // built through it — this guards a hand-built AgentCliHandle that
        // bypassed that check.
        throw new Error(
          "createAgentCliRuntime: proprietary protocol requires manifest.harness",
        )
      }
      return createProprietaryProtocolArm({ harness: def.harness, definition: def })
    case "print":
      // Unreachable: print is handled by the early-return in start() above.
      throw new Error("createAgentCliRuntime: print arm bypasses buildProtocolArm")
  }
}

/**
 * Derives the `permissions.defaultMode` value claude-code's settings.json
 * expects for a requested AIP-45 mode, by reading the same
 * `["--permission-mode", "<value>"]` pair already declared in the
 * adapter's `modes[].bin_args_append` (one vocabulary, one source of
 * truth — see `adapters/claude-code/src/index.ts`). Scoped to
 * `definition.id === "claude-code"` since this settings-file mechanism
 * is specific to that adapter's ACP wrapper; every other adapter's
 * `bin_args_append` is applied to argv as normal and this returns
 * `undefined` for them. Also `undefined` for an unrequested mode, or a
 * mode (like "default") that has no `--permission-mode` patch — the
 * caller (`start()` above) uses that to skip writing
 * `permissions.defaultMode` into the isolated `CLAUDE_CONFIG_DIR`'s
 * `settings.json`, NOT to skip the `CLAUDE_CONFIG_DIR` override itself:
 * that override is unconditional for every claude-code spawn (see
 * `isolateClaudeCodeConfig` in `start()`) so ambient global config
 * (`~/.claude.json`, including registered `mcpServers`) never leaks into a
 * spawn that never requested a posture.
 */
// Canonical posture is a first-class axis. It deliberately does not depend
// on the retired claude-code posture entries in `modes[]`: context profiles
// can therefore select `lean` at the same time as a permission posture.
// `read-only` maps to Claude Code's plan permission boundary; Claude Code
// does not expose a stricter read-only native mode.
const CLAUDE_CODE_POSTURE_PERMISSION_MODES: Readonly<Record<string, string | undefined>> = {
  plan: "plan",
  "read-only": "plan",
  "accept-edits": "acceptEdits",
  bypass: "bypassPermissions",
}

/**
 * The canonical postures this driver enforces as a real boundary at
 * spawn/restart through the adapter's own isolated config — claude-code's
 * `permissions.defaultMode`, opencode's per-session `permission` block —
 * independently of any advertised ACP mode. Empty for every other adapter.
 * Surfaced on the session (`AgentCliRuntimeSession.spawnEnforcedPostures`) so
 * the runtime can report such a posture as enforced rather than as the
 * advisory preamble its mode registry alone would suggest.
 */
export function spawnEnforcedPostures(definition: Pick<AgentCliDefinition, "id">): readonly string[] {
  if (definition.id === "claude-code") return Object.keys(CLAUDE_CODE_POSTURE_PERMISSION_MODES)
  if (definition.id === "opencode") return OPENCODE_SPAWN_ENFORCED_POSTURES
  return []
}

function resolveClaudeCodePermissionMode(
  definition: AgentCliHandle,
  posture: string | undefined,
  configMode: string | undefined,
): string | undefined {
  if (definition.id !== "claude-code") return undefined

  if (posture && CLAUDE_CODE_POSTURE_PERMISSION_MODES[posture]) {
    return CLAUDE_CODE_POSTURE_PERMISSION_MODES[posture]
  }

  // Legacy callers that still send a single AIP-45 mode remain supported.
  if (!configMode) return undefined
  const mode = (definition.modes ?? []).find((m) => m.id === configMode)
  const args = mode?.bin_args_append ?? []
  const flagIndex = args.indexOf("--permission-mode")
  if (flagIndex === -1 || flagIndex + 1 >= args.length) return undefined
  return args[flagIndex + 1]
}

function filterStringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === "string") out[k] = v
  }
  return out
}

/** A model-apply rejection meaning "this id does not exist here". */
const MODEL_NOT_SERVED_RE = /\b(model not found|unknown model)\b/i

/**
 * The spawn-refusal error for a derived-from-model adapter whose explicitly
 * requested model did not take — shared by the "config" (ACP rejection) and
 * "command" (`/model` control turn, unacknowledged/failed) apply paths so
 * the two guards can never drift. Names the requested id, the concrete
 * reason, and the adapter's own expected id shape (first menu entry).
 */
function derivedModelRefusalError(
  definition: AgentCliDefinition,
  requested: string,
  reason: string,
): Error {
  const first = definition.models?.allowed?.[0]
  const example =
    (typeof first === "string" ? first : first?.id) ??
    "openrouter/anthropic/claude-sonnet-4-6"
  return new Error(
    `${definition.bin}: refusing to start on the default model — the requested model ` +
      `"${requested}" was not applied (${reason}). This adapter routes AND ` +
      `bills by the model id's own provider prefix, so continuing would silently run ` +
      `(and bill) a model you didn't ask for. Use the adapter's ` +
      `"<provider>/<model>" form (e.g. "${example}"), or pick an id from its model menu.`,
  )
}
