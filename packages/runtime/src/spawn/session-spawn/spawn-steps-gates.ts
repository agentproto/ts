/** Ordered steps of `spawnAgentSessionOnce`; each runs once, in the order the caller invokes them. */
import { sessionRestrictionsFor } from "../../tools/session-restrictions/record.js"
import { delegationReachFor, shouldInjectDaemonSelfMount, buildDaemonSelfMountEntry, stampDaemonCallerSessionId, mountImports, importFiltersSkipReason, importMountsForToolFilters } from "../session-spawn/mcp-mounts.js"
import { harnessDeprecationPrefix } from "../session-spawn/sandbox.js"
import { existsSync } from "node:fs"
import { hasNativeConversation } from "../../lifecycle/resume-strategies.js"
import { adapterConfigDirFor, mintSessionId } from "../../sessions/contract.js"
import { CloudSpawnError, cloudRepoSpawnEnv, encodeCloudSessionMeta, resolveCloudResumeId } from "@agentproto/cloud-agent"
import { discoverRestoredAdapterConversation } from "../../sandbox/adapter-store.js"
import { defaultTurnRetryForSpawn, type TurnRetryPolicyInput } from "../../lifecycle/turn-retry-policy.js"
import { workspaceRemotePort } from "../../config/workspaces-config.js"
import { loadConfig } from "../../config/config.js"
import { resolveBundleDefaults } from "../../config/spawn-defaults.js"
import {
  DEFAULT_BUNDLE_VALIDATION_MODE,
  describeUnknownBundles,
  effectiveBundles,
  loadBundles,
} from "../../bundles.js"
import { loadImportedMcps, type ImportedMcpsConfig } from "../../mcp/imports.js"
import { serviceableModelRoutes, suggestModelSlugs } from "../../catalog-models.js"
import { KeychainStore } from "@agentproto/auth"
import { DEFAULT_ROLE_DEPTH_CUTOFF, resolveRole, canSpawn, unknownDefaultAgents, RoleProfile } from "../../orchestration/role.js"
import { DEFAULT_DELEGATION_GATE_MODE, decideDelegation, recordDelegation, type DelegationVerdict } from "../../permissions/delegation-gate.js"
import { DEFAULT_PROFILE_GATE_MODE, callerProfileSet, decideProfileUse, recordProfileUse, type ProfileVerdict } from "../../accounts/profile-gate.js"
import { DEFAULT_STDIO_MOUNT_GATE_MODE, decideStdioMount, recordStdioMount, stdioMountRequests, type StdioMountVerdict } from "../../permissions/stdio-mount-gate.js"
import type { AllowlistEntry } from "../../command-allowlist.js"
import { claimClassOf, decideSpawnProof, recordSpawnProof, spawnGateCallerId } from "../../permissions/proof-gate.js"
import { decide as decidePermission } from "../../permissions/permissions.js"
import { resolveDeferredToolsGatewayOption, resolveSpawnDeferredTools } from "../../tools/deferred-tools.js"
import { join } from "node:path"
import { antigravitySurfaceProfile } from "../../antigravity-surface.js"
import { sessionTokenModeOf } from "../../config/identity-defaults.js"
import { type SandboxOrchestratorForward, narrowSandboxOrchestratorForward } from "./spawn-helpers.js"
import type { SpawnAgentSessionResult } from "../session-spawn.js"
import type { SpawnContext } from "./spawn-context.js"

export async function resolveSpawnRoleAndGates(ctx: SpawnContext): Promise<SpawnAgentSessionResult | undefined> {
  const { deps, callerAgentId, callerCredentialSessionId, callerScope, childDepth, cloudResolved, loadDefaultsConfig, registry, requestedMcpServers, roleRegistry, spawnWarnings, worktreeRequest } = ctx

  // `worktree.async` returns before the tree — and therefore the driver
  // session — exists, so there is no first-turn output for `wait` to block
  // on and return. The two are a contradiction, not a priority order; fail
  // loud here (no side effects yet) rather than silently picking one.
  if (worktreeRequest?.async && ctx.input.wait) {
    return {
      ok: false,
      code: "worktree_async_wait_conflict",
      message:
        "agent_start: `worktree.async` and `wait` cannot be combined — async " +
        "provisioning returns before the worktree (and the driver session in " +
        "it) exists, so there is no first-turn output for `wait` to block on. " +
        "Drop `wait` and poll the session's `status` instead, or drop " +
        "`worktree.async` to provision synchronously.",
    }
  }
  // ── Model-slug advisory (opaque late failure → early "did you mean") ──────
  // The money-safety guard below (`checkModelWalletEligibility`) DELIBERATELY
  // passes a slug unknown to the local catalog (`serviceableModelRoutes` empty
  // ⇒ a mismatch can't be proven, so it never rejects): a genuinely-new model,
  // and an adapter like hermes whose `model` option is free-form OpenRouter/
  // OpenAI ids, must still spawn. The cost of that latitude is a TYPO'd slug —
  // `deepseek-chat` for `deepseek/deepseek-chat`, `moonshot/kimi-k2` for
  // `moonshotai/kimi-k2`, `glm-5.2` for `z-ai/glm-5.2` — sailing through and
  // 404'ing opaquely deep inside the provider call, with nothing at the spawn
  // boundary to point at it. When the caller named an EXPLICIT `model` the
  // catalog doesn't know BUT a known id shares its bare product (the wrong- or
  // missing-vendor/route-prefix signal), surface a non-fatal "did you mean" so
  // the breadcrumb lands in the spawn response (`warnings`) + the log instead
  // of only in an upstream stack trace. Advisory, NEVER a reject — a
  // suggestion-less unknown slug (a real new model) still spawns silently, in
  // step with the guard's own never-reject-an-unknown-model rule. Skipped for a
  // sandbox spawn (the box's own daemon validates its model) and for the
  // adapter's own default (always a catalogued id).
  if (
    ctx.input.sandbox === undefined &&
    ctx.input.model !== undefined &&
    serviceableModelRoutes(ctx.input.model).length === 0
  ) {
    const suggestions = suggestModelSlugs(ctx.input.model)
    if (suggestions.length > 0) {
      const warn =
        `agent_start: model "${ctx.input.model}" is not in the local model catalog, but ` +
        `${suggestions.length > 1 ? "these known ids share" : `"${suggestions[0]}" shares`} its ` +
        `name — did you mean ${suggestions.map(s => `"${s}"`).join(", ")}? Spawning anyway ` +
        `(the adapter/provider validates the slug upstream); if this is a typo it will fail ` +
        `opaquely there, so re-spawn with the fully-qualified id above.`
      spawnWarnings.push(warn)
      console.warn(`[agent_start] ${warn}`)
    }
  }
  // Config-level defaults (WP: session-skills-defaults) — auto-apply
  // `defaults.skills` / `defaults.options` (global + per-adapter) unless
  // the caller's explicit `agent_start` fields already say otherwise.
  // Pure merge in `resolveSpawnDefaults`; adapter-shape folding (e.g.
  // hermes' comma-joined `options.skills`) in `normalizeSkillsOption`,
  // using the manifest's own declared option type via `resolved`.
  // Loaded here (before the role/orchestrator decisions below) because
  // both `defaultRoleDepthCutoff` and `skills`/`options` come from the
  // same block.
  const configDefaults = loadDefaultsConfig
    ? await loadDefaultsConfig()
    : (await loadConfig()).defaults
  ctx.configDefaults = configDefaults
  // Capability bundles (PLAN D phase 1) — resolved right alongside
  // `configDefaults` since both come from the same config load; EXPANSION
  // (turning `bundleIds` into `mcpServers` entries, below) needs
  // `~/.agentproto/bundles.json` + the imported-MCP set, so it happens later,
  // once `mintedSessionId` exists.
  const resolvedBundleDefaults = resolveBundleDefaults(
    configDefaults,
    ctx.input.adapter,
    { bundles: ctx.input.bundles, daemonMount: ctx.input.daemonMount },
  )
  // AIP-66 §4: a managed cloud agent has no MCP surface (the vendor owns the
  // harness). Explicit `bundles`/`daemonMount` were already refused by name
  // above; what reaches here is a config default, which is skipped silently.
  const bundleIds = cloudResolved ? [] : resolvedBundleDefaults.bundleIds
  ctx.bundleIds = bundleIds
  const explicitDaemonMount = cloudResolved ? false : resolvedBundleDefaults.daemonMount
  ctx.explicitDaemonMount = explicitDaemonMount
  const bundleSkillsUnion = new Set<string>()
  ctx.bundleSkillsUnion = bundleSkillsUnion
  // Spawn-time role (see role.ts). Resolved BEFORE the orchestrator/
  // hermes-default mcpServers decisions below so `toolPolicy.delegation`
  // can gate both — the hard tool gate this whole primitive exists for.
  
  try {
    ctx.role = resolveRole(
      ctx.input.role,
      childDepth,
      configDefaults?.defaultRoleDepthCutoff,
      roleRegistry,
      undefined,
      configDefaults?.spawn?.defaultAgent,
    )
  } catch (err) {
    return {
      ok: false,
      code: "invalid_role",
      message: `agent_start: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
  if (ctx.input.role === undefined) {
    // Same boundary `resolveRole` uses to pick root/nested: `depth < cutoff`,
    // not `depth === 0`. A configured cutoff > 1 binds `defaultAgent.root` at
    // depths 1..cutoff-1, so the warning must follow it or it names the side
    // that was never consulted.
    const cutoff = configDefaults?.defaultRoleDepthCutoff ?? DEFAULT_ROLE_DEPTH_CUTOFF
    const side = childDepth < cutoff ? "root" : "nested"
    for (const name of unknownDefaultAgents(
      configDefaults?.spawn?.defaultAgent,
      roleRegistry,
      side,
    )) {
      spawnWarnings.push(
        `agent_start: defaults.spawn.defaultAgent names "${name}", which is not a known agent or role; the built-in default applies.`,
      )
    }
  }
  // AIP-46 spawn proof gate, counters always on, before every other gate
  // (identity precedes authorisation). A `callerScope` is proven by its own
  // token; an unscoped caller is proven only when the request carried a
  // session token minted for the session it names. `defaults.identity.
  // requireProof` is opt-in and defaults empty; when it lists `session:spawn`
  // a `claimed` caller is refused `identity_unverified` and a credential
  // naming another session `identity_mismatch`. Enforcement is skipped while
  // `defaults.identity.sessionTokens` is `off`: no token is minted, so nobody
  // could ever be proven (rule 8), and the reading counts as ignored.
  const proofCallerId = spawnGateCallerId(callerScope, ctx.input)
  const proofCallerDescriptor =
    proofCallerId !== undefined ? registry.get(proofCallerId) : undefined
  const proofVerdict = decideSpawnProof({
    callerSessionId: proofCallerId,
    callerKnown: proofCallerDescriptor !== undefined,
    callerExternal: proofCallerDescriptor?.kind === "external",
    scoped: callerScope !== undefined,
    credentialSessionId: callerCredentialSessionId,
  })
  const proofClaimClass =
    proofVerdict === "claimed" && proofCallerId !== undefined
      ? claimClassOf(proofCallerId, proofCallerDescriptor)
      : undefined
  const proofListed = (configDefaults?.identity?.requireProof ?? []).includes("session:spawn")
  const proofTokensOn = sessionTokenModeOf(configDefaults) !== "off"
  const refuseClaimed = proofListed && proofTokensOn && proofVerdict === "claimed"
  const refuseMismatch = proofListed && proofTokensOn && proofVerdict === "mismatch"
  recordSpawnProof(proofVerdict, {
    listed: proofListed,
    refused: refuseClaimed || refuseMismatch,
    ...(proofClaimClass !== undefined ? { claimClass: proofClaimClass } : {}),
    surface: callerScope ? "scoped" : "mcp",
    ...(proofCallerId !== undefined ? { callerId: proofCallerId } : {}),
    tokensOn: proofTokensOn,
  })
  if (refuseClaimed) {
    const reason =
      proofClaimClass === "undelivered"
        ? `this session's adapter or placement could not be given a session token, so it cannot spawn while "session:spawn" is listed (AIP-46 rule 8).`
        : `the request omitted the session token it was given; present it on this request.`
    return {
      ok: false,
      code: "identity_unverified",
      message:
        `agent_start: the caller session did not present its session token on this request, so it ` +
        `cannot spawn while "session:spawn" requires proof: ${reason}`,
      details: {
        gate: "proof",
        action: "session:spawn",
        claimClass: proofClaimClass,
      },
    }
  }
  if (refuseMismatch) {
    return {
      ok: false,
      code: "identity_mismatch",
      message:
        `agent_start: the session token on this request was minted for a different session than the ` +
        `caller it names, so it cannot spawn while "session:spawn" requires proof.`,
      details: {
        gate: "proof",
        action: "session:spawn",
      },
    }
  }
  // AIP-46 delegation gate, observe first. On every nested spawn (scoped
  // or unscoped), compare the child's bound agent against the CALLING
  // session's agent `delegatesTo`. `observe` (the default) only counts and
  // warns, changing no decision; `enforce` refuses a child the caller does
  // not declare, before the lattice below. `off` skips the work entirely.
  const delegationGateMode = configDefaults?.spawn?.delegationGate ?? DEFAULT_DELEGATION_GATE_MODE
  let delegationVerdict: DelegationVerdict | undefined
  if (delegationGateMode !== "off") {
    const gateCallerId = spawnGateCallerId(callerScope, ctx.input)
    const callerDescriptor = gateCallerId !== undefined ? registry.get(gateCallerId) : undefined
    const callerMeta = callerDescriptor?.meta
    const callerAgent =
      (typeof callerMeta?.agentSlug === "string" ? callerMeta.agentSlug : undefined) ??
      callerScope?.role ??
      (typeof callerMeta?.role === "string" ? callerMeta.role : undefined)
    // A manifest-bound caller's list was frozen at ITS spawn; read that,
    // never the manifest file (a session that rewrote its own AGENT.md must
    // not widen its own grant). Every other caller keeps the role path.
    let callerDelegatesTo: readonly string[] | undefined
    if (typeof callerMeta?.agentDelegatesTo === "string" && callerMeta.agentDelegatesTo !== "") {
      callerDelegatesTo = callerMeta.agentDelegatesTo.split(",")
    } else if (callerAgent !== undefined) {
      try {
        callerDelegatesTo = resolveRole(
          callerAgent,
          callerScope?.depth ?? 0,
          configDefaults?.defaultRoleDepthCutoff,
          roleRegistry,
          undefined,
          configDefaults?.spawn?.defaultAgent,
        ).delegatesTo
      } catch {
        // A manifest agent id is not a built-in or pack role: when its spawn
        // recorded no manifest delegates_to, it declares nothing the gate can
        // evaluate, so the legacy rule applies.
        callerDelegatesTo = undefined
      }
    }
    const childAgent = callerAgentId ?? ctx.role.name
    delegationVerdict = decideDelegation({
      callerSessionId: gateCallerId,
      callerAgent,
      callerDelegatesTo,
      childAgent,
    })
    recordDelegation(delegationVerdict, {
      mode: delegationGateMode,
      ...(callerAgent !== undefined ? { callerAgent } : {}),
      childAgent,
      surface: callerScope ? "scoped" : "mcp",
    })
    if (delegationGateMode === "enforce" && delegationVerdict === "would_deny") {
      const list = callerDelegatesTo ?? []
      return {
        ok: false,
        code: "delegation_denied",
        message:
          `agent_start: agent "${callerAgent}" does not declare "${childAgent}" in delegatesTo ` +
          `(allowed: ${list.length > 0 ? list.join(", ") : "(none)"}).`,
        details: {
          gate: "agent",
          callerAgent,
          childAgent,
          delegatesTo: [...list],
          legacyCode: "role_spawn_denied",
        },
      }
    }
  }
  // AIP-46 auth-profile gate, observe first. A nested spawn may name an
  // auth profile only when it is in the CALLING session's set: its own
  // recorded `accessProfile.profileRef` plus `defaults.spawn.sharedProfiles`.
  // Only the profiles the REQUEST names are evaluated (captured before preset
  // expansion above); a profile from a preset, manifest or config layer is
  // operator or author configuration, not a request. Spawns with no trusted
  // caller (continue-fresh, restart, migrate, cron, retries, a root spawn)
  // are `no_caller` and never gated: the host's own auth authorises them.
  const profileGateMode = configDefaults?.spawn?.profileGate ?? DEFAULT_PROFILE_GATE_MODE
  let profileVerdict: ProfileVerdict | undefined
  if (profileGateMode !== "off") {
    const gateCallerId = spawnGateCallerId(callerScope, ctx.input)
    const callerDescriptor = gateCallerId !== undefined ? registry.get(gateCallerId) : undefined
    const callerKnown = callerDescriptor !== undefined
    // An external identifier is a label, evaluated as anonymous (AIP-46 rule
    // 7): the operator's own Claude Desktop or CLI session registers as one.
    const callerExternal = callerDescriptor?.kind === "external"
    const callerProfiles = callerProfileSet({
      caller: callerDescriptor,
      shared: configDefaults?.spawn?.sharedProfiles ?? [],
    })
    const requestedProfiles: string[] = []
    for (const ref of [
      ctx.requestedAccess?.profileRef,
      ...(ctx.requestedAccess?.profileRefs ?? []),
      // Delegating a profile to a box supervisor hands out the right to bill
      // it, so it is held to the same "own or shared" rule as naming it.
      ...(ctx.requestedAccess?.delegateProfileRefs ?? []),
    ]) {
      if (ref !== undefined && ref !== "" && !requestedProfiles.includes(ref)) {
        requestedProfiles.push(ref)
      }
    }
    const decision = decideProfileUse({
      callerSessionId: gateCallerId,
      callerKnown,
      callerExternal,
      requested: requestedProfiles,
      callerProfiles,
    })
    profileVerdict = decision.verdict
    let denied = decision.denied
    if ((profileVerdict === "allowed" || profileVerdict === "would_deny") && callerDescriptor) {
      // decide() answers "may this principal use this profile" for each ref;
      // the gate derives its verdict from those answers so introspection and
      // enforcement cannot drift.
      const principal = { kind: "session" as const, session: callerDescriptor }
      denied = requestedProfiles.filter(
        ref =>
          !decidePermission(
            principal,
            "auth.profile.use",
            { kind: "profile", ref },
            { profiles: { callerAllowed: callerProfiles } },
          ).allow,
      )
      profileVerdict = denied.length > 0 ? "would_deny" : "allowed"
    }
    recordProfileUse(profileVerdict, {
      mode: profileGateMode,
      callerProfiles,
      denied,
      surface: callerScope ? "scoped" : "mcp",
    })
    if (profileGateMode === "enforce" && profileVerdict === "would_deny") {
      return {
        ok: false,
        code: "auth_profile_denied",
        message:
          `agent_start: the caller may not name auth profile${denied.length > 1 ? "s" : ""} ` +
          `${denied.map(ref => `"${ref}"`).join(", ")}; a session may pass on only its own profile ` +
          `and the configured shared ones. Add a profile to defaults.spawn.sharedProfiles to allow it.`,
        details: {
          gate: "profile",
          denied: [...denied],
          callerProfiles: [...callerProfiles],
        },
      }
    }
  }
  // Command-allowlist gate for stdio MCP mounts, observe first. A stdio
  // mount is an arbitrary command the agent CLI launches, so a session may
  // mount only a command the workspace allowlist admits (the SAME evaluator
  // `command_execute` uses). Only the mounts the REQUEST names are
  // evaluated, captured before any preset/AGENT.md/bundle layer and before
  // the daemon injects its own mounts. A spawn with no trusted caller, an
  // external or unknown caller, and a sandboxed spawn are counted, never
  // gated.
  const stdioMountGateMode =
    configDefaults?.spawn?.stdioMountGate ?? DEFAULT_STDIO_MOUNT_GATE_MODE
  let stdioMountVerdict: StdioMountVerdict | undefined
  if (stdioMountGateMode !== "off") {
    const requestedMounts = stdioMountRequests(requestedMcpServers)
    const gateCallerId = spawnGateCallerId(callerScope, ctx.input)
    const callerDescriptor = gateCallerId !== undefined ? registry.get(gateCallerId) : undefined
    const callerKnown = callerDescriptor !== undefined
    const callerExternal = callerDescriptor?.kind === "external"
    const sandboxed = ctx.input.sandbox !== undefined
    // The allowlist is read per spawn, only when the decision could reach
    // the allowlist at all: a known, internal, non-sandboxed caller that
    // named at least one stdio mount.
    const couldReachAllowlist =
      gateCallerId !== undefined &&
      callerKnown &&
      !callerExternal &&
      !sandboxed &&
      requestedMounts.length > 0
    const allowlist: readonly AllowlistEntry[] = couldReachAllowlist
      ? deps.loadCommandAllowlist
        ? await deps.loadCommandAllowlist()
        : []
      : []
    const decision = decideStdioMount({
      callerSessionId: gateCallerId,
      callerKnown,
      callerExternal,
      sandboxed,
      requested: requestedMounts,
      allowlist,
    })
    stdioMountVerdict = decision.verdict
    let denied = decision.denied
    if (
      (stdioMountVerdict === "allowed" || stdioMountVerdict === "would_deny") &&
      callerDescriptor
    ) {
      // decide() answers "may this session mount this command" for each
      // request; the gate derives its verdict from those answers so
      // introspection and enforcement cannot drift.
      const principal = { kind: "session" as const, session: callerDescriptor }
      denied = requestedMounts.filter(
        request =>
          !decidePermission(
            principal,
            "mcp.mount.stdio",
            { kind: "command", command: request.command, args: request.args },
            { mounts: { allowlist } },
          ).allow,
      )
      stdioMountVerdict = denied.length > 0 ? "would_deny" : "allowed"
    }
    recordStdioMount(stdioMountVerdict, {
      mode: stdioMountGateMode,
      denied,
      surface: callerScope ? "scoped" : "mcp",
    })
    if (stdioMountGateMode === "enforce" && stdioMountVerdict === "would_deny") {
      const mounts = denied.map(request => `"${request.name}" (${request.command})`).join(", ")
      return {
        ok: false,
        code: "stdio_mount_denied",
        message:
          `agent_start: a session may not mount stdio MCP server${denied.length > 1 ? "s" : ""} ` +
          `whose command is outside the command allowlist: ${mounts}. Add the command ` +
          `(with an argv prefix where possible) to .agentproto/allowed-commands.json to allow it.`,
        details: {
          gate: "mount",
          denied: denied.map(request => ({ name: request.name, command: request.command })),
        },
      }
    }
  }
  // Privilege-lattice spawn gate: when this spawn arrives through the
  // scoped orchestrator sub-gateway, `callerScope` carries the resolved
  // role of the SPAWNING session (see `OrchestratorScope.role`). Reject
  // BEFORE any tool injection when the caller may not spawn this role —
  // the second line of defense (after `toolPolicy.delegation`) for a
  // custom role that keeps delegation but must not spawn UP. A root
  // spawn (no callerScope) has no parent to gate against, same as the
  // existing depth/quota checks above. With the delegation gate in
  // `enforce`, an `allowed` verdict skips only the open-mode LEVEL
  // comparison: `canSpawn`'s hard parts still apply, so `delegatesTo`
  // cannot widen a parent's own closed `spawnableRoles` allowlist or
  // revive a parent whose `toolPolicy.delegation` is `"deny"`. The two
  // authorities intersect; `undeclared`, `unbound` and `no_caller` use the
  // full lattice unchanged.
  const delegationAllowed = delegationGateMode === "enforce" && delegationVerdict === "allowed"
  if (callerScope) {
    let parentRole: RoleProfile
    try {
      parentRole = resolveRole(
        callerScope.role,
        callerScope.depth,
        configDefaults?.defaultRoleDepthCutoff,
        roleRegistry,
        undefined,
        configDefaults?.spawn?.defaultAgent,
      )
    } catch (err) {
      return {
        ok: false,
        code: "invalid_role",
        message: `agent_start: caller role — ${err instanceof Error ? err.message : String(err)}`,
      }
    }
    const latticeOk = canSpawn(parentRole, ctx.role, { ignoreLevel: delegationAllowed })
    if (!latticeOk) {
      return {
        ok: false,
        code: "role_spawn_denied",
        message:
          `agent_start: role "${parentRole.name}" (level ${parentRole.level}) may not spawn ` +
          `role "${ctx.role.name}" (level ${ctx.role.level}). ` +
          (parentRole.spawnableRoles
            ? `Allowed: ${parentRole.spawnableRoles.join(", ") || "(none)"}.`
            : `Open mode requires a level at or below ${parentRole.level} — spawning something more privileged than yourself is never allowed.`),
        details: {
          parentRole: parentRole.name,
          parentLevel: parentRole.level,
          childRole: ctx.role.name,
          childLevel: ctx.role.level,
        },
      }
    }
  }
  const delegationDenied = ctx.role.toolPolicy.delegation === "deny"
  ctx.delegationDenied = delegationDenied
}


export async function resolveSpawnMcpMounts(ctx: SpawnContext): Promise<SpawnAgentSessionResult | undefined> {
  const { deps, buildOrchestratorMcp, bundleIds, bundleSkillsUnion, callerScope, childDepth, cloudResolved, cloudWorkspaceRemote, configDefaults, daemonMcpUrl, delegationDenied, explicitDaemonMount, parentSessionId, registry, resolveAgentAdapter, roleRegistry, spawnWarnings } = ctx

  // Graceful retry BY DEFAULT for executor / sandbox spawns: a spawn that
  // gave no `turnRetry` (explicit, or from a preset; both are already
  // folded into `input.turnRetry` above) gets the default policy (rate
  // limit, upstream 5xx, no-output stall; 6 retries; default backoff) so a
  // transient provider failure re-prompts instead of just stopping the turn.
  // Interactive supervisor sessions keep the old opt-in behaviour. An
  // explicit opt-out (`turnRetry: null`, or an empty `on`) is honoured: any
  // explicit input wins over the default. A current model in the
  // `default-rotation` list also rotates on 5xx by default
  // (`defaultTurnRetryForSpawn`, filtered by the session model policy).
  const explicitTurnRetry = ctx.input.turnRetry
  // `turnRetry: null` is an EXPLICIT opt-out, not an omission: land it on an
  // empty `on` so the resolved policy matches nothing (and no default applies).
  const turnRetryInput: TurnRetryPolicyInput | undefined =
    explicitTurnRetry === null
      ? { on: [] }
      : explicitTurnRetry !== undefined
        ? explicitTurnRetry
        : ctx.role.name === "executor" || ctx.input.sandbox !== undefined
          ? defaultTurnRetryForSpawn(ctx.input.model, ctx.input.modelPolicy)
          : undefined
  ctx.turnRetryInput = turnRetryInput
  // Deferred/lazy tool loading override for the self-mount (harness-parity
  // item 3): per-spawn `input.deferredTools` > harness with native MCP tool
  // search (manifest `capabilities.nativeToolSearch` ⇒ eager, so the daemon
  // doesn't stack a second deferral layer) > harness that cannot call a tool
  // omitted from `tools/list` (manifest `capabilities.deferredToolDiscovery`
  // absent/false ⇒ eager, so a hidden-but-allowed tool stays reachable) >
  // the resolved role's default (`RoleProfile.deferredTools`, on for
  // `executor`). `undefined` means only a discovery-capable harness had no
  // opinion: the self-mount ref carries no `?deferred=` and the gateway's
  // boot-time `defaults.mcp.deferredTools` applies. The adapter lookup also
  // supplies the manifest `deprecated` notice, so it runs for every local
  // spawn; only a remote box skips it.
  const adapterCaps =
    ctx.input.sandbox === undefined ? await resolveAgentAdapter(ctx.input.adapter) : undefined
  if (adapterCaps?.deprecated) {
    const { replacedBy, message } = adapterCaps.deprecated
    spawnWarnings.push(
      harnessDeprecationPrefix(ctx.input.adapter) + `use "${replacedBy}" instead.` +
        (message ? ` ${message}` : ""),
    )
  }
  const deferredToolsOverride = resolveSpawnDeferredTools({
    spawnOverride: ctx.input.deferredTools,
    nativeToolSearch: ctx.input.deferredTools === undefined && adapterCaps?.nativeToolSearch === true,
    deferredToolDiscovery: ctx.input.deferredTools === undefined && adapterCaps?.deferredToolDiscovery === true,
    roleDefault: ctx.role.deferredTools,
  })
  // Antigravity's `agy` applies a per-session budget on MCP tool declarations
  // and, over it, keeps the smallest serialized tools — evicting exactly the
  // control-plane tools (agent_start, session_*, message_*, policy_*, task_*)
  // whose schemas are the biggest. Keep its self-mount on the curated
  // `antigravity` surface and EAGER (unless the caller explicitly opted into
  // deferred loading) so the essentials are always declared and reachable.
  const toolProfile =
    ctx.input.allowTools && ctx.input.allowTools.length > 0
      ? undefined
      : antigravitySurfaceProfile(ctx.input.adapter, ctx.input.sandbox)
  const effectiveDeferredToolsOverride =
    toolProfile !== undefined && ctx.input.deferredTools === undefined ? false : deferredToolsOverride
  // Orchestrator role (WP3): when requested, mint a scoped
  // sub-gateway token and MERGE its `mcpServers` entry with any
  // caller-provided ones (WP1) — both coexist on the child's
  // session. The child thus receives the curated orchestration
  // toolset and can spawn + supervise its own sub-agents. The
  // token is revoked when the session exits (bindLifecycle below).
  // When the spawn is itself recursive (callerScope present), the
  // child's token inherits depth+1 and is bounded by the caller's
  // tools (non-re-grant — a child can't widen past its parent).
  //
  // HARD GATE: a role that denies delegation drops `orchestrator`
  // outright, regardless of what the caller requested — this is the
  // capability gate applied from outside; `promptAppend` cannot
  // reopen it (it's never consulted here at all).
  ctx.mcpServers = ctx.input.mcpServers
  // Minted here (not left to `registry.spawnAgent`'s own default) so it can
  // be baked into the daemon-self-ref URL below BEFORE the child's static
  // MCP config is written — `spawnAgent` doesn't return an id until AFTER
  // the child has already started (see its call below), which is too late
  // for anything embedded in the child's own callback URL. Handed to
  // `spawnAgent` via `SpawnAgentInput.id` so the descriptor ends up with
  // this exact id rather than a second, different one (PR 7 / Gap 7).
  const mintedSessionId = ctx.input.reservedSessionId ?? mintSessionId()
  ctx.mintedSessionId = mintedSessionId
  // A direct spawn that reattaches an adapter-native conversation
  // (`agent_start`/`POST /sessions { resumeSessionId }`) is a revival of
  // that conversation — record the lineage rather than forking silently.
  //
  // The id may name a ROW ON THIS DAEMON (the box re-attach path passes the
  // prior in-box session id): resume that row's adapter conversation and
  // reuse its isolated-config dir (the provider's conversation store lives
  // inside it — a fresh dir is exactly what silently degrades a resume to a
  // blank spawn). A raw adapter conversation id keeps today's semantics,
  // picking up the owning row's config dir when one is on file. A row id
  // with no adapter conversation recorded (or a different adapter) drops
  // the resume entirely rather than passing a daemon id to the adapter.
  //
  // The id may ALSO name a RESTORED STORE and nothing else (a fresh box
  // after `spawnOnFreshBox` extracted `adapter-store.tar.gz` at the dead
  // box's `~/.agentproto/adapter-config/<id>`): this daemon has no such
  // row, but the dir on disk does — resolve the conversation id the store
  // holds with the same discovery a local fs-resume uses, and resume from
  // that dir.
  const resolveResumeTarget = async (
    id: string | undefined,
  ): Promise<
    { adapterSessionId: string; configDir?: string; sourceSessionId?: string }
    | undefined
  > => {
    if (!id) return undefined
    const row = registry.get(id)
    if (row) {
      if (!row.adapterSessionId || row.adapterSlug !== ctx.input.adapter) return undefined
      // AIP-66 cloud re-attach: the cloud adapter resumes the VENDOR's own
      // session id (`session/load` adopts it), which the runtime persisted
      // onto `meta.cloud.sessionId` once learned. Prefer it over the ACP uuid
      // (which is NOT the vendor id). resolveCloudResumeId also falls back to
      // the relay's meta file inside this row's own config dir when the
      // descriptor never learned the id (the spawn-time watch died with a
      // daemon restart before it was stamped) — stamping it back through
      // mergeMeta so later resumes take the learned path. A cloud session
      // with neither source falls back to the ordinary adapterSessionId and
      // fails closed at the vendor if that isn't resolvable there.
      const cloudId = await resolveCloudResumeId(row, cloud =>
        registry.mergeMeta(row.id, { cloud: encodeCloudSessionMeta(cloud) }),
      )
      return {
        adapterSessionId: cloudId ?? row.adapterSessionId,
        ...(row.adapterConfigDir ? { configDir: row.adapterConfigDir } : {}),
        sourceSessionId: row.id,
      }
    }
    // `id` is caller-controlled (`agent_start.resumeSessionId`): only treat
    // it as a restored-store key when it is a plain session-id token, so a
    // value like `../../.claude` can never point the existence probe,
    // discovery, or the adapter's `configDir` at an arbitrary directory.
    const restoredDir = /^[A-Za-z0-9][\w.-]*$/.test(id) && !id.includes("..")
      ? adapterConfigDirFor(id)
      : undefined
    if (restoredDir && existsSync(restoredDir)) {
      const conversationId = await discoverRestoredAdapterConversation({
        adapter: ctx.input.adapter,
        configDir: restoredDir,
        ...(ctx.cwd ? { cwd: ctx.cwd } : {}),
      })
      if (conversationId) return { adapterSessionId: conversationId, configDir: restoredDir }
    }
    const owner = registry
      .list()
      .filter(d => d.adapterSessionId === id && d.adapterSlug === ctx.input.adapter)
      .sort((x, y) => (x.startedAt ?? "").localeCompare(y.startedAt ?? ""))
      .at(-1)
    return {
      adapterSessionId: id,
      ...(owner?.adapterConfigDir ? { configDir: owner.adapterConfigDir } : {}),
      ...(owner ? { sourceSessionId: owner.id } : {}),
    }
  }
  const resumeTarget = await resolveResumeTarget(ctx.input.resumeSessionId)
  // No digest is injected on this path, so a conversation that cannot be loaded
  // is an error here, never a blank session.
  if (
    resumeTarget &&
    ctx.input.sandbox === undefined &&
    !hasNativeConversation({
      adapterSlug: ctx.input.adapter,
      ...(resumeTarget.configDir ? { adapterConfigDir: resumeTarget.configDir } : {}),
    })
  ) {
    return {
      ok: false,
      code: "resume_conversation_unavailable",
      message:
        `agent_start: conversation "${ctx.input.resumeSessionId}" was not found in a private ${ctx.input.adapter} home: ` +
        `it is older than those homes, or was not started by agentproto. ` +
        `For an agentproto session, use session_restart: it carries the transcript over.`,
    }
  }
  ctx.resumeTarget = resumeTarget
  const resumeSource = resumeTarget?.sourceSessionId
    ? registry.get(resumeTarget.sourceSessionId)
    : undefined
  ctx.resumeSource = resumeSource
  // AIP-66 cloud on a declared workspace remote: url/branch/checkout dir (+
  // the keychain-resolved git token) for the relay's own clone. The checkout
  // lives in the same isolated config dir a resume re-uses.
  let cloudRepoEnv: Record<string, string> = {}
  if (cloudResolved && cloudWorkspaceRemote) {
    try {
      cloudRepoEnv = await cloudRepoSpawnEnv(
        cloudWorkspaceRemote,
        resumeTarget?.configDir ?? adapterConfigDirFor(mintedSessionId),
        async ref => (await new KeychainStore().read({ path: ref }))?.value,
        workspaceRemotePort,
      )
    } catch (err) {
      if (err instanceof CloudSpawnError) {
        return {
          ok: false,
          code: "cloud_spawn_refused",
          message: `agent_start: ${err.message}`,
          ...(err.field ? { details: { field: err.field } } : {}),
        }
      }
      throw err
    }
  }
  // Recorded ONLY once a resume attempt actually succeeds (the local branch
  // below): a rejected id that fell back to a fresh spawn must never claim
  // continuity on the descriptor.
  
  // Default the daemon's own gateway onto spawns that supplied no
  // `mcpServers` (see `shouldInjectDaemonSelfMount` for the full rule):
  // on-host, EVERY adapter gets the mount -- it carries the per-session
  // `callerSessionId` that ambient MCP config cannot provide, and makes
  // `agent_start` visible to `delegationReachFor` so `resolveRole` does
  // not downgrade to executor at depth 0. Sandbox spawns are excluded
  // (the box cannot reach this daemon's loopback) except hermes (whose
  // box runs its own daemon). An explicit `[]` is a deliberate opt-out
  // and must be respected as such, so this only fires when the caller
  // passed no `mcpServers` at all.
  //
  // HARD GATE: when the resolved role denies delegation, the injected
  // gateway URL carries `denyTools=<DELEGATION_TOOL_NAMES>` so the
  // daemon's `/mcp` handler strips `agent_start`/`agent_prompt` from
  // what it registers for this one request — the child still gets the
  // rest of the daemon's tools (fs, command_execute, …) to do real work.
  //
  // It also carries `callerSessionId=<mintedSessionId>` so a
  // `command_execute` call this child makes back through that URL can be
  // attributed to it (PR 7 / Gap 7) — `handleMcp` (http-server.ts) reads
  // the query param and threads it into `registerCommandTools`.
  //
  // `allowTools` (an AIP-42 agent's declared tools) mounts the gateway for
  // ANY adapter, scoped to exactly that list — the declaration is the
  // capability ask, same as a workflow agent step (`agentStepMcpServers`).
  const allowTools = ctx.input.allowTools?.length ? ctx.input.allowTools : undefined
  // An EMPTY list is the agent saying it takes no daemon tool (AGENT.md
  // `{ kind: mcp, server: agentproto, allow: [] }`): no self-mount at all. A
  // mount cannot carry it as `?allowTools=` (an empty list reads as no
  // filter), so leaving the gateway out is how it holds.
  const noDaemonTools = ctx.input.allowTools !== undefined && ctx.input.allowTools.length === 0
  const allowToolsNotApplied = ctx.mcpServers || cloudResolved || ctx.input.sandbox !== undefined || !daemonMcpUrl
  // A continuation replays the list its carried mount already holds, and the record keeps it: nothing to warn about.
  const allowToolsCarried = allowTools !== undefined && ctx.input.carriedAllowTools?.join(",") === allowTools.join(",")
  if (allowTools && allowToolsNotApplied && !allowToolsCarried) {
    spawnWarnings.push(
      `agent_start: tools allowlist (${allowTools.join(", ")}) not applied — ` +
        (cloudResolved
          ? "a managed cloud agent takes no MCP mounts (AIP-66 section 4)."
          : ctx.mcpServers
            ? "the caller supplied its own mcpServers."
            : ctx.input.sandbox !== undefined
              ? "a sandbox spawn cannot reach this daemon's loopback /mcp."
              : "the daemon has no /mcp URL configured."),
    )
  }
  // The same decisions as the mount's URL, recorded on the session so they
  // hold on any request that names it, whichever mount (or none) it came through.
  ctx.toolRestrictions = sessionRestrictionsFor({
    delegationDenied,
    allowTools: (allowToolsNotApplied ? undefined : allowTools) ?? ctx.input.carriedAllowTools,
    profile: toolProfile,
  })
  if (
    !ctx.mcpServers &&
    !cloudResolved &&
    daemonMcpUrl &&
    !noDaemonTools &&
    (allowTools ? ctx.input.sandbox === undefined : shouldInjectDaemonSelfMount(ctx.input.adapter, ctx.input.sandbox))
  ) {
    ctx.mcpServers = [
      buildDaemonSelfMountEntry(daemonMcpUrl, {
        delegationDenied,
        deferredToolsOverride: effectiveDeferredToolsOverride,
        callerSessionId: mintedSessionId,
        ...(toolProfile ? { toolProfile } : {}),
        ...(allowTools ? { allowTools } : {}),
      }),
    ]
  }
  let bindOrchestratorLifecycle:
    | ((sessionId: string) => () => void)
    | undefined
  let orchestratorDelegates = false
// Sandbox spawn: the HOST daemon's loopback `/mcp/orchestrator` is
  // unreachable from inside the box — but a sandbox box runs its OWN full
  // agentproto daemon (`agentproto serve`, @agentproto/sandbox's session
  // host), whose loopback IS reachable by the adapter process. So instead
  // of mounting an unreachable host URL, the `orchestrator` request is
  // FORWARDED onto the box's own `agent_start` (`bootSandboxAgentSession`
  // → `host.start`): the BOX daemon mints the scope token and mounts
  //   `/mcp/orchestrator?scope=…` on ITS loopback, so the sandboxed
  //   supervisor can spawn children on the same box. Depth/quota/reaping
  //   are consequently box-local — the host tracks only the proxy session.
  //   The HOST `callerScope` DOES still narrow the request though: when the
  //   controller itself is a scoped orchestrator, the `tools` intersection
  //   and maxDepth/maxChildren min-clamp below mirror what
  //   `buildOrchestratorMcp({ caller })` mints on-host
  //   (`requested ∩ caller ceiling`) — the sandbox boundary never WIDENS
  //   delegated rights. (The token/identity narrowings the box mints itself
  //   are against the box's own parent attribution and can't be seeded
  //   across the boundary; a full merge of the two scope chains is a
  //   cross-daemon identity protocol, out of scope.)
  //   Version-skew note: an older box daemon whose `serve` predates the
  //   orchestrator sub-gateway answers `orchestrator_not_enabled` to the
  //   inner spawn, which surfaces as `sandbox_proxy_failed` — a fail-closed
  //   refusal, never a mis-mounted/unreachable URL. Boxes install
  //   `@agentproto/cli@<cliVersion pin>` (see sandbox-e2b's boot); keep that
  //   pin ≥ the controller runtime when orchestrating inside boxes.
  let sandboxOrchestratorForward: SandboxOrchestratorForward | undefined
  if (ctx.input.sandbox !== undefined) {
    if (ctx.input.orchestrator !== undefined && ctx.input.orchestrator !== false && !delegationDenied) {
      sandboxOrchestratorForward = narrowSandboxOrchestratorForward(
        typeof ctx.input.orchestrator === "object" ? ctx.input.orchestrator : true,
        callerScope,
      )
    }
  } else if (cloudResolved) {
    if (ctx.input.orchestrator !== undefined && ctx.input.orchestrator !== false && !delegationDenied) {
      spawnWarnings.push(
        "agent_start: `orchestrator` ignored for a managed cloud agent — it takes no MCP mounts (AIP-66 section 4).",
      )
    }
  } else if (ctx.input.orchestrator !== undefined && ctx.input.orchestrator !== false && !delegationDenied) {
    if (!buildOrchestratorMcp) {
      return {
        ok: false,
        code: "orchestrator_not_enabled",
        message:
          "agent_start: `orchestrator` is not enabled — the daemon " +
          "was started without the scoped orchestrator sub-gateway. Wire " +
          "`buildOrchestratorMcp` in createGateway (it needs the scope-token " +
          "registry + HTTP port + session-event bus).",
      }
    }
    const orchestratorOpts =
      typeof ctx.input.orchestrator === "object" ? ctx.input.orchestrator : undefined
    const requestedTools = orchestratorOpts?.tools
    const injection = buildOrchestratorMcp({
      ...(requestedTools ? { tools: requestedTools } : {}),
      ...(callerScope ? { caller: callerScope } : {}),
      ...(orchestratorOpts?.maxDepth !== undefined
        ? { maxDepth: orchestratorOpts.maxDepth }
        : {}),
      ...(orchestratorOpts?.maxChildren !== undefined
        ? { maxChildren: orchestratorOpts.maxChildren }
        : {}),
      // This session's OWN resolved role — becomes the "parent role" the
      // gate above checks a FUTURE spawn (made through this scope)
      // against, once this session itself calls `agent_start`.
      role: ctx.role.name,
    })
    ctx.mcpServers = [...(ctx.mcpServers ?? []), injection.entry]
    bindOrchestratorLifecycle = injection.bindLifecycle
    // Mirrors the mint's own narrowing (requested ∩ caller ceiling) when
    // the injector doesn't hand its scope back.
    orchestratorDelegates = injection.scope
      ? injection.scope.tools.has("agent_start")
      : (requestedTools ? requestedTools.includes("agent_start") : true) &&
        (callerScope ? callerScope.tools.has("agent_start") : true)
  }
  // ── Capability bundles (PLAN D phase 1) ──────────────────────────
  // Bundles are pure ADDITION — they run after the hermes/claude-code
  // self-mount default and the orchestrator injection above, appending to
  // whatever `mcpServers` already holds rather than replacing it. A sandbox
  // spawn can't reach this daemon's loopback `/mcp`, so bundle MCP entries
  // (imported-MCP mounts + `includeDaemon`) are skipped there with a warning
  // — the bundle's `skills` still apply (folded into `spawnDefaults` below).
  if (bundleIds.length > 0) {
    // MCP-mount expansion (imports + includeDaemon) needs BOTH a reachable
    // loopback (no sandbox) AND a configured daemon URL; skills union needs
    // neither, so it's collected unconditionally below — a sandbox spawn (or
    // a daemon with no `/mcp` URL) still gets a bundle's skills, only its MCP
    // entries are skipped.
    const mcpMountUrl = ctx.input.sandbox === undefined ? daemonMcpUrl : undefined
    if (ctx.input.sandbox !== undefined) {
      spawnWarnings.push(
        "agent_start: bundles' MCP mounts skipped for a sandbox spawn (the box " +
          "cannot reach this daemon's loopback /mcp) — their skills still apply.",
      )
    } else if (!mcpMountUrl) {
      spawnWarnings.push(
        "agent_start: bundles' MCP mounts skipped — daemon has no /mcp URL configured " +
          "— their skills still apply.",
      )
    }
    const bundlesFile = deps.loadBundlesConfig ? await deps.loadBundlesConfig() : await loadBundles()
    // The built-in `browser` bundle needs the live import set to resolve its
    // `mcpImports`, even when this spawn mounts nothing (sandbox / no /mcp).
    const importedConfig: ImportedMcpsConfig = deps.loadImportedMcpsConfig
      ? await deps.loadImportedMcpsConfig()
      : await loadImportedMcps()
    const resolvedBundles = effectiveBundles(
      bundlesFile.bundles,
      configDefaults?.browser?.proxyImport,
      importedConfig,
    )
    const unknownBundleIds = Array.from(
      new Set(bundleIds.filter(id => !resolvedBundles.some(b => b.id === id))),
    )
    if (unknownBundleIds.length > 0) {
      const validIds = resolvedBundles.map(b => b.id)
      const detail = describeUnknownBundles(unknownBundleIds, validIds)
      const validationMode =
        ctx.input.bundleValidation ??
        configDefaults?.spawn?.bundleValidation ??
        DEFAULT_BUNDLE_VALIDATION_MODE
      if (validationMode === "strict") {
        return {
          ok: false,
          code: "unknown_bundle",
          message:
            `agent_start: ${detail} — refusing to spawn ` +
            '(bundleValidation: "strict"; fix the bundle ids or use "warn").',
        }
      }
      spawnWarnings.push(
        `agent_start: ${detail} — skipped. ` +
          'Set bundleValidation: "strict" (or defaults.spawn.bundleValidation) to refuse unknown bundle names.',
      )
    }
    for (const bundleId of bundleIds) {
      const bundle = resolvedBundles.find(b => b.id === bundleId)
      if (!bundle) continue
      for (const skill of bundle.skills) bundleSkillsUnion.add(skill)
      if (!mcpMountUrl) continue
      const mounted = mountImports(bundle.mcpImports, {
        bundleId,
        mcpMountUrl,
        sessionId: mintedSessionId,
        imported: importedConfig,
        existing: ctx.mcpServers ?? [],
        ...(bundle.toolFilters ? { toolFilters: bundle.toolFilters } : {}),
      })
      spawnWarnings.push(...mounted.warnings)
      if (mounted.mounts.length > 0) ctx.mcpServers = [...(ctx.mcpServers ?? []), ...mounted.mounts]
      if (bundle.includeDaemon) {
        if ((ctx.mcpServers ?? []).some(e => e.name === "agentproto")) {
          spawnWarnings.push(
            `agent_start: bundle "${bundleId}"'s includeDaemon skipped — an "agentproto" ` +
              "mcpServers entry already exists.",
          )
        } else {
          ctx.mcpServers = [
            ...(ctx.mcpServers ?? []),
            buildDaemonSelfMountEntry(mcpMountUrl, {
              delegationDenied,
              deferredToolsOverride: effectiveDeferredToolsOverride,
              callerSessionId: mintedSessionId,
              ...(toolProfile ? { toolProfile } : {}),
            }),
          ]
        }
      }
    }
  }
  // The manifest's own filters on imported servers go AFTER the bundles, so an
  // import both mount is narrowed to what passes both filters.
  const importToolFilters = Object.entries(ctx.input.importToolFilters ?? {}).filter(([k]) => k !== "agentproto")
  if (importToolFilters.length > 0) {
    const skip = importFiltersSkipReason({ cloudResolved: Boolean(cloudResolved), sandbox: ctx.input.sandbox, daemonMcpUrl })
    if (skip !== undefined || !daemonMcpUrl) {
      spawnWarnings.push(`agent_start: the manifest's MCP server tool filters were not applied - ${skip}`)
    } else {
      const importedForFilters: ImportedMcpsConfig = deps.loadImportedMcpsConfig
        ? await deps.loadImportedMcpsConfig()
        : await loadImportedMcps()
      const filtered = importMountsForToolFilters(Object.fromEntries(importToolFilters), {
        mcpMountUrl: daemonMcpUrl,
        sessionId: mintedSessionId,
        imported: importedForFilters,
        existing: ctx.mcpServers ?? [],
      })
      // An import a bundle already mounted: both filters apply (a tool must pass both).
      if (Object.keys(filtered.narrowed).length > 0) {
        ctx.mcpServers = (ctx.mcpServers ?? []).flatMap(m => {
          if (!(m.name in filtered.narrowed)) return [m]
          const ref = filtered.narrowed[m.name]
          return ref === null ? [] : [{ ...m, ref }]
        })
      }
      spawnWarnings.push(...filtered.warnings)
      if (filtered.mounts.length > 0) ctx.mcpServers = [...(ctx.mcpServers ?? []), ...filtered.mounts]
    }
  }
  // Explicit any-harness daemon opt-in (`agent_start.daemonMount` / config
  // `defaults.adapters.<slug>.daemonMount`) -- independent of bundles and
  // of the universal default self-mount. With the universal default now
  // covering all on-host adapters, this path is mainly relevant for
  // sandbox spawns or when the default was opted out of via `mcpServers: []`.
  if (explicitDaemonMount) {
    if (ctx.input.sandbox !== undefined) {
      spawnWarnings.push(
        "agent_start: daemonMount skipped for a sandbox spawn (the box cannot reach " +
          "this daemon's loopback /mcp).",
      )
    } else if (!daemonMcpUrl) {
      spawnWarnings.push("agent_start: daemonMount skipped — daemon has no /mcp URL configured.")
    } else if (!(ctx.mcpServers ?? []).some(e => e.name === "agentproto")) {
      ctx.mcpServers = [
        ...(ctx.mcpServers ?? []),
        buildDaemonSelfMountEntry(daemonMcpUrl, {
          delegationDenied,
          deferredToolsOverride: effectiveDeferredToolsOverride,
          callerSessionId: mintedSessionId,
          ...(toolProfile ? { toolProfile } : {}),
        }),
      ]
    }
  }
  // ── Identity stamp: decouple attribution from capability ────────
  // See `stampDaemonCallerSessionId`'s doc for the full rationale — shared
  // with the restart path (session-restart-core.ts).
  if (daemonMcpUrl && ctx.mcpServers) {
    ctx.mcpServers = stampDaemonCallerSessionId(ctx.mcpServers, {
      daemonMcpUrl,
      callerSessionId: mintedSessionId,
    })
  }
  // ── Report-back channel (child -> parent) ──────────────────────────
  // Every child with a recorded parent should be able to reach
  // `message_parent` (report a result or blocker UP to the session that
  // spawned it) without being handed the delegation surface. Two cases are
  // already covered: an orchestrator scope carries `message_parent` in its
  // default allowlist, and any daemon-targeting `/mcp` entry (the universal
  // on-host default above, or caller-supplied) reaches the root gateway,
  // where the tool is registered and never deny-gated. The remaining case
  // is a child with a parent and NO gateway at all (a daemon running
  // without `daemonMcpUrl`, or a sandbox non-hermes spawn):
  // mint a scope narrowed to `message_parent` only, riding the same
  // token/lifecycle machinery as a full orchestrator scope (revoked when
  // the child exits). This grants NO delegation -- the scope's tool set
  // has no `agent_start`/`agent_prompt`, and its role is the child's own,
  // so the `canSpawn` gate stays shut for an executor. An explicit
  // `mcpServers` (including `[]`) or `orchestrator: false` is a deliberate
  // caller choice and is respected as an opt-out; a sandbox spawn is
  // skipped (a remote box can't reach the loopback gateway anyway).
  if (
    ctx.mcpServers === undefined &&
    parentSessionId &&
    buildOrchestratorMcp &&
    ctx.input.orchestrator !== false &&
    !cloudResolved &&
    ctx.input.sandbox === undefined
  ) {
    // No `caller` ceiling on purpose: report-back is universal, not a
    // re-grant — a parent whose own scope lacks `message_parent` must not
    // strip its children of the ability to report up. The scope can spawn
    // nothing (no delegation tools), so depth bookkeeping is moot.
    // Report-back plus the RECEIVE side, so an executor can get and answer
    // its parent's replies: still no delegation.
    const injection = buildOrchestratorMcp({
      tools: ["message_parent", "message_send", "message_reply", "inbox_wait", "inbox_list", "inbox_ack"],
      role: ctx.role.name,
    })
    ctx.mcpServers = [injection.entry]
    bindOrchestratorLifecycle = injection.bindLifecycle
  }
  // ── Role text must match the tools the session really has ─────────
  // Only now are the child's MCP mounts final, so only now do we know
  // whether it can reach `agent_start` at all (no daemon mount, a
  // `denyTools` strip, an orchestrator scope narrowed without it …). A
  // DEFAULTED role re-resolves against that — a depth-0 spawn with no way
  // to delegate is an executor, not a supervisor with a phantom tool. An
  // explicit `role` is kept; `composeRoleContext` (below) still swaps in
  // the executor disposition for it when delegation is unreachable. The
  // mounts built above can't change under the downgrade: reach is false
  // only when no mount carries `agent_start` in the first place.
  const delegationReach = delegationReachFor(ctx.mcpServers, {
    ...(daemonMcpUrl !== undefined ? { daemonMcpUrl } : {}),
    gatewayDeferred: resolveDeferredToolsGatewayOption(configDefaults?.mcp?.deferredTools) !== undefined,
    orchestratorDelegates:
      orchestratorDelegates ||
      // Sandbox boundary: the delegation surface lives INSIDE the box (the
      // forwarded `orchestrator` request mounts /mcp/orchestrator on the
      // box daemon's own loopback), not on the host mounts this branch
      // usually inspects. Factoring it in here keeps the host-composed
      // prompt honest for a sandboxed supervisor — an explicit
      // `role: "supervisor"` keeps the supervisor disposition instead of
      // being rewritten to the executor text by `composeRoleContext`
      // (role.ts), because its delegation tools genuinely exist, just
      // box-side. An executor (delegationDenied) never forwards a scope,
      // so `sandboxOrchestratorForward` stays undefined and the executor
      // stays a leaf — a denial can't be resurrected through this path.
      // A TOOL-NARROWED request that no longer includes `agent_start` is
      // NOT delegation reach (`narrowSandboxOrchestratorForward` preserves
      // the caller's explicit allowlist / intersects it with a scoped
      // caller's ceiling, so `{ tools: ["message_parent"] }` or
      // `{ tools: [] }` mints a report-only scope inside the box): the
      // host prompt must promise the spawn surface ONLY when the
      // forwarded scope actually carries it.
      sandboxOrchestratorForward === true ||
      (typeof sandboxOrchestratorForward === "object" &&
        (sandboxOrchestratorForward.tools === undefined ||
          sandboxOrchestratorForward.tools.includes("agent_start"))),
  })
  ctx.delegationReach = delegationReach
  if (ctx.input.role === undefined) {
    ctx.role = resolveRole(
      undefined,
      childDepth,
      configDefaults?.defaultRoleDepthCutoff,
      roleRegistry,
      delegationReach,
      configDefaults?.spawn?.defaultAgent,
    )
  }
  ctx.cloudRepoEnv = cloudRepoEnv
  ctx.bindOrchestratorLifecycle = bindOrchestratorLifecycle
  ctx.sandboxOrchestratorForward = sandboxOrchestratorForward
}
