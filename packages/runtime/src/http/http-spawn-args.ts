/**
 * Body → `spawnAgentSession` input mapping for the HTTP spawn routes
 * (`POST /sessions/agent`, the create-variant `POST /sessions/chat`, and the
 * handoff path): the lenient per-field parsers, the up-front body rejections,
 * and the spawn-failure → HTTP status table. Split out of `http-server.ts`;
 * that module re-exports `buildSpawnSessionHttpArgs`.
 */

import type { AcpMcpServer } from "@agentproto/acp"
import { clerkHooksInputSchema } from "@agentproto/clerk"
import { CLOUD_ADAPTER_PLACEHOLDER } from "@agentproto/cloud-agent"
import type { SandboxMode } from "@agentproto/command-sandbox"
import type { ZodType } from "zod"
import { ROLE_ALIAS_DEPRECATION } from "../agent-ref.js"
import { parseBrowserMode } from "../browser/mount.js"
import { parsePostureInput } from "../canonical-posture.js"
import { ADAPTER_FIELD_DEPRECATION } from "../harness-alias.js"
import { isStringRecord } from "./http-json-guards.js"
import { tryParseJson } from "../json-tolerant.js"
import { modelPolicyInputSchema, normalizeModelPolicy } from "../model-policy.js"
import { MAX_PLACEMENT_RUNGS, placementInputSchema } from "../placement-ladder.js"
import { secretsInputSchema } from "../secret-session.js"
import { DEFAULT_APP_SERVE_PORT, parseJsonRecordText, type SandboxAppServeSpec } from "../sandbox/app-serve.js"
import { sandboxSpecWithReuseSchema } from "../sandbox/spec-schema.js"
import type { SandboxSpecInput, SpawnAgentSessionInput } from "../spawn/session-spawn.js"
import { coerceNotifyParent, NOTIFY_PARENT_EVENTS } from "../spawn/agent-start-schema.js"
import type { RestartPolicy } from "../sessions/types.js"
import type { DefaultsAdapterAuthConfig } from "../config/spawn-defaults.js"
import { unknownAccessKeys, unknownAuthKeys } from "../accounts/spawn-auth-intent.js"
import {
  attachFieldSchema,
  commandSandboxSchema,
  commandSandboxWritesSchema,
  commandSandboxUnreadableSchema,
  contextContinuityInputSchema,
} from "../spawn/field-schemas.js"
import { parseTurnRetryPolicy } from "../lifecycle/turn-retry-policy.js"
import type { UserPreset } from "../user-presets.js"
import { decodeWhsecSecret } from "../webhook-egress/signing.js"
import type { WorktreeField } from "../git/isolation.js"

/** The harness slug of a spawn body: `harness ?? adapter ?? preset.harness
 *  ?? preset.adapter` (`adapter` is the deprecated alias; the warning for it
 *  rides `harnessWarnings`, see `buildSpawnSessionHttpArgs`). */
export function httpHarnessOf(
  b: Record<string, unknown>,
  preset: { harness?: string; adapter?: string } | undefined,
): string | undefined {
  const harness = typeof b.harness === "string" && b.harness.length > 0 ? b.harness : undefined
  const adapter = typeof b.adapter === "string" && b.adapter.length > 0 ? b.adapter : undefined
  return harness ?? adapter ?? preset?.harness ?? preset?.adapter
}

/**
 * Shared body → `spawnAgentSession` input mapper used by BOTH
 * `POST /sessions/agent` and the create-variant `POST /sessions/chat`, so the
 * two surfaces can't drift from each other (or from the MCP `agent_start` core
 * they both delegate to).
 */
/** Map a `POST /sessions/agent` JSON body onto `SpawnAgentSessionInput` — the
 *  HTTP twin of the MCP `agent_start` arg mapping. Exported for unit tests
 *  (`session-http-agent-spawn.test.ts`) that assert field-forwarding parity —
 *  notably that the inline `sandbox` spec's `extraPorts`/`env` survive the map
 *  (the #1150 drop this guards against). */
export function buildSpawnSessionHttpArgs(
  b: Record<string, unknown>,
  adapter: string,
  preset?: UserPreset,
  sessionPresets?: readonly UserPreset[],
): SpawnAgentSessionInput {
  // Spend caps — the HTTP twins of the MCP `agent_start` tool's `maxCostUsd`
  // (hard turn-end kill) and `costBudget` (windowed governance cap, never
  // kills) fields, so `sessions start --max-cost-usd / --cost-budget` reaches
  // the same spawn core. Tolerant of a JSON-stringified costBudget like the
  // other object fields; a malformed value is dropped here rather than
  // misbehaving daemon-side. Built as a typed `Pick` and merged into the
  // literal below — inline conditional spreads here blow past TS2590's
  // union-type complexity limit.
  const maxCostUsdCap =
    b.maxCostUsd !== undefined ? parseMaxCostUsdField(b.maxCostUsd) : undefined
  const costBudgetCap =
    b.costBudget !== undefined ? parseCostBudgetField(b.costBudget) : undefined
  const spendCaps: Pick<SpawnAgentSessionInput, "maxCostUsd" | "costBudget"> = {
    ...(maxCostUsdCap !== undefined ? maxCostUsdCap : {}),
    ...(costBudgetCap !== undefined ? { costBudget: costBudgetCap } : {}),
  }
  // HTTP twins of the `agent_start` fields this mapper used to drop
  // silently — built as a typed `Pick` for the same TS2590 reason as
  // `spendCaps`. `commandSandbox` is pre-validated by the route
  // (`invalidSpawnHttpField` → 400): a confinement request must never
  // degrade to an unconfined spawn. Deliberately NOT mapped: `wait` (would
  // hold the HTTP request open for the child's whole first turn; use
  // `agentproto sessions wait`), and the daemon-derived `appId` /
  // `autoParentSessionId`, which no caller may set.
  const commandSandbox = parseCommandSandboxField(b.commandSandbox)
  const commandSandboxWrites = commandSandboxWritesSchema.safeParse(b.commandSandboxWrites).data
  const commandSandboxUnreadable = commandSandboxUnreadableSchema.safeParse(b.commandSandboxUnreadable).data
  const skills = b.skills !== undefined ? parseSkillsField(b.skills) : undefined
  const bundles = b.bundles !== undefined ? parseSkillsField(b.bundles) : undefined
  const bundleValidation =
    b.bundleValidation === "warn" || b.bundleValidation === "strict"
      ? b.bundleValidation
      : undefined
  const daemonMount = parseBooleanField(b.daemonMount)
  const contextContinuity =
    b.contextContinuity !== undefined
      ? parseWithJsonTolerance(contextContinuityInputSchema, b.contextContinuity)
      : undefined
  const contextSettings =
    b.contextSettings !== undefined
      ? parseWithJsonTolerance(contextContinuityInputSchema, b.contextSettings)
      : undefined
  const deferredTools = parseBooleanField(b.deferredTools)
  // Agent-level clerk hook — the HTTP twin of `agent_start.hooks`. Without
  // this mapping a Orchestrator spawn through `POST /sessions/agent` silently
  // dropped the manifest's `metadata.hooks.clerk` (the MCP path forwarded it).
  const hooks =
    b.hooks !== undefined
      ? parseWithJsonTolerance(clerkHooksInputSchema, b.hooks)
      : undefined
  const attach =
    b.attach !== undefined ? parseWithJsonTolerance(attachFieldSchema, b.attach) : undefined
  const notifyUrl = parseNotifyUrlField(b.notifyUrl)
  const notifySecret = parseNotifySecretField(b.notifySecret)
  const agentStartParity: Pick<
    SpawnAgentSessionInput,
    | "commandSandbox"
    | "commandSandboxWrites"
    | "commandSandboxUnreadable"
    | "skills"
    | "bundles"
    | "bundleValidation"
    | "daemonMount"
    | "contextContinuity"
    | "contextSettings"
    | "deferredTools"
    | "hooks"
    | "attach"
    | "notifyUrl"
    | "notifySecret"
  > = {
    ...(commandSandbox !== undefined ? { commandSandbox } : {}),
    ...(commandSandboxWrites !== undefined ? { commandSandboxWrites } : {}),
    ...(commandSandboxUnreadable !== undefined ? { commandSandboxUnreadable } : {}),
    ...(skills !== undefined ? { skills } : {}),
    ...(bundles !== undefined ? { bundles } : {}),
    ...(bundleValidation !== undefined ? { bundleValidation } : {}),
    ...(daemonMount !== undefined ? { daemonMount } : {}),
    ...(contextContinuity !== undefined ? { contextContinuity } : {}),
    ...(contextSettings !== undefined ? { contextSettings } : {}),
    ...(deferredTools !== undefined ? { deferredTools } : {}),
    ...(hooks !== undefined ? { hooks } : {}),
    ...(attach !== undefined ? { attach } : {}),
    ...(notifyUrl !== undefined ? { notifyUrl } : {}),
    ...(notifySecret !== undefined ? { notifySecret } : {}),
  }
  // Per-session headless browser — the HTTP twin of the MCP `agent_start`
  // tool's `browser` field (`true` is sugar for "headless"). Hoisted into a
  // typed `Pick` for the same TS2590 reason as `spendCaps`.
  const browser = parseBrowserMode(b.browser === true || b.browser === "true" ? "headless" : b.browser)
  const browserField: Pick<SpawnAgentSessionInput, "browser"> =
    browser !== undefined ? { browser } : {}
  // Sentinel auto-link opt-out — the HTTP twin of the MCP `agent_start`
  // tool's `sentinel` field. Only an explicit `false` (or its stringified
  // form) is forwarded — `true`/absent both mean "allowed" (the default).
  // Hoisted for the same TS2590 reason as `browserField`/`spendCaps`.
  const sentinelOptOut =
    typeof b.sentinel === "boolean"
      ? b.sentinel
      : b.sentinel === "true"
        ? true
        : b.sentinel === "false"
          ? false
          : undefined
  const sentinelField: Pick<SpawnAgentSessionInput, "sentinel"> =
    sentinelOptOut === false ? { sentinel: false } : {}
  // `inference` (SESSION-INFERENCE-BINDING) — hoisted for the same TS2590
  // reason as `browserField`/`sentinelField`/`spendCaps`.
  const inferenceParsed = b.inference !== undefined ? parseInferenceField(b.inference) : undefined
  const inferenceField: Pick<SpawnAgentSessionInput, "inference"> =
    inferenceParsed !== undefined ? { inference: inferenceParsed } : {}
  // Opt-in turn retry — the HTTP twin of `agent_start.turnRetry`. Accepts the
  // object, a JSON string, or the CLI shorthand ("all" / a comma list of
  // classes); an invalid value is dropped, never half-applied. Hoisted for the
  // same TS2590 reason as `inferenceField`.
  const turnRetryParsed = b.turnRetry !== undefined ? parseTurnRetryPolicy(b.turnRetry) : undefined
  // Preflight probe ids: the HTTP twin of `agent_start.preflight`. An array of
  // non-empty strings (or a JSON-stringified one); anything else is dropped.
  const preflightIds = b.preflight !== undefined ? parsePreflightField(b.preflight) : undefined
  const preflightField: Pick<SpawnAgentSessionInput, "preflight"> =
    preflightIds !== undefined ? { preflight: preflightIds } : {}
  const turnRetryField: Pick<SpawnAgentSessionInput, "turnRetry"> =
    turnRetryParsed !== undefined ? { turnRetry: turnRetryParsed } : {}
  // Placement ladder: the HTTP twin of `agent_start.placement`. A malformed or
  // sandbox-conflicting value is refused up front by `invalidSpawnHttpField`.
  const placementParsed =
    b.placement !== undefined && b.placement !== null
      ? parseWithJsonTolerance(placementInputSchema, b.placement)
      : undefined
  const placementField: Pick<SpawnAgentSessionInput, "placement"> =
    placementParsed !== undefined ? { placement: placementParsed } : {}
  // Blind secrets: the HTTP twin of `agent_start.secrets`. A malformed value is
  // refused up front by `invalidSpawnHttpField`, never silently dropped.
  const secretsParsed =
    b.secrets !== undefined && b.secrets !== null ? parseWithJsonTolerance(secretsInputSchema, b.secrets) : undefined
  const secretsField: Pick<SpawnAgentSessionInput, "secrets"> =
    secretsParsed !== undefined ? { secrets: secretsParsed } : {}
  const modelPolicyParsed =
    b.modelPolicy !== undefined ? normalizeModelPolicy(parseWithJsonTolerance(modelPolicyInputSchema, b.modelPolicy)) : undefined
  const modelPolicyField: Pick<SpawnAgentSessionInput, "modelPolicy"> =
    modelPolicyParsed !== undefined ? { modelPolicy: modelPolicyParsed } : {}
  // Generalized parent notification (`turn-end`, `awaiting-input`, `exited`)
  // — the HTTP twin of the MCP `agent_start.notifyParent` field. Accepts a
  // real array, a JSON-stringified array, or a comma-separated string; an
  // unparseable value is dropped rather than failing the spawn. Hoisted out
  // of the return literal to keep its union type representable.
  const notifyParentEvents = b.notifyParent !== undefined ? coerceNotifyParent(b.notifyParent) : undefined
  const notifyParentList = Array.isArray(notifyParentEvents)
    ? [
        ...new Set(
          notifyParentEvents.filter(
            (e): e is (typeof NOTIFY_PARENT_EVENTS)[number] =>
              typeof e === "string" && (NOTIFY_PARENT_EVENTS as readonly string[]).includes(e),
          ),
        ),
      ]
    : []
  // Preserve an explicit empty array (`[]` = notifications off). Omit the field
  // when not provided/unparseable, or when every supplied element was invalid
  // (an all-invalid array like ["bogus"] is unparseable, not "off").
  const notifyParentExplicitOff =
    b.notifyParent !== undefined && Array.isArray(notifyParentEvents) && notifyParentEvents.length === 0
  const notifyParentAllInvalid =
    b.notifyParent !== undefined && Array.isArray(notifyParentEvents) && notifyParentEvents.length > 0 && notifyParentList.length === 0
  const notifyParentField: Pick<SpawnAgentSessionInput, "notifyParent"> =
    !notifyParentAllInvalid && (notifyParentExplicitOff || notifyParentList.length > 0) ? { notifyParent: notifyParentList } : {}
  return {
    adapter,
    // The ONE resolved slug under both keys (`harness ?? adapter ?? preset`),
    // so the spawn core's `harness ?? adapter` and `adapter` reads agree.
    ...(adapter && adapter !== CLOUD_ADAPTER_PLACEHOLDER ? { harness: adapter } : {}),
    ...(typeof b.origin === "string" && b.origin.length > 0 ? { origin: b.origin } : {}),
    // ONE `agent` reference (AGENT.md path, agent id, or role name) resolved
    // into `agentId`/`agentPath`/`role` by the spawn core (agent-ref.ts).
    ...(typeof b.agent === "string" && b.agent.length > 0 ? { agent: b.agent } : {}),
    // Legacy aliases of `agent`; the MCP schema declares all three too.
    ...(typeof b.agentId === "string" && b.agentId.length > 0 ? { agentId: b.agentId } : {}),
    ...(typeof b.agentPath === "string" && b.agentPath.length > 0 ? { agentPath: b.agentPath } : {}),
    // AIP-46 operator binding. Validated and canonicalized in the spawn core;
    // `callerSessionId` is deliberately NOT read from the body (rule 4).
    ...(typeof b.operator === "string" && b.operator.length > 0 ? { operator: b.operator } : {}),
    ...(typeof b.operatorDigest === "string" && b.operatorDigest.length > 0
      ? { operatorDigest: b.operatorDigest }
      : {}),
    // AIP-66 managed cloud vendor — the HTTP twin of the MCP `agent_start`
    // tool's `cloud` field. Forwarded verbatim; spawnAgentSession's
    // resolveCloudSpawn refuses an unknown vendor or a §4 field by name
    // (`cloud_spawn_refused`, 400 via spawnFailureStatus) before any side
    // effect, and resolves the vendor's own adapter/harness in its place.
    ...(typeof b.cloud === "string" && b.cloud.length > 0 ? { cloud: b.cloud } : {}),
    ...(typeof b.cwd === "string" && b.cwd.length > 0 ? { cwd: b.cwd } : {}),
    ...(typeof b.workspaceSlug === "string" && b.workspaceSlug.length > 0
      ? { workspaceSlug: b.workspaceSlug }
      : {}),
    ...(typeof b.resumeSessionId === "string" && b.resumeSessionId.length > 0
      ? { resumeSessionId: b.resumeSessionId }
      : {}),
    ...(typeof b.mode === "string" && b.mode.length > 0 ? { mode: b.mode } : {}),
    ...(typeof b.model === "string" && b.model.length > 0 ? { model: b.model } : {}),
    ...(typeof b.effort === "string" && b.effort.length > 0 ? { effort: b.effort } : {}),
    ...(b.route !== undefined
      ? (() => {
          const parsed = parseRouteField(b.route)
          return parsed !== undefined ? { route: parsed } : {}
        })()
      : {}),
    ...(b.access !== undefined
      ? (() => {
          const parsed = parseAccessField(b.access)
          return parsed !== undefined ? { access: parsed } : {}
        })()
      : {}),
    ...inferenceField,
    ...(typeof b.posture === "string" && b.posture.length > 0
      ? { posture: parsePostureInput(b.posture) }
      : {}),
    ...(typeof b.contextProfile === "string" && b.contextProfile.length > 0
      ? { contextProfile: b.contextProfile }
      : {}),
    ...(preset ? { preset } : {}),
    ...(b.options !== undefined
      ? (() => {
          const parsed = parseOptionsField(b.options)
          return parsed !== undefined ? { options: parsed } : {}
        })()
      : {}),
    ...(b.auth !== undefined
      ? (() => {
          const parsed = parseAuthField(b.auth)
          return parsed !== undefined ? { auth: parsed } : {}
        })()
      : {}),
    // Spend caps (parsed above) — see `spendCaps`.
    ...spendCaps,
    // commandSandbox / skills / contextContinuity / deferredTools / attach /
    // notifyUrl (parsed above) — see `agentStartParity`.
    ...agentStartParity,
    ...(typeof b.prompt === "string" ? { prompt: b.prompt } : {}),
    ...(typeof b.label === "string" ? { label: b.label } : {}),
    // The addressable slug asked for (`--slug`): a non-blank string only.
    ...(typeof b.slug === "string" && b.slug.trim() !== "" ? { slug: b.slug.trim() } : {}),
    // Explicit title override (SPEC-3 FIX C, `--title`) — wins over the
    // first-sentence derivation from the prompt (see session-spawn.ts).
    ...(typeof b.title === "string" ? { title: b.title } : {}),
    ...(typeof b.idempotencyKey === "string" && b.idempotencyKey.length > 0
      ? { idempotencyKey: b.idempotencyKey }
      : {}),
    // Per-call escape hatch for the daemon's `spawn.dedupe` policy — the
    // HTTP twin of the MCP `agent_start` tool's `dedupe` field. Tolerate
    // a stringified boolean like `trace`/`permissionHold`.
    ...(b.dedupe !== undefined
      ? (() => {
          const d =
            typeof b.dedupe === "boolean"
              ? b.dedupe
              : b.dedupe === "true"
                ? true
                : b.dedupe === "false"
                  ? false
                  : undefined
          return d !== undefined ? { dedupe: d } : {}
        })()
      : {}),
    // Parent-lineage hint (WP-R1) — the HTTP twin of the MCP `agent_start`
    // tool's `parentSessionId` field. This route carries no `callerScope`
    // (it's the anonymous root trust boundary), so the hint is honoured and
    // the child's depth is derived from the parent — see spawnAgentSession.
    ...(typeof b.parentSessionId === "string" && b.parentSessionId.length > 0
      ? { parentSessionId: b.parentSessionId }
      : {}),
    // Task-board pin — the HTTP twin of the MCP `agent_start` tool's
    // `boardId` field. Stamped onto the child's `meta.boardId`; the task
    // ledger prefers it over the lineage walk — see session-spawn.ts.
    ...(typeof b.boardId === "string" && b.boardId.length > 0
      ? { boardId: b.boardId }
      : {}),
    ...(typeof b.role === "string" && b.role.length > 0 ? { role: b.role } : {}),
    ...((): { harnessWarnings?: string[] } => {
      const harnessWarnings = [
        ...(typeof b.role === "string" && b.role.length > 0 && !(typeof b.agent === "string" && b.agent.length > 0)
          ? [ROLE_ALIAS_DEPRECATION]
          : []),
        ...(typeof b.adapter === "string" ? [`POST /sessions/agent: ${ADAPTER_FIELD_DEPRECATION}`] : []),
      ]
      // `parseAuthField` drops unknown `auth` keys before the spawn core sees
      // them, so report them here: a caller that guessed `auth.profile` (now a
      // recognized alias) or any other stray key gets a visible notice rather
      // than a silent billing fallback.
      const unknownAuth = unknownAuthKeys(typeof b.auth === "string" ? tryParseJson(b.auth) : b.auth)
      if (unknownAuth.length > 0) {
        harnessWarnings.push(
          `POST /sessions/agent: unknown \`auth\` key(s) ignored: ${unknownAuth
            .map(key => `\`${key}\``)
            .join(", ")}. The \`auth\` block carries credential settings only; use ` +
            "`access.profileRef` to select a billing profile.",
        )
      }
      return harnessWarnings.length > 0 ? { harnessWarnings } : {}
    })(),
    ...(typeof b.promptAppend === "string" ? { promptAppend: b.promptAppend } : {}),
    ...browserField,
    ...(b.orchestrator !== undefined
      ? (() => {
          const parsed = parseOrchestratorField(b.orchestrator)
          return parsed !== undefined ? { orchestrator: parsed } : {}
        })()
      : {}),
    ...(b.mcpServers !== undefined
      ? (() => {
          const parsed = parseMcpServersField(b.mcpServers)
          return parsed !== undefined ? { mcpServers: parsed } : {}
        })()
      : {}),
    // Opt this session into Langfuse tracing — the HTTP twin of the
    // MCP `agent_start` tool's `trace` field. Tolerate a stringified
    // boolean (JSON `true`, or `"true"`/`"false"` from form-ish callers)
    // so the REST driver reaches the same registry gate the MCP tool does.
    ...(b.trace !== undefined
      ? (() => {
          const t =
            typeof b.trace === "boolean"
              ? b.trace
              : b.trace === "true"
                ? true
                : b.trace === "false"
                  ? false
                  : undefined
          return t !== undefined ? { trace: t } : {}
        })()
      : {}),
    // Permission-hold mode — the HTTP twin of the MCP `agent_start` tool's
    // `permissionHold` field (and `agentproto sessions start
    // --hold-permissions`). Tolerate a stringified boolean like `trace`.
    ...(b.permissionHold !== undefined
      ? (() => {
          const h =
            typeof b.permissionHold === "boolean"
              ? b.permissionHold
              : b.permissionHold === "true"
                ? true
                : b.permissionHold === "false"
                  ? false
                  : undefined
          return h ? { permissionHold: true } : {}
        })()
      : {}),
    ...notifyParentField,
    // Opt into direct in-band crash notification — the HTTP twin of the
    // MCP `agent_start` tool's `notifyParentOnCrash` field. Tolerate a
    // stringified boolean like `permissionHold`/`trace`.
    ...(b.notifyParentOnCrash !== undefined
      ? (() => {
          const n =
            typeof b.notifyParentOnCrash === "boolean"
              ? b.notifyParentOnCrash
              : b.notifyParentOnCrash === "true"
                ? true
                : b.notifyParentOnCrash === "false"
                  ? false
                  : undefined
          return n !== undefined ? { notifyParentOnCrash: n } : {}
        })()
      : {}),
    ...sentinelField,
    // Worktree isolation — the HTTP twin of the MCP `agent_start` tool's
    // `worktree` field. Same `spawnAgentSession` core resolves the
    // `worktrees.isolation` policy, so `always` bites here too and there's
    // no policy-bypassing spawn path.
    ...(b.worktree !== undefined
      ? (() => {
          const parsed = parseWorktreeField(b.worktree)
          return parsed !== undefined ? { worktree: parsed } : {}
        })()
      : {}),
    // Opt-in auto-restart policy — the HTTP twin of the MCP `agent_start`
    // tool's `restartPolicy` field (restart-scheduler PR-2).
    ...(b.restartPolicy !== undefined
      ? (() => {
          const parsed = parseRestartPolicyField(b.restartPolicy)
          return parsed !== undefined ? { restartPolicy: parsed } : {}
        })()
      : {}),
    ...turnRetryField,
    ...modelPolicyField,
    // Acknowledge an in-place spawn into a shared, dirty cwd — the HTTP
    // twin of the MCP `agent_start` tool's `allowSharedCwd` field. Tolerate
    // a stringified boolean like `permissionHold`/`trace`.
    ...(b.allowSharedCwd !== undefined
      ? (() => {
          const a =
            typeof b.allowSharedCwd === "boolean"
              ? b.allowSharedCwd
              : b.allowSharedCwd === "true"
                ? true
                : b.allowSharedCwd === "false"
                  ? false
                  : undefined
          return a ? { allowSharedCwd: true } : {}
        })()
      : {}),
    // Idle-reaper exemption — the HTTP twin of the MCP `agent_start` tool's
    // `keepAlive` field. Tolerate a stringified boolean like
    // `permissionHold`/`trace`/`allowSharedCwd`.
    ...(b.keepAlive !== undefined
      ? (() => {
          const k =
            typeof b.keepAlive === "boolean"
              ? b.keepAlive
              : b.keepAlive === "true"
                ? true
                : b.keepAlive === "false"
                  ? false
                  : undefined
          return k ? { keepAlive: true } : {}
        })()
      : {}),
    // Sandbox spawn — the HTTP twin of the MCP `agent_start` tool's `sandbox`
    // field. Accepts a provider slug string or an inline SandboxSpec object
    // (optionally carrying `reuse` for the reconnect path). Provider-specific
    // config is validated by the sandbox provider at boot time.
    ...(b.sandbox !== undefined
      ? (() => {
          const parsed = parseSandboxField(b.sandbox)
          return parsed !== undefined ? { sandbox: parsed } : {}
        })()
      : {}),
    ...preflightField,
    ...placementField,
    ...secretsField,
    // WP3 in-box app serve — the HTTP twin of the MCP `agent_start` tool's
    // `appServe` field. Accepts an object or a JSON-stringified one; requires
    // `dir` (and an integer `port` when given).
    ...(b.appServe !== undefined
      ? (() => {
          const parsed = parseAppServeField(b.appServe)
          return parsed !== undefined ? { appServe: parsed } : {}
        })()
      : {}),
    ...(sessionPresets && sessionPresets.length > 0 ? { sessionPresets } : {}),
  }
}

/** AIP-46 rule 4 on the HTTP spawn routes: the caller identity comes from the
 *  trusted header/query, never the body, and overwrites anything the body set. */
export function withHttpCaller<T extends object>(
  args: T,
  callerSessionId: string | undefined,
): T & { callerSessionId?: string; autoParentSessionId?: string } {
  return callerSessionId
    ? { ...args, callerSessionId, autoParentSessionId: callerSessionId }
    : args
}

/** HTTP status for a `spawnAgentSession` failure code — shared by
 *  `POST /sessions/agent` and `POST /sessions/:id/handoff`. */
export function spawnFailureStatus(code: string): number {
  if (code === "adapter_not_found" || code === "no_cwd") return 404
  if (code === "orchestrator_not_enabled" || code === "secrets_not_enabled") return 501
  if (
    code === "orchestrator_max_depth_exceeded" ||
    code === "orchestrator_child_quota_exceeded" ||
    code === "role_spawn_denied" ||
    code === "already_continued"
  ) {
    return 409
  }
  // Host memory/capacity guard: not a failure of the request, retry later (details.retryAfterMs).
  if (code === "capacity_deferred") return 503
  if (code === "delegation_denied") return 403
  // The box booted but cannot do what the spawn needs from where it sits: not
  // a caller mistake, and a different placement may work.
  if (code === "sandbox_preflight_failed" || code === "sandbox_placement_exhausted") return 502
  // The broker rejected the blind-secrets session (unknown name, locked vault, unreachable).
  if (code === "secrets_open_failed") return 502
  // Every egress address is cooling down for the model: nothing to boot right now.
  if (code === "sandbox_egress_all_cooling") return 503
  if (code === "auth_profile_denied") return 403
  if (code === "stdio_mount_denied") return 403
  if (code === "identity_unverified" || code === "identity_mismatch") return 403
  if (
    code === "invalid_role" ||
    code === "invalid_agent" ||
    code === "invalid_context_settings" ||
    code === "invalid_command_sandbox" ||
    code === "app_harness_unsupported" ||
    code === "app_host_too_old" ||
    code === "native_tools_unenforceable" ||
    code === "mcp_transport_unsupported" ||
    code === "agent_native_tools_invalid" ||
    code === "browser_unsupported" ||
    code === "worktree_requires_explicit_repo" ||
    code === "device_spawn_requires_repo_identity" ||
    code === "device_bridge_workspace_unknown" ||
    code === "access_profile_not_found" ||
    code === "access_profile_ineligible" ||
    code === "access_profile_conflict" ||
    code === "sandbox_cwd_invalid" ||
    code === "sandbox_preflight_invalid" ||
    code === "sandbox_spec_invalid" ||
    code === "placement_invalid" ||
    code === "device_spawn_unreachable" ||
    code === "device_offline" ||
    code === "cloud_spawn_refused" ||
    code === "resume_conversation_unavailable" || code === "resume_cwd_missing" ||
    code === "secrets_unsupported_target" || code === "secrets_spaces_unsupported" || code === "secrets_spaces_unresolved" || code === "secrets_env_template_unsupported" || code === "secrets_env_template_invalid" ||
    code === "model_policy_refused" ||
    code === "unknown_bundle" ||
    code === "session_preset_invalid" ||
    code === "operator_unresolvable"
  ) {
    return 400
  }
  return 500
}

/** Parse the `orchestrator` body field on `POST /sessions/agent` — the
 *  same flexible `boolean | object` shape the MCP `agent_start` tool's
 *  `jsonTolerant` schema accepts, including a JSON-stringified form of
 *  either (some HTTP clients serialize nested fields as strings the
 *  same way the MCP-over-stdio clients that motivated `jsonTolerant`
 *  do). Malformed values are dropped (undefined) rather than 400'd —
 *  matches this route's existing lenient body-field parsing. */
function parseOrchestratorField(
  raw: unknown,
): boolean | { tools?: string[]; maxDepth?: number; maxChildren?: number } | undefined {
  const value = typeof raw === "string" ? tryParseJson(raw) : raw
  if (typeof value === "boolean") return value
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>
    const tools = Array.isArray(obj.tools)
      ? obj.tools.filter((t): t is string => typeof t === "string")
      : undefined
    const maxDepth = typeof obj.maxDepth === "number" ? obj.maxDepth : undefined
    const maxChildren = typeof obj.maxChildren === "number" ? obj.maxChildren : undefined
    return {
      ...(tools ? { tools } : {}),
      ...(maxDepth !== undefined ? { maxDepth } : {}),
      ...(maxChildren !== undefined ? { maxChildren } : {}),
    }
  }
  return undefined
}

/** Parse the `worktree` body field — the same `boolean | { slug?, base? }`
 *  shape the MCP tool accepts, tolerant of a JSON-stringified value and a
 *  stringified boolean (see `parseOrchestratorField`). An object is reduced
 *  to only its recognised string keys; anything unparseable ⇒ undefined. */
function parseWorktreeField(raw: unknown): WorktreeField | undefined {
  const value = typeof raw === "string" ? tryParseJson(raw) ?? raw : raw
  if (typeof value === "boolean") return value
  if (value === "true") return true
  if (value === "false") return false
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>
    const slug = typeof obj.slug === "string" ? obj.slug : undefined
    const base = typeof obj.base === "string" ? obj.base : undefined
    const async = typeof obj.async === "boolean" ? obj.async : undefined
    const ms = (v: unknown): number | undefined =>
      typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : undefined
    const stallTimeoutMs = ms(obj.stallTimeoutMs)
    const maxMs = ms(obj.maxMs)
    return {
      ...(slug !== undefined ? { slug } : {}),
      ...(base !== undefined ? { base } : {}),
      ...(async !== undefined ? { async } : {}),
      ...(stallTimeoutMs !== undefined ? { stallTimeoutMs } : {}),
      ...(maxMs !== undefined ? { maxMs } : {}),
    }
  }
  return undefined
}

/** Parse the `mcpServers` body field — the same `AcpMcpServer[]` shape
 *  the MCP tool accepts, tolerant of a JSON-stringified array (see
 *  `parseOrchestratorField`). Entries missing a valid `name`/`transport`
 *  are dropped rather than failing the whole array. `headers` and
 *  `credentialRef` MUST survive this parse: they carry the mount's
 *  credentials, and a parser that rebuilds only `name`/`transport`/`ref`
 *  silently turns a credentialed mount into an anonymous one (observed
 *  live 2026-09-13: every `POST /sessions/agent` mcpServers entry lost
 *  its Authorization header here, while the same payload through the MCP
 *  `agent_start` tool — whose zod schema keeps both fields — reached the
 *  agent authenticated). Same rule for a `stdio` entry's `args`/`env`:
 *  dropping them launches the bare command without its flags. */
function parseMcpServersField(raw: unknown): AcpMcpServer[] | undefined {
  const value = typeof raw === "string" ? tryParseJson(raw) : raw
  if (!Array.isArray(value)) return undefined
  const servers: AcpMcpServer[] = []
  for (const item of value) {
    if (!item || typeof item !== "object") continue
    const o = item as Record<string, unknown>
    if (typeof o.name !== "string") continue
    if (o.transport !== "stdio" && o.transport !== "http" && o.transport !== "sse") continue
    servers.push({
      name: o.name,
      transport: o.transport,
      ...(typeof o.ref === "string" ? { ref: o.ref } : {}),
      ...(isStringRecord(o.headers) ? { headers: o.headers } : {}),
      ...(typeof o.credentialRef === "string" ? { credentialRef: o.credentialRef } : {}),
      ...(Array.isArray(o.args) && o.args.every(a => typeof a === "string")
        ? { args: o.args as string[] }
        : {}),
      ...(isStringRecord(o.env) ? { env: o.env } : {}),
    })
  }
  return servers
}

/** Parse the `options` body field — the same manifest-declared option
 *  id → value map (AIP-45 `options`, e.g. claude-code/claude-sdk's
 *  `base_url`/`auth_token`) the MCP `agent_start` tool accepts, tolerant of
 *  a JSON-stringified object (see `parseOrchestratorField`). Non-primitive
 *  values are dropped rather than failing the whole map — `composeSpawn`
 *  validates the survivors against each option's declared type. */
function parseOptionsField(
  raw: unknown,
): Record<string, boolean | number | string> | undefined {
  const value = typeof raw === "string" ? tryParseJson(raw) : raw
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const out: Record<string, boolean | number | string> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "boolean" || typeof v === "number" || typeof v === "string") {
      out[k] = v
    }
  }
  return out
}

/** Parse the `auth` body field — `{ mode?, token?, apiKey?, loginFile? }`,
 *  tolerant of a
 *  JSON-stringified object (see `parseOrchestratorField`). Deliberately
 *  narrow: only the known keys survive, so an unrelated stray field can't
 *  smuggle anything unexpected into the resolved spawn config. */
function parseAuthField(
  raw: unknown,
): (DefaultsAdapterAuthConfig & { profile?: unknown; profileRef?: unknown }) | undefined {
  const value = typeof raw === "string" ? tryParseJson(raw) : raw
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const obj = value as Record<string, unknown>
  const mode = obj.mode === "subscription" || obj.mode === "api-key" ? obj.mode : undefined
  const token = typeof obj.token === "string" ? obj.token : undefined
  const apiKey = typeof obj.apiKey === "string" ? obj.apiKey : undefined
  // The deprecated auth-profile aliases the spawn core folds into
  // `access.profileRef` — kept so the HTTP route does not silently drop an
  // account the caller meant to pin. Forwarded raw: the core reports a
  // malformed one. Any OTHER unknown key is still dropped
  // (and reported as a warning by the caller, see `unknownAuthKeys`).
  const { profile, profileRef } = obj
  // Forward the other credential keys the MCP `agent_start` route already
  // honors, so a valid `auth.source` / `auth.provider` is not silently dropped
  // here while `unknownAuthKeys` treats it as known.
  const source = typeof obj.source === "string" ? obj.source : undefined
  const provider =
    typeof obj.provider === "string" && obj.provider.length > 0
      ? (obj.provider as DefaultsAdapterAuthConfig["provider"])
      : undefined
  const credentialEnv = typeof obj.credentialEnv === "string" ? obj.credentialEnv : undefined
  const rawExtra = obj.extraEnv
  const extraEnv =
    rawExtra && typeof rawExtra === "object" && !Array.isArray(rawExtra)
      ? Object.fromEntries(
          Object.entries(rawExtra as Record<string, unknown>).filter(
            (e): e is [string, string] => typeof e[1] === "string",
          ),
        )
      : undefined
  return {
    ...(mode ? { mode } : {}),
    ...(token !== undefined ? { token } : {}),
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(profile !== undefined ? { profile } : {}),
    ...(profileRef !== undefined ? { profileRef } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(credentialEnv !== undefined ? { credentialEnv } : {}),
    ...(extraEnv !== undefined ? { extraEnv } : {}),
    ...(obj.isolateDataHome === false ? { isolateDataHome: false } : {}),
    // BOX-LOGIN BRIDGE: the host's forward-to-box marker — `true` only when
    // the redacted login copy was actually uploaded into this box (see
    // `box-login-bridge.ts`). Deliberately boolean-strict so a stray truthy
    // value can't convince the box to skip its fail-loud verify for a file
    // that never landed.
    ...(obj.loginFile === true ? { loginFile: true } : {}),
  }
}

function parseRouteField(raw: unknown): { gateway: string; baseUrl?: string } | undefined {
  const value = typeof raw === "string" ? tryParseJson(raw) : raw
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const obj = value as Record<string, unknown>
  if (typeof obj.gateway !== "string" || obj.gateway.length === 0) return undefined
  return {
    gateway: obj.gateway,
    ...(typeof obj.baseUrl === "string" && obj.baseUrl.length > 0 ? { baseUrl: obj.baseUrl } : {}),
  }
}

/** Parse the `maxCostUsd` body field — the HTTP twin of the MCP `agent_start`
 *  tool's scalar hard-cost ceiling. Tolerates a numeric string; only a finite
 *  positive number survives (anything else is dropped, never guessed). */
function parseMaxCostUsdField(raw: unknown): { maxCostUsd: number } | undefined {
  const n = typeof raw === "string" ? Number(raw) : raw
  return typeof n === "number" && Number.isFinite(n) && n > 0
    ? { maxCostUsd: n }
    : undefined
}

/** Parse the `costBudget` body field — the HTTP twin of the MCP `agent_start`
 *  tool's windowed governance cap `{ maxCostUsd, window, scope }`. Tolerant
 *  of a JSON-stringified object (see `parseOrchestratorField`). All three
 *  fields must be well-formed or the whole field is dropped — never a partial
 *  budget that would silently misbehave. */
function parseCostBudgetField(
  raw: unknown,
): { maxCostUsd: number; window: string; scope: "session" | "profile" } | undefined {
  const value = typeof raw === "string" ? tryParseJson(raw) : raw
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const obj = value as Record<string, unknown>
  const usd = typeof obj.maxCostUsd === "string" ? Number(obj.maxCostUsd) : obj.maxCostUsd
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0) return undefined
  if (typeof obj.window !== "string" || obj.window.length === 0) return undefined
  if (obj.scope !== "session" && obj.scope !== "profile") return undefined
  return { maxCostUsd: usd, window: obj.window, scope: obj.scope }
}

function parseAccessField(raw: unknown): { profileRef?: string; profileRefs?: string[] } | undefined {
  const value = typeof raw === "string" ? tryParseJson(raw) : raw
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const out: { profileRef?: string; profileRefs?: string[] } = {}
  if (typeof record.profileRef === "string" && record.profileRef.length > 0) {
    out.profileRef = record.profileRef
  }
  if (Array.isArray(record.profileRefs)) {
    const refs = record.profileRefs.filter((r): r is string => typeof r === "string" && r.length > 0)
    if (refs.length > 0) out.profileRefs = refs
  }
  // Unknown keys go through so the spawn core refuses or reports them, as it
  // does for the MCP tool.
  for (const key of unknownAccessKeys(record)) Object.assign(out, { [key]: record[key] })
  return Object.keys(out).length > 0 ? out : undefined
}

/** Parse the `inference` body field — the HTTP twin of the MCP `agent_start`
 *  tool's `inference` field (SESSION-INFERENCE-BINDING). Tolerant of a
 *  JSON-stringified object (see `parseOrchestratorField`). */
function parseInferenceField(
  raw: unknown,
): { endpoint?: string; model?: string; force?: boolean; headroomPct?: number } | undefined {
  const value = typeof raw === "string" ? tryParseJson(raw) : raw
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const obj = value as Record<string, unknown>
  const force =
    typeof obj.force === "boolean" ? obj.force : obj.force === "true" ? true : obj.force === "false" ? false : undefined
  const headroomPctRaw = typeof obj.headroomPct === "string" ? Number(obj.headroomPct) : obj.headroomPct
  const headroomPct =
    typeof headroomPctRaw === "number" && Number.isFinite(headroomPctRaw) && headroomPctRaw >= 0 && headroomPctRaw <= 95
      ? headroomPctRaw
      : undefined
  return {
    ...(typeof obj.endpoint === "string" && obj.endpoint.length > 0 ? { endpoint: obj.endpoint } : {}),
    ...(typeof obj.model === "string" && obj.model.length > 0 ? { model: obj.model } : {}),
    ...(force !== undefined ? { force } : {}),
    ...(headroomPct !== undefined ? { headroomPct } : {}),
  }
}

/** Parse the `restartPolicy` body field on `POST /sessions/agent` — the HTTP
 *  twin of the MCP `agent_start` tool's `restartPolicy` field (restart-
 *  scheduler PR-2). Tolerates a JSON-stringified object (see
 *  `parseOrchestratorField`). All six required fields must parse to their
 *  expected primitive type or the whole field is dropped (`undefined`) —
 *  never a partial/malformed policy that would silently misbehave. */
function parseRestartPolicyField(raw: unknown): RestartPolicy | undefined {
  const value = typeof raw === "string" ? tryParseJson(raw) : raw
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const obj = value as Record<string, unknown>
  const on = Array.isArray(obj.on)
    ? obj.on.filter(
        (v): v is "crashed" | "error" | "sandbox-gone" =>
          v === "crashed" || v === "error" || v === "sandbox-gone",
      )
    : undefined
  const maxRetries = typeof obj.maxRetries === "number" ? obj.maxRetries : undefined
  const windowMs = typeof obj.windowMs === "number" ? obj.windowMs : undefined
  const baseDelayMs = typeof obj.baseDelayMs === "number" ? obj.baseDelayMs : undefined
  const factor = typeof obj.factor === "number" ? obj.factor : undefined
  const maxDelayMs = typeof obj.maxDelayMs === "number" ? obj.maxDelayMs : undefined
  if (
    !on ||
    on.length === 0 ||
    maxRetries === undefined ||
    windowMs === undefined ||
    baseDelayMs === undefined ||
    factor === undefined ||
    maxDelayMs === undefined
  ) {
    return undefined
  }
  const resume = typeof obj.resume === "boolean" ? obj.resume : undefined
  return {
    on,
    maxRetries,
    windowMs,
    baseDelayMs,
    factor,
    maxDelayMs,
    ...(resume !== undefined ? { resume } : {}),
  }
}

/** Parse the `sandbox` body field — a provider slug string (e.g. `"e2b"`) or
 *  an inline `SandboxSpecInput` object, optionally carrying `reuse:
 *  "<sandboxId>"` for the reconnect path. Tolerates a JSON-stringified value.
 *
 *  The inline object is validated against the SAME `sandboxSpecWithReuseSchema`
 *  the MCP `agent_start` tool uses, and the WHOLE validated spec is forwarded.
 *  The previous hand-rolled version pulled out only `provider`/`config`/`reuse`
 *  and silently dropped `extraPorts`, `env` (passthrough/auth), `lifecycle`,
 *  and everything else — so a box booted via HTTP came up with no ports and no
 *  secrets while the identical MCP call worked (the #1150 regression). An
 *  object that fails validation yields `undefined` (the caller then spawns
 *  with no sandbox) rather than a half-populated spec. */
function parseSandboxField(raw: unknown): string | SandboxSpecInput | undefined {
  const value = typeof raw === "string" ? tryParseJson(raw) ?? raw : raw
  if (typeof value === "string" && value.length > 0) return value
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  // `config` is required by the schema; default it so a minimal `{provider}`
  // spec still validates (matching the prior tolerant behaviour) while every
  // other field flows through the schema untouched.
  const candidate = { config: {}, ...(value as Record<string, unknown>) }
  const parsed = sandboxSpecWithReuseSchema.safeParse(candidate)
  if (!parsed.success) return undefined
  return parsed.data as SandboxSpecInput
}

/** Parse the `preflight` body field: an array of probe ids, or its JSON string. */
function parsePreflightField(raw: unknown): string[] | undefined {
  let value = raw
  if (typeof value === "string") {
    try {
      value = JSON.parse(value)
    } catch {
      return undefined
    }
  }
  if (!Array.isArray(value)) return undefined
  const ids = value.filter((v): v is string => typeof v === "string" && v.length > 0)
  return ids.length > 0 ? ids : undefined
}

/** Parse the `appServe` body field (WP3) — `{ dir, port? }`, tolerant of a
 *  JSON-stringified value (same lenient shape as `parseSandboxField`).
 *  `port` defaults to `DEFAULT_APP_SERVE_PORT`; anything without a non-empty
 *  string `dir` ⇒ undefined (dropped, matching this route's body parsing). */
function parseAppServeField(raw: unknown): SandboxAppServeSpec | undefined {
  const text = typeof raw === "string" ? raw : JSON.stringify(raw)
  const record = parseJsonRecordText(text)
  if (!record) return undefined
  const dir = record.dir
  const port = record.port
  if (typeof dir !== "string" || dir.length === 0) return undefined
  if (port !== undefined && (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535)) {
    return undefined
  }
  return { dir, port: typeof port === "number" ? port : DEFAULT_APP_SERVE_PORT }
}

/** The `commandSandbox` body field — `"off" | "workspace" | "strict"`, the
 *  same enum as `agent_start`. Anything else ⇒ undefined; the route rejects
 *  that case first (`invalidSpawnHttpField`), so it never reaches a spawn. */
function parseCommandSandboxField(raw: unknown): SandboxMode | undefined {
  const parsed = commandSandboxSchema.safeParse(raw)
  return parsed.success ? parsed.data : undefined
}

/** Body-level rejections for `POST /sessions/agent` / `POST /sessions/chat`,
 *  checked before spawning. Only fields where silently dropping a bad value
 *  would be unsafe land here: a typo'd `commandSandbox` would spawn the
 *  adapter unconfined while the caller believes it's confined, a malformed
 *  `auth` or `access` would bill the default account. Returns the 400
 *  body, or undefined when the body is fine. */
export function invalidSpawnHttpField(
  b: Record<string, unknown>,
): { error: string; message: string } | undefined {
  if (b.commandSandbox !== undefined && parseCommandSandboxField(b.commandSandbox) === undefined) {
    return {
      error: "invalid_command_sandbox",
      message: `commandSandbox must be one of "off", "workspace", "strict" (got ${JSON.stringify(b.commandSandbox)}).`,
    }
  }
  if (b.commandSandboxWrites !== undefined && !commandSandboxWritesSchema.safeParse(b.commandSandboxWrites).success) {
    return {
      error: "invalid_command_sandbox",
      message: `commandSandboxWrites must be "workspace" (got ${JSON.stringify(b.commandSandboxWrites)}).`,
    }
  }
  if (b.commandSandboxUnreadable !== undefined) {
    const parsed = commandSandboxUnreadableSchema.safeParse(b.commandSandboxUnreadable)
    if (!parsed.success) {
      return {
        error: "invalid_command_sandbox",
        message: `commandSandboxUnreadable must be 1 to 64 absolute paths (or "~/…"): ${parsed.error.issues[0]?.message ?? "invalid"}.`,
      }
    }
  }
  // Dropping either one would bill the default account. The value is never
  // echoed: a caller may have put a secret there.
  for (const field of ["auth", "access"] as const) {
    const raw = b[field]
    if (raw === undefined || raw === null || raw === "") continue
    const value = typeof raw === "string" ? tryParseJson(raw) : raw
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return {
        error: `invalid_${field}`,
        message: `${field} must be an object. To select a billing profile pass access.profileRef: { "access": { "profileRef": "<id>" } }.`,
      }
    }
  }
  if (b.placement !== undefined && b.placement !== null) {
    if (parseWithJsonTolerance(placementInputSchema, b.placement) === undefined) {
      return {
        error: "placement_invalid",
        message:
          "placement must be { ladder: [{ sandbox, model?, access?, preflight?, turnRetry? }, ...] } with 1 to " +
          `${MAX_PLACEMENT_RUNGS} rungs; unknown keys are rejected.`,
      }
    }
    if (b.sandbox !== undefined && b.sandbox !== null && b.sandbox !== "") {
      return {
        error: "placement_invalid",
        message: "placement and sandbox are mutually exclusive; put the sandbox on a ladder rung.",
      }
    }
  }
  if (
    b.secrets !== undefined &&
    b.secrets !== null &&
    parseWithJsonTolerance(secretsInputSchema, b.secrets) === undefined
  ) {
    return {
      error: "secrets_invalid",
      message: 'secrets must be { mode: "blind", allow?: [secret names], spaces?: ["project/env", ...] | "default", allowHosts?: [hosts], envTemplate?: dotenv text } with allow or spaces set; unknown keys are rejected.',
    }
  }
  if (
    b.modelPolicy !== undefined &&
    b.modelPolicy !== null &&
    parseWithJsonTolerance(modelPolicyInputSchema, b.modelPolicy) === undefined
  ) {
    return {
      error: "invalid_model_policy",
      message: 'modelPolicy must be { allow?: string[], block?: string[] } of model list ids; unknown keys are rejected.',
    }
  }
  return undefined
}

/** Validate a body field against the SAME zod shape `agent_start` uses,
 *  tolerating a JSON-stringified value like this route's other object
 *  fields. A value that fails validation ⇒ undefined (dropped). */
function parseWithJsonTolerance<T>(schema: ZodType<T>, raw: unknown): T | undefined {
  const value = typeof raw === "string" ? tryParseJson(raw) ?? raw : raw
  const parsed = schema.safeParse(value)
  return parsed.success ? parsed.data : undefined
}

/** The `skills` body field — a string array, or a JSON-stringified one. */
export function parseSkillsField(raw: unknown): string[] | undefined {
  const value = typeof raw === "string" ? tryParseJson(raw) : raw
  if (!Array.isArray(value) || !value.every(s => typeof s === "string")) return undefined
  return value
}

/** A boolean body field, tolerating `"true"`/`"false"` like `trace`. */
function parseBooleanField(raw: unknown): boolean | undefined {
  if (typeof raw === "boolean") return raw
  if (raw === "true") return true
  if (raw === "false") return false
  return undefined
}

/** The `notifyUrl` body field — an absolute http(s) URL, as `agent_start`'s
 *  `z.string().url()` requires. Anything else ⇒ undefined (dropped). */
function parseNotifyUrlField(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length === 0) return undefined
  try {
    const url = new URL(raw)
    return url.protocol === "http:" || url.protocol === "https:" ? raw : undefined
  } catch {
    return undefined
  }
}

/** The `notifySecret` body field — a `whsec_...` Standard Webhooks secret,
 *  as `agent_start`'s schema requires. Anything else ⇒ undefined (dropped;
 *  `notifyUrl` still fires, unauthenticated, same as when no secret is set). */
function parseNotifySecretField(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length === 0) return undefined
  return decodeWhsecSecret(raw) !== null ? raw : undefined
}

/** Extra response headers for a spawn failure body: `Retry-After` (whole seconds) for a capacity deferral. */
export function spawnFailureHeaders(status: number, body: unknown): Record<string, string> {
  const ms = (body as { error?: unknown; retryAfterMs?: unknown } | null)
  if (status !== 503 || ms?.error !== "capacity_deferred" || typeof ms.retryAfterMs !== "number") return {}
  return { "retry-after": String(Math.max(1, Math.ceil(ms.retryAfterMs / 1000))) }
}
