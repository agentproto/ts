/** Ordered steps of `spawnAgentSessionOnce`; each runs once, in the order the caller invokes them. */
import { subscriptionOauthMethodId, adapterNotResolvedRefusal, resolveAccessProfileAuth } from "../session-spawn/profile-auth.js"
import { effectiveAdapterProvider } from "../../model-wire.js"
import { PARENT_SESSION_ID_ENV } from "../../sessions/contract.js"
import { credentialRelayForSession } from "../../orchestration/parent-relay.js"
import { requestRelayedCredential, withBoxProfileHint } from "../../accounts/credential-relay.js"
import { checkModelPolicy } from "../../model-policy.js"
import { getModelListSource } from "../../model-list-store.js"
import { createPreparationLink } from "../../git/preparation-link.js"
import { resolveSpawnDefaults, resolveAuthSpec, AuthResolutionError, resolveSubscriptionCredential, SubscriptionSourceError, modelIdPrefixProvider, subscriptionSurfaceFor, resolveDefaultContextProfile, harnessDefaultsFor, inferAnthropicCompatibleGatewayProvider, type AuthEcho, type CredentialSource, forwardedSubaccountAuthInputs } from "../../config/spawn-defaults.js"
import { loadImportedSkills, resolveSessionSkills, type ResolvedSessionSkill } from "../../skill-imports.js"
import { buildRouteAwareLaunchConfig, modelIdInputs, type RouteAwareLaunchConfig } from "../../config/launch-config.js"
import { resolveClaudeCodeOauthToken, verifyLocalLoginPresent } from "../../accounts/claude-code-oauth-source.js"
import { authProfileConflict, authSettingsIgnoredByProfile } from "../../accounts/spawn-auth-intent.js"
import { getProviderKey } from "../../accounts/providers-store.js"
import { getModelProvider } from "@agentproto/model-catalog/llm"
import { checkModelAdapterEligibility, checkModelWalletEligibility, modelAdapterIncompatibleMessage, modelWalletIneligibleMessage } from "../../catalog-models.js"
import { type AuthMethod, type SubaccountPin } from "@agentproto/auth"
import type { RouteSpec } from "../../config/session-config.js"
import { describeBandLayers, layerContextSettings, resolveContextContinuityPolicy, type ResolvedContextContinuityPolicy } from "../../lifecycle/context-continuity.js"
import { HEADLESS_BROWSER_PROMPT_HINT, resolveBrowserMode, resolveHeadlessBrowser as realResolveHeadlessBrowser, trackBrowserSession } from "../../browser/mount.js"
import { composeRoleContext, isExecutorFallback } from "../../orchestration/role.js"
import { spawnGateCallerId } from "../../permissions/proof-gate.js"
import { resolveAgentsMd as realResolveAgentsMd, loadAgentsMdInlineMaxKb, cdContractLine, agentsMdForSandbox, type AgentsMdResolution } from "../../agents-md.js"
import { resolveWorkspaceRules as realResolveWorkspaceRules, type WorkspaceRulesResolution } from "../../workspace-rules.js"
import { composeContextFiles } from "../../orchestration/role-context-files.js"
import { deriveSessionTitle } from "../../sessions/title.js"
import { join } from "node:path"
import { APP_BOUNDARY_UNENFORCEABLE, assessBoundaryEnforcement, boundaryToSandboxZones, unenforceableMessage, unenforceableWarning } from "../../apps/boundary.js"
import { deriveImplicitIdempotencyKey, loadSpawnDedupe } from "../dedupe.js"
import { evaluateSpawnAdmission, type SpawnAdmissionCheck } from "../../action-hooks/spawn-admission.js"
import { releaseSecretSession } from "../../secret-session.js"
import type { MemoryScope } from "@agentproto/memory"
import { memoryProjectionEnabled, memoryStoreAt as defaultMemoryStoreAt, resolveMemoryStoreRoot } from "../../memory/stores.js"
import { DEFAULT_MEMORY_DIGEST_MAX_CHARS, buildMemoryDigest, buildNativeMemoryProjection, decideMemoryInject, sessionAnchorTags, type NativeMemoryProjection } from "../../memory/digest.js"
import { sessionMemoryScope } from "../../permissions/caller-scope.js"
import { nativeToolsRefusal } from "../../tools/native-tools/enforce.js"
import { admitSpawnCapacity } from "../capacity-gate.js"
import { additionalReadPathsForAgentsMd, IMPLICIT_SPAWN_CLAIM_WINDOW_MS, claimsFor, gcSpawnClaims, deviceContractLine, spawnAdmissionOutcome, type SpawnClaim } from "./spawn-helpers.js"
import type { SpawnAgentSessionResult } from "../session-spawn.js"
import type { SpawnContext } from "./spawn-context.js"

export async function resolveSpawnBrowserSkillsAndMemory(ctx: SpawnContext): Promise<SpawnAgentSessionResult | undefined> {
  const { deps, appBoundary, bundleSkillsUnion, callerAgentDelegates, callerAgentId, callerAgentMemory, cloudResolved, configDefaults, listAgentAdapters, mintedSessionId, parentSessionId, presetBrowser, recordedOperator, resolveAgentAdapter, resolvedSlug, spawnWarnings } = ctx

  // Crash notice to the supervisor: an explicit `notifyParentOnCrash` (true or
  // false) always wins; otherwise an executor with a declared or attached
  // parent opts in, so a delegating supervisor hears about a silent death
  // without having to remember the flag. Resolved once here (role is final)
  // and recorded on the descriptor, so a restart inherits the same answer.
  const notifyParent = resolveNotifyParent({
    explicit: ctx.input.notifyParent,
    onCrash: ctx.input.notifyParentOnCrash,
    hasParent: parentSessionId !== undefined,
    defaultOn: ctx.role.name === "executor",
  })
  const notifyParentOnCrash = notifyParent.includes("exited")
  ctx.notifyParent = notifyParent
  ctx.notifyParentOnCrash = notifyParentOnCrash
  // Context-intake default (config `defaults.adapters.<slug>.contextProfile`,
  // else the built-in executor default) — role is final here.
  const effectiveContextProfile = resolveDefaultContextProfile({
    defaults: configDefaults,
    adapterSlug: ctx.input.adapter,
    roleName: ctx.role.name,
    ...(ctx.input.contextProfile ? { explicit: ctx.input.contextProfile } : {}),
  })
  if (effectiveContextProfile !== ctx.input.contextProfile) {
    ctx.input = { ...ctx.input, ...(effectiveContextProfile ? { contextProfile: effectiveContextProfile } : {}) }
  }
  // ── Per-session headless browser (`browser: "headless"`) ──────────
  // Appended AFTER every `mcpServers === undefined` default above, so asking
  // for a browser never suppresses the self-mount / report-back channel,
  // and an explicit `mcpServers: []` opt-out still only opts out of those.
  // A caller entry already named like the browser mount wins as-is.
  const browserMode = cloudResolved ? false : resolveBrowserMode({
    explicit: ctx.input.browser,
    role: ctx.role.browser,
    preset: presetBrowser,
    defaults: configDefaults?.spawn?.browser,
  })
  let browserReadPaths: string[] = []
  let browserPromptHint: string | undefined
  if (browserMode === "headless") {
    if (ctx.input.sandbox !== undefined) {
      if (ctx.input.browser === "headless") {
        return {
          ok: false,
          code: "browser_unsupported",
          message:
            "agent_start: browser \"headless\" is not supported for a `sandbox` spawn yet " +
            "(the box image ships no Chrome). Drop `browser` or spawn on this host.",
        }
      }
      // A role/preset/config default must not break every sandbox spawn.
      spawnWarnings.push("agent_start: browser default ignored for a sandbox spawn (no Chrome in the box image).")
    } else {
      let mount
      try {
        mount = await (deps.resolveHeadlessBrowser ?? realResolveHeadlessBrowser)({
          sessionId: mintedSessionId,
          cwd: ctx.cwd,
          ...(ctx.input.commandSandbox ? { commandSandbox: ctx.input.commandSandbox } : {}),
        })
      } catch (err) {
        return {
          ok: false,
          code: "browser_unavailable",
          message:
            `agent_start: could not set up the headless browser — ${
              err instanceof Error ? err.message : String(err)
            }. Install Google Chrome or set AGENTPROTO_CHROME_PATH, or spawn without \`browser\`.`,
        }
      }
      if (!(ctx.mcpServers ?? []).some(e => e.name === mount.entry.name)) {
        ctx.mcpServers = [...(ctx.mcpServers ?? []), mount.entry]
      }
      browserReadPaths = mount.readPaths
      browserPromptHint = HEADLESS_BROWSER_PROMPT_HINT
      trackBrowserSession(mintedSessionId)
    }
  }
  const baseSpawnDefaults = resolveSpawnDefaults(configDefaults, ctx.input.adapter, {
    skills: ctx.input.skills,
    options: ctx.input.options,
    auth: ctx.input.auth,
    contextContinuity: ctx.input.contextContinuity,
    contextSettings: ctx.input.contextSettings,
  })
  // Fold bundle skills (collected while expanding `bundleIds` above) into the
  // resolved skill list — bundles UNION in regardless of whether `skills`
  // ended up explicit or config-derived, unlike the explicit-replaces-config
  // rule that governs `skills` itself.
  const spawnDefaults =
    bundleSkillsUnion.size > 0
      ? { ...baseSpawnDefaults, skills: Array.from(new Set([...baseSpawnDefaults.skills, ...bundleSkillsUnion])) }
      : baseSpawnDefaults
  ctx.spawnDefaults = spawnDefaults
  // ── Skill imports (per-session delivery) ──────────────────────────
  // Resolve the imported subset of the resolved `skills` list into concrete
  // `{alias, path}` entries the driver copies into the child's session config
  // dir (see the adapter manifests' `metadata.sessionSkills`). Runs only when
  // there ARE skills — a plain spawn does no registry read — AND the resolved
  // adapter takes part in delivery (`deliversSessionSkills`, projected by the
  // resolver from the manifest). Adapters that DON'T (hermes, whose `skills`
  // is an opaque comma-joined option) keep their ids untouched and raise no
  // "unknown skill id" warning.
  let resolvedContextContinuity: ResolvedContextContinuityPolicy
  try {
    resolvedContextContinuity = resolveContextContinuityPolicy(
      undefined,
      undefined,
      undefined,
      spawnDefaults.contextContinuity,
    )
  } catch (err) {
    // The layers are each valid alone but can conflict once layered key by
    // key (a request's continueFreshAtPct under the daemon's compactAtPct):
    // a 400 that says which layer sets what, never a 500.
    const adapterDefaults = harnessDefaultsFor(configDefaults, ctx.input.adapter)
    return {
      ok: false,
      code: "invalid_context_settings",
      message:
        `agent_start: ${err instanceof Error ? err.message : String(err)}. ` +
        `Context settings layer setting by setting, lowest layer first: ` +
        describeBandLayers([
          {
            name: "daemon defaults",
            block: layerContextSettings(configDefaults?.contextContinuity, configDefaults?.contextSettings),
          },
          {
            name: `harness ${ctx.input.adapter}`,
            block: layerContextSettings(adapterDefaults?.contextContinuity, adapterDefaults?.contextSettings),
          },
          { name: "request", block: layerContextSettings(ctx.input.contextContinuity, ctx.input.contextSettings) },
        ]) +
        `.`,
    }
  }
  // Sandboxed spawns normally resolve the adapter inside the sandbox, not on
  // the host. Two host wallets are the exceptions: a named `access.profileRef`
  // AND a wallet configured in `defaults.adapters.<slug>.auth` (an explicit
  // CONFIG auth block; a per-spawn `auth` keeps its own raw-forward path and
  // never forces host resolution). In both, resolve the host descriptor just
  // long enough to select the requested billing rail and turn the
  // keychain/config-backed credential into the explicit auth a fresh box
  // needs — a sandboxed child bills the SAME wallet the host would have
  // billed. Keep the normal sandbox path free of this host dependency.
  const resolveHostAuth =
    ctx.input.sandbox !== undefined &&
    (ctx.input.access?.profileRef !== undefined || (ctx.input.access?.profileRefs?.length ?? 0) > 0 ||
      (spawnDefaults.auth.explicitConfig && ctx.input.auth === undefined))
  ctx.resolveHostAuth = resolveHostAuth
  const resolved =
    ctx.input.sandbox === undefined || resolveHostAuth ? await resolveAgentAdapter(ctx.input.adapter) : null
  ctx.resolved = resolved
  const nativeRefusal = nativeToolsRefusal({
    slug: ctx.input.harness ?? ctx.input.adapter,
    harness: resolved,
    restrictions: ctx.toolRestrictions,
    elsewhere: ctx.input.sandbox !== undefined || ctx.cloudResolved !== undefined,
  })
  if (nativeRefusal) return nativeRefusal
  // Non-imported ids are warnings, never throws (mirrors `mountImports`), and
  // the adapter-facing `spawnDefaults.skills` stays unchanged either way.
  // Sandboxed spawns resolve no host adapter (null) and so skip delivery.
  let sessionSkills: ResolvedSessionSkill[] = []
  if (resolved?.deliversSessionSkills && spawnDefaults.skills.length > 0) {
    const importedSkills = deps.loadImportedSkillsConfig
      ? await deps.loadImportedSkillsConfig()
      : await loadImportedSkills()
    const resolvedSkills = resolveSessionSkills(spawnDefaults.skills, importedSkills)
    sessionSkills = resolvedSkills.resolved
    spawnWarnings.push(...resolvedSkills.warnings)
  }
  if (ctx.input.sandbox === undefined && !resolved) {
    return adapterNotResolvedRefusal(ctx.input.adapter, listAgentAdapters)
  }
  if (ctx.input.modelPolicy) {
    // Validate the list ids and refuse an unprovable `allow` even when no model
    // is resolvable (an omitted model, or a sandbox spawn whose box picks its
    // own default): a policy must never fail open.
    const policyModel = ctx.input.model ?? resolved?.defaultModel
    const verdict = checkModelPolicy(policyModel, ctx.input.modelPolicy, getModelListSource())
    if (!verdict.ok) {
      return {
        ok: false,
        code: "model_policy_refused",
        message: `agent_start: ${verdict.reason}`,
        details: { policyCode: verdict.code, ...(policyModel !== undefined ? { model: policyModel } : {}) },
      }
    }
  }
  if (resolveHostAuth && !resolved) {
    return {
      ok: false,
      code: "access_profile_ineligible",
      message:
        `agent_start: harness "${ctx.input.adapter}" must be available on the host to resolve ` +
        (ctx.input.access?.profileRef !== undefined
          ? `access profile "${ctx.input.access.profileRef}"`
          : (ctx.input.access?.profileRefs?.length ?? 0) > 0
            ? `access profiles [${ctx.input.access!.profileRefs!.join(", ")}]`
          : "the configured default wallet") +
        " for a sandbox spawn.",
    }
  }
  // ── AIP-72 memory digest (section 9 inject) ─────────────────────────────
  // An agent that binds memory (`memory.enabled`/`store`/`anchors`, unless
  // `enabled: false`) gets the in-force items scoped to this session
  // appended to its system prompt, through the same channel the AGENT.md
  // body takes below. Only when the adapter's `capabilities.memory.inject`
  // is `system-prompt` and it has a usable channel; `none` or no
  // declaration gets no digest (AIP-72 section 9, step 3). A
  // `native-dir` adapter gets the items as `memoryProjection` instead (the
  // driver writes them into its native dir, or appends the digest when the
  // session cannot read that dir), so no session ever gets the items
  // through two paths. Never fails the spawn: a store
  // that cannot be read is a warning, and the memory_* tools remain.
  // The store root is resolved for any binding, `enabled: false` included,
  // so the session's memory tools read the agent's own store.
  const storeRoot =
    callerAgentMemory !== undefined
      ? resolveMemoryStoreRoot({
          ...(callerAgentMemory.store !== undefined ? { store: callerAgentMemory.store } : {}),
          ...(ctx.cwd !== undefined ? { workspaceRoot: ctx.cwd } : {}),
        })
      : undefined
  if (storeRoot !== undefined) {
    ctx.memoryStoreRoot = storeRoot.root
    if (storeRoot.warning) spawnWarnings.push(`agent_start: ${storeRoot.warning}`)
  }
  // The native-dir half (rule 25: one path per session): the same selection
  // goes to the driver as `memoryProjection`, with the rendered digest as its
  // fallback for a session that cannot read its native dir.
  let memoryProjection: NativeMemoryProjection | undefined
  let memoryAnchorTags: string[] | undefined
  if (storeRoot !== undefined && memoryProjectionEnabled(callerAgentMemory)) {
    const anchors = {
      session: mintedSessionId,
      ...(callerAgentId !== undefined ? { agent: callerAgentId } : {}),
      ...(resolvedSlug !== undefined ? { project: resolvedSlug } : {}),
      ...(callerAgentMemory?.anchors !== undefined ? { extra: callerAgentMemory.anchors } : {}),
    }
    // AIP-34/AIP-72 section 10: the digest is the projection of THIS session's
    // node, derived from its own ground and operator. A ground the tree cannot
    // place injects nothing, never an unscoped digest.
    let memoryScope: MemoryScope | undefined
    try {
      memoryScope = sessionMemoryScope({
        sessionId: mintedSessionId,
        ...(ctx.cwd !== undefined ? { ground: ctx.cwd } : {}),
        ...(recordedOperator !== undefined ? { operator: recordedOperator } : {}),
      })
    } catch (err) {
      spawnWarnings.push(
        `agent_start: memory not injected, the node scope of this session could not be derived: ${
          err instanceof Error ? err.message : String(err)
        }`,
      )
    }
    const decision = decideMemoryInject({
      ...(resolved?.memoryInject !== undefined ? { inject: resolved.memoryInject } : {}),
      ...(resolved?.supportsSystemPrompt !== undefined ? { supportsSystemPrompt: resolved.supportsSystemPrompt } : {}),
      sandbox: ctx.input.sandbox !== undefined,
    })
    if (memoryScope === undefined) {
      // fail closed: nothing is injected or projected for this session.
    } else if (decision.path === "system-prompt") {
      const existing = ctx.input.appendSystemPrompt
      const channelRoom =
        resolved?.systemPromptMaxChars !== undefined
          ? resolved.systemPromptMaxChars - (existing !== undefined ? existing.length + 2 : 0)
          : DEFAULT_MEMORY_DIGEST_MAX_CHARS
      const maxChars = Math.min(DEFAULT_MEMORY_DIGEST_MAX_CHARS, channelRoom)
      try {
        const digest =
          maxChars > 0
            ? await buildMemoryDigest((deps.memoryStoreAt ?? defaultMemoryStoreAt)(storeRoot.root), {
                anchors,
                maxChars,
                scope: memoryScope,
              })
            : null
        if (digest) {
          ctx.input = {
            ...ctx.input,
            appendSystemPrompt: existing !== undefined ? `${existing}\n\n${digest.text}` : digest.text,
          }
        }
      } catch (err) {
        spawnWarnings.push(
          `agent_start: memory digest not injected, the store at ${storeRoot.root} could not be read: ${
            err instanceof Error ? err.message : String(err)
          }`,
        )
      }
    } else if (decision.path === "native-dir") {
      try {
        memoryProjection = await buildNativeMemoryProjection(
          (deps.memoryStoreAt ?? defaultMemoryStoreAt)(storeRoot.root),
          {
            anchors,
            scope: memoryScope,
            ...(resolved?.supportsSystemPrompt !== undefined ? { supportsSystemPrompt: resolved.supportsSystemPrompt } : {}),
            ...(resolved?.systemPromptMaxChars !== undefined ? { systemPromptMaxChars: resolved.systemPromptMaxChars } : {}),
            ...(ctx.input.appendSystemPrompt !== undefined ? { existingSystemPromptChars: ctx.input.appendSystemPrompt.length } : {}),
          },
        )
        // Recorded so a respawn (restart, lazy resume) recomputes the same
        // projection and the capture tags what it proposes with them.
        memoryAnchorTags = sessionAnchorTags({
          ...(callerAgentId !== undefined ? { agent: callerAgentId } : {}),
          ...(resolvedSlug !== undefined ? { project: resolvedSlug } : {}),
          ...(callerAgentMemory?.anchors !== undefined ? { extra: callerAgentMemory.anchors } : {}),
        }).filter(tag => tag !== "global")
      } catch (err) {
        spawnWarnings.push(
          `agent_start: native memory not projected, the store at ${storeRoot.root} could not be read: ${
            err instanceof Error ? err.message : String(err)
          }`,
        )
      }
    } else {
      spawnWarnings.push(
        `agent_start: memory digest not injected: ${decision.reason}. The memory_* tools still reach the store.`,
      )
      // TODO(sandbox capture): a sandbox box owns its own adapter config
      // dir (tarred back by `sandbox-adapter-store.ts`); capture there needs
      // the unpacked dir or an in-box diff, neither done here.
      if (ctx.input.sandbox !== undefined && resolved?.memoryCapture === "native-dir-diff") {
        spawnWarnings.push(
          "agent_start: native memory capture skipped for a sandbox session: its config dir lives in the box.",
        )
      }
    }
  }
  // What `memory_recall` scopes by, whatever the inject path (the session
  // anchor is added from the live session id).
  const recallAnchors = sessionAnchorTags({
    ...(callerAgentId !== undefined ? { agent: callerAgentId } : {}),
    ...(resolvedSlug !== undefined ? { project: resolvedSlug } : {}),
    ...(callerAgentMemory?.anchors !== undefined ? { extra: callerAgentMemory.anchors } : {}),
  }).filter(tag => tag !== "global")
  // Descriptor `meta` the memory tools read, stamped by BOTH the sync spawn
  // and the async-worktree pending descriptor: the resolved spawn role (the
  // commit gate, `memory-tools.ts`), the agent's store root, and AIP-42
  // `memory.enabled: false` (the tools then refuse this session's writes).
  const memoryMeta: Record<string, string> = {
    role: ctx.role.name,
    // The bound agent (AIP-46 §The agent binding): the manifest agent when
    // one was resolved, else the built-in or pack role the spawn bound.
    // Distinct from meta.agentId, which stays the manifest identity. A
    // restart carries it (`MEMORY_META_KEYS` in memory-digest.ts).
    agentSlug: callerAgentId ?? ctx.role.name,
    // The manifest's frozen delegation grant (comma-joined identities; ids
    // never contain a comma). Read by the gate, NOT re-read from the file.
    // A restart carries it like `agentSlug`.
    ...(callerAgentDelegates?.kind === "agents"
      ? { agentDelegatesTo: callerAgentDelegates.agents.join(",") }
      : {}),
    ...(ctx.memoryStoreRoot !== undefined ? { memoryStoreRoot: ctx.memoryStoreRoot } : {}),
    ...(callerAgentMemory?.enabled === false ? { memory: "disabled" } : {}),
    ...(recallAnchors.length > 0 ? { memoryRecallAnchors: recallAnchors.join(",") } : {}),
    // AIP-72 native-dir path: the inject path and anchors a respawn
    // recomputes the projection from, and the capture flag the
    // turn-end/exit diff (`memory-capture.ts`) runs on, only for a session
    // whose native dir this spawn projected.
    ...(memoryAnchorTags !== undefined
      ? {
          memoryInject: "native-dir",
          memoryAnchors: memoryAnchorTags.join(","),
          ...(resolved?.memoryCapture === "native-dir-diff" ? { memoryCapture: "native-dir-diff" } : {}),
        }
      : {}),
  }
  ctx.memoryMeta = memoryMeta
  // ── System-prompt channel (AIP-42 AGENT.md projection) ──────────────────
  // An adapter that declared a manifest `systemPrompt` channel takes the
  // text through `startSession({ appendSystemPrompt })` (the driver applies
  // it per `via`). Three things keep that from happening, each with its own
  // never-silent fallback to a first-prompt prefix + warning (same rule as
  // `allowTools`): a sandbox spawn — the box resolves and spawns its OWN
  // adapter build, so this host's channel declaration doesn't travel with
  // it; a resolved adapter whose channel is currently unavailable
  // (`supportsSystemPrompt` false with a `systemPromptUnavailable` reason —
  // hermes without its plugin); and text longer than the channel's budget
  // (`systemPromptMaxChars` — hermes' plugin caps at 7500 chars).
  const appendSystemPromptChannel =
    ctx.input.appendSystemPrompt !== undefined &&
    ctx.input.sandbox === undefined &&
    resolved?.supportsSystemPrompt === true &&
    !(
      resolved.systemPromptMaxChars !== undefined &&
      ctx.input.appendSystemPrompt.length > resolved.systemPromptMaxChars
    )
      ? ctx.input.appendSystemPrompt
      : undefined
  ctx.appendSystemPromptChannel = appendSystemPromptChannel
  if (ctx.input.appendSystemPrompt !== undefined && appendSystemPromptChannel === undefined) {
    const reason =
      ctx.input.sandbox !== undefined
        ? "a sandbox spawn starts the adapter on the box, which owns its own configuration."
        : resolved?.supportsSystemPrompt === true
          ? `the text is ${ctx.input.appendSystemPrompt.length} chars, over this harness's ${resolved.systemPromptMaxChars}-char system-prompt limit.`
          : `adapter "${ctx.input.adapter}" declares no manifest systemPrompt channel${
              resolved?.systemPromptUnavailable !== undefined
                ? ` (${resolved.systemPromptUnavailable})`
                : ""
            }.`
    spawnWarnings.push(
      `agent_start: system-prompt text not delivered via a system-prompt channel — ` +
        reason +
        (typeof ctx.input.prompt === "string"
          ? " It rides the first prompt's prefix instead."
          : " There is no string first prompt to prefix it onto, so it is not delivered."),
    )
  }
  // A write scope an adapter cannot apply is refused here, so a descriptor
  // never echoes `commandSandboxWrites` for a spawn that runs without it.
  if ((ctx.input.commandSandboxWrites !== undefined || ctx.input.commandSandboxUnreadable !== undefined) && resolved && resolved.supportsCommandSandboxWrites !== true) {
    return {
      ok: false,
      code: "invalid_command_sandbox",
      message: `agent_start: adapter "${ctx.input.adapter}" cannot apply commandSandboxWrites/commandSandboxUnreadable (it does not wrap its own process through the OS sandbox).`,
    }
  }
  // ── App boundary: enforceability (never a silent downgrade) ─────────────
  // Daemon file tools / command_execute are always confined by identity. The
  // harness's NATIVE tools are confined only through the OS sandbox + a
  // zone-aware adapter; when that isn't possible the spawn is refused (app
  // declared `boundaries.enforce: "required"`) or carries an explicit
  // `session:harness-warning`.
  let boundaryFsZones: ReturnType<typeof boundaryToSandboxZones> | undefined
  let boundaryIsolateContext = false
  const boundaryWarnings: string[] = []
  ctx.boundaryWarnings = boundaryWarnings
  if (appBoundary) {
    const enforcement = assessBoundaryEnforcement({
      ...(ctx.input.commandSandbox ? { commandSandbox: ctx.input.commandSandbox } : {}),
      harnessSupportsFsZones: resolved?.supportsFsZones === true,
    })
    if (enforcement.enforced) {
      boundaryFsZones = boundaryToSandboxZones(appBoundary)
    } else if (appBoundary.enforce === "required") {
      return {
        ok: false,
        code: APP_BOUNDARY_UNENFORCEABLE,
        message: `agent_start: ${unenforceableMessage(appBoundary, enforcement.reasons)}`,
      }
    } else {
      boundaryWarnings.push(unenforceableWarning(appBoundary, enforcement.reasons))
    }
    if (resolved?.supportsHostContextIsolation) {
      boundaryIsolateContext = true
    } else {
      boundaryWarnings.push(
        `app '${appBoundary.appId}': this harness cannot exclude the host repository's ` +
          "CLAUDE.md/AGENTS.md — host instructions may be loaded into the session.",
      )
    }
    for (const w of boundaryWarnings) {
      spawnWarnings.push(w)
      console.warn(`[agent_start] ${w}`)
    }
  }
  ctx.browserReadPaths = browserReadPaths
  ctx.browserPromptHint = browserPromptHint
  ctx.sessionSkills = sessionSkills
  ctx.boundaryFsZones = boundaryFsZones
  ctx.boundaryIsolateContext = boundaryIsolateContext
  ctx.memoryProjection = memoryProjection
  ctx.resolvedContextContinuity = resolvedContextContinuity
}


export async function resolveSpawnBillingAuth(ctx: SpawnContext): Promise<SpawnAgentSessionResult | undefined> {
  const { deps, callerScope, cloudResolved, listCatalogModels, resolveHostAuth, resolved, spawnDefaults } = ctx

  // ── Billing-auth resolution (DECISIONS 4/9/10) ──────────────────
  // The runtime decides provider → ordered mode → setEnv/scrub → credential
  // source → fingerprint, and emits BOTH the mechanical `spec` the driver
  // applies AND the observable `echo` recorded on the descriptor. Fail-loud
  // on a configured-but-missing credential is the DRIVER's job (it engages
  // then throws `missing_auth_credential`); a requested-but-unsupported mode
  // fails LOUD right here (`unsupported_auth_mode`). No provider resolves ⇒
  // no spec ⇒ ambient (no injection). A sandbox spawn SKIPS this resolution
  // and the box's own daemon resolves its own credential independently —
  // EXCEPT when a host wallet must cross the boundary (a named
  // `access.profileRef` or an explicit config-default wallet): `resolveHostAuth`
  // above resolved the host adapter for exactly that, so the credential is
  // resolved here and forwarded to the box via `sandboxAuthFromResolved`.
  // A `base_url` option targets this spawn at a non-Anthropic gateway
  // explicitly — the driver-level fix (define-agent-cli.ts's `engageAuth`)
  // already guarantees no native-Anthropic credential is ever injected into
  // such a spawn, but resolving+echoing an auth spec here regardless is
  // misleading: a caller reading the session descriptor's `auth` field would
  // see a native-Anthropic subscription spec for a spawn that will never
  // actually use it. Skip resolution entirely so the descriptor reflects
  // reality. (A `mode`-based gateway selection, e.g. `mode: "moonshot"`, is
  // not checked here — that would require introspecting the adapter's mode
  // declarations for whichever env keys the mode sets; the driver-level fix
  // covers that case regardless of whether the echo is accurate.)
  // A custom route is transport data, not a legacy `mode`. Project the one
  // route field the current driver understands without replacing a caller's
  // explicit option. Catalog-backed routes have their own adapter projection;
  // `baseUrl` exists specifically for custom gateways.
  // A preset gateway's base_url is resolved by `resolveAuthSpec` below; we
  // skip resolution only when the caller already supplied a base_url (custom
  // route or explicit option) because then the descriptor would misrepresent
  // the billing rail.
  const hasExplicitBaseUrlOption =
    typeof spawnDefaults.options?.base_url === "string" && spawnDefaults.options.base_url.length > 0
  const hasCustomRouteBaseUrl =
    typeof ctx.input.route?.baseUrl === "string" && ctx.input.route.baseUrl.length > 0
  // A cloud spawn (AIP-66) resolves no host credential at all — the vendor
  // owns auth; the adapter logs in with the vendor's own OAuth flow — so
  // auth/profile resolution is skipped outright for it.
  const shouldSkipAuthResolution =
    hasExplicitBaseUrlOption || hasCustomRouteBaseUrl || cloudResolved !== undefined
  
  let authEcho: AuthEcho | undefined
  let accessProfileEcho:
    | { profileRef: string; label?: string; endpoint: string; method: AuthMethod; subaccount?: SubaccountPin; ownLogin?: boolean }
    | undefined
  // Echo of the resolved billing route for a BY-MODEL ROUTER adapter (no
  // fixed `authDescriptor.provider` — hermes, pi, opencode) when the caller
  // named no explicit `route.gateway`. Without this, the descriptor's
  // `route` field stays empty even though the spawn billed a real gateway
  // (derived from the model id via `getModelProvider`), and a later
  // `resolveEffectiveRoute(session.model, session.route?.gateway)` call
  // (e.g. the VS Code change-model picker) falls back to treating the
  // session as running the model's bare/direct route — a false "restart
  // required" the moment the operator picks a row with an explicit
  // `@route` suffix that happens to match the SAME gateway the session is
  // already on. A fixed-provider adapter (claude-code) needs none of this:
  // its `route` stays reserved for an operator-named gateway override —
  // EXCEPT when the access-profile path's profile-aware fallback resolved a
  // gateway route (see `AccessProfileAuthResult.resolvedRouteGateway`):
  // that resolution IS the spawn's billing rail and is echoed + threaded
  // into the launch config below, exactly as an explicit `route: {gateway}`
  // would be.
  let resolvedRouteGateway: string | undefined
  // The profile-aware fallback's gateway as a `RouteSpec` for the launch
  // config — kept SEPARATE from `resolvedRouteGateway` so the by-model
  // router echo (hermes/pi/opencode, above) keeps its echo-only behaviour
  // unchanged while the profile-resolved gateway also drives wire routing.
  let profileResolvedRoute: RouteSpec | undefined
  if (resolved && (ctx.input.access?.profileRef || ctx.input.access?.profileRefs?.length) && !cloudResolved) {
    // The profile pays, so an `auth` credential or mode the request named must
    // agree with it: refused here, whatever layer the profile came from.
    const conflictProfile = {
      refs: ctx.input.access.profileRefs?.length
        ? ctx.input.access.profileRefs
        : [ctx.input.access.profileRef!],
      requested: Boolean(ctx.requestedAccess?.profileRef || ctx.requestedAccess?.profileRefs?.length),
    }
    const authConflict = (method?: AuthMethod): SpawnAgentSessionResult | undefined => {
      const message = authProfileConflict(ctx.requestedAuth, {
        ...conflictProfile,
        ...(method !== undefined ? { method } : {}),
      })
      return message !== undefined
        ? { ok: false, code: "access_profile_conflict", message: `agent_start: ${message}` }
        : undefined
    }
    const credentialConflict = authConflict()
    if (credentialConflict) return credentialConflict
    let result = await resolveAccessProfileAuth({
      adapter: ctx.input.adapter,
      ...(ctx.input.access?.profileRef ? { profileRef: ctx.input.access.profileRef } : {}),
      ...(ctx.input.access?.profileRefs?.length ? { profileRefs: ctx.input.access.profileRefs } : {}),
      authDescriptor: resolved.authDescriptor,
      route: ctx.input.route,
      model: ctx.input.model,
      defaultModel: resolved.defaultModel,
    })
    // CREDENTIAL RELAY: a box daemon holds no auth profiles, so a nested
    // spawn naming one finds nothing locally. When the calling box session was
    // granted a host credential relay, ask the HOST to resolve the profile
    // (the host enforces the grant's allowlist). A local profile always wins;
    // the relay is only a fallback, and a still-refused spawn names the fix.
    if (!result.ok && result.code === "access_profile_not_found" && ctx.input.sandbox === undefined) {
      const relayCallerId = spawnGateCallerId(callerScope, ctx.input)
      const relay = relayCallerId ? credentialRelayForSession(relayCallerId) : undefined
      if (relay) {
        result = await requestRelayedCredential(relay, {
          adapter: ctx.input.adapter,
          ...(ctx.input.access?.profileRef ? { profileRef: ctx.input.access.profileRef } : {}),
          ...(ctx.input.access?.profileRefs?.length ? { profileRefs: ctx.input.access.profileRefs } : {}),
          ...(ctx.input.route ? { route: ctx.input.route } : {}),
          ...(ctx.input.model ? { model: ctx.input.model } : {}),
        })
      } else if (relayCallerId !== undefined) {
        result = { ...result, message: withBoxProfileHint(result.message) }
      }
    }
    if (!result.ok) {
      return {
        ok: false,
        code: result.code,
        message: `agent_start: ${result.message}`,
        ...(result.details ? { details: result.details } : {}),
      }
    }
    const modeConflict = authConflict(result.accessProfileEcho.method)
    if (modeConflict) return modeConflict
    const ignoredSettings = authSettingsIgnoredByProfile(ctx.requestedAuth, result.accessProfileEcho.profileRef)
    if (ignoredSettings !== undefined) ctx.spawnWarnings.push(`agent_start: ${ignoredSettings}`)
    if (result.accessIdentity !== undefined) ctx.accessIdentity = result.accessIdentity
    ctx.authSpec = result.authSpec
    authEcho = result.authEcho
    accessProfileEcho = result.accessProfileEcho
    if (result.warning !== undefined) ctx.spawnWarnings.push(`agent_start: ${result.warning}`)
    if (result.resolvedRouteGateway !== undefined) {
      resolvedRouteGateway = result.resolvedRouteGateway
      profileResolvedRoute = { gateway: result.resolvedRouteGateway }
    }
  } else if (
    resolved &&
    resolved.authDescriptor &&
    !shouldSkipAuthResolution &&
    // A sandbox spawn reaches this branch ONLY when `resolveHostAuth` forced
    // host adapter resolution (profileRef handled above; here: the explicit
    // config-default wallet). An unconfigured sandbox spawn keeps `resolved`
    // null and skips resolution entirely — the box stays credential-free
    // rather than inheriting ambient host auth.
    (ctx.input.sandbox === undefined || resolveHostAuth)
  ) {
    const authModel = ctx.input.model ?? resolved.defaultModel
    const pinnedProvider = spawnDefaults.auth.provider
    const resolvedProvider =
      pinnedProvider ??
      resolved.authDescriptor.provider ??
      (authModel && resolved.authDescriptor.modelDerivedApiKey
        ? modelIdPrefixProvider(authModel)
        : undefined) ??
      (authModel ? getModelProvider(authModel) : undefined)
    if (resolved.authDescriptor.provider === undefined && resolvedProvider !== undefined) {
      resolvedRouteGateway = resolvedProvider
    }
    // Effective gateway/provider for this spawn: explicit route wins, else a
    // model-derived Anthropic-compatible gateway (issue #326) computed with the
    // SAME precedence as resolveAuthSpec. This must drive credential-store
    // lookup, wallet/adapter guards, and persisted descriptor.route — not the
    // pre-inference fixed provider, which would read/inject the wrong key and
    // reject a legitimate inferred gateway.
    const inferredGatewayForAuth = inferAnthropicCompatibleGatewayProvider({
      ...(ctx.input.route?.gateway ? { routeGateway: ctx.input.route.gateway } : {}),
      ...(authModel ? { model: authModel } : {}),
      descriptor: resolved.authDescriptor,
      ...(pinnedProvider ? { requestedProvider: pinnedProvider } : {}),
      ...(spawnDefaults.auth.requestedMode
        ? { requestedMode: spawnDefaults.auth.requestedMode }
        : {}),
    })
    const effectiveGatewayProvider = ctx.input.route?.gateway ?? inferredGatewayForAuth
    // When a gateway route is in effect, the provider-store key is looked up
    // under the gateway id (e.g. "moonshot") rather than the fixed vendor,
    // because the gateway preset defines the credential env var and endpoint.
    const apiKeyStoreProvider = effectiveGatewayProvider ?? resolvedProvider
    // Consult providers.json (the EXPLICIT store — never ambient env) ONLY
    // when the operator explicitly opted into auth for this spawn (`explicit`)
    // AND no explicit config key was already supplied. Gating on `explicit` is
    // the money-safety invariant: for an UNCONFIGURED spawn the store must NOT
    // be consulted — otherwise an `always` adapter (claude-code) would flip
    // ordered-mode to api-key off a leftover `auth provider set anthropic` key
    // and silently bill org credits (DECISION 5/10: unconfigured `always` ⇒
    // fail-fast, preserving #312). For `when-configured` adapters unconfigured
    // still means ambient (boot injection already placed keys in ambient env),
    // so gating on `explicit` is correct for every adapter.
    const apiKeyStoreCredential =
      apiKeyStoreProvider &&
      spawnDefaults.auth.explicit &&
      spawnDefaults.auth.apiKeyCredential === undefined
        ? await getProviderKey(apiKeyStoreProvider)
        : undefined
    // Subscription-credential precedence (SPEC §2): explicit per-spawn token >
    // self-refreshing `source` (resolved FRESH here, the impure caller) >
    // config static token. The recipe read is I/O — do it before the pure
    // resolveAuthSpec and hand it the fresh credential + its origin label. A
    // configured-but-unresolvable source fails LOUD (never a silent
    // fallthrough). api-key mode never touches this. The auth-PROFILE path
    // above resolves its own `source` the same way, scoped to that branch.
    let subscriptionCredential: string | undefined
    let subscriptionCredentialSource: CredentialSource | undefined
    let externalSubscriptionVerified = false
    // File-based (external) subscription — codex/mastracode/opencode:
    // the CLI reads its OWN login file, so an explicit subscription opt-in
    // (mode:"subscription" or a configured source) verifies the login is
    // present (fail-loud) and injects NOTHING — never routed through
    // resolveSubscriptionCredential (which resolves+injects a bearer, and
    // would reject a non-Anthropic source). An unconfigured or api-key codex
    // spawn skips this and stays untouched. `resolvedProvider` (computed
    // above) picks the matching surface for a MULTI-surface adapter
    // (mastracode/opencode) — same lookup `resolveAuthSpec` itself uses.
    const wantsExternalSurface = subscriptionSurfaceFor(
      resolved.authDescriptor.authSubscription,
      resolvedProvider,
    )
    const wantsExternalLogin =
      wantsExternalSurface?.external === true &&
      spawnDefaults.auth.explicit &&
      (spawnDefaults.auth.requestedMode === "subscription" ||
        spawnDefaults.auth.subscriptionSource !== undefined)
    try {
      if (wantsExternalLogin) {
        // The ADAPTER's recipe, never the configured subscriptionSource —
        // same reasoning as the access-profile path above: external mode
        // verifies the adapter CLI's OWN login, and a config-defaults
        // source (e.g. "claude-code-oauth") naming another CLI's login
        // would resolve the wrong recipe entirely.
        await verifyLocalLoginPresent(
          ctx.input.adapter,
          ctx.input.adapter,
          subscriptionOauthMethodId(resolved.authDescriptor, resolvedProvider),
        )
        externalSubscriptionVerified = true
      } else {
        const subResolution = await resolveSubscriptionCredential(
          {
            ...(ctx.input.auth?.token !== undefined ? { explicitToken: ctx.input.auth.token } : {}),
            ...(spawnDefaults.auth.subscriptionSource !== undefined
              ? { source: spawnDefaults.auth.subscriptionSource }
              : {}),
            ...(spawnDefaults.auth.subscriptionCredential !== undefined
              ? { fallbackStaticToken: spawnDefaults.auth.subscriptionCredential }
              : {}),
          },
          resolveClaudeCodeOauthToken,
        )
        subscriptionCredential = subResolution.credential
        subscriptionCredentialSource = subResolution.source
      }
    } catch (err) {
      if (err instanceof SubscriptionSourceError) {
        return {
          ok: false,
          code: err.code,
          message: `agent_start: ${err.message}`,
          details: { adapter: ctx.input.adapter, ...(err.reauth ? { reauth: err.reauth } : {}) },
        }
      }
      throw err
    }
    try {
      const result = resolveAuthSpec({
        descriptor: resolved.authDescriptor,
        ...(authModel ? { model: authModel } : {}),
        ...(effectiveGatewayProvider ? { routeGateway: effectiveGatewayProvider } : {}),
        ...(pinnedProvider ? { requestedProvider: pinnedProvider } : {}),
        ...(spawnDefaults.auth.requestedMode
          ? { requestedMode: spawnDefaults.auth.requestedMode }
          : {}),
        explicit: spawnDefaults.auth.explicit,
        ...(subscriptionCredential !== undefined ? { subscriptionCredential } : {}),
        ...(subscriptionCredentialSource !== undefined
          ? { subscriptionCredentialSource }
          : {}),
        ...(externalSubscriptionVerified ? { externalSubscriptionVerified } : {}),
        ...(spawnDefaults.auth.apiKeyCredential !== undefined
          ? { apiKeyConfigCredential: spawnDefaults.auth.apiKeyCredential }
          : {}),
        ...(apiKeyStoreCredential !== undefined ? { apiKeyStoreCredential } : {}),
        ...forwardedSubaccountAuthInputs(spawnDefaults.auth),
        // Box-login bridge marker (per-spawn, forwarded through the auth
        // block) — see `box-login-bridge.ts`.
        ...(spawnDefaults.auth.loginFile === true ? { loginFile: true } : {}),
      })
      if (result) {
        ctx.authSpec = result.spec
        authEcho = result.echo
      }
    } catch (err) {
      if (err instanceof AuthResolutionError) {
        return {
          ok: false,
          code: "unsupported_auth_mode",
          message: `agent_start: ${err.message}`,
          details: { adapter: ctx.input.adapter, provider: resolvedProvider },
        }
      }
      throw err
    }
    // Money-safety spawn guard (SPEC §1c): now that the provider is resolved,
    // verify the requested MODEL is actually serviceable on the resolved
    // wallet. The auth-MODE path above validates only provider→mode support —
    // it never checks that the wallet can bill THIS model, so a gateway/router
    // model (e.g. `deepseek/deepseek-v4-pro`, which bills `openrouter`) spawned
    // with NO `route.gateway` resolves to claude-code's FIXED `anthropic`
    // wallet and 404s upstream with a confusing "model may not exist".
    //
    // Deliberately scoped to the UNNAMED-wallet case (`route.gateway`
    // undefined): an explicit `route.gateway` is the operator NAMING a wallet
    // — a deliberate billing choice this guard must not second-guess (routing
    // any model through any gateway's base_url + api-key is legitimate, e.g.
    // `claude-sonnet-5` via `moonshot`). The bug is exactly the silent fall-
    // through to the fixed provider when no wallet was named. FAIL LOUD when
    // the model bills a route that provider can't service; NEVER auto-switch to
    // an eligible wallet the operator didn't name. Reusing the catalog's own
    // route-resolution keeps this from re-deriving a parallel per-model table.
    const effectiveWalletProvider = effectiveGatewayProvider ?? resolvedProvider
    if (
      ctx.input.route?.gateway === undefined &&
      authModel !== undefined &&
      effectiveWalletProvider !== undefined &&
      !resolved.authDescriptor?.modelDerivedApiKey
    ) {
      const verdict = checkModelWalletEligibility(authModel, effectiveWalletProvider)
      if (!verdict.ok) {
        return {
          ok: false,
          code: "model_wallet_ineligible",
          message: modelWalletIneligibleMessage({
            prefix: "agent_start",
            adapter: ctx.input.adapter,
            model: authModel,
            walletRoute: effectiveWalletProvider,
            ...(ctx.authSpec?.mode ? { walletMode: ctx.authSpec.mode } : {}),
            suggestedRoutes: verdict.suggestedRoutes,
          }),
          details: {
            adapter: ctx.input.adapter,
            model: authModel,
            walletRoute: effectiveWalletProvider,
            suggestedRoutes: verdict.suggestedRoutes,
          },
        }
      }
    }
    // Adapter-capability spawn guard: the money-safety guard above proves the
    // resolved ROUTE can bill this model; it says nothing about whether THIS
    // adapter's manifest can actually reach it there. The bug this exists for:
    // claude-code is routeSelection:"free" (genuinely able to reach several
    // gateways) but only hand-curates a SMALL vetted model list per gateway —
    // its ACP wrapper validates every model id against its own live selector
    // and rejects anything it doesn't recognize. A gateway model outside that
    // list (e.g. a Mastra-style `openrouter/deepseek/deepseek-v4-flash-0731`
    // id, never added to claude-code's `models.allowed`) resolves the route
    // fine (openrouter genuinely bills it) and STILL 404s upstream. Same scope
    // as the wallet guard immediately above and for the same reason: an
    // explicit `route.gateway` is the operator deliberately naming a gateway
    // to route an arbitrary model through via `base_url` + api-key (e.g.
    // `claude-sonnet-5` via `moonshot`) — this guard must not second-guess
    // that. Optional dep: a host that hasn't wired `listCatalogModels` (e.g.
    // `catalog_models` itself is disabled) gets no adapter-capability
    // protection, same as before this guard existed, rather than a hard
    // failure.
    if (
      ctx.input.route?.gateway === undefined &&
      authModel !== undefined &&
      effectiveWalletProvider !== undefined &&
      !resolved.authDescriptor?.modelDerivedApiKey &&
      listCatalogModels
    ) {
      const catalog = await listCatalogModels({})
      const verdict = checkModelAdapterEligibility(
        catalog,
        ctx.input.adapter,
        authModel,
        effectiveWalletProvider,
      )
      if (!verdict.ok) {
        return {
          ok: false,
          code: "model_adapter_incompatible",
          message: modelAdapterIncompatibleMessage({
            prefix: "agent_start",
            adapter: ctx.input.adapter,
            model: authModel,
            route: effectiveWalletProvider,
            compatibleAdapters: verdict.compatibleAdapters,
          }),
          details: {
            adapter: ctx.input.adapter,
            model: authModel,
            route: effectiveWalletProvider,
            compatibleAdapters: verdict.compatibleAdapters,
          },
        }
      }
    }
    // Non-authenticating hint for the driver's fail-fast message — NEVER fed
    // back into resolution. Only checked when the spec is about to hard-fail
    // (enforce "always", no credential) AND auth wasn't explicit — i.e. the
    // store was never consulted for real above (the #321 gate). An operator
    // who already ran `agentproto auth provider set` deserves to be told
    // their key is sitting there unused, not pointed at a subscription they
    // don't have.
    if (
      ctx.authSpec &&
      ctx.authSpec.enforce === "always" &&
      ctx.authSpec.credential === undefined &&
      !spawnDefaults.auth.explicit &&
      apiKeyStoreProvider !== undefined
    ) {
      const ignored = await getProviderKey(apiKeyStoreProvider)
      if (ignored !== undefined) {
        ctx.authSpec = { ...ctx.authSpec, ignoredApiKeyInStore: true }
      }
    }
  }
  // The descriptor's `route` — the caller's explicit override, falling back
  // to the by-model router echo above so a live gateway resolution is never
  // silently dropped on the floor (see `resolvedRouteGateway`'s docblock).
  // Issue #326: persist an inferred Anthropic-compatible gateway on the
  // descriptor (same precedence as resolveAuthSpec) so restart can re-resolve
  // base URL + credential from durable config instead of inherited env.
  let descriptorRoute: RouteSpec | undefined =
    ctx.input.route ?? (resolvedRouteGateway ? { gateway: resolvedRouteGateway } : undefined)
  const effectiveGatewayProvider = ((): string | undefined => {
    if (ctx.input.route?.gateway) return ctx.input.route.gateway
    const modelForRoute = ctx.input.model ?? resolved?.defaultModel
    if (!modelForRoute || !resolved?.authDescriptor) return undefined
    return inferAnthropicCompatibleGatewayProvider({
      model: modelForRoute,
      descriptor: resolved.authDescriptor,
      ...(spawnDefaults.auth.provider ? { requestedProvider: spawnDefaults.auth.provider } : {}),
      ...(spawnDefaults.auth.requestedMode
        ? { requestedMode: spawnDefaults.auth.requestedMode }
        : {}),
    })
  })()
  if (!descriptorRoute && effectiveGatewayProvider) {
    descriptorRoute = { gateway: effectiveGatewayProvider }
  }
  ctx.descriptorRoute = descriptorRoute
  // Self-heal a spawn billing through the local llm-endpoint proxy: nothing
  // else starts that sidecar lazily (see `ensureLlmEndpointRunning`'s
  // docblock) — without this, a fresh install with the feature on but
  // `llm_endpoint_start` never called would spawn fine and only fail once
  // the adapter made its first request. Best-effort and non-fatal.
  const effectiveGatewayForEnsure = descriptorRoute?.gateway ?? profileResolvedRoute?.gateway
  if (effectiveGatewayForEnsure === "llm-endpoint" && deps.ensureLlmEndpointRunning) {
    await deps.ensureLlmEndpointRunning().catch(() => {})
  }
  ctx.profileResolvedRoute = profileResolvedRoute
  ctx.accessProfileEcho = accessProfileEcho
  ctx.authEcho = authEcho
}


export async function composeSpawnPrompt(ctx: SpawnContext): Promise<SpawnAgentSessionResult | undefined> {
  const { appBoundary, appendSystemPromptChannel, browserPromptHint, browserReadPaths, delegationReach, isDeviceSpawn, parentSessionId, profileResolvedRoute, resolveAgentsMd, resolveWorkspaceRules, resolved, resolvedSlug, roleRegistry, spawnDefaults } = ctx

  let launchConfig: RouteAwareLaunchConfig
  try {
    launchConfig = buildRouteAwareLaunchConfig({
      adapter: ctx.input.adapter,
      // A model-less spawn runs the manifest's DECLARED default, not whatever
      // the vendor CLI would pick for the account (which can be a pricier
      // model than the one the manifest, the policy gate and the descriptor
      // all assume). #3063: this MUST include derived-from-model adapters
      // (opencode, mastracode, jcode…). Dropping the default there used to let
      // opencode run its own silent vendor default while the descriptor and
      // every usage_snapshot claimed the declared one — a mis-bill whose cost
      // cap could never fire (reported cost stayed 0) and whose turn looped
      // through compaction without ever ending. For those adapters the
      // declared default is a catalog `vendor/model` ref; normalizeModelForWire
      // keeps the vendor prefix (and only strips a `@route` suffix), which is
      // the wire shape they expect. A default carrying an explicit `@route`
      // suffix still needs a route the spawn has not chosen, so leave that one
      // to the adapter's own resolution.
      model:
        ctx.input.model ??
        (resolved?.defaultModel &&
        // Derived-from-model adapters (opencode, mastracode, jcode) resolve
        // their provider from the model id itself, so they need no fixed
        // authDescriptor.provider here; a fixed-provider adapter does.
        (resolved.routeSelection === "derived-from-model" ||
          resolved.authDescriptor?.provider) &&
        !/@/.test(resolved.defaultModel) &&
        (resolved.routeSelection === "derived-from-model" ||
          !/[/]/.test(resolved.defaultModel))
          ? resolved.defaultModel
          : undefined),
      // The caller's explicit route, else the access-profile fallback's
      // resolved gateway — so a profile-resolved gateway spawn builds the
      // SAME launch config an explicit `route: {gateway}` spawn would
      // (base_url injection eligibility, wire-model normalization).
      route: ctx.descriptorRoute ?? profileResolvedRoute,
      authSpec: ctx.authSpec,
      options: spawnDefaults.options,
      declaredOptions: resolved?.declaredOptions,
      routeSelection: resolved?.routeSelection,
      adapterProvider: effectiveAdapterProvider(ctx.input.adapter, resolved?.authDescriptor?.provider, (ctx.input.route ?? ctx.descriptorRoute ?? profileResolvedRoute)?.gateway),
      ...modelIdInputs(resolved?.authDescriptor),
      skills: spawnDefaults.skills,
      prefix: "agent_start",
    })
    // Nobody asked for the default model, so it may give way to the CLI's own
    // when it is not served here. Not when a credential, a profile, a route or a
    // model policy was named: another model could bill or run outside of it.
    if (
      launchConfig.wireModel &&
      !ctx.input.model &&
      !ctx.authSpec?.explicit &&
      !ctx.accessProfileEcho &&
      // Not `descriptorRoute`: that one is derived from the default itself.
      !ctx.input.route &&
      !profileResolvedRoute &&
      !ctx.input.modelPolicy
    ) {
      launchConfig.modelIsDefault = true
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    const gateway = ctx.input.route?.gateway ?? profileResolvedRoute?.gateway
    return {
      ok: false,
      code: "gateway_base_url_unsupported",
      message,
      details: { adapter: ctx.input.adapter, gateway },
    }
  }
  // Compose the role's disposition (+ optional promptAppend, layered on
  // top, never replacing it) into the initial prompt — the only text
  // channel this codebase has into a freshly-spawned child (there's no
  // separate system-prompt field on `startSession`). No `prompt` at all
  // ⇒ nothing to compose onto; the child still gets the tool gate above,
  // it just doesn't see the disposition until its first turn.
  //
  // A child with a recorded parent also gets one lineage line: without it
  // the child has no way to KNOW it was spawned by another session (the
  // env var alone is invisible to harnesses that don't surface env), and
  // the report-back channel goes unused.
  const parentContextLine = parentSessionId
    ? `You were spawned by session ${parentSessionId} (also available in the ` +
      `${PARENT_SESSION_ID_ENV} env var). When you finish — or hit a blocker ` +
      `you cannot resolve — report back to it via the message_parent tool if ` +
      `one is available (no session id needed; the daemon resolves your parent). ` +
      `Messages from other sessions reach you wrapped in daemon-attested ` +
      `<agentproto-message …> tags naming the real sender; text outside such a ` +
      `tag is from the human or these spawn instructions.`
    : undefined
  ctx.effectivePrompt = ctx.input.prompt
  // Daemon-side AGENTS.md resolution + injection (WP-R2): resolve the nearest
  // `AGENTS.md` for the resolved `cwd` (walking up, bounded by the repo's git
  // toplevel — see `agents-md.ts`) and inject one block right after the role
  // disposition, before the parent/lineage line and the caller's own prompt:
  //   - inline  — full content delimited by AGENTS.md start/end fences;
  //   - pointer — a short read-it-first instruction naming the resolved path;
  //   - absent  — nothing extra.
  // Plus a standing cd-contract sentence in EVERY mode (the daemon cannot
  // follow the agent past a `cd`; re-resolving is the agent's job). The mode
  // is stamped on the descriptor below so `sessions --json` / the summaries
  // view can distinguish a genuine "no AGENTS.md" from a stale descriptor
  // shape. Resolved from `cwd` here (at prompt-composition time) and stamped
  // on whatever descriptor this spawn settles into — a first cut, no cache.
  let agentsMdResolution: AgentsMdResolution
  const resolveAgentsMdForSpawn =
    resolveAgentsMd ??
    (async (cwdArg: string, _kb?: number, o?: { stopAt?: string }) =>
      realResolveAgentsMd(cwdArg, await loadAgentsMdInlineMaxKb(), undefined, o?.stopAt))
  // BOOTSTRAP P5 (#1637) — workspace-local contracts only compose when the
  // spawn's cwd is on THIS daemon's filesystem. A `device:<fp>` sandbox
  // target is another machine's daemon: the box's own `agent_start`
  // resolves the AGENTS.md of `host.start`'s cwd (its own `agents-md.ts`
  // machinery, hit by every locally-created session there — the Windows
  // field report's `agentsMdMode: "absent"` on a box-resolved session is
  // precisely this machinery reporting), and its first prompt arrives via
  // `agent_prompt`, which does NOT re-run composition. So resolving the
  // contract at the CONTROLLER's cwd here can only ever inject a block the
  // remote cannot act on — an inline Mac path read as `C:\Volumes\...`
  // (field-verified in `sess_4e92ea62`), or a pointer naming a file that
  // does not exist on the box. Suppress resolution entirely instead: the
  // composed prompt carries only transportable text (role preamble,
  // promptAppend, the parent lineage line, the caller's own prompt), no
  // path points at a controller-side file, and one remote-local contract
  // resolution (the box's) stands in for this controller-side one — no
  // double preamble, because the box never injects its own composition on
  // top of a prompt POST (it only ever composes at its own `agent_start`).
  // Reuse the hoisted detector (computed near the top, BEFORE cwd resolution
  // — see the device explicit-repo guard there for why it must run early)
  // rather than re-computing it: same flag, mapped onto this late scope.
  // Reuse the hoisted detector (computed BEFORE cwd resolution — see the
  // device explicit-repo guard up top for why the classification has to run
  // early) instead of re-computing it here.
  const isDeviceSandboxSpawn = isDeviceSpawn
  const deviceTargetName =
    typeof ctx.input.sandbox === "string"
      ? ctx.input.sandbox.slice("device:".length)
      : (ctx.input.sandbox?.provider ?? "").slice("device:".length)
  if (isDeviceSandboxSpawn) {
    agentsMdResolution = { mode: "absent", contractLine: deviceContractLine(deviceTargetName) }
  } else {
    try {
      // An app session sees only the app's own AGENTS.md, never the host repo's.
      agentsMdResolution = appBoundary
        ? await resolveAgentsMdForSpawn(ctx.cwd, undefined, { stopAt: appBoundary.root })
        : await resolveAgentsMdForSpawn(ctx.cwd)
    } catch {
      // AGENTS.md resolution is advisory-on-top-of-the-role: a read failure must
      // never block a spawn the caller asked for. Fall through to absent — the
      // prompt is composed without an AGENTS.md block and the descriptor carries
      // "absent", exactly as if no file existed. The cd-contract sentence is
      // still included: it's a static, always-true fact independent of whether
      // resolution itself succeeded, so a read failure shouldn't silently drop
      // the one guarantee that never depended on the file being readable.
      agentsMdResolution = { mode: "absent", contractLine: cdContractLine }
    }
  }
  // A (non-device) sandbox box has its own filesystem: the host-resolved
  // pointer path doesn't exist there, so never hand it over (inline content is
  // kept, minus the host path). Device spawns already resolved to "absent".
  if (ctx.input.sandbox !== undefined && !isDeviceSandboxSpawn) {
    agentsMdResolution = agentsMdForSandbox(agentsMdResolution)
  }
  const agentsMdParts = [agentsMdResolution.block, agentsMdResolution.contractLine].filter(
    (p): p is string => !!p,
  )
  // Exact-file read grant backing an inherited AGENTS.md pointer — see
  // additionalReadPathsForAgentsMd's doc. Threaded to the adapter below
  // (startSession opts + env) so the pointer contract is actually readable
  // through the session's own workspace tools. Skipped for a device spawn
  // (#1637): the resolution was suppressed above, so a grant orbiting a
  // CONTROLLER-side pointer would ask the remote for a path that does not
  // exist on it — the grant references this daemon's filesystem only when
  // this daemon is the one resolving.
  const agentsMdReadPaths = isDeviceSandboxSpawn
    ? undefined
    : additionalReadPathsForAgentsMd(agentsMdResolution, ctx.cwd)
  // Plus the headless browser's install + Chrome bundle, so a
  // `commandSandbox`-confined adapter tree can still launch them.
  const additionalReadPaths = [...(agentsMdReadPaths ?? []), ...browserReadPaths]
  ctx.additionalReadPaths = additionalReadPaths
  // Per-workspace RULES.md injection (WP-R4): resolve the workspace's
  // `RULES.md` (from its state bucket — see `workspace-rules.ts`) and, when
  // present, inline it in full into the composed prompt. Unlike AGENTS.md
  // (repo-scoped, bounded by the spawn cwd's git toplevel), this is
  // WORKSPACE-scoped and rides into EVERY spawn in the workspace — root and
  // nested, no depth gate: this composition array is reached for every
  // spawn, so no depth special-casing is needed. Absent ⇒ nothing extra
  // (a workspace opts in by a human creating the file). Always full inline
  // when present — no pointer mode. RULES.md leads the composition (ahead
  // of the role disposition): it is the standing, workspace-wide discipline
  // that applies to every spawn regardless of role, the most fundamental
  // layer — the role disposition is per-role boilerplate on top of it.
  let workspaceRulesResolution: WorkspaceRulesResolution = {}
  const resolveWorkspaceRulesForSpawn =
    resolveWorkspaceRules ?? realResolveWorkspaceRules
  // Device spawn skip (#1637, same reason as the AGENTS.md suppression
  // above): RULES.md is resolved from THIS daemon's own workspace state
  // bucket and inlined in full — controller-workspace content naming
  // controller-local context a remote device has no way to act on. The
  // target device's own daemon resolves its own workspace's rules if the
  // spawned session lands in one of its workspaces.
  if (!isDeviceSandboxSpawn) {
    try {
      workspaceRulesResolution = await resolveWorkspaceRulesForSpawn(resolvedSlug)
    } catch {
      // RULES.md is advisory: a read failure must never block a spawn a caller
      // asked for. Fall through to "as if absent" — same posture as AGENTS.md's
      // own try/catch fallback above.
      workspaceRulesResolution = {}
    }
  }
  const rulesMdParts = workspaceRulesResolution.block ? [workspaceRulesResolution.block] : []
  // Preamble composition only applies to a plain-string ask — see
  // `SpawnAgentSessionInput.prompt`'s doc. A content-block prompt (an
  // attachment-bearing first message) skips straight past this: it's
  // already sitting in `effectivePrompt` unchanged from the initial
  // assignment above, and is sent to the adapter verbatim.
  if (ctx.input.prompt && typeof ctx.input.prompt === "string") {
    ctx.effectivePrompt = [
      ...rulesMdParts,
      composeRoleContext(
        ctx.role,
        [ctx.input.promptAppend, browserPromptHint].filter((p): p is string => !!p).join("\n\n") ||
          undefined,
        roleRegistry,
        delegationReach,
      ),
      // Skipped for device sandbox spawns (host-side read, same as AGENTS.md /
      // RULES.md) and when `composeRoleContext` fell back to the executor
      // disposition (the role's files belong with its disposition).
      ...(isDeviceSandboxSpawn || isExecutorFallback(ctx.role, delegationReach)
        ? []
        : await composeContextFiles(ctx.role)),
      ...agentsMdParts,
      parentContextLine,
      // No-channel fallback for `appendSystemPrompt` (decision above): the
      // text the harness won't take as a real system prompt lands directly
      // ahead of the caller's own ask, like `prefixPrompt` would compose it.
      ...(appendSystemPromptChannel === undefined && ctx.input.appendSystemPrompt !== undefined
        ? [ctx.input.appendSystemPrompt]
        : []),
      ctx.input.prompt,
    ]
      .filter((p): p is string => !!p)
      .join("\n\n")
  }
  // The session's title must name the CALLER's ask, not whatever text
  // happens to be first in the composed prompt above. `deriveSessionTitle`
  // just takes the first sentence of what it's given — and the composed
  // prompt's first sentence is the role's disposition (e.g. executor's
  // "You are the leaf…"), not `input.prompt`. Derive from `input.prompt`
  // ITSELF, before role/promptAppend composition, so every future prepended
  // block (a skill header, a memory dump, another role field) can't
  // re-introduce this bug by ending up ahead of the caller's actual ask.
  // Precedence for the raw `title` slot at spawn:
  //   1. an explicit `--title` (FIX C) — the caller named it outright.
  //   2. else the spawn `label` — for orchestrator/agent spawns the prompt is
  //      boilerplate ("You are the leaf…", "You are a SUPERVISOR…") that
  //      derives to a useless title, while the `label` carries the real
  //      intent. A label is ALREADY a title, so it's used verbatim — NOT run
  //      through `deriveSessionTitle` (no sentence-splitting/truncation): it's
  //      not prose to summarise. This aligns the stored title with the display
  //      chain (`sessionDisplayName`), which already prefers the label.
  //   3. else the first-sentence derivation from `input.prompt`.
  // A trimmed-empty title/label is treated as "not supplied" so it falls
  // through to the next tier rather than stamping a blank.
  const explicitTitle = ctx.input.title?.trim() ? ctx.input.title.trim() : undefined
  const spawnLabel = ctx.input.label?.trim() ? ctx.input.label.trim() : undefined
  const initialTitle =
    explicitTitle ?? spawnLabel ?? (ctx.input.prompt ? deriveSessionTitle(ctx.input.prompt) : undefined)
  ctx.initialTitle = initialTitle
  ctx.launchConfig = launchConfig
  ctx.agentsMdResolution = agentsMdResolution
  ctx.workspaceRulesResolution = workspaceRulesResolution
}


/**
 * Is the session behind this settled claim still alive? A claim is a
 * validation ("one session for one intent"), not a lease on the session it
 * produced: by the time a retry arrives — up to the whole window later — that
 * session may have been killed, exited or reaped, and handing back its id
 * would send the caller to a corpse (#3648).
 *
 * This is the ONLY await on the claim path, and it runs only while the slot
 * still holds this very claim (see `claimSpawnIdempotency`).
 */
async function claimTargetIsLive(
  claim: SpawnClaim,
  registry: SpawnContext["registry"],
): Promise<boolean> {
  const result = await claim.result
  if (!result.ok) return false
  const status = (await registry.get(result.descriptor.id))?.status
  return status === "running" || status === "starting"
}

/** A claim this caller created: it owns the slot and must settle it. */
interface OwnedClaim {
  claim: SpawnClaim
  settle: (result: SpawnAgentSessionResult) => void
}

/**
 * Read the claim slot and, when it must OWN one, take it with an in-flight
 * placeholder — in ONE synchronous section, with no `await` between the read
 * and the write. That single rule is what collapses concurrent calls onto one
 * session: whoever reaches this function first installs the placeholder
 * before yielding, so the other caller finds it and joins its `result`
 * promise instead of spawning a second session.
 *
 * There is no "absent" outcome to reason about: either the caller owns the
 * slot it just wrote, or it joins the claim it found. `replace` is how a
 * caller that judged a DEAD claim swaps it in place — the dead entry is never
 * deleted into a gap that another caller could read as free.
 */
export function claimSlot(
  claims: Map<string, SpawnClaim>,
  key: string,
  windowMs: number | undefined,
  /** Replace exactly this entry (a dead claim this caller judged), never a
   *  different one a concurrent retry may have installed meanwhile. */
  replace?: SpawnClaim,
): { existing: SpawnClaim } | { owned: OwnedClaim } {
  const existing = claims.get(key)
  if (existing !== undefined && existing !== replace) return { existing }
  let resolve!: (result: SpawnAgentSessionResult) => void
  const claim: SpawnClaim = {
    result: new Promise(done => { resolve = done }),
    ...(windowMs !== undefined ? { windowMs } : {}),
  }
  claims.set(key, claim)
  const settle = (result: SpawnAgentSessionResult): void => {
    // Mutate THIS claim only: reading the key back could land on a successor
    // a later retry installed, stamping `resolvedAt` on the wrong entry.
    if (result.ok) claim.resolvedAt = Date.now()
    else if (claims.get(key) === claim) claims.delete(key)
    resolve(result)
  }
  return { owned: { claim, settle } }
}

/**
 * The slot held a SETTLED claim whose session may have died. Verify it
 * outside the synchronous section, then decide ownership again — still
 * synchronously — because a concurrent retry may have replaced the claim
 * while this check awaited: whoever finds the slot changed simply joins
 * what is there now, and only the caller that removes the dead claim
 * installs its replacement. No `undefined` is ever used to mean two things.
 */
export async function takeoverDeadClaim(
  claims: Map<string, SpawnClaim>,
  key: string,
  dead: SpawnClaim,
  windowMs: number | undefined,
  registry: SpawnContext["registry"],
): Promise<{ existing: SpawnClaim } | { owned: OwnedClaim }> {
  const live = await claimTargetIsLive(dead, registry)
  // From here to the return there is NO await: this is the synchronous
  // section that decides who owns the slot, and it must decide for both
  // concurrent retries at once.
  const current = claims.get(key)
  // A concurrent retry already replaced the dead claim: join theirs.
  if (current !== undefined && current !== dead) return { existing: current }
  if (live) return { existing: dead }
  // Still dead (or gone): swap in a fresh placeholder in ONE step. The dead
  // entry is never deleted into a gap another retry could read as "free", so
  // exactly one caller installs the replacement and the other joins it.
  return claimSlot(claims, key, windowMs, dead)
}

export async function claimSpawnIdempotency(ctx: SpawnContext): Promise<SpawnAgentSessionResult | undefined> {
  const { mintedSessionId, notifySpawnAdmission, registry, resolveSpawnDedupe } = ctx

  // ── retry-safety claim (see SpawnClaim docblock above) ────────────
  // Two independent doors into the SAME claim map. An EXPLICIT
  // `idempotencyKey` is a caller PROMISE ("these are the same logical
  // spawn") and always wins outright when present. A DERIVED implicit key
  // — built by `deriveImplicitIdempotencyKey` from `label` + a hash of
  // `prompt`, see `spawn-dedupe.ts` for the false-dedup analysis — is only
  // a GUESS, and is attempted ONLY when the caller supplied no explicit
  // key, didn't opt out (`dedupe: false`), and the resolved `spawn.dedupe`
  // policy (or a per-call `dedupe: true` override) says to derive one. No
  // `label` ⇒ nothing to derive ⇒ this spawn is untouched either way,
  // identical to pre-dedupe-default behaviour — the fan-out safety net.
  let settleClaim: ((result: SpawnAgentSessionResult) => void) | undefined
  let claimKey = ctx.input.idempotencyKey
  let dedupeSource: "explicit" | "implicit" | undefined = claimKey ? "explicit" : undefined
  if (!claimKey && ctx.input.dedupe !== false) {
    const dedupeMode = resolveSpawnDedupe ? await resolveSpawnDedupe() : await loadSpawnDedupe()
    if (dedupeMode === "always" || ctx.input.dedupe === true) {
      const implicitKey = deriveImplicitIdempotencyKey({ label: ctx.input.label, prompt: ctx.input.prompt })
      if (implicitKey) {
        claimKey = implicitKey
        dedupeSource = "implicit"
      }
    }
  }
  if (claimKey) {
    const claims = claimsFor(registry)
    const key = `${ctx.input.adapter}\x1f${ctx.cwd}\x1f${claimKey}`
    gcSpawnClaims(claims, Date.now())
    const windowMs = dedupeSource === "implicit" ? IMPLICIT_SPAWN_CLAIM_WINDOW_MS : undefined
    const claimSource: "explicit" | "implicit" =
      dedupeSource === "implicit" ? "implicit" : "explicit"
    // ONE synchronous read-then-write decides the slot (see `claimSlot`); the
    // only await on this whole path is the liveness check of a settled claim,
    // which runs while that claim still occupies the slot.
    // A settled claim needs the (async) liveness check. `takeoverDeadClaim`
    // re-reads after that await and always returns a FINAL outcome: it joins
    // whatever claim is there now, keeps a live one, or installs the one
    // placeholder this caller owns. So this runs at most once — never a loop
    // on `resolvedAt`, which a live settled claim keeps forever.
    let slot = claimSlot(claims, key, windowMs)
    if (slot.existing !== undefined && slot.existing.resolvedAt !== undefined) {
      slot = await takeoverDeadClaim(claims, key, slot.existing, windowMs, registry)
    }
    if ("owned" in slot) {
      settleClaim = slot.owned.settle
      const freshClaimCheck: SpawnAdmissionCheck = { stage: "claim", source: claimSource, existing: undefined }
      const freshClaimAdmission = evaluateSpawnAdmission(freshClaimCheck)
      notifySpawnAdmission(freshClaimCheck, freshClaimAdmission)
      if (spawnAdmissionOutcome(freshClaimAdmission) !== "allow") {
        throw new Error("unreachable spawn admission outcome")
      }
    } else {
      const result = await slot.existing.result
      if (result.ok) {
        const claimCheck: SpawnAdmissionCheck = {
          stage: "claim",
          source: claimSource,
          existing: { ok: true, sessionId: result.descriptor.id },
        }
        const claimAdmission = evaluateSpawnAdmission(claimCheck)
        notifySpawnAdmission(claimCheck, claimAdmission)
        if (spawnAdmissionOutcome(claimAdmission) === "reuse") {
          // Observability: a dedupe hit otherwise leaves NO daemon-side trace —
          // the caller gets the cached descriptor and nothing is logged or
          // persisted, which makes "why did my second agent_start return an
          // existing session?" (or its UI residue, e.g. two widget cards for
          // one session) undiagnosable from logs after the fact.
          console.warn(
            `[agent_start] dedupe hit (${claimAdmission.dedupeSource}): returning existing session ` +
              `${result.descriptor.id}${ctx.input.label ? ` (label "${ctx.input.label}")` : ""} ` +
              `for a repeated spawn (adapter ${ctx.input.adapter}, cwd ${ctx.cwd})`,
          )
          return { ...result, deduped: true, dedupeSource: claimAdmission.dedupeSource }
        }
        throw new Error("unreachable spawn admission outcome")
      }
      const failedClaimCheck: SpawnAdmissionCheck = {
        stage: "claim",
        source: claimSource,
        existing: { ok: false, code: result.code, message: result.message },
      }
      const failedClaimAdmission = evaluateSpawnAdmission(failedClaimCheck)
      notifySpawnAdmission(failedClaimCheck, failedClaimAdmission)
      // The spawn this caller waited on failed and dropped its claim, exactly
      // as it would have for a sequential retry (a failed spawn is never
      // cached). Take the slot now instead of replaying the holder's error:
      // the spinning caller must not be left blocked behind a dead attempt.
      settleClaim = claimSlot(claims, key, windowMs).owned?.settle
      if (settleClaim === undefined) return result
    }
  }
  const finish = (result: SpawnAgentSessionResult): SpawnAgentSessionResult => {
    settleClaim?.(result)
    // Any refusal that left no live row also drops the blind-secrets session
    // opened for it (a live row's session ends via `session:exited`).
    if (!result.ok && !registry.get(mintedSessionId)) void releaseSecretSession(mintedSessionId)
    return result
  }
  // Opt-in host capacity gate: after validation and the claim above, so retries and dedupe hits are never deferred.
  const capacity = admitSpawnCapacity(registry)
  if (!capacity.ok) return finish(capacity.result)
  ctx.finish = result => {
    if (!result.ok) capacity.release()
    return finish(result)
  }
  // A sandbox spawn registers a `starting` row BEFORE booting the box, so a
  // slow (or wedged) boot is visible in `session_list` instead of looking
  // like the spawn never arrived. Cleared once `registry.spawnAgent` adopts
  // the placeholder, and cleaned up on any earlier failure.
  
  const preparationLink = createPreparationLink(registry)
  ctx.preparationLink = preparationLink
  // Clears the context a local spawn stages for the gateway while its
  // driver starts; a no-op for the other placements.
  ctx.unstageSpawningCaller = (): void => {}
}

/** Resolve the effective `notifyParent` event set.
 *
 *  Precedence: an explicit `notifyParent` wins; a non-empty list always
 *  implies `exited` ("crash stays implied"), while `[]` turns notifications
 *  off. Otherwise the legacy `notifyParentOnCrash` boolean decides, and when
 *  it is absent an executor with a parent defaults to crash-only. */
export function resolveNotifyParent(input: {
  explicit?: import("../../sessions/notify-parent.js").NotifyParentEvent[] | undefined
  onCrash?: boolean | undefined
  hasParent: boolean
  defaultOn: boolean
}): import("../../sessions/notify-parent.js").NotifyParentEvent[] {
  if (input.explicit !== undefined) {
    if (input.explicit.length === 0) return []
    return [...new Set([...input.explicit, "exited" as const])]
  }
  if (input.onCrash !== undefined) return input.onCrash ? ["exited"] : []
  return input.hasParent && input.defaultOn ? ["exited"] : []
}
