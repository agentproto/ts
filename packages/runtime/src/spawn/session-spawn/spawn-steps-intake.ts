/** Ordered steps of `spawnAgentSessionOnce`; each runs once, in the order the caller invokes them. */
import { spawnGateCallerId } from "../../permissions/proof-gate.js"
import { currentRunLaunchers } from "../../orchestration/run-launchers-context.js"
import { inheritedCopyOf, mergeDenyGrants, ownDenyGrants } from "../../sessions/launcher-grants.js"
import { inheritedAtSpawn } from "../../sessions/inherited-refusals.js"
import { APP_HARNESS_UNSUPPORTED, appHarnessMessage } from "../../harness-slug-hint.js"
import { removedHarnessRefusal, slotRefusalOf } from "../session-spawn/profile-auth.js"
import { CloudSpawnError, resolveCloudSpawn, type ResolvedCloudSpawn } from "@agentproto/cloud-agent"
import { validateTurnRetryRotate } from "../../lifecycle/turn-retry-policy.js"
import { loadWorkspacesConfig, findWorkspace, findWorkspaceByPath, getActiveWorkspace, type WorkspaceRemote } from "../../config/workspaces-config.js"
import { isCompleteExplicitCredential, resolveSpawnAuthIntent } from "../../accounts/spawn-auth-intent.js"
import { resolveWorktreeIdentity } from "../../git/identity.js"
import { isPrimaryCheckout, isSharedDirtyCwd } from "../../git/checkout-signals.js"
import { type DefaultsAdapterAuthConfig } from "../../config/spawn-defaults.js"
import { reconcileModelRoute } from "../../catalog-models.js"
import { SANDBOX_BRANCH_PREFIX } from "../../sandbox/workspace-remote.js"
import { resolveResumeSource } from "../../lifecycle/checkpoint-resume.js"
import { resolveSandboxWorkspaceSource } from "../../sandbox/workspace-derive-remote.js"
import { getAuthProfile } from "@agentproto/auth"
import { legacyModePosture } from "../../config/session-config.js"
import { touchUserPreset } from "../../user-presets.js"
import { defaultPresetFor, resolveSessionConfig, SessionPresetResolutionError, type HarnessPresetOverlay, type SessionConfigAxes } from "../../sessions/preset-resolver.js"
import { getDefaultHarnessPreset } from "../../harness-preset-store.js"
import { AccountSlotError, accessNamesSlot, isSlotRef, resolveAccessSlots, resolveProfileRef } from "../../accounts/slots.js"
import { mergeRoleRegistry } from "../../orchestration/role.js"
import { type ManifestDelegates } from "../../permissions/delegation-gate.js"
import { loadDefaultRoleRegistry } from "../../orchestration/role-registry.js"
import { attestedOperatorOf, namedOperatorOf } from "../../sessions/attested-identity.js"
import { currentCallerProof } from "../../operator-proof/context.js"
import { resolveOperatorBinding } from "../../sessions/operator.js"
import { join } from "node:path"
import { startedPostureRefusal } from "../../apps/session-refusals/refusal.js"
import { APP_HOST_TOO_OLD } from "../../apps/session-refusals/host-release.js"
import { appSessionOf, hostProblemOfApp, inheritedBoundary } from "../../apps/session-refusals/lookup.js"
import { FsZoneError, boundaryFromMeta, resolveBoundaryPath, type AppBoundary } from "../../apps/boundary.js"
import { syncPiModels } from "@agentproto/inference-endpoint"
import { fitCheckForTarget, projectInferenceBinding, resolveInferenceTarget } from "../../inference-binding.js"
import { sandboxSecretsGate } from "../../secrets/sandbox-relay/session.js"
import { isDeviceSandboxTarget } from "../../sandbox/providers/device.js"
import { decideWorktreeIsolation, loadSharedCheckoutPolicy, loadWorktreeIsolation, normalizeWorktreeField, type WorktreeRequest } from "../../git/isolation.js"
import { decideSpawnAttach, isUnknownParentSessionHint, loadSpawnAttach } from "../attach.js"
import { evaluateSpawnAdmission, type SpawnAdmission, type SpawnAdmissionCheck } from "../../action-hooks/spawn-admission.js"
import { recordSpawnAdmission } from "../../action-hooks/spawn-admission-counters.js"
import { reactionSpawnStamp } from "../../action-hooks/reaction-context.js"
import { prefixPrompt } from "../../agent-projection.js"
import { stripOwner } from "@agentproto/app"
import { loadAgentManifestDefaults, resolveAgentManifestPath } from "../agent-manifest.js"
import { agentManifestCandidates, resolveAgentRef } from "../../agent-ref.js"
import { parseAgentClerkHook } from "@agentproto/clerk"
import { fingerprintAgentRole } from "../../orchestration/agent-role-refresh.js"
import { currentSecretSessionProvider } from "../../secret-session.js"
import { defaultSpacesFromConfig, resolveSecretSpaces } from "../../secrets/agent-lane.js"
import { EnvTemplateError, parseEnvTemplate } from "../../secrets/env-template.js"
import { loadConfig } from "../../config/config.js"
import type { Grant } from "@agentproto/policy"
import { type AgentMemoryBinding } from "../../memory/stores.js"
import { spawnAdmissionOutcome } from "./spawn-helpers.js"
import { commandSandboxWritesProblem } from "./sandbox.js"
import { resumedSessionCwd } from "./resume-cwd.js"
import type { SpawnAgentSessionInput, SpawnAgentSessionResult } from "../session-spawn.js"
import type { SpawnContext } from "./spawn-context.js"
import { launchIdentityOf } from "../../approvals/native-lines/launch-identity.js"

export function resolveSpawnIntake(ctx: SpawnContext): SpawnAgentSessionResult | undefined {
  const { deps } = ctx

  const writesProblem = commandSandboxWritesProblem(ctx.input)
  if (writesProblem) return { ok: false, code: "invalid_command_sandbox", message: writesProblem }

  const reactionStamp = reactionSpawnStamp(ctx.input.origin)
  ctx.reactionStamp = reactionStamp
  // Fold `auth.profile` / `auth.profileRef` (the deprecated spellings callers
  // guessed) into `access.profileRef` BEFORE any preset resolution reads it,
  // so an intended billing profile can never be silently replaced by the
  // harness default while a stray `auth` key rides along ignored. A request
  // naming two different profiles is refused rather than guessed.
  const authIntent = resolveSpawnAuthIntent(ctx.input.auth, ctx.input.access)
  ctx.authIntent = authIntent
  if (authIntent.error) {
    return {
      ok: false,
      code: "access_profile_conflict",
      message: `agent_start: ${authIntent.error}`,
    }
  }
  if (authIntent.auth !== undefined || authIntent.access !== undefined) {
    ctx.input = {
      ...ctx.input,
      ...(authIntent.auth !== undefined
        ? { auth: authIntent.auth as unknown as DefaultsAdapterAuthConfig }
        : {}),
      ...(authIntent.access !== undefined ? { access: authIntent.access } : {}),
    }
  }
  // The auth profiles the REQUEST names, captured before preset expansion
  // replaces `input.access` with a layered value (harness preset, session
  // preset, AGENT.md manifest, config). The profile gate evaluates only what
  // the caller asked for, never operator or author configuration.
  ctx.requestedAccess = ctx.input.access
  ctx.requestedAuth = ctx.input.auth
  const slotDeps = {
    ...(deps.loadAccountSlots ? { loadAccountSlots: deps.loadAccountSlots } : {}),
    ...(deps.accountHealth ? { accountHealth: deps.accountHealth } : {}),
  }
  ctx.slotDeps = slotDeps
  // The MCP servers the REQUEST names, captured before any later layer
  // (preset, manifest, bundle, checkpoint resume) can merge or replace
  // `input.mcpServers` and before the daemon injects its own mounts. The
  // stdio mount gate evaluates only what the caller asked for.
  const requestedMcpServers = ctx.input.mcpServers
  ctx.requestedMcpServers = requestedMcpServers
  // AIP-46 operator binding, validated before any side effect.
  const operatorBinding = resolveOperatorBinding({
    ...(ctx.input.operator !== undefined ? { operator: ctx.input.operator } : {}),
    ...(ctx.input.operatorDigest !== undefined ? { operatorDigest: ctx.input.operatorDigest } : {}),
    ...(ctx.input.callerSessionId !== undefined ? { callerSessionId: ctx.input.callerSessionId } : {}),
    // The name a session was launched with decides what it may name; the proof decides what the name is worth.
    operatorOf: id => namedOperatorOf(id, deps.registry.get(id)),
    // Read from the request the daemon is serving, never from a field of it. Only the operator proof counts: a paired channel or a claim never does.
    operatorProof: currentCallerProof()?.kind === "operator",
    // A session the daemon verified (a scope or a session credential): an id the request only declared proves nothing.
    callerVerified: ctx.input.callerSessionId !== undefined && (deps.callerScope?.ownerSessionId ?? deps.callerCredentialSessionId) === ctx.input.callerSessionId,
    proved: id => attestedOperatorOf(id, deps.registry.get(id)) !== undefined,
  })
  if (!operatorBinding.ok) {
    return {
      ok: false,
      code: operatorBinding.code,
      message: operatorBinding.message,
      details: operatorBinding.details,
    }
  }
  const recordedOperator = operatorBinding.operator
  ctx.recordedOperator = recordedOperator
  ctx.recordedOperatorProved = recordedOperator === undefined ? undefined : operatorBinding.operatorProved === true
  // Never a refusal: the session starts. The answer says what it lacks, so a caller that can sign knows to.
  if (recordedOperator !== undefined && !ctx.recordedOperatorProved) {
    ctx.input = { ...ctx.input, harnessWarnings: [...(ctx.input.harnessWarnings ?? []), `agent_start: operator "${recordedOperator}" was named without proof: the session starts, but the rules written for it never let it through (\`allow\`) and it answers as nobody's delegate. Launch it with the operator credential to prove it.`] }
  }
  const recordedOperatorDigest = operatorBinding.operatorDigest
  ctx.recordedOperatorDigest = recordedOperatorDigest
  // CONTROLLER marker (issue #1647) — read ONCE here, then stripped from
  // the rest of the spawn. Nothing downstream (descriptor, registry rows,
  // adapter options) ever sees it: a `spawnAgentSession` input field is not
  // a spawn default, and a `POST /sessions/agent` body field would
  // otherwise STAMP the tunnel-arrival flag onto descriptors meant for a
  // local workflow. The check below against `input.deviceBridge` uses this
  // captured value; after stripping, only the boolean stays in scope.
  const deviceBridgeArrival = ctx.input.deviceBridge === true
  ctx.deviceBridgeArrival = deviceBridgeArrival
  if (ctx.input.deviceBridge !== undefined) delete ctx.input.deviceBridge
  const notifySpawnAdmission = (
    check: SpawnAdmissionCheck,
    admission: SpawnAdmission,
  ): void => {
    try {
      recordSpawnAdmission({
        stage: check.stage,
        decision: admission.decision,
        ...(admission.dedupeSource ? { dedupeSource: admission.dedupeSource } : {}),
      })
    } catch {
      // Telemetry must never change a spawn.
    }
    try {
      deps.onSpawnAdmission?.({
        stage: check.stage,
        decision: admission.decision,
        ...(admission.dedupeSource ? { dedupeSource: admission.dedupeSource } : {}),
        ...(ctx.input.label ? { label: ctx.input.label } : {}),
      })
    } catch {
      // Telemetry must never change a spawn.
    }
  }
  ctx.notifySpawnAdmission = notifySpawnAdmission
  // CRASH RESUME - a relaunch linked to a DEAD session resumes THAT
  // session's work: its last checkpoint is restored onto the new checkout
  // (`git restore --source=<ref>`) and its work branch is reused, so the
  // pushed commits come back as commits. Resolved BEFORE the workspace and
  // cwd resolution so the resumed session's own workspace and branch are
  // the ones the new spawn uses. A live session is never resumed (its work
  // is still in its box).
  const checkpointResumeSource = ctx.input.resumeFrom
    ? resolveResumeSource({
        sessions: deps.registry.list(),
        ...(ctx.input.resumeFrom.sessionId ? { sessionId: ctx.input.resumeFrom.sessionId } : {}),
        ...(ctx.input.resumeFrom.label ? { label: ctx.input.resumeFrom.label } : {}),
        ...(ctx.input.resumeFrom.taskId ? { taskId: ctx.input.resumeFrom.taskId } : {}),
      })
    : undefined
  const resumeCheckpoint = checkpointResumeSource?.checkpoint
  ctx.resumeCheckpoint = resumeCheckpoint
  // Only a `wt/<slug>` branch can be reused as a work tree: any other branch
  // (e.g. `main`) would slice to a bogus slug, so it falls back to a fresh
  // branch instead (same guard as `session-restart-core.ts`).
  const resumeSourceBranch = checkpointResumeSource?.session.sandboxDeliveryTarget?.branch
  const resumeBranch = resumeSourceBranch?.startsWith(SANDBOX_BRANCH_PREFIX) ? resumeSourceBranch : undefined
  ctx.resumeBranch = resumeBranch
  // The correlation keys are INHERITED from the resolved source, so a second
  // crash of the resumed session is still found by the same task id / label
  // (and not shadowed by the older session's checkpoint).
  const resumeTaskId = ctx.input.resumeFrom?.taskId ?? checkpointResumeSource?.session.taskId
  ctx.resumeTaskId = resumeTaskId
  const resumeLabel = ctx.input.label ?? checkpointResumeSource?.session.label
  ctx.resumeLabel = resumeLabel
  const resumeWorkspaceSlug = checkpointResumeSource?.session.workspaceSlug
  if (resumeWorkspaceSlug && ctx.input.workspaceSlug === undefined) {
    ctx.input = { ...ctx.input, workspaceSlug: resumeWorkspaceSlug }
  }
}


export async function resolveSpawnCloudAndPresets(ctx: SpawnContext): Promise<SpawnAgentSessionResult | undefined> {
  const { deps, slotDeps } = ctx

  // AIP-66 managed cloud (see cloud-vendors.ts): `cloud: "<vendor>"` resolves
  // FIRST — before inference, presets, worktree, sandbox, auth, and profile
  // resolution — so a refused field can never half-spawn and the vendor's
  // adapter/harness pin replaces the caller's for the rest of this spawn. A
  // refusal is typed (`cloud_spawn_refused`, field-named) and never falls
  // back to a default vendor.
  let cloudResolved: ResolvedCloudSpawn | undefined
  if (ctx.input.cloud !== undefined) {
    try {
      cloudResolved = resolveCloudSpawn({ ...ctx.input, cloud: ctx.input.cloud })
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
    const { cloud: _cloud, ...withoutCloud } = ctx.input
    ctx.input = {
      ...withoutCloud,
      adapter: cloudResolved.adapter,
      harness: cloudResolved.harness,
    }
  }
  // Both keys: `adapter` is the one spawned, `harness` the one callers name.
  const removedHarness = removedHarnessRefusal(ctx.input.adapter) ?? removedHarnessRefusal(ctx.input.harness ?? "")
  if (removedHarness) return removedHarness
  // `inference` (SESSION-INFERENCE-BINDING): resolved FIRST, before presets
  // or the model/route reconciliation below, into ordinary `model`/`route`/
  // `access`/`auth`/`deferredTools` values — everything downstream of this
  // block sees a normal, fully-specified spawn request and needs no
  // awareness of `inference` at all. Each of the three spawn surfaces
  // (agent-tools.ts's `agent_start`, http-server.ts's `POST /sessions/agent`,
  // the CLI's `sessions start`) is responsible for defaulting `adapter` to
  // `"pi"` itself (plan item 3) BEFORE calling in here — `input.adapter` is
  // required by this function's own type and is trusted as already-resolved.
  if (ctx.input.inference) {
    if (ctx.input.model || ctx.input.route || ctx.input.access) {
      return {
        ok: false,
        code: "inference_endpoint_unresolved",
        message:
          "agent_start: `inference` is mutually exclusive with `model`/`route`/`access` — bind the " +
          "endpoint via `inference`, or pin those fields directly, never both in the same spawn.",
      }
    }
    const harness = ctx.input.harness ?? ctx.input.adapter
    const resolved = await resolveInferenceTarget(ctx.input.inference, {
      ...(deps.probeDeviceInference ? { probeDevice: deps.probeDeviceInference } : {}),
    })
    if (!resolved.ok) {
      return { ok: false, code: "inference_endpoint_unresolved", message: `agent_start: ${resolved.message}` }
    }
    const fit = fitCheckForTarget(harness, resolved.target, resolved.label, {
      ...(ctx.input.inference.headroomPct !== undefined ? { headroomRatio: ctx.input.inference.headroomPct / 100 } : {}),
    })
    if (fit.verdict === "no-fit" && !ctx.input.inference.force) {
      return {
        ok: false,
        code: "inference_fit_check_failed",
        message: `agent_start: ${fit.message ?? "harness fit check failed."} Pass \`inference.force: true\` to override.`,
      }
    }
    const projected = projectInferenceBinding(harness, resolved)
    if (!projected.ok) {
      return { ok: false, code: "inference_endpoint_unresolved", message: `agent_start: ${projected.message}` }
    }
    if (projected.projection.needsPiModelsSync) {
      // Best-effort — a sync failure (e.g. no write access to ~/.pi) must not
      // sink the spawn; pi's own request against an unsynced model id fails
      // with its own clear error, same as today's fully-manual flow.
      await syncPiModels().catch(() => {})
    }
    const { inference: _inference, ...withoutInference } = ctx.input
    ctx.input = {
      ...withoutInference,
      model: projected.projection.model,
      ...(projected.projection.route ? { route: projected.projection.route } : {}),
      ...(projected.projection.auth ? { auth: projected.projection.auth } : {}),
      ...(projected.projection.deferredTools !== undefined
        ? { deferredTools: ctx.input.deferredTools ?? projected.projection.deferredTools }
        : {}),
    }
  }

  // A legacy permission id passed as `mode` (`bypass-permissions`, or the
  // harness spelling `bypassPermissions`) is a posture request: lift it onto
  // the posture axis so it is honoured, since the harness no longer declares
  // it as a mode and drops it. An explicit `posture` wins; `mode` itself is
  // left in place for adapters that still declare that id as a real mode.
  if (ctx.input.posture === undefined && typeof ctx.input.mode === "string") {
    const posture = legacyModePosture(ctx.input.mode)
    if (posture !== undefined) ctx.input = { ...ctx.input, posture }
  }

  // Session config resolution (AIP-46): manifest -> host -> definition ->
  // harness preset -> preset (the harness's `defaultFor` preset, then the
  // named preset after its `extends` chain) -> request. One pure resolver
  // does the merge so HTTP, MCP and future clients cannot drift.
  //
  // The harness default preset (`harness-presets.json`) ranks BELOW a
  // `defaultFor` session preset. It is loaded first and handed to the
  // resolver as its own layer, preserving the existing rule that an explicit
  // access pin skips it and that a cloud spawn never resolves host billing.
  const namedPreset = ctx.input.preset
  const sessionPresets = ctx.input.sessionPresets ?? (namedPreset ? [namedPreset] : [])
  const resolveWith = (harnessPreset?: HarnessPresetOverlay) =>
    resolveSessionConfig({
      request: ctx.input as SessionConfigAxes,
      presets: sessionPresets,
      harness: ctx.input.harness ?? ctx.input.adapter,
      ...(namedPreset ? { presetId: namedPreset.id } : {}),
      ...(harnessPreset ? { harnessPreset } : {}),
    })
  // The harness default is a billing fallback: when the request or a session
  // preset (named, its extends chain, or the defaultFor preset) already pins a
  // profile, it is not loaded at all, so neither its profile gate nor its
  // default model can leak next to another profile.
  // A preset whose extends chain is broken (missing target, cycle) refuses
  // the spawn with a typed error instead of throwing out of agent_start.
  const presetRefusal = (err: unknown) =>
    err instanceof SessionPresetResolutionError
      ? {
          ok: false as const,
          code: "session_preset_invalid" as const,
          message: `agent_start: ${err.message}`,
          details: { presetCode: err.code },
        }
      : undefined
  let pinnedProfile = false
  // A complete explicit credential in the request outranks a DEFAULT preset's
  // profile (of either store), as an explicit profile does. A profile the
  // caller named, in `access` or through a named preset, stays: the launch
  // step refuses that contradiction.
  const explicitCredential = isCompleteExplicitCredential(ctx.requestedAuth)
  let dropDefaultAccess = false
  /** Set when the harness default preset supplies the billing account: the
   *  spawn applies it silently by design, so this notice makes the origin
   *  explicit in the caller-visible warnings. */
  let harnessDefaultPresetNotice: string | undefined
  try {
    const { config, layers } = resolveWith()
    const access: { profileRef?: string; profileRefs?: string[] } | undefined = config.access
    pinnedProfile = Boolean(access?.profileRef) || (access?.profileRefs?.length ?? 0) > 0
    dropDefaultAccess = explicitCredential && layers.access?.startsWith("preset-default:") === true
  } catch (err) {
    const refusal = presetRefusal(err)
    if (refusal) return refusal
    throw err
  }
  let harnessPreset: HarnessPresetOverlay | undefined
  if (!cloudResolved && !pinnedProfile && !explicitCredential) {
    const preset = await getDefaultHarnessPreset(ctx.input.harness ?? ctx.input.adapter)
    if (preset) {
      // A default preset that bills through a since-disabled (or deleted)
      // auth profile must fail HERE, with a message that names the preset
      // and the profile — letting the spawn proceed would fail later anyway,
      // deep inside credential resolution, with an opaque eligibility error
      // that never mentions the preset that silently applied.
      // A preset may name an account slot (`slot:claude-primary`): the slot is
      // resolved now, against the current `accountSlots`, and an unknown slot
      // fails the spawn with the same preset-naming message.
      let presetProfileRef = preset.profileRef
      if (presetProfileRef !== undefined && isSlotRef(presetProfileRef)) {
        try {
          presetProfileRef = (await resolveProfileRef(presetProfileRef, slotDeps)).profileRef
        } catch (err) {
          if (!(err instanceof AccountSlotError)) throw err
          return {
            ok: false,
            code: "harness_preset_profile_unavailable",
            message:
              `harness preset "${preset.id}" (default for ${preset.harnessSlug}) bills through ` +
              `"${preset.profileRef}": ${err.message}`,
            details: { slotCode: err.code, slot: err.slot },
          }
        }
      }
      // No profileRef: the harness bills on its own login; skip the profile gate.
      const presetProfile = presetProfileRef !== undefined ? await getAuthProfile(presetProfileRef) : undefined
      if (presetProfileRef !== undefined && (!presetProfile || presetProfile.disabled)) {
        return {
          ok: false,
          code: "harness_preset_profile_unavailable",
          message:
            `harness preset "${preset.id}" (default for ${preset.harnessSlug}) bills through auth ` +
            `profile "${presetProfileRef}" which is ${!presetProfile ? "missing" : "disabled"} — ` +
            "re-enable it, or point the harness default elsewhere with harness_preset_create / " +
            "harness_preset_set_default.",
        }
      }
      harnessPreset = {
        id: preset.id,
        ...(preset.profileRef !== undefined ? { access: { profileRef: preset.profileRef } } : {}),
        ...(preset.defaultModel !== undefined ? { model: preset.defaultModel } : {}),
        turnRetry: preset.turnRetry,
      }
      if (presetProfileRef !== undefined) {
        harnessDefaultPresetNotice =
          `agent_start: no \`access.profileRef\` was supplied — billing through the harness ` +
          `default preset "${preset.id}" → profile "${presetProfileRef}". Pass ` +
          "`access.profileRef` to choose the account explicitly."
      }
    }
  }

  let sessionConfig: SessionConfigAxes
  try {
    sessionConfig = resolveWith(harnessPreset).config
    if (dropDefaultAccess) delete sessionConfig.access
  } catch (err) {
    const refusal = presetRefusal(err)
    if (refusal) return refusal
    throw err
  }
  ctx.input = {
    ...ctx.input,
    ...(sessionConfig.model !== undefined ? { model: sessionConfig.model } : {}),
    ...(sessionConfig.route !== undefined ? { route: sessionConfig.route } : {}),
    ...(sessionConfig.access !== undefined ? { access: sessionConfig.access } : {}),
    ...(sessionConfig.posture !== undefined ? { posture: sessionConfig.posture } : {}),
    ...(sessionConfig.effort !== undefined ? { effort: sessionConfig.effort } : {}),
    ...(sessionConfig.contextProfile !== undefined
      ? { contextProfile: sessionConfig.contextProfile }
      : {}),
    // A preset `cwd` pins the favorite to a fixed repo; it feeds the same
    // slot an explicit request would, so the cwd ladder below treats it as
    // caller-named (and the worktree guard sees a real repo, not a fallback).
    ...(sessionConfig.cwd !== undefined ? { cwd: sessionConfig.cwd } : {}),
    ...(sessionConfig.skills !== undefined ? { skills: sessionConfig.skills } : {}),
    ...(sessionConfig.bundles !== undefined ? { bundles: sessionConfig.bundles } : {}),
    // `turnRetry: null` is an explicit opt-out, not an omission: an explicit
    // value (null included) wins over a preset turnRetry.
    ...(sessionConfig.turnRetry !== undefined ? { turnRetry: sessionConfig.turnRetry } : {}),
    ...(sessionConfig.modelPolicy !== undefined ? { modelPolicy: sessionConfig.modelPolicy } : {}),
    ...(sessionConfig.options !== undefined
      ? { options: sessionConfig.options as SpawnAgentSessionInput["options"] }
      : {}),
  }
  // ACCOUNT SLOTS (AIP-46 access axis): every `slot:<name>` ref in the merged
  // access (request, preset, harness preset, manifest) becomes the real
  // profile id HERE, before anything reads it: the profile gate, host auth
  // resolution for a box (`resolveHostAuth` below, which must hand the box an
  // already-resolved credential: a box has neither the slot map nor the
  // keychain) and the credential-relay allowlist. An unknown slot, or one
  // pointing at a missing or disabled profile, refuses the spawn.
  const slotRefusal = (err: unknown) =>
    err instanceof AccountSlotError ? slotRefusalOf(err, "agent_start: ") : undefined
  let accessSlotByProfile: Map<string, string> | undefined
  if (accessNamesSlot(ctx.input.access)) {
    try {
      const resolvedAccess = await resolveAccessSlots(ctx.input.access!, {
        ...slotDeps,
        ...(ctx.input.model !== undefined ? { model: ctx.input.model } : {}),
      })
      ctx.input = { ...ctx.input, access: resolvedAccess.access }
      accessSlotByProfile = resolvedAccess.slotByProfile
    } catch (err) {
      const refusal = slotRefusal(err)
      if (refusal) return refusal
      throw err
    }
  }
  if (accessNamesSlot(ctx.requestedAccess)) {
    try {
      ctx.requestedAccess = (
        await resolveAccessSlots(ctx.requestedAccess!, {
          ...slotDeps,
          ...(ctx.input.model !== undefined ? { model: ctx.input.model } : {}),
        })
      ).access
    } catch (err) {
      const refusal = slotRefusal(err)
      if (refusal) return refusal
      throw err
    }
  }
  // A preset `browser` sits BELOW the role default (see `resolveBrowserMode`),
  // so it is kept aside instead of folded into input.
  const presetBrowser = sessionConfig.browser
  ctx.presetBrowser = presetBrowser
  const usedPresetId =
    namedPreset?.id ??
    defaultPresetFor(ctx.input.harness ?? ctx.input.adapter, sessionPresets)?.id
  if (usedPresetId) {
    // Best-effort recency stamp: a favorite just got resolved and used for
    // this spawn. Never let the write (or its absence, for a since-deleted
    // preset) affect the spawn itself.
    await touchUserPreset(usedPresetId).catch(() => {})
  }

  // Reconcile `model` and `route` so callers cannot describe two different
  // billing endpoints (e.g. `@openrouter` model + `requesty` route). A model
  // with an explicit `@route` wins; a model-only override synthesizes the
  // route field; contradicting overrides throw before any side effects.
  const reconciled = reconcileModelRoute({
    model: ctx.input.model,
    route: ctx.input.route,
  })
  ctx.input = {
    ...ctx.input,
    ...(reconciled.model !== undefined ? { model: reconciled.model } : {}),
    ...(reconciled.route !== undefined ? { route: reconciled.route } : {}),
  }
  // A `turnRetry.rotate` list must stay inside the session's model policy.
  // Checked here against the targets we know; the controller re-applies the
  // same check at rotation time.
  const rotateError = validateTurnRetryRotate(ctx.input.turnRetry?.rotate, ctx.input.modelPolicy)
  if (rotateError) return { ok: false, code: "turn_retry_rotate_invalid", message: `agent_start: ${rotateError}` }
  const {
    registry,
    resolveAgentAdapter,
    listAgentAdapters,
    buildOrchestratorMcp,
    daemonMcpUrl,
    callerScope,
    callerCredentialSessionId,
    webhookNotifier,
    loadDefaultsConfig,
    resolveSandboxProvider,
    provisionWorktree,
    resolveWorktreeIsolation,
    resolveSharedCheckoutPolicy,
    resolveSpawnAttach,
    resolveSpawnDedupe,
    resolveProvenanceWrapGh,
    resolveFooterSkipRepos,
    resolveFooterOwnerOrgs,
    resolveAgentsMd,
    resolveWorkspaceRules,
    listCatalogModels,
  } = deps
  ctx.registry = registry
  ctx.resolveAgentAdapter = resolveAgentAdapter
  ctx.listAgentAdapters = listAgentAdapters
  ctx.buildOrchestratorMcp = buildOrchestratorMcp
  ctx.daemonMcpUrl = daemonMcpUrl
  ctx.callerScope = callerScope
  ctx.callerCredentialSessionId = callerCredentialSessionId
  ctx.webhookNotifier = webhookNotifier
  ctx.loadDefaultsConfig = loadDefaultsConfig
  ctx.resolveSandboxProvider = resolveSandboxProvider
  ctx.provisionWorktree = provisionWorktree
  ctx.resolveWorktreeIsolation = resolveWorktreeIsolation
  ctx.resolveSharedCheckoutPolicy = resolveSharedCheckoutPolicy
  ctx.resolveSpawnAttach = resolveSpawnAttach
  ctx.resolveSpawnDedupe = resolveSpawnDedupe
  // `SpawnContext` is built with `as`, so a field the caller sets on the input
  // and nobody copies here is silently `undefined` at every read site.
  ctx.exclusiveLabelOwner = ctx.input.exclusiveLabelOwner === true
  ctx.resolveProvenanceWrapGh = resolveProvenanceWrapGh
  ctx.resolveFooterSkipRepos = resolveFooterSkipRepos
  ctx.resolveFooterOwnerOrgs = resolveFooterOwnerOrgs
  ctx.resolveAgentsMd = resolveAgentsMd
  ctx.resolveWorkspaceRules = resolveWorkspaceRules
  ctx.listCatalogModels = listCatalogModels
  ctx.cloudResolved = cloudResolved
  ctx.harnessDefaultPresetNotice = harnessDefaultPresetNotice
  ctx.accessSlotByProfile = accessSlotByProfile
}


export async function resolveSpawnCwd(ctx: SpawnContext): Promise<SpawnAgentSessionResult | undefined> {
  const { deps, callerScope, cloudResolved, deviceBridgeArrival, registry, resolveSpawnAttach } = ctx

  // cwd resolution: explicit cwd wins, then the folder of the session being
  // resumed (`resumeSessionId`), then workspaceSlug lookup, then —
  // for a SCOPED spawn (callerScope set) — the spawning session's own cwd,
  // OR — for a ROOT spawn (no callerScope) — the daemon's global active
  // workspace, then a hard error (the operator probably forgot a step). A
  // scoped spawn never falls back to the global active workspace; see the
  // `callerScope` branch below.
  //
  // Captured BEFORE the active-workspace fallback below can fill `cwd`/
  // `resolvedSlug` in — the worktree guard downstream (see
  // `worktree_requires_explicit_repo`) needs to know whether the caller
  // actually named a repo, or whether resolution only succeeded because
  // it fell through to "whatever the daemon's active workspace happens to
  // be right now". A plain (non-worktree) spawn is unaffected: the active-
  // workspace fallback still resolves `cwd` for it exactly as before.
  const explicitCwd = ctx.input.cwd !== undefined
  ctx.explicitCwd = explicitCwd
  const explicitWorkspaceSlug = ctx.input.workspaceSlug !== undefined
  ctx.explicitWorkspaceSlug = explicitWorkspaceSlug
  // P8 hoist (issue #1647) — the device-target classification computed ONCE
  // here, before cwd resolution: the device guard below must be able to ask
  // "did the caller name a repo WITHOUT the fallback having filled `cwd` in
  // first", and every later device branch (AGENTS.md/RULES.md suppression,
  // the bridge's workspaceSlug/deviceBridge forwarding in the sandbox boot)
  // consults the same flag instead of re-computing it.
  const isDeviceSpawn = isDeviceSandboxTarget(ctx.input.sandbox)
  ctx.isDeviceSpawn = isDeviceSpawn
  // Hoisted above the cwd-resolution fallback (its usual home is right
  // before the depth/quota gates below) — the explicit-repo guard right
  // after this needs to know the spawn's depth BEFORE resolving `cwd`,
  // since a nested spawn (depth > 0) never provisions a worktree of its
  // own regardless of what `worktree` says (see `decideWorktreeIsolation`)
  // and must NOT be rejected here for lacking an explicit repo — it
  // inherits the parent's ground either way.
  const childDepth = callerScope ? callerScope.depth + 1 : 0
  ctx.childDepth = childDepth
  // Explicit-repo guard, part 1 (the field-driven half — see part 2 inside
  // the worktree decision block below for the policy-driven `always` half).
  // A root spawn that explicitly asked for `worktree` isolation but named
  // NEITHER `cwd` NOR `workspaceSlug` has no caller-declared repo to cut
  // from; letting cwd resolution silently fall through to the active
  // workspace is exactly the incident this guard exists to prevent (a
  // worktree + branch cut on an unrelated repo because it happened to be
  // active at spawn time). Checked before cwd resolution even runs so it
  // fires regardless of whether the fallback would have found A path —
  // the point is the caller didn't say which one.
  if (
    childDepth === 0 &&
    !explicitCwd &&
    !explicitWorkspaceSlug &&
    normalizeWorktreeField(ctx.input.worktree) !== undefined
  ) {
    return {
      ok: false,
      code: "worktree_requires_explicit_repo",
      message:
        "agent_start: `worktree` isolation was requested but neither `cwd` nor " +
        "`workspaceSlug` was passed — refusing to guess the base repo from the " +
        "daemon's active workspace. Pass `cwd` (an explicit path inside the repo " +
        "to worktree from) or `workspaceSlug` (a slug from `agentproto workspace " +
        "list`) to `agent_start`.",
    }
  }
  // Device explicit-repo guard (issue #1647) — the device-sandbox analog of
  // the worktree guard above, placed in the same early clause so it
  // fires before cwd resolution can fill `cwd`/`resolvedSlug` from the
  // target daemon's ACTIVE workspace. An `agent_start({ sandbox:
  // "device:<fp>" })` that names NEITHER `cwd` NOR `workspaceSlug` has no
  // caller-declared landing spot on the target machine at all — the
  // inner (host-side) resolve would silently fall through to whatever
  // workspace the TARGET daemon has active right now (field-verified in
  // #1647: a WIN11 host landed `C:\Users\me` instead of the daemon's
  // configured `daemon.workspace` dir or the intended project — wrong
  // files, wrong AGENTS.md context, wrong git repo, no error). Unlike the
  // worktree guard this one is NOT depth-gated: a nested device spawn with
  // neither field is no better off — the parent cwd it would inherit lives
  // on the CONTROLLER's filesystem and could never be a valid target path,
  // and the omit-cwd dance would leave the target's active workspace as the
  // only thing standing to resolve.
  if (
    isDeviceSpawn &&
    !explicitCwd &&
    !explicitWorkspaceSlug
  ) {
    return {
      ok: false,
      code: "device_spawn_requires_repo_identity",
      message:
        "agent_start: a `device:<fp>` spawn must name where to land on the target " +
        "machine — pass `cwd` (an absolute path on the target) or `workspaceSlug` " +
        "(a workspace slug registered on the target daemon). Refusing to guess " +
        "from the target's active workspace. See " +
        "https://github.com/agentproto/ts/issues/1647.",
    }
  }
  // App boundary: a child of an already-boundaried session inherits the
  // parent's boundary (an explicit `input.appBoundary` can never widen it).
  // Every identity signal is consulted — inheriting is only ever restrictive.
  // The app recorded for a start with no caller (a cron job of an app's session) comes first: such a start may name any parent.
  const ignoredUnknownParentSessionId =
    !callerScope && ctx.input.autoParentSessionId && ctx.input.parentSessionId && isUnknownParentSessionHint(ctx.input.parentSessionId, registry)
      ? ctx.input.parentSessionId
      : undefined
  let appBoundary: AppBoundary | undefined = inheritedBoundary()
  for (const candidate of appBoundary ? [] : [callerScope?.ownerSessionId, ctx.input.autoParentSessionId, ignoredUnknownParentSessionId ? undefined : ctx.input.parentSessionId]) {
    if (!candidate) continue
    // A caller that is itself still starting has no row yet.
    const inherited = boundaryFromMeta(registry.get(candidate)?.meta) ?? appSessionOf(candidate)?.boundary
    if (inherited) {
      appBoundary = inherited
      break
    }
  }
  // The posture is resolved by now (fields, presets). A continuation keeps the one its session had, which the user chose.
  const postureWhy = appBoundary && ctx.input.replaces === undefined ? startedPostureRefusal(appBoundary, ctx.input) : undefined
  if (postureWhy !== undefined) return { ok: false, code: "app_session_posture", message: postureWhy }
  appBoundary = appBoundary ?? ctx.input.appBoundary
  // Before the worktree, the box, the session dir and any billing side effect.
  // Both keys, like the removed-harness check above.
  const ofApp = appBoundary !== undefined || ctx.input.appId !== undefined
  const appHarness = ofApp ? (appHarnessMessage(ctx.input.adapter) ?? appHarnessMessage(ctx.input.harness ?? "")) : undefined
  if (appHarness) return { ok: false, code: APP_HARNESS_UNSUPPORTED, message: `agent_start: ${appHarness}` }
  const tooOld = hostProblemOfApp(registry, appBoundary?.appId) ?? hostProblemOfApp(registry, ctx.input.appId)
  if (tooOld) return { ok: false, code: APP_HOST_TOO_OLD, message: `agent_start: ${tooOld}` }
  if (appBoundary && ctx.input.worktree !== undefined && ctx.input.worktree !== false) {
    return {
      ok: false,
      code: "app_boundary_worktree",
      message:
        `agent_start: \`worktree\` isolation is not available inside app '${appBoundary.appId}' — ` +
        "the worktree would sit outside the app's filesystem zones.",
    }
  }
  if (appBoundary && ctx.input.sandbox !== undefined) {
    return {
      ok: false,
      code: "app_boundary_sandbox",
      message:
        `agent_start: \`sandbox\` spawns are not available inside app '${appBoundary.appId}' — a ` +
        "same-machine sandbox provider would run outside the app's filesystem zones.",
    }
  }
  // A resume keeps the folder of the session it resumes. Not for a sandbox or
  // device target (that host path means nothing there), nor for a cloud spawn
  // that names a workspace (the slug selects the remote the relay clones).
  const resumed =
    ctx.input.resumeSessionId !== undefined &&
    !explicitCwd &&
    ctx.input.sandbox === undefined &&
    !(cloudResolved && explicitWorkspaceSlug)
      ? resumedSessionCwd(registry, ctx.input.resumeSessionId, ctx.input.adapter)
      : undefined
  if (resumed?.missing) {
    return {
      ok: false,
      code: "resume_cwd_missing",
      message:
        `agent_start: session ${resumed.sessionId} worked in ${resumed.cwd}, which no longer exists or cannot be read. ` +
        "Restore that folder, or pass `cwd` to resume the conversation somewhere else.",
      details: { sessionId: resumed.sessionId, cwd: resumed.cwd },
    }
  }
  const requestedCwd = ctx.input.cwd ?? resumed?.cwd
  const secretSessionProvider = ctx.input.secrets ? (deps.openSecretSession ?? currentSecretSessionProvider()) : undefined
  ctx.secretSessionProvider = secretSessionProvider
  if (ctx.input.secrets?.envTemplate !== undefined && (ctx.input.sandbox !== undefined || ctx.input.cloud !== undefined || ctx.input.remoteParent !== undefined)) {
    // The sandbox relay hands a box only its own blind block; template variables never cross it.
    return {
      ok: false,
      code: "secrets_env_template_unsupported",
      message: "agent_start: `secrets.envTemplate` is only supported for local spawns (not `sandbox`, `cloud` or a device).",
    }
  }
  if (ctx.input.secrets) {
    // Fakes and the proxy address are local to this host: a vendor cloud or a device cannot reach them. A
    // sandbox box can, only through the host relay (both flags on); otherwise the old refusal stands.
    const boxViaRelay =
      ctx.input.sandbox !== undefined &&
      ctx.input.cloud === undefined &&
      ctx.input.remoteParent === undefined &&
      !isDeviceSandboxTarget(ctx.input.sandbox) &&
      sandboxSecretsGate().ok
    if (!boxViaRelay && (ctx.input.sandbox !== undefined || ctx.input.cloud !== undefined || ctx.input.remoteParent !== undefined)) {
      const gate = sandboxSecretsGate()
      return {
        ok: false,
        code: "secrets_unsupported_target",
        message: gate.ok
          ? "agent_start: `secrets` is only supported for local spawns (not `cloud` or a device)."
          : gate.message,
      }
    }
    if (!secretSessionProvider) {
      return {
        ok: false,
        code: "secrets_not_enabled",
        message:
          "agent_start: `secrets` needs a secrets broker, and none is configured on this daemon " +
          "(set AGENTPROTO_SECRETS_BROKER_DIR to the broker's state directory).",
      }
    }
    if (ctx.input.secrets.envTemplate !== undefined) {
      if (!secretSessionProvider.supportsEnvTemplate) {
        return {
          ok: false,
          code: "secrets_env_template_unsupported",
          message:
            "agent_start: `secrets.envTemplate` needs the broker's agent lane (set AGENTPROTO_SECRETS_AGENT_LANE=1 on the daemon).",
        }
      }
    }
    const resolved = await resolveSecretSpaces(ctx.input.secrets.spaces, secretSessionProvider, async () => {
      const wsConfig = await loadWorkspacesConfig()
      // Same order as the workspace resolution below for a root spawn: named slug, workspace of `cwd`, else (no cwd) the active one.
      const slug =
        ctx.input.workspaceSlug ??
        (requestedCwd ? findWorkspaceByPath(wsConfig, requestedCwd)?.slug : getActiveWorkspace(wsConfig)?.slug)
      return defaultSpacesFromConfig(await loadConfig(), slug)
    })
    if (!resolved.ok) return { ok: false, code: resolved.code, message: resolved.message }
    ctx.secretSpaces = resolved.spaces
    if (ctx.input.secrets.envTemplate !== undefined) {
      try {
        ctx.secretEnvTemplate = parseEnvTemplate(ctx.input.secrets.envTemplate)
      } catch (err) {
        // The message names a line and a variable only: never the template text.
        return {
          ok: false,
          code: "secrets_env_template_invalid",
          message: `agent_start: ${err instanceof EnvTemplateError ? err.message : "envTemplate is invalid"}`,
        }
      }
    }
  }
  ctx.cwd = (requestedCwd ?? (appBoundary && !ctx.input.workspaceSlug ? appBoundary.root : undefined)) as string
  let resolvedSlug = ctx.input.workspaceSlug
  // Sandbox spawn that names a workspace AND a `cwd`: the `cwd` is a path
  // INSIDE the box (relative to the checkout, or absolute under the box home),
  // never a host path, so it must not short-circuit the workspace resolution
  // below — that resolution is what yields the clone, git token and delivery
  // target. Held aside here, applied by `bootSandboxAgentSession` once the
  // checkout dir is known. A device target is excluded: its `cwd` is a path on
  // the other machine and keeps its own meaning.
  let boxCwdRequest: string | undefined
  if (ctx.cwd !== undefined && ctx.input.sandbox !== undefined && !isDeviceSpawn && ctx.input.workspaceSlug !== undefined) {
    boxCwdRequest = ctx.cwd
    ctx.cwd = undefined as never
  }
  // The workspace's off-machine clone source, captured only for a sandbox
  // spawn that named the workspace itself (no explicit `cwd`, not a device):
  // that is the one shape where the host path is meaningless in the box and
  // the box should hold a fresh checkout of the repo instead.
  let sandboxWorkspace: { slug: string; remote: WorkspaceRemote } | undefined
  // No configured/derivable remote: the box works in a tar-checkpointed dir.
  let sandboxTarWorkspace: { slug: string } | undefined
  // Why a remote was derived or skipped — written to the session's transcript.
  ctx.sandboxSourceNotices = []
  // AIP-66 cloud spawn that named a workspace with a declared `remote`: the
  // relay clones it itself (cloudRepoSpawnEnv), so no local clone is needed.
  let cloudWorkspaceRemote: WorkspaceRemote | undefined
  if (!ctx.cwd || !resolvedSlug) {
    try {
      const config = await loadWorkspacesConfig()
      if (!ctx.cwd) {
        if (ctx.input.workspaceSlug) {
          const ws = findWorkspace(config, ctx.input.workspaceSlug)
          if (ws) {
            ctx.cwd = ws.path
            resolvedSlug = ws.slug
            if (cloudResolved && ws.remote) cloudWorkspaceRemote = ws.remote
            if (ctx.input.sandbox !== undefined && !isDeviceSpawn) {
              const source = await resolveSandboxWorkspaceSource(ws)
              ctx.sandboxSourceNotices = source.notices
              if (source.kind === "remote") sandboxWorkspace = { slug: ws.slug, remote: source.remote }
              else sandboxTarWorkspace = { slug: ws.slug }
            }
          } else if (deviceBridgeArrival) {
            // DEVICE-BRIDGE ONLY (issue #1647): a spawn that crossed the
            // /device-spawn bridge carrying an explicit `workspaceSlug` that
            // THIS (target) daemon's registry can't resolve must fail loudly
            // — never fall through to the active workspace, never to
            // "default". This is the shim the guard on the CONTROLLER side
            // can't reach: the controller validated nothing about the
            // TARGET's registry (it can't see it cheaply), so the unknown
            // slug is discovered HERE and must be reported with every detail
            // a caller needs to fix it: the slug, the device it was destined
            // for, and the slugs this daemon does know. Registry listing is
            // cheap (one config read already paid for above).
            return {
              ok: false,
              code: "device_bridge_workspace_unknown",
              message:
                `agent_start: device-bridge spawn named workspaceSlug ` +
                `"${ctx.input.workspaceSlug}", which is not registered on this ` +
                `daemon (known: ${
                  config.workspaces.map(w => w.slug).join(", ") || "(none)"
                }). ` +
                "Pass one of these, or an explicit target-local `cwd`. " +
                "Refusing to fall back to the active workspace.",
              ...(config.workspaces.length >= 0
                ? {
                    details: {
                      workspaceSlug: ctx.input.workspaceSlug,
                      knownWorkspaceSlugs: config.workspaces.map(w => w.slug),
                    },
                  }
                : {}),
            }
          }
        } else if (callerScope) {
          // Scoped (nested) spawn with neither `cwd` nor `workspaceSlug`:
          // default to the SPAWNING session's own cwd rather than the
          // daemon's global active workspace, which has no relationship to
          // the parent's repo (see AUDIT.md, agentproto-workspace-cwd-audit).
          // `ownerSessionId` is bound synchronously right after the owning
          // orchestrator session is registered (`bindOrchestratorLifecycle`
          // below, called immediately after `registry.spawnAgent`) — strictly
          // before that session can be reached to make this nested call, so
          // it is always populated here. A scoped spawn that still can't
          // resolve a cwd (a parent with no recorded cwd) falls through to
          // the `no_cwd` error below instead of guessing `active` — `active`
          // is reserved for root spawns only.
          const parentCwd = callerScope.ownerSessionId
            ? registry.get(callerScope.ownerSessionId)?.cwd
            : undefined
          if (parentCwd) {
            ctx.cwd = parentCwd
            const ws = findWorkspaceByPath(config, parentCwd)
            if (ws) {
              resolvedSlug = ws.slug
            }
          }
        } else {
          const ws = getActiveWorkspace(config)
          if (ws) {
            ctx.cwd = ws.path
            resolvedSlug = ws.slug
          }
        }
      } else if (!resolvedSlug) {
        // cwd provided but no explicit workspaceSlug — try to match
        // cwd against a registered workspace so the session lands in
        // the right workspace instead of the global default.
        const ws = findWorkspaceByPath(config, ctx.cwd)
        if (ws) {
          resolvedSlug = ws.slug
        } else {
          // cwd matched no workspace directly — if it's a linked git worktree,
          // fall back to the workspace of the repo it was cut from, so worktree
          // sessions group under their base repo instead of the "default" bucket.
          const identity = resolveWorktreeIdentity(ctx.cwd)
          if (identity?.mainRepoPath) {
            const baseWs = findWorkspaceByPath(config, identity.mainRepoPath)
            if (baseWs) resolvedSlug = baseWs.slug
          }
        }
      }
    } catch {
      // fall through to error below
    }
  }
  if (!ctx.cwd && boxCwdRequest !== undefined) {
    // The slug did not resolve (unknown workspace / config unreadable): there
    // is no checkout to be relative to, so the cwd keeps its old meaning.
    ctx.cwd = boxCwdRequest
    boxCwdRequest = undefined
  }
  resolvedSlug = resolvedSlug ?? "default"
  if (!ctx.cwd && !isDeviceSpawn) {
    // (With the device explicit-repo guard above, `isDeviceSpawn && !cwd`
    // can only be a slug-only spawn — cwd resolution is reserved for the
    // TARGET's own agent_start, so the controller never 404s on it.)
    return {
      ok: false,
      code: "no_cwd",
      message:
        "agent_start: no cwd resolvable. Pass `cwd` explicitly, " +
        "or pass `workspaceSlug` matching `agentproto workspace list`, " +
        "or set an active workspace via `agentproto workspace use <slug>`.",
    }
  }
  // P8 device slop-gap: the only device spawn still carrying no cwd at this
  // point is the slug-only one — the target's `agent_start` resolves its own
  // cwd, and `bootSandboxAgentSession` stamps the REMOTE cwd back into
  // `cwd`/the descriptor once the remote answers. Neutralize to "" here so
  // the downstream string consumers type-check (`worktreeFields(cwd)` and
  // friends take a plain string; the device branch keeps them suppressed or
  // remote-fed in practice), and so a registry row never records `undefined`.
  ctx.cwd = ctx.cwd ?? ""
  if (appBoundary) {
    try {
      resolveBoundaryPath(appBoundary, ctx.cwd, "read")
    } catch (err) {
      if (!(err instanceof FsZoneError)) throw err
      return {
        ok: false,
        code: "app_boundary_cwd_outside",
        message: `agent_start: cwd is outside the app boundary of '${appBoundary.appId}': ${err.message}`,
      }
    }
  }
  // WP3 — `appServe` only makes sense against a box: reject a non-sandbox
  // spawn that carries it instead of silently ignoring the request.
  if (ctx.input.appServe !== undefined && ctx.input.sandbox === undefined) {
    return {
      ok: false,
      code: "sandbox_app_serve_failed",
      message:
        "agent_start: `appServe` requires `sandbox` — the app dir is installed and served " +
        "INSIDE the box, so there is nothing to serve on a local spawn. Pass `sandbox` " +
        "(a provider slug or inline spec) together with `appServe`.",
    }
  }
  // A sandboxed spawn runs `adapter` on the BOX's own `agent_start` — the
  // host's local adapter registry has no bearing on it (the box resolves
  // `adapter` itself), so the local resolution + not-found gate are
  // skipped entirely for `input.sandbox`. See the sandbox branch below,
  // which short-circuits BEFORE `resolved.startSession(...)` is ever
  // reached.
  // ── Recursion guardrails (WP4) ──────────────────────────────
  // When this call arrives through the scoped sub-gateway,
  // `callerScope` is the spawning orchestrator's identity. Enforce
  // the depth cap and per-parent child quota BEFORE spawning, and
  // compute the new session's parent attribution. A direct `/mcp`
  // spawn (no callerScope) is subject to NO caps — but it can still be
  // ATTRIBUTED to a logical parent via the trusted `parentSessionId` hint
  // below (WP-R1), which only records lineage and never enters these caps.
  // (`childDepth`, the cap/gate depth, is computed earlier, above the
  // cwd-resolution block — see the explicit-repo guard's comment there.)
  // Parent attribution. The scoped orchestrator gateway's token is the
  // unspoofable source: when `callerScope` is present, parent is derived from
  // it and every non-scope signal (the caller's `parentSessionId` hint, the
  // daemon-derived `autoParentSessionId`, and the `attach` field) is IGNORED —
  // the scope always wins. Only on the anonymous root path — no `callerScope`,
  // hence no scope to attribute from — does `decideSpawnAttach` resolve the
  // parent from the attach policy × the explicit hint × the trusted auto-
  // parent (`?callerSessionId=`), filling the gap that otherwise leaves an
  // agent-to-agent spawn a depth-0 orphan. `attach: false` forces a root here.
  //
  // An attested caller (trusted autoParentSessionId) outranks a model-supplied
  // parentSessionId hint that names no session in the registry (e.g. a
  // harness-internal `ses_...` id): ignore the unknown hint and keep the
  // attested caller. A known session or a `cc:` reference keeps today's rules.
  // Without an attested caller, keep today's behaviour. Same rule for an
  // explicit `attach.parent` pin.
  const autoParent = ctx.input.autoParentSessionId
  let hint = ctx.input.parentSessionId
  if (ignoredUnknownParentSessionId) {
    hint = autoParent
  }
  let attachField = ctx.input.attach
  let ignoredUnknownAttachParent: string | undefined
  if (!callerScope && autoParent && attachField && typeof attachField === "object" && "parent" in attachField) {
    const pinned = (attachField as { parent?: unknown }).parent
    if (typeof pinned === "string" && isUnknownParentSessionHint(pinned, registry)) {
      ignoredUnknownAttachParent = pinned
      // Drop the unknown pin; keep the rest of the attach request (opt-in)
      // so the attested caller still attaches.
      attachField = true
    }
  }
  const attachDecision = callerScope
    ? { parent: undefined as string | undefined, detached: false }
    : decideSpawnAttach({
        mode: resolveSpawnAttach ? await resolveSpawnAttach() : await loadSpawnAttach(),
        field: attachField,
        ...(autoParent ? { autoParent } : {}),
        ...(hint ? { hint } : {}),
      })
  ctx.attachDecision = attachDecision
  const parentHint = attachDecision.parent
  const parentSessionId = callerScope?.ownerSessionId ?? parentHint
  ctx.parentSessionId = parentSessionId
  ;(ctx as any).ignoredUnknownParentSessionId = ignoredUnknownParentSessionId
  ;(ctx as any).ignoredUnknownAttachParent = ignoredUnknownAttachParent
  ctx.launchedBySessionId = spawnGateCallerId(callerScope, ctx.input)
  ctx.launchIdentity = launchIdentityOf({ operator: ctx.recordedOperator, operatorProved: ctx.recordedOperatorProved, parentSessionId, launchedBySessionId: ctx.launchedBySessionId })
  // Recorded lineage depth. For a scope-attributed spawn this is the gating
  // depth (`callerScope.depth + 1`, computed above). For a hint-attributed
  // root spawn — which carries no scope and therefore no gating depth — derive
  // it from the resolved parent descriptor's own depth (+1), defaulting to 1
  // when the parent isn't in the registry (e.g. a not-yet-self-registered
  // synthetic root). A parentless root stays depth 0. Descriptor-only on
  // purpose: the hint never moves `childDepth`, so it can't relax the
  // depth-gated worktree/role guards above — an agent declaring a logical
  // parent is not a nested (scoped) spawn.
  const recordedDepth = callerScope
    ? childDepth
    : parentHint
      ? (registry.get(parentHint)?.depth ?? 0) + 1
      : 0
  ctx.recordedDepth = recordedDepth
  if (callerScope) {
    if (childDepth > callerScope.maxDepth) {
      return {
        ok: false,
        code: "orchestrator_max_depth_exceeded",
        message:
          `Spawn rejected: this orchestrator is at depth ${callerScope.depth}; ` +
          `a child would be depth ${childDepth}, exceeding the max depth ` +
          `${callerScope.maxDepth}. No session was created.`,
        details: {
          depth: callerScope.depth,
          childDepth,
          maxDepth: callerScope.maxDepth,
        },
      }
    }
    // Count this orchestrator's currently-alive children. Killed/
    // exited children free a slot (the cap bounds concurrent load,
    // not lifetime spawns).
    const aliveChildren = parentSessionId
      ? registry.list().filter(
          s =>
            s.parentSessionId === parentSessionId &&
            (s.status === "running" || s.status === "starting"),
        ).length
      : 0
    if (aliveChildren >= callerScope.maxChildren) {
      return {
        ok: false,
        code: "orchestrator_child_quota_exceeded",
        message:
          `Spawn rejected: this orchestrator already has ${aliveChildren} ` +
          `alive children, at the max of ${callerScope.maxChildren}. ` +
          `Kill one before spawning another. No session was created.`,
        details: {
          aliveChildren,
          maxChildren: callerScope.maxChildren,
        },
      }
    }
  }
  ctx.appBoundary = appBoundary
  ctx.cloudWorkspaceRemote = cloudWorkspaceRemote
  ctx.resolvedSlug = resolvedSlug
  ctx.boxCwdRequest = boxCwdRequest
  ctx.sandboxTarWorkspace = sandboxTarWorkspace
  ctx.sandboxWorkspace = sandboxWorkspace
}


export async function resolveSpawnWorktreeAndAgent(ctx: SpawnContext): Promise<SpawnAgentSessionResult | undefined> {
  const { deps, appBoundary, authIntent, childDepth, explicitCwd, explicitWorkspaceSlug, harnessDefaultPresetNotice, notifySpawnAdmission, provisionWorktree, resolveAgentAdapter, resolveSharedCheckoutPolicy, resolveWorktreeIsolation } = ctx

  // ── Worktree isolation decision (policy-driven) ─────────────────
  // Resolve the daemon's `worktrees.isolation` policy and decide WHETHER to
  // isolate this spawn into its own git worktree — a pure decision here; the
  // actual `git worktree add` runs later, inside the fork's try block, so a
  // deduped idempotency retry never provisions a second tree. Skipped for a
  // sandbox spawn: a remote box already isolates, and a local worktree there
  // would be meaningless. Validation-class rejects (`never` + explicit
  // request, or a provision with no provisioner wired) fail LOUD here, before
  // any side effect — mirroring the role/depth gates above.
  let worktreeRequest: WorktreeRequest | undefined
  // `true` only when the worktree about to be provisioned is
  // `decision.implicit` — the caller made no explicit `worktree` request and
  // the `"always"` policy provisioned one anyway. Threaded onto the spawned
  // session's descriptor (`worktreeAutoProvisioned`) so exit-time auto-
  // reclaim (`sessions.ts`'s `emitExited`) only ever touches a worktree the
  // daemon minted on its own — never one a caller explicitly asked to keep.
  let worktreeAutoProvisioned = false
  // Non-fatal spawn-time notices, surfaced on the success result (`warnings`)
  // AND logged. Populated by the worktree decision below (shared-dirty-cwd).
  const spawnWarnings: string[] = [...(ctx.input.harnessWarnings ?? [])]
  ctx.spawnWarnings = spawnWarnings
  // Auth-intent notices (deprecated alias, dropped unknown `auth` keys) and
  // the harness default preset's account, so the caller can see where billing
  // landed instead of discovering it from the descriptor only.
  for (const warning of authIntent.warnings) spawnWarnings.push(`agent_start: ${warning}`)
  if (harnessDefaultPresetNotice) spawnWarnings.push(harnessDefaultPresetNotice)
  const ignoredUnknownParentSessionId = (ctx as any).ignoredUnknownParentSessionId as string | undefined
  if (ignoredUnknownParentSessionId) {
    const used = ctx.parentSessionId === ctx.input.autoParentSessionId
      ? "used the attested caller as parent"
      : ctx.parentSessionId
        ? `used "${ctx.parentSessionId}" as parent`
        : "no parent was attached"
    spawnWarnings.push(
      `ignored unknown parentSessionId "${ignoredUnknownParentSessionId}" (not a known session); ${used}`,
    )
  }
  const ignoredUnknownAttachParent = (ctx as any).ignoredUnknownAttachParent as string | undefined
  if (ignoredUnknownAttachParent) {
    const used = ctx.parentSessionId === ctx.input.autoParentSessionId
      ? "used the attested caller as parent"
      : ctx.parentSessionId
        ? `used "${ctx.parentSessionId}" as parent`
        : "no parent was attached"
    spawnWarnings.push(
      `ignored unknown attach.parent "${ignoredUnknownAttachParent}" (not a known session); ${used}`,
    )
  }
  // The caller's OWN AIP-42 manifest identity, captured when the spawn names
  // one (`agentId`/`agentPath`). Recorded on the descriptor `meta` below so
  // the gateway can bind a per-caller grant check (`create_tool`/`delete_tool`)
  // to this session instead of trusting a caller-supplied tool argument —
  // the reviewer's spoofable-grant finding (PR #2003).
  let callerAgentId: string | undefined
  let callerAgentManifestPath: string | undefined
  // The role/tools fingerprint this spawn rendered — recorded onto the
  // descriptor `meta` below (`agentRoleHash`/`agentToolsHash`) so a later
  // `session_role_refresh` call has a baseline to diff a re-render against
  // (AIP-42 hot role refresh, agent-role-refresh.ts). Undefined for any
  // spawn that didn't go through the agentId/agentPath branch.
  let callerAgentRoleHash: string | undefined
  let callerAgentToolsHash: string | undefined
  let callerToolDenyGrants: Grant[] | undefined
  let callerExposedToolOptIn: string[] | undefined
  // The manifest's `delegates_to`, resolved ONCE here and frozen on the
  // session (`meta.agentDelegatesTo`). The delegation gate reads the recorded
  // list, never the file, so a session that rewrote its own AGENT.md cannot
  // widen its own grant (AIP-46 rule 3).
  let callerAgentDelegates: ManifestDelegates | undefined
  // The manifest's AIP-72 binding (`memory.enabled`/`store`/`anchors`), read
  // by the spawn digest below once the adapter is resolved.
  let callerAgentMemory: AgentMemoryBinding | undefined
  // The store root the session's memory tools and digest use, recorded on
  // the descriptor `meta` (`memoryStoreRoot`) when the agent binds memory.
  
  // Role REGISTRY (spawn-role-profiles extensibility): custom
  // (pack-carried) roles merged with the two built-ins at every
  // resolution below; see `role.ts`'s `mergeRoleRegistry`. Loaded once
  // per spawn so the child-role resolution and the parent-role gate
  // check (right below) agree on the exact same set.
  const roleRegistry = deps.loadRoleRegistry
    ? await deps.loadRoleRegistry()
    : await loadDefaultRoleRegistry()
  ctx.roleRegistry = roleRegistry
  // ONE `agent` reference (an AGENT.md path, an agent id or a role name)
  // resolved into the three legacy spellings below. The resolution must run
  // before the manifest block (it may set `agentId`/`agentPath`) and before
  // `resolveRole(input.role, ...)`. A bare id is searched in the spawn cwd
  // first (a legitimate repo-local agent), then in the daemon workspace
  // catalog — registered workspaces, active first, both the `.agents/<id>` and
  // `.agentproto/agents/<id>` layouts — so the caller's cwd cannot hide a
  // catalog agent or a built-in role.
  const requestedAgent = ctx.input.agent
  const roleNames = Object.keys(mergeRoleRegistry(roleRegistry))
  let catalogRoots: readonly string[] = []
  if (requestedAgent !== undefined) {
    try {
      const wsConfig = await loadWorkspacesConfig()
      const active = getActiveWorkspace(wsConfig)
      catalogRoots = [
        ...new Set([
          ...(active ? [active.path] : []),
          ...wsConfig.workspaces.map(w => w.path),
        ]),
      ]
    } catch {
      // Unreadable workspaces config: cwd-local resolution + roles still work.
    }
  }
  const agentRef = resolveAgentRef(ctx.input, {
    cwd: ctx.cwd,
    roleNames,
    catalogRoots,
  })
  if (!agentRef.ok) {
    return { ok: false, code: agentRef.code, message: agentRef.message }
  }
  delete ctx.input.agent
  if (agentRef.agentId !== undefined) ctx.input.agentId = agentRef.agentId
  if (agentRef.agentPath !== undefined) ctx.input.agentPath = agentRef.agentPath
  if (agentRef.role !== undefined) ctx.input.role = agentRef.role
  // AIP-42 manifest defaults (agentId / agentPath): load the AGENT.md and fold
  // its model/instructions/skills/tools into the spawn, WITHOUT overriding
  // anything the caller pinned. Resolved here — after `cwd` is final (agentId
  // is rooted at it), before the model/auth/prompt consumers below. For a bare
  // `agent` id, a broken/legacy repo-local manifest is retried against the
  // next catalog candidate and then the role of the same name; an explicit
  // agentId/agentPath still fails loudly on an unreadable manifest.
  if (ctx.input.agentId !== undefined || ctx.input.agentPath !== undefined) {
    const resolvedPath = resolveAgentManifestPath(
      {
        ...(ctx.input.agentId !== undefined ? { agentId: ctx.input.agentId } : {}),
        ...(ctx.input.agentPath !== undefined ? { agentPath: ctx.input.agentPath } : {}),
      },
      ctx.cwd,
    )
    if (!resolvedPath.ok) {
      return { ok: false, code: resolvedPath.code, message: resolvedPath.message }
    }
    const explicitManifest = requestedAgent === undefined
    const candidatePaths = explicitManifest
      ? [resolvedPath.path]
      : [
          resolvedPath.path,
          ...agentManifestCandidates(requestedAgent, { cwd: ctx.cwd, catalogRoots }).filter(
            path => path !== resolvedPath.path,
          ),
        ]
    let manifest: Extract<
      Awaited<ReturnType<typeof loadAgentManifestDefaults>>,
      { ok: true }
    > | undefined
    let firstFailure: Extract<
      Awaited<ReturnType<typeof loadAgentManifestDefaults>>,
      { ok: false }
    > | undefined
    for (const [index, candidatePath] of candidatePaths.entries()) {
      const attempt = await loadAgentManifestDefaults(candidatePath, {
        adapter: ctx.input.harness ?? ctx.input.adapter,
        resolveAgentAdapter,
        ...(ctx.input.model !== undefined ? { modelOverride: ctx.input.model } : {}),
      })
      if (attempt.ok) {
        manifest = attempt
        break
      }
      // Never another agent, or a bare role, in place of a card that restricts this one.
      if (attempt.code === "agent_native_tools_invalid") return { ok: false, code: attempt.code, message: attempt.message }
      firstFailure ??= attempt
      if (index + 1 < candidatePaths.length) {
        spawnWarnings.push(
          `agent_start: could not load AGENT.md "${candidatePath}"; trying the next catalog candidate.`,
        )
      }
    }
    if (manifest === undefined) {
      // A bare `agent` naming a known role must not be bricked by a broken
      // repo-local manifest shadowing that role: fall back to the role when no
      // readable manifest won. Explicit agentId/agentPath still fails loudly.
      const roleFallback =
        !explicitManifest &&
        requestedAgent !== undefined &&
        roleNames.includes(requestedAgent) &&
        (ctx.input.role === undefined || ctx.input.role === requestedAgent)
          ? requestedAgent
          : undefined
      if (roleFallback === undefined) {
        return { ok: false, code: firstFailure!.code, message: firstFailure!.message }
      }
      delete ctx.input.agentId
      delete ctx.input.agentPath
      ctx.input.role = roleFallback
      spawnWarnings.push(
        `agent_start: could not load AGENT.md "${resolvedPath.path}"; falling back to role "${roleFallback}".`,
      )
    } else {
      const d = manifest.defaults
      callerAgentManifestPath = d.path
      callerAgentId = stripOwner(d.id)
      const roleFingerprint = fingerprintAgentRole(d)
      callerAgentRoleHash = roleFingerprint.roleHash
      callerAgentToolsHash = roleFingerprint.toolsHash
      callerToolDenyGrants = d.toolDenyGrants
      callerExposedToolOptIn = d.exposedToolOptIn
      callerAgentDelegates = d.delegatesTo
      callerAgentMemory = d.memory
      const callerPrompt = typeof ctx.input.prompt === "string" ? ctx.input.prompt : undefined
      const manifestPrompt =
        d.instructions !== undefined ? prefixPrompt(d.instructions, callerPrompt) : callerPrompt
      const mergedSystemPrompt =
        ctx.input.appendSystemPrompt !== undefined && d.systemPrompt !== undefined
          ? `${ctx.input.appendSystemPrompt}\n\n${d.systemPrompt}`
          : (ctx.input.appendSystemPrompt ?? d.systemPrompt)
      ctx.input = {
        ...ctx.input,
        ...(d.model !== undefined ? { model: d.model } : {}),
        // A block/array prompt (an attachment turn) is never string-prefixed;
        // leave it untouched, exactly as the daemon's own preamble does.
        ...(typeof ctx.input.prompt === "string" && manifestPrompt !== undefined
          ? { prompt: manifestPrompt }
          : {}),
        ...(mergedSystemPrompt !== undefined ? { appendSystemPrompt: mergedSystemPrompt } : {}),
        // Manifest-native adapters (caps.agentManifestOption) project an
        // `options` map pointing the adapter at the AGENT.md path instead of
        // instructions — forwarded exactly as `app_run` does.
        ...(ctx.input.options === undefined && d.options !== undefined ? { options: d.options } : {}),
        ...(ctx.input.skills === undefined && d.skills !== undefined ? { skills: d.skills } : {}),
        ...(ctx.input.allowTools === undefined && d.tools !== undefined ? { allowTools: d.tools } : {}),
        ...(d.nativeTools !== undefined ? { nativeTools: d.nativeTools } : {}),
        ...(ctx.input.importToolFilters === undefined && d.importToolFilters !== undefined
          ? { importToolFilters: d.importToolFilters }
          : {}),
        // The manifest's AGENT-level clerk hook (`metadata.hooks.clerk`),
        // unless the caller stated one explicitly - the explicit
        // `agent_start.hooks.clerk` option wins.
        ...(ctx.input.hooks === undefined && d.hooks !== undefined ? { hooks: d.hooks } : {}),
      }
      if (d.warnings.length > 0) spawnWarnings.push(...d.warnings)
      if (callerAgentDelegates?.kind === "unresolved") {
        spawnWarnings.push(
          `agent_start: manifest delegates_to entry ${callerAgentDelegates.entry} cannot be resolved to an agent identity yet (only agent ids and role names are); the delegation gate treats this agent as declaring no delegatesTo.`,
        )
      }
    }
  } else if (ctx.input.exposedToolOptIn !== undefined) {
    // A caller that already projected the AGENT.md itself (`app_run`'s
    // `spawnOn`, which cannot also pass `agentPath` without projecting twice)
    // states the opt-in directly, exactly as it states `allowTools`. Same
    // field, same effect as the manifest branch above: only the app's
    // `write`/`approve` exposed tools listed here become visible.
    callerExposedToolOptIn = [...ctx.input.exposedToolOptIn]
  } else if (ctx.input.carriedAgentIdentity) {
    // The identity a prior session's spawn froze, NOT a re-read of its
    // AGENT.md (AIP-46 "No self-widening"). Recorded and staged exactly like
    // a resolved manifest so the gateway sees it while the driver starts.
    const carried = ctx.input.carriedAgentIdentity
    callerAgentId = carried.meta.agentId
    callerAgentManifestPath = carried.meta.agentManifestPath
    callerAgentRoleHash = carried.meta.agentRoleHash
    callerAgentToolsHash = carried.meta.agentToolsHash
    if (carried.exposedToolOptIn) callerExposedToolOptIn = [...carried.exposedToolOptIn]
    if (carried.toolDenyGrants) callerToolDenyGrants = [...carried.toolDenyGrants]
  }
  // The AGENT level of the clerk hook, resolved once and recorded on the
  // descriptor (`clerkHook`) - the daemon's clerk-turn-end controller
  // resolves it against the workspace and daemon levels per session.
  const clerkHook = parseAgentClerkHook({ hooks: ctx.input.hooks })
  ctx.clerkHook = clerkHook
  if (ctx.input.sandbox === undefined && !appBoundary) {
    const mode = resolveWorktreeIsolation
      ? await resolveWorktreeIsolation()
      : await loadWorktreeIsolation()
    // Impure signal for the implicit nested-in-place case only: is the
    // inherited cwd a SHARED, DIRTY tree the child would edit in place (dirty
    // AND not a daemon-provisioned worktree)? Computed here — never inside the
    // pure decision — and only when it can matter (a nested spawn that made no
    // explicit `worktree` request), so a root spawn or an explicit request
    // pays no git-status cost and the decision matrix stays pure/testable.
    const sharedDirtyCwd =
      childDepth > 0 && normalizeWorktreeField(ctx.input.worktree) === undefined
        ? await isSharedDirtyCwd(ctx.cwd)
        : false
    // Primary-checkout guard signal: only worth a git call when the guard
    // could apply (on-request, no explicit request, no acknowledgement).
    const sharedCheckout =
      mode === "on-request" && !ctx.input.allowSharedCwd && normalizeWorktreeField(ctx.input.worktree) === undefined
        ? resolveSharedCheckoutPolicy
          ? await resolveSharedCheckoutPolicy()
          : await loadSharedCheckoutPolicy()
        : "allow"
    const primaryCheckout = sharedCheckout !== "allow" ? await isPrimaryCheckout(ctx.cwd) : false
    const decision = decideWorktreeIsolation({
      mode,
      field: ctx.input.worktree,
      depth: childDepth,
      sharedDirtyCwd,
      primaryCheckout,
      sharedCheckout,
      ...(ctx.input.allowSharedCwd ? { allowSharedCwd: true } : {}),
    })
    const worktreePolicyCheck: SpawnAdmissionCheck =
      decision.action === "reject"
        ? { stage: "worktree-policy", reject: { message: decision.message } }
        : { stage: "worktree-policy" }
    const worktreeAdmission = evaluateSpawnAdmission(worktreePolicyCheck)
    notifySpawnAdmission(worktreePolicyCheck, worktreeAdmission)
    if (worktreeAdmission.decision.outcome === "deny") {
      return { ok: false, code: "worktree_disabled", message: worktreeAdmission.decision.message }
    }
    if (spawnAdmissionOutcome(worktreeAdmission) !== "allow") {
      throw new Error("unreachable spawn admission outcome")
    }
    if (decision.action === "spawn-in-place" && decision.warn) {
      spawnWarnings.push(decision.warn)
      console.warn(`[agent_start] ${decision.warn}`)
    }
    if (decision.action === "provision") {
      // Deterministic base-repo guard (the incident this exists to prevent):
      // a worktree spawn with NEITHER an explicit `cwd` NOR an explicit
      // `workspaceSlug` has no caller-declared repo to cut from — `cwd`
      // above only got filled in by falling through to the daemon's
      // active-workspace fallback, which can silently be some unrelated
      // repo (a stale/wrong `workspaces.json` entry, or whatever the
      // operator last `workspace use`'d). Provisioning a worktree — a
      // side-effecting `git worktree add` plus a new branch — off that
      // guess is exactly the failure mode observed in production: a
      // worktree spawn with no cwd/workspaceSlug cut a worktree + branch on
      // an unrelated client repo because it happened to be the active
      // workspace at that moment. Fail fast instead of guessing; a plain
      // (non-worktree) spawn is untouched by this and keeps using the
      // active-workspace fallback exactly as before.
      if (!explicitCwd && !explicitWorkspaceSlug) {
        return {
          ok: false,
          code: "worktree_requires_explicit_repo",
          message:
            "agent_start: `worktree` isolation was requested but neither `cwd` nor " +
            "`workspaceSlug` was passed — refusing to guess the base repo from the " +
            "daemon's active workspace. Pass `cwd` (an explicit path inside the repo " +
            "to worktree from) or `workspaceSlug` (a slug from `agentproto workspace " +
            "list`) to `agent_start`.",
        }
      }
      if (!provisionWorktree) {
        return {
          ok: false,
          code: "worktree_provisioner_not_enabled",
          message:
            "agent_start: `worktree` isolation is required (by request or the " +
            `"${mode}" policy) but this daemon has no worktree provisioner wired ` +
            "(createGateway needs `provisionWorktree`, injected by the CLI over " +
            "@agentproto/worktree).",
        }
      }
      worktreeRequest = decision.request
      // WP-H: default a provisioning spawn to ASYNC — see
      // `WorktreeRequest.async`'s doc for the full incident/reasoning — unless
      // the caller pinned `async` explicitly (either value always wins) or
      // this spawn also carries `wait`, which needs a first turn to block on
      // and so falls back to the synchronous path by default rather than
      // conflicting (`worktree_async_wait_conflict` still fires if the caller
      // asks for BOTH `wait` and an explicit `async: true`, unchanged below).
      if (worktreeRequest.async === undefined) {
        worktreeRequest = { ...worktreeRequest, async: !ctx.input.wait }
      }
      worktreeAutoProvisioned = decision.implicit
    }
  }
  ctx.worktreeRequest = worktreeRequest
  ctx.callerAgentId = callerAgentId
  ctx.callerAgentMemory = callerAgentMemory
  ctx.callerAgentDelegates = callerAgentDelegates
  ctx.callerAgentManifestPath = callerAgentManifestPath
  ctx.callerAgentRoleHash = callerAgentRoleHash
  ctx.callerAgentToolsHash = callerAgentToolsHash
  // Called from a step of a workflow run: the child also carries, as its own, the explicit refusals the sessions behind the run have of their own.
  const behindRun = currentRunLaunchers()
  const launcherOwn = ownDenyGrants(behindRun)
  ctx.callerToolDenyGrants = launcherOwn.length > 0 ? mergeDenyGrants(callerToolDenyGrants, launcherOwn) : callerToolDenyGrants
  // What it inherits is worked out once, here: the copy of the sessions behind the run and of its launchers as they are now. Every
  // descriptor the spawn writes (pending or started) and the caller staged for the starting session get this same copy, so a launcher
  // that disappears while the session starts cannot lose it.
  ctx.inheritedToolDenyGrants = inheritedAtSpawn([ctx.parentSessionId, ctx.launchedBySessionId], id => ctx.registry.get(id), inheritedCopyOf(behindRun)).inheritedToolDenyGrants
  ctx.callerExposedToolOptIn = callerExposedToolOptIn
  ctx.worktreeAutoProvisioned = worktreeAutoProvisioned
}
