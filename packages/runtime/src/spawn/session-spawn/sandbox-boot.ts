/** Sandbox agent-session boot (extracted from session-spawn.ts, behaviour unchanged). */

import { AutomaticAccessPending } from "../../lifecycle/automatic-access.js"
import { bootNotice, secretValuesOf } from "./boot-notice.js"
export { bootFailureText } from "./boot-notice.js"
import { withSandboxAuthAutoPassthrough, withSandboxAdapterPackages, withSandboxInstallHarnesses, DeviceSpawnUnreachableError, deviceTargetOf, startDeviceSessionWithRetry, AgentStartTimeoutError, startWithinBudget, boxStartDiagnostics, uploadBoxLoginCopy, failedBootProvider, markFailedBootLedger, resolveSandboxSecret, harnessDeprecationPrefix } from "./sandbox.js"
import type { AcpMcpServer } from "@agentproto/acp"
import { randomBytes } from "node:crypto"
import { GIT_TOKEN_ENV } from "@agentproto/cloud-agent"
import { mintRelayForBox, revokeParentRelayGrant } from "../../orchestration/parent-relay.js"
import { reserveLegacyGithubWorkspace } from "../../sandbox/github/legacy.js"
import { hostGithubGrantStore } from "../../sandbox/github/host-grants.js"
import { restoreAdapterStore } from "../../sandbox/adapter-store.js"
import { sessionTranscriptDir } from "../../transcripts/transcript-writer.js"
import { type WorkspaceRemote } from "../../config/workspaces-config.js"
import { type DefaultsAdapterAuthConfig, type ResolvedAuthSpec } from "../../config/spawn-defaults.js"
import { verifyLocalLoginPresent } from "../../accounts/claude-code-oauth-source.js"
import { readHostLoginJson } from "../../accounts/codex-profile-login.js"
import { createBoxLoginRefresher, type BoxLoginDecl, type BoxLoginRefreshOutcome } from "../../accounts/box-login-bridge.js"
import { sandboxConfigForDescriptor, withSandboxSessionHolder, withSandboxSpawnContext } from "../../sandbox/session-holder.js"
import { autoCredentialRefOf, buildSandboxSecretResolver } from "../../sandbox/secret-resolver.js"
import { GH_TOKEN_ENV, withGhTokenAlias, withoutReservedSandboxEnv, planSandboxWorkspace, looksLikeHostOnlyPath, resolveBoxCwdRequest, type CheckpointRestoreSnapshot, runSandboxWorkspaceSetup, type SandboxWorkspacePlan } from "../../sandbox/workspace-remote.js"
import { trackedSandboxDeliveryOpts, resolveSandboxCheckpointConfig, type SandboxDeliveryRecord, type SandboxDeliveryTarget, type ResolvedSandboxCheckpointConfig } from "../../sandbox/delivery.js"
import { setupTarWorkspace, tarCheckpointProxyOpts, type TarCheckpointTarget } from "../../sandbox/tar-checkpoint.js"
import { getAuthProfile } from "@agentproto/auth"
import type { Posture, RouteSpec } from "../../config/session-config.js"
import { join } from "node:path"
import { createSandboxAgentSessionHost, isSandboxBootCancelledError, isSandboxEgressAllCoolingError, isSandboxBoxGoneError, renamedSandboxKeyError, resolveLifecyclePolicy, SandboxHostBootFailedError, type SandboxAgentSessionHost, type SandboxSpec } from "@agentproto/sandbox"
import { boxSpawnEnforcedPosturesOf, createSandboxAgentSessionProxy } from "../../sandbox/agent-session-proxy.js"
import { boxModelApplyRejection } from "../../model-apply-mismatch.js"
import { boxModelOf } from "./model-fallback.js"
import { projectRemoteUsage, type RemoteUsageSnapshot } from "../../sandbox/usage.js"
import { defaultPreflightRegistry, MODEL_ANSWERS_PROBE_ID, modelProbeAccess, preflightFailedResult, runSandboxPreflight, unknownPreflightProbes, type PreflightRegistry } from "../../sandbox/preflight.js"
import { isZeroCostModel } from "../../model-list-store.js"
import { egressHealthLedger, isEgressHealthErrorClass } from "../../egress-health.js"
import { bootErrorClass } from "../../placement-ladder.js"
import { isDeviceOfflineError, isDeviceSandboxTarget } from "../../sandbox/providers/device.js"
import { readSandboxLedger, recordSandboxBoot, recordSandboxLiveness, recordSandboxOrigin, recordSessionDetach, resolveReuseFromLedger } from "../../sandbox/ledger.js"
import { settleCancelledBox } from "../../sandbox/cancelled-box.js"
import { isSandboxRetained, releaseSandboxAfterFailure, releaseSandboxRetention, retainSandbox } from "../../sandbox/retention.js"
import { DEFAULT_APP_SERVE_PORT, composeTeardownHooks, createGithubWorkspacePushAtClose, resolveGithubWorkspaceTokenFromBroker, startSandboxAppServe, type AppGithubWorkspaceAtServe, type SandboxAppServeSpec, type SessionAppServeInfo } from "../../sandbox/app-serve.js"
import { type SandboxProviderResolver } from "../../sandbox/adapters.js"
import { resolveMcpCredentialHeaders, toMcpServerMounts } from "./mcp-mounts.js"
import type { AgentSessionLike } from "../../sessions/contract.js"
import type { SandboxLifecyclePolicy, SandboxProviderChoice } from "@agentproto/sandbox"
import type { SandboxSpecInput, SpawnAgentSessionInput } from "../session-spawn.js"

export type SandboxBootResult =
  | {
      ok: true
      agentSession: AgentSessionLike
      commandPreview: string
      sandboxId: string
      /** The cwd actually sent to the box's own `agent_start` — `opts.cwd`
       *  unchanged, UNLESS the caller passed no explicit cwd and the
       *  provider declared a `defaultCwd`, in which case this is that
       *  default. The caller stamps this (not `opts.cwd`) onto the host
       *  descriptor's own `cwd` so it reflects what the box actually got. */
      cwd: string
      /** Provider slug (e.g. `"e2b"`, `"local"`) — stamped onto the
       *  descriptor's `sandboxProvider` by the caller. For a composite
       *  provider (`auto`) this is the provider that ACTUALLY produced the
       *  box, never the requested composite slug. */
      provider: string
      /** How a composite provider chose that backend — stamped onto the
       *  descriptor's `sandboxProviderChoice`. Absent for a single-provider
       *  boot. */
      choice?: SandboxProviderChoice
      sandboxTeardown: SandboxLifecyclePolicy["teardown"]
      /** The spec's `lifecycle.pause_after_idle` window — stamped onto the
       *  descriptor's `sandboxPauseAfterIdleMs`. Absent when none declared. */
      pauseAfterIdleMs?: number
      /** The work branch checked out in the box — stamped onto the descriptor
       *  so a restart can deliver it. Absent only for `worktree: false`. */
      deliveryTarget?: SandboxDeliveryTarget
      sandboxPorts?: Record<number, string>
      /** WP3 — the in-box app-serve outcome (`input.appServe`), stamped onto
       *  the descriptor by the caller. Absent when no appServe was requested. */
      appServe?: SessionAppServeInfo
      /** BOOTSTRAP P7a — the paired host's REAL fingerprint, present only for
       *  a `device:<fp|name>` sandbox spawn (`BootedSandbox.device` — the
       *  device provider resolves a name target to its fingerprint at boot).
       *  Stamped onto the descriptor's `hostFingerprint` by the caller. */
      deviceFingerprint?: string
      /** The egress address the box leaves from (pool slot id + public IP),
       *  when the provider brokers one. Stamped onto the descriptor so a
       *  throttled turn on this box can cool the address down in the egress
       *  health ledger. */
      egressIp?: { slot: string; publicIp: string }
      /** Spawn-time explanations (derived remote, tar mode, …) the caller
       *  records on the new session. */
      notices?: string[]
      /** Advisory spawn-time warnings the caller returns on the spawn result
       *  (an ignored `cwd`, a `cwd` with no workspace remote to clone). */
      warnings?: string[]
      /** Non-secret sandbox config persisted for a later re-attach — the
       *  effective boot spec's config minus credentials, always carrying the
       *  stable `sessionHolder`. Stamped onto the descriptor by the caller. */
      sandboxConfig?: Record<string, unknown>
      /** The box daemon's own `resumeVia` when `resumeSessionId` was passed
       *  and the box's adapter actually rehydrated that conversation
       *  (`"resumed via ACP"`). Absent on a fresh spawn or a resume the box
       *  fell back from — never a silent claim of continuity. */
      resumeVia?: string
      /** The model the box daemon recorded for its session. The host knows no
       *  adapter default for a box, so a spawn that names no model learns it
       *  here. Absent from a box that reported none. */
      model?: string
    }
  | {
      ok: false
      code:
        | "sandbox_provider_not_found"
        | "sandbox_boot_failed"
        | "sandbox_boot_cancelled"
        | "sandbox_reconnect_failed"
        | "sandbox_reuse_ambiguous"
        | "sandbox_reuse_workspace_mismatch"
        | "github_legacy_access_conflict"
        | "sandbox_proxy_failed"
        | "sandbox_app_serve_failed"
        | "sandbox_cwd_invalid"
        | "sandbox_workspace_setup_failed"
        | "sandbox_preflight_failed"
        | "sandbox_preflight_invalid"
        | "sandbox_spec_invalid"
        | "sandbox_egress_all_cooling"
        | "device_spawn_unreachable"
        | "device_offline"
      message: string
      details?: Record<string, unknown>
    }

/**
 * Resolve `opts.sandbox`, boot the box, spawn `adapter` on the box's OWN
 * `agent_start`, and wrap the result in a `SandboxAgentSessionProxy`. Called
 * from inside `spawnAgentSession`'s try block, AFTER the role/depth/quota
 * gates above have already run — a rejected spawn never boots a box.
 *
 * Every failure mode returns its own discriminated `code` rather than
 * throwing into the generic `agent_spawn_failed` catch, so callers can
 * distinguish "no such provider" from "the box never came up" from "the
 * box's own agent_start rejected the adapter".
 */
export async function bootSandboxAgentSession(opts: {
  /** The session's `keepAlive`: recorded on the box's ledger row. */
  keepAlive?: boolean
  beforeAgentStart?: () => Promise<void>
  sandbox: string | SandboxSpecInput
  resolveSandboxProvider?: SandboxProviderResolver
  adapter: string
  /** The controller-resolved `workspaceSlug`, when the CALLER named one
   *  explicitly (`explicitWorkspaceSlug`) — forwarded onto the BOX's own
   *  `agent_start` ONLY for the device provider, stamped `deviceBridge:
   *  true` there (issue #1647): the target daemon must resolve the slug
   *  against ITS OWN registry and fail loudly when it can't, without the
   *  controller being able to say so itself. */
  workspaceSlug?: string
  /** The workspace slug the spawn resolved to, explicit or not. Only tags
   *  the box (`config.workspaceSlug`, e2b `tenantId` metadata); falls back
   *  to `workspace` / `tarWorkspace` / `workspaceSlug` when absent. */
  spawnWorkspaceSlug?: string
  /** The HOST's resolved cwd for this spawn — see `explicitCwd` for whether
   *  the caller actually asked for this path, or it's just where cwd
   *  resolution fell through to (active workspace / worktree). */
  cwd: string
  /** True when the CALLER passed `agent_start.cwd` explicitly, false when
   *  it's a host-side fallback (active workspace, parent session's cwd,
   *  …). Distinguishes "the caller wants exactly this path" (forwarded
   *  as-is, or rejected if it can't possibly exist in the box) from "cwd
   *  resolution defaulted to something host-shaped" (silently replaced by
   *  the provider's own `defaultCwd` instead of forwarded verbatim). */
  explicitCwd: boolean
  /** The caller's `agent_start.cwd` when the spawn ALSO named a workspace: a
   *  path inside the box (relative to the checkout, or absolute under the box
   *  home), applied once the checkout dir is known. `cwd`/`explicitCwd` above
   *  then describe the workspace's host-side resolution, not this path. */
  boxCwdRequest?: string
  mcpServers?: AcpMcpServer[]
  model?: string
  route?: RouteSpec
  effort?: string
  /** The caller's posture, forwarded onto the BOX's own `agent_start` so the
   *  box daemon applies it exactly as a local spawn would (native mode,
   *  isolated spawn config, or the advisory preamble). The host never applies
   *  it itself for a sandbox spawn — without this it was dropped outright. */
  posture?: Posture
  label?: string
  /** Explicit billing-auth forwarded to the BOX's own `agent_start` — see
   *  the call-site comment (fresh boxes have no config and claude-code never
   *  inherits shell-env subscription auth). */
  auth?: DefaultsAdapterAuthConfig
  /** BOX-LOGIN BRIDGE — the external surface's `boxLogin` declaration for a
   *  file-based subscription (see `box-login-bridge.ts`). When present AND
   *  this provider can take a file upload (`handle.defaultCwd` +
   *  `host.writeFile`, never a device box), the redacted login copy is
   *  written into the box BEFORE `host.start()` and the forwarded `auth`
   *  block is stamped `loginFile: true` so the box skips its missing-
   *  credential fail-fast. Every other case degrades to today's fail-loud
   *  verify: the stamp is applied ONLY after a successful write, so a box
   *  never spawns unauthenticated on a copy that never landed. */
  boxLogin?: BoxLoginDecl
  /** Host login home to copy the box login from (see `uploadBoxLoginCopy`). */
  hostLoginHome?: string
  /** The HOST-resolved spawn-time role (`role.name`), forwarded onto the
   *  BOX's own `agent_start` so the box daemon resolves the session's role
   *  the same way the host did — its delegation gate (`denyTools` on the
   *  box's own daemon self-mount) and any role-based defaults then apply
   *  box-side, instead of the box re-resolving from nothing. Absent for
   *  every non-sandbox spawn. */
  role?: string
  /** The caller's `agent_start.orchestrator`, normalized — forwarded onto
   *  the BOX's own `agent_start` so the box daemon mints a scope and mounts
   *  `/mcp/orchestrator` on ITS loopback (reachable by the adapter inside
   *  the box). Absent for every non-sandbox spawn. */
  orchestrator?: boolean | { tools?: string[]; maxDepth?: number; maxChildren?: number }
  /** PARENT RELAY: the host's parent session id + the host-side box-session
   *  row id, so the boot can mint a short-lived relay token and forward a
   *  REMOTE parent into the box's own `agent_start` (the parent lives in the
   *  HOST registry; the box row therefore has no local `parentSessionId`).
   *  Parent messaging uses `AGENTPROTO_PARENT_RELAY_URL` or, when unset, a
   *  stable, ingress-proven designated public origin (env/config/tunnel):
   *  without a usable relay URL no remote parent is forwarded and the box
   *  keeps today's clear "no recorded parent" error. The credential relay
   *  uses the explicit `AGENTPROTO_PARENT_RELAY_URL` opt-in only.
   *  `parentSessionId` is absent when the host operator spawned the session;
   *  `profileRefs` is the allowlist of host profiles its nested spawns may
   *  bill through the credential relay (`credential-relay.ts`).
   *  Absent for every non-sandbox spawn. */
  parentRelay?: { parentSessionId?: string; boxSessionId: string; profileRefs?: readonly string[] }
  /** Blind-secrets env for the box session (fakes, relay proxy, public CA PEM); forwarded to the box's `agent_start`. */
  blindSecrets?: { env: Record<string, string>; caPem: string }
  /** The HOST-side resolved billing auth (`ResolvedAuthSpec`) for this spawn,
   *  when one was resolved (config-default wallet / access profile). Consulted
   *  by `env.autoPassthrough` (below) to learn the credential's env-var NAME —
   *  never its value. */
  authSpec?: ResolvedAuthSpec
  /** The attached access profile's id (`access.profileRef`), when one was
   *  used. Lets `env.autoPassthrough` fall back to the profile's keychain
   *  `credentialRef` for a credential absent from the daemon env. */
  authProfileRef?: string
  /** WP3 — serve an app UI from inside the box; see
   *  `SpawnAgentSessionInput.appServe`. */
  appServe?: SandboxAppServeSpec
  /** The registered workspace whose `remote` should be checked out in the box
   *  (see `sandbox-workspace-remote.ts`). Honoured only for a provider with a
   *  disjoint filesystem (`handle.defaultCwd`) — a same-machine provider keeps
   *  using the host path. */
  workspace?: { slug: string; remote: WorkspaceRemote }
  /** Workspace with no usable git remote: the box works in `<home>/<slug>`,
   *  checkpointed to the host as a tarball (`sandbox-tar-checkpoint.ts`).
   *  Needs `sessionId`. `restoreFrom` is a saved archive to extract first. */
  tarWorkspace?: { slug: string; restoreFrom?: string }
  /** The caller's normalized `agent_start.worktree`: pins the `wt/<slug>` cut
   *  in the box's checkout. Absent mints a default one; `false` opts out
   *  (plain default-branch checkout, no delivery). Meaningful only together
   *  with `workspace`. */
  worktree?: { slug?: string; base?: string } | false
  /** The host session id this box serves — names the delivery output dir. */
  sessionId?: string
  /** The stable session holder to send to the provider (`config.sessionHolder`)
   *  so a re-attach reuses the same controller-side session slot. Defaults to
   *  `sessionId` when the caller does not pass one explicitly. */
  sessionHolder?: string
  /** Receives the teardown delivery outcome (push + bundle) of the work branch. */
  onDelivery?: (record: SandboxDeliveryRecord) => void
  /** Receives each periodic checkpoint outcome of the work branch. */
  onCheckpoint?: (record: SandboxDeliveryRecord) => void
  /** Called when the turn-end safety net adopts a different `wt/` branch the
   *  agent moved to in the box — the caller persists it on the session record. */
  onDeliveryTargetChanged?: (target: SandboxDeliveryTarget) => void
  /** Receives a human-readable notice: provider boot phases, disk warnings and
   *  each periodic tar checkpoint. */
  onNotice?: (text: string) => void
  /** Resolved `defaults.sandbox.checkpoint` → `agent_start.sandboxCheckpoint`
   *  (`resolveSandboxCheckpointConfig`) — drives whether/how the checkpoint
   *  timer + per-turn hook are wired, whether the teardown delivery
   *  snapshots uncommitted work, and the checkpoint ref namespace. Only
   *  consulted together with `workspace` below (meaningless without a
   *  delivery target); absent ⇒ the all-defaults resolution. */
  checkpointConfig?: ResolvedSandboxCheckpointConfig
  /** Which checkpoint snapshot to restore onto the checkout (default `"any"`). */
  checkpointSnapshot?: CheckpointRestoreSnapshot
  /** CRASH RESUME - the checkpoint REF to restore onto the checkout
   *  (`agentproto-checkpoint/wt/x`), as recorded on the dead session that
   *  produced it. Restored with `git restore --source=<ref>`; replaces the
   *  branch-derived restore when present. */
  checkpointResume?: { ref: string; sha?: string }
  /** A saved `adapter-store.tar.gz` (from a prior session's checkpoints —
   *  `sandbox-adapter-store.ts`): uploaded and extracted into the box at the
   *  same path BEFORE the adapter starts, so `resumeSessionId` below can
   *  rehydrate the conversation. A restore failure is noticed, never fatal. */
  adapterStoreRestore?: { restoreFrom: string }
  /** Forwarded to the box's own `agent_start`: reattach to a prior adapter
   *  conversation (the box session id whose restored store now sits in this
   *  box, or a raw adapter conversation id) instead of starting blank. The
   *  box reports the outcome on the returned descriptor's `resumeVia`. */
  resumeSessionId?: string
  /** Aborted when the session row is killed while it is still `starting`.
   *  Checked between boot phases; a boot that completes after this fires is
   *  torn down through the failed-boot path and reported as
   *  `sandbox_boot_cancelled` instead of registering a session. */
  signal?: AbortSignal
  /** Preflight probe ids (`sandbox-preflight.ts`), run in order against the
   *  booted box before anything else is set up in it. A `ko` tears the box
   *  down and fails with `sandbox_preflight_failed`. */
  preflight?: readonly string[]
  /** Budget, ms, for the box's own `agent_start`; see
   *  `SpawnAgentSessionInput.agentStartTimeoutMs`. */
  agentStartTimeoutMs?: number
  /** Capacity-wait ceiling for a non-final ladder rung; see
   *  `SpawnAgentSessionInput.ladderCapacityWaitBudgetMs`. */
  capacityWaitBudgetMs?: number
  /** Probe registry; defaults to the daemon-wide one. Test seam. */
  preflightRegistry?: PreflightRegistry
  /** Per-probe budget override, ms. Test seam. */
  preflightTimeoutMs?: number
}): Promise<SandboxBootResult> {
  const providerSlug = typeof opts.sandbox === "string" ? opts.sandbox : opts.sandbox.provider
  // A pre-AIP-36-rename key (`config.installAdapters`) would boot a box that
  // silently skips the install: refuse it, naming the new key.
  const renamedKey = typeof opts.sandbox === "string" ? undefined : renamedSandboxKeyError(opts.sandbox)
  if (renamedKey) {
    return { ok: false, code: "sandbox_spec_invalid", message: `agent_start: ${renamedKey}` }
  }
  const preflightIds = opts.preflight ?? []
  const preflightRegistry = opts.preflightRegistry ?? defaultPreflightRegistry
  const unknownProbes = unknownPreflightProbes(preflightIds, preflightRegistry)
  if (unknownProbes.length > 0) {
    return {
      ok: false,
      code: "sandbox_preflight_invalid",
      message:
        `agent_start: unknown preflight probe${unknownProbes.length > 1 ? "s" : ""} ` +
        `${unknownProbes.map(id => `"${id}"`).join(", ")}; registered: ` +
        preflightRegistry.list().map(p => p.id).join(", "),
      details: { unknown: unknownProbes },
    }
  }
  if (!opts.resolveSandboxProvider) {
    return {
      ok: false,
      code: "sandbox_provider_not_found",
      message:
        `agent_start: sandbox provider "${providerSlug}" not found — the daemon has no ` +
        "sandbox provider resolver wired (createGateway needs `resolveSandboxProvider`).",
    }
  }
  const handle = await opts.resolveSandboxProvider(providerSlug)
  if (!handle) {
    return {
      ok: false,
      code: "sandbox_provider_not_found",
      message:
        `agent_start: sandbox provider "${providerSlug}" not found. Check ` +
        "`list_sandbox_providers`, then `setup_sandbox_provider` if it needs credentials.",
    }
  }
  // The cwd the BOX's own `agent_start` actually gets. `handle.defaultCwd`
  // (only declared by providers whose filesystem is disjoint from the
  // host's, e.g. e2b/Box's `/home/user`) is the signal this is such a
  // provider at all:
  //   - no explicit cwd ⇒ the host's cwd-resolution fallback (active
  //     workspace / worktree / parent session) produced a HOST path that
  //     can never exist in the box — silently swap in the provider's own
  //     default instead of forwarding a path guaranteed to ENOENT.
  //   - an explicit cwd that's shaped like a HOST-only path (macOS
  //     `/Volumes/…`/`/Users/…`, a Windows drive letter) is almost
  //     certainly the same mistake made on purpose — refuse it with a
  //     clear 400 rather than let it surface as a `sandbox_proxy_failed`
  //     500 three hops away, inside the box's own `agent_start`. Anything
  //     else (`/home/user`, `/workspace`, a relative-looking path, …) is
  //     forwarded as-is: it might be exactly the box path the caller meant.
  // A provider with no `defaultCwd` shares the host's filesystem: the host
  // `cwd` the caller passed is valid there exactly as for any local spawn.
  let boxCwd = opts.boxCwdRequest !== undefined && !handle.defaultCwd ? opts.boxCwdRequest : opts.cwd
  const bootWarnings: string[] = []
  if (handle.defaultCwd) {
    if (!opts.explicitCwd) {
      boxCwd = handle.defaultCwd
    } else if (looksLikeHostOnlyPath(opts.cwd)) {
      return {
        ok: false,
        code: "sandbox_cwd_invalid",
        message:
          `agent_start: cwd "${opts.cwd}" looks like a HOST-machine path — it cannot exist ` +
          `inside the "${providerSlug}" sandbox, which has its own, separate filesystem. ` +
          `Omit \`cwd\` to use the box's default (${handle.defaultCwd}), or pass a path that ` +
          "exists inside the box.",
      }
    }
  }
  if (handle.defaultCwd && opts.explicitCwd && !opts.workspace && !opts.tarWorkspace && !isDeviceSandboxTarget(opts.sandbox)) {
    bootWarnings.push(
      `agent_start: sandbox spawn with a cwd but no workspace remote — the box has no repo clone, no git ` +
        `token and no delivery branch, so it cannot clone or push a private repo and \`gh\` is not ` +
        `authenticated. Pass \`workspaceSlug\` (a registered workspace with a git remote) to get them; ` +
        `\`cwd\` is then read as a path inside the checkout.`,
    )
  }
  // AIP-36 — a device box is another MACHINE: its filesystem is not ours to
  // restructure into per-session worktrees, so attach always keeps it as-is.
  const isDeviceBox = isDeviceSandboxTarget(opts.sandbox)
  // Reuse target (PR3) — `agent_start.sandbox.reuse`. Undefined ⇒ boot a
  // fresh box, exactly as PR2. Also feeds `resolveLifecyclePolicy` below:
  // a reused box defaults to PAUSE (not kill) on close, since it would be
  // pointless to reconnect to a box that's about to be killed anyway.
  let reuseSandboxId = typeof opts.sandbox === "object" ? opts.sandbox.reuse : undefined
  // AIP-36 — the token is resolved BEFORE the workspace checkout is planned
  // so an attach can plan the session's checkout as its own git worktree of
  // the shared per-workspace clone instead of that clone itself. PLAN-D1 §3 —
  // a `reuse` token that isn't a raw sandboxId may name a box via the ledger:
  // an exact row label, or a unique sandboxId prefix. Ambiguity is a hard
  // error listing the candidates; no ledger match passes the token through
  // unchanged so the provider's own connect failure surfaces exactly as
  // before this resolution existed.
  if (reuseSandboxId !== undefined) {
    const reuseResolution = resolveReuseFromLedger(reuseSandboxId, readSandboxLedger())
    if (reuseResolution.kind === "ambiguous") {
      return {
        ok: false,
        code: "sandbox_reuse_ambiguous",
        message:
          `agent_start: sandbox reuse token "${reuseSandboxId}" is ambiguous — it matches ` +
          `${reuseResolution.candidates.length} ledger entries: ` +
          reuseResolution.candidates
            .map(c => `${c.sandboxId}${c.label ? ` (label "${c.label}")` : ""}`)
            .join(", ") +
          ". Use a longer id prefix or the full sandboxId.",
      }
    }
    if (reuseResolution.kind === "resolved") reuseSandboxId = reuseResolution.sandboxId
    // A box booted with one workspace's git token keeps it in its env for
    // life: another workspace (or a spawn with none) must not reattach it.
    const tokenOwner = readSandboxLedger().find(e => e.sandboxId === reuseSandboxId)?.gitTokenWorkspace
    if (tokenOwner !== undefined && tokenOwner !== opts.workspace?.slug) {
      return {
        ok: false,
        code: "sandbox_reuse_workspace_mismatch",
        message:
          `agent_start: sandbox "${reuseSandboxId}" was booted with the git token of workspace ` +
          `"${tokenOwner}" and cannot be reused ` +
          (opts.workspace ? `by workspace "${opts.workspace.slug}"` : "outside that workspace") +
          ". Omit sandbox.reuse to boot a fresh box.",
      }
    }
  }
  const sharedBoxAttach = reuseSandboxId !== undefined && !isDeviceBox

  // Workspace `remote`: plan the in-box checkout up front so a bad slug/base
  // rejects the spawn before a box boots. The session lands in the checkout.
  let workspacePlan: SandboxWorkspacePlan | undefined
  if (opts.workspace && handle.defaultCwd) {
    try {
      workspacePlan = planSandboxWorkspace({
        workspaceSlug: opts.workspace.slug,
        remote: opts.workspace.remote,
        homeDir: handle.defaultCwd,
        ...(sharedBoxAttach ? { sharedBox: true } : {}),
        ...(opts.worktree !== undefined ? { worktree: opts.worktree } : {}),
        ...(opts.checkpointConfig?.refPrefix ? { checkpointRefPrefix: opts.checkpointConfig.refPrefix } : {}),
        ...(opts.checkpointSnapshot !== undefined ? { checkpointSnapshot: opts.checkpointSnapshot } : {}),
        ...(opts.checkpointResume !== undefined ? { checkpointResume: opts.checkpointResume } : {}),
        mintSlug: () => randomBytes(4).toString("hex"),
      })
    } catch (err) {
      return {
        ok: false,
        code: "sandbox_workspace_setup_failed",
        message: `agent_start: cannot check out workspace "${opts.workspace.slug}" in the sandbox — ${
          err instanceof Error ? err.message : String(err)
        }`,
      }
    }
    boxCwd = workspacePlan.checkoutDir
  }
  // Keychain refs are daemon-derived only: the resolved workspace's remote
  // credential (→ AGENTPROTO_GIT_TOKEN) and, for `env.autoPassthrough`, the
  // attached profile's own ref. A caller never names a keychain slot, and a
  // device target never resolves any (its box is another machine).
  const credentialRefs = new Map<string, string>()
  const gitCredentialRef = opts.workspace?.remote.credentialRef
  if (workspacePlan && gitCredentialRef !== undefined && !isDeviceBox) {
    credentialRefs.set(GIT_TOKEN_ENV, gitCredentialRef)
  }
  // GH_TOKEN mirrors the workspace git token (so `gh pr create` works in the
  // box) and is otherwise unresolvable — never the daemon's own GH_TOKEN.
  const hasGitToken = credentialRefs.has(GIT_TOKEN_ENV)
  if (hasGitToken && reuseSandboxId !== undefined && opts.workspace) {
    const sandboxId = reuseSandboxId
    const workspaceSlug = opts.workspace.slug
    const store = hostGithubGrantStore()
    try {
      const reserved = await reserveLegacyGithubWorkspace(store, sandboxId, workspaceSlug)
      if (!reserved) {
        return {
          ok: false, code: "github_legacy_access_conflict",
          message: "Legacy GitHub access requires a registered sandbox with no active grant and no other workspace owner.",
        }
      }
    } catch {
      return {
        ok: false, code: "github_legacy_access_conflict",
        message: "The host could not verify that this sandbox allows legacy GitHub access.",
      }
    }
  }
  const resolveSecret = withGhTokenAlias(
    buildSandboxSecretResolver({
      base: resolveSandboxSecret,
      refs: credentialRefs,
      keychainFirst: new Set([GIT_TOKEN_ENV]),
    }),
    hasGitToken,
  )
  const rawSpec: SandboxSpec = await withSandboxAuthAutoPassthrough(
    withSandboxInstallHarnesses(
      withSandboxAdapterPackages(
        withoutReservedSandboxEnv(
          typeof opts.sandbox === "string" ? { provider: opts.sandbox, config: {} } : opts.sandbox,
        ),
        opts.adapter,
      ),
    ),
    opts.authSpec,
    {
      resolve: resolveSecret,
      refs: credentialRefs,
      autoRef:
        !isDeviceBox && typeof opts.sandbox === "object" && opts.sandbox.env?.autoPassthrough && opts.authProfileRef
          ? autoCredentialRefOf(await getAuthProfile(opts.authProfileRef))
          : undefined,
    },
  )
  // The stable holder travels in the spec config: the provider process has no
  // `AGENTPROTO_SESSION_ID`, so the runtime names it explicitly instead of
  // relying on the env variable only the spawned agent child carries.
  const sessionHolder = opts.sessionHolder ?? opts.sessionId
  // Label and workspace ride the same way, so a provider can tag the box with
  // who started it (e2b: `label` / `tenantId` metadata).
  const spec: SandboxSpec = withSandboxSpawnContext(withSandboxSessionHolder(rawSpec, sessionHolder), {
    ...(opts.label !== undefined ? { label: opts.label } : {}),
    workspaceSlug:
      opts.spawnWorkspaceSlug ?? opts.workspace?.slug ?? opts.tarWorkspace?.slug ?? opts.workspaceSlug,
  })
  // WP3 — the serve port must be publicly reachable: append it to the spec's
  // `extraPorts` so a provider that pre-resolves extraPorts at boot (e2b)
  // hands back its URL in `BootedSandbox.ports` (which also stamps the
  // descriptor's `sandboxPorts`). Providers without boot-time exposure fall
  // back to the lazily-called `expose(port)` inside `startSandboxAppServe`.
  const serveSpec: SandboxSpec = opts.appServe
    ? {
        ...spec,
        extraPorts: Array.from(
          new Set([...(spec.extraPorts ?? []), opts.appServe.port ?? DEFAULT_APP_SERVE_PORT]),
        ),
      }
    : spec
  const retain = spec.config?.retain === true
  if (retain && (!handle.provider.protectFromExpiry || !handle.provider.pause || reuseSandboxId !== undefined)) {
    return {
      ok: false,
      code: "sandbox_spec_invalid",
      message: reuseSandboxId !== undefined
        ? "agent_start: use `agentproto sandbox protect <sandboxId>` for an existing sandbox."
        : `agent_start: sandbox provider "${providerSlug}" does not support config.retain.`,
    }
  }
  const lifecyclePolicy = resolveLifecyclePolicy(spec, reuseSandboxId !== undefined)
  if (retain || (reuseSandboxId !== undefined && isSandboxRetained(reuseSandboxId))) {
    lifecyclePolicy.teardown = "pause"
  }

  // AIP-36 `env.passthrough` / `env.auth.state.env` — the only env-var
  // slugs a spec actually declares today (see PLAN §4 AMENDMENT: no
  // provider-required-secrets surface exists on `SandboxProviderHandle`
  // yet, so this is the full slug set).
  const passthrough = spec.env?.passthrough ?? []
  const authEnv = spec.env?.auth?.state?.env ?? []
  const declaredSlugs = new Set([
    ...passthrough,
    ...authEnv,
    ...credentialRefs.keys(),
    ...(hasGitToken ? [GH_TOKEN_ENV] : []),
  ])
  // `join.tokenEnv` — sugar over `env.passthrough` for the auto-join case:
  // forward a single host env var (a join-token URL) into the box under the
  // same name. Unlike an explicit `env.passthrough` entry, a missing value
  // must be a no-op rather than a boot failure (many hosts — e.g. a fork's
  // CI run with no `AGENTPROTO_JOIN` secret — never set it), so it's only
  // added to the strict slug set (which fails loudly on an unresolvable
  // slug, see `resolveSandboxSecretsEnv`) once confirmed resolvable —
  // mirroring the `env.autoPassthrough` probe in `withSandboxAuthAutoPassthrough`.
  const joinTokenEnv = spec.join?.tokenEnv
  if (joinTokenEnv && !declaredSlugs.has(joinTokenEnv)) {
    const resolvable = (await resolveSecret(joinTokenEnv)) !== null
    if (resolvable) declaredSlugs.add(joinTokenEnv)
  }
  const slugs = Array.from(declaredSlugs)

  let host: SandboxAgentSessionHost
  let retainedBootId: string | undefined
  const resolvedSecrets: string[] = []
  try {
    host = await createSandboxAgentSessionHost({
      provider: handle.provider,
      spec: serveSpec,
      isSandboxRetained,
      onRetainedSandboxReleased: releaseSandboxRetention,
      ...(retain ? {
        onRetainedSandboxCreated: (sandboxId: string) => {
          retainedBootId = sandboxId
          retainSandbox(sandboxId)
          recordSandboxBoot({
            sandboxId,
            provider: providerSlug,
            state: "booted",
            ...(opts.sessionId ? { originSessionId: opts.sessionId } : {}),
            ...(opts.label ? { label: opts.label } : {}),
          })
        },
      } : {}),
      ...(reuseSandboxId !== undefined ? { sandboxId: reuseSandboxId } : {}),
      // AMENDMENT — do NOT default to `process.env`: always pass an
      // explicit resolver backed by the host's own secrets broker
      // (`mcp/credential-deps.ts`'s `resolveSandboxSecret`, the same DI
      // seam `resolveMcpCredentialHeaders` above uses), never the bare
      // `defaultProcessEnvResolver` fallback `@agentproto/sandbox` would
      // otherwise apply when `resolver` is omitted.
      secrets: {
        slugs,
        resolver: async slug => {
          const value = await resolveSecret(slug)
          if (value !== null) resolvedSecrets.push(value)
          return value
        },
      },
      // The daemon's own log stream: one line per provider boot phase, so a
      // slow create/running/daemon-healthy boot is traceable from
      // `daemon.log` instead of silent until it fails.
      // The session row shows them too while it is still `starting`, masked.
      log: (line: string) => {
        console.warn(line)
        const notice = bootNotice(line, [...resolvedSecrets, ...secretValuesOf(serveSpec.config, process.env)])
        if (notice !== undefined) opts.onNotice?.(`[sandbox] ${notice}`)
      },
      ...(opts.signal ? { signal: opts.signal } : {}),
      // An `egressIp: "auto"` computer box picks a pool slot whose address is
      // not cooling down for this model; other providers ignore it.
      ...(opts.model ? { egressHealth: egressHealthLedger.view(opts.model) } : {}),
      ...(opts.capacityWaitBudgetMs !== undefined ? { capacityWaitBudgetMs: opts.capacityWaitBudgetMs } : {}),
    })
  } catch (err) {
    // Every slot address is cooling down for this model: nothing was booted,
    // so a placement ladder can advance without paying for a box.
    if (isSandboxEgressAllCoolingError(err)) {
      return {
        ok: false,
        code: "sandbox_egress_all_cooling",
        message: `agent_start: ${err.message}`,
        details: { model: err.model, slots: err.slots },
      }
    }
    // Two DISJOINT failure shapes, both needing a ledger stamp — see
    // `createSandboxAgentSessionHost`: it raises `SandboxHostBootFailedError`
    // only once `connect()`/`boot()` has already SUCCEEDED (the box exists,
    // the daemon connection on top of it didn't), whereas a box-gone
    // sentinel comes out of `connect()` itself. They can never both hold,
    // so these stay two independent checks rather than a precedence order.

    // A provider not-found on reconnect is a BOX DEATH, not a flaky
    // transport error: flip the ledger row to "gone" (via the liveness
    // stamp) instead of leaving the phantom paused/connected entry —
    // `isSandboxBoxGoneError` is the portability sentinel providers raise
    // (e2b: SandboxNotFoundError → SandboxBoxGoneError). Best-effort.
    if (reuseSandboxId !== undefined && isSandboxBoxGoneError(err)) {
      recordSandboxLiveness(reuseSandboxId, false)
    }
    // The box existed at failure time — `@agentproto/sandbox` reaped it
    // (paused for a reuse whose provider supports pause, killed
    // otherwise) before throwing. Stamp the ledger with the outcome so
    // the box never outlives this failed spawn unaccounted-for
    // (`sandbox gc` selects on exactly these rows).
    if (err instanceof SandboxHostBootFailedError) {
      // AIP-36 shared-box amendment — on a FAILED ATTACH, this session
      // leaves the refcount even though it never finished booting (the
      // boot-time `attachedSessions` stamp never ran, but `@agentproto/
      // sandbox`'s own cleanup DID — it reaped the shared box: paused for
      // a reuse whose provider supports pause, killed otherwise).
      const survivorsAfterFailedAttach =
        opts.sessionId !== undefined && reuseSandboxId !== undefined
          ? recordSessionDetach(err.sandboxId, opts.sessionId).length
          : 0
      // The box existed at failure time — `@agentproto/sandbox` reaped it
      // (paused for a reuse whose provider supports pause, killed
      // otherwise) before throwing. Stamp the ledger with the outcome so
      // the box never outlives this failed spawn unaccounted-for
      // (`sandbox gc` selects on exactly these rows). Survivors keep the
      // refcount only for a PAUSED box they can `reuse`-attach back onto —
      // a KILLED box is dead for everyone, so the full clear stands.
      const keepForSurvivors = err.cleanedUp === "paused" && survivorsAfterFailedAttach > 0
      markFailedBootLedger({
        sandboxId: err.sandboxId,
        provider: failedBootProvider(err, providerSlug),
        // Cleanup failed: the box may still be running and no boot row exists
        // yet — record it as "booted" (with its origin session) so GC can see
        // and reap it instead of leaving a forgotten box.
        state: err.cleanedUp === "failed" ? "booted" : err.cleanedUp,
        keepAttachedSessions: keepForSurvivors,
        ...(opts.sessionId ? { originSessionId: opts.sessionId } : {}),
        ...(opts.label ? { label: opts.label } : {}),
        ...(boxCwd ? { cwd: boxCwd } : {}),
      })
    }
    const retainedPauseFailed = (err as { retainedPauseFailed?: unknown }).retainedPauseFailed === true
    if (isSandboxBootCancelledError(err)) {
      // The provider should have reclaimed its own box. If it handed us the
      // id, stamp the ledger too so a provider that could not finish the
      // cleanup still leaves a GC-able row instead of a silent orphan.
      const boxId = err.sandboxId
      // A reused box that other sessions are still attached to is theirs.
      const shared =
        reuseSandboxId !== undefined && opts.sessionId !== undefined && !!boxId &&
        recordSessionDetach(boxId, opts.sessionId).length > 0
      if (typeof boxId === "string" && boxId !== "" && !retainedPauseFailed && !shared) {
        const provider = failedBootProvider(err, providerSlug)
        const concrete = provider === providerSlug ? handle : await opts.resolveSandboxProvider(provider).catch(() => null)
        // No handle for the box's own provider: ask no other one, which would
        // answer "unknown box" and pass for gone.
        markFailedBootLedger({
          sandboxId: boxId,
          provider,
          state: isSandboxRetained(boxId)
            ? "paused"
            : concrete
              ? await settleCancelledBox(concrete.provider, boxId, reuseSandboxId !== undefined)
              : "booted",
          ...(opts.sessionId ? { originSessionId: opts.sessionId } : {}),
          ...(opts.label ? { label: opts.label } : {}),
          ...(boxCwd ? { cwd: boxCwd } : {}),
        })
      }
      return {
        ok: false,
        code: "sandbox_boot_cancelled",
        message:
          `agent_start: sandbox boot cancelled (provider "${providerSlug}") because the ` +
          "session was ended while it was still starting",
      }
    }
    if (retainedBootId !== undefined && isSandboxRetained(retainedBootId) && !retainedPauseFailed) {
      // The provider paused the retained box before rethrowing; stamp the
      // callback-created row so the ledger reflects the real state. A failed
      // pause leaves the callback row at "booted" (GC-able via originSessionId).
      markFailedBootLedger({
        sandboxId: retainedBootId,
        provider: providerSlug,
        state: "paused",
        ...(opts.label ? { label: opts.label } : {}),
        ...(boxCwd ? { cwd: boxCwd } : {}),
      })
    }
    return reuseSandboxId !== undefined
      ? {
          ok: false,
          code: "sandbox_reconnect_failed",
          message:
            `agent_start: sandbox reconnect failed (provider "${providerSlug}", sandbox ` +
            `"${reuseSandboxId}") — ${err instanceof Error ? err.message : String(err)}`,
        }
      : isDeviceOfflineError(err)
        ? { ok: false, code: "device_offline", message: `agent_start: ${err.message}` }
        : {
          ok: false,
          code: "sandbox_boot_failed",
          message:
            `agent_start: sandbox boot failed (provider "${providerSlug}") — ` +
            `${err instanceof Error ? err.message : String(err)}`,
          // The provider's own typed code (capacity, overflow refused, egress
          // slot exhausted, ...), so a placement ladder records why a rung was
          // skipped without matching the message.
          ...(bootErrorClass(err) ? { details: { errorClass: bootErrorClass(err) } } : {}),
        }
  }

  // A composite provider (`auto`) reports the backend that actually produced
  // the box; a plain provider leaves it undefined and the requested slug IS
  // the provider. Everything recorded from here on (ledger row, descriptor,
  // command preview) uses the ACTUAL provider.
  const actualProvider = host.provider ?? providerSlug

  // PLAN-D1 §1 — stamp the box into the sandbox ledger. "connected" for a
  // reuse (the box already existed), "booted" for a fresh boot. `expiresAt`
  // rides the one expiry the daemon actually knows at boot: the spec's
  // `lifecycle.pause_after_idle` window. Best-effort — `recordSandboxBoot`
  // never throws.
  recordSandboxBoot({
    sandboxId: host.sandboxId,
    provider: actualProvider,
    state: reuseSandboxId !== undefined ? "connected" : "booted",
    ...(opts.keepAlive !== undefined ? { keepAlive: opts.keepAlive } : {}),
    // AIP-36 shared-box refcount: the attaching session joins
    // `attachedSessions` in the same write (the boot stamp lands before the
    // session id exists — `recordSandboxOrigin` covers that case).
    ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
    ...(opts.label ? { label: opts.label } : {}),
    ...(boxCwd ? { cwd: boxCwd } : {}),
    ...(credentialRefs.has(GIT_TOKEN_ENV) && opts.workspace
      ? { gitTokenWorkspace: opts.workspace.slug }
      : {}),
    ...(lifecyclePolicy.pauseAfterIdleMs !== undefined
      ? { expiresAt: new Date(Date.now() + lifecyclePolicy.pauseAfterIdleMs).toISOString() }
      : {}),
  })

  // AIP-36 shared-box amendment — a FAILED boot/setup of an attaching
  // session is a DETACH, not a teardown: when other sessions are still
  // attached, their box must be neither stopped nor paused (R2). Detach
  // THIS session from the ledger row; returns true when survivors remain
  // (the box is theirs), false when the caller should tear the box down
  // and stamp the terminal state as before. Best-effort.
  const detachOnBootFailure = async (): Promise<boolean> => {
    if (!opts.sessionId) return false
    return recordSessionDetach(host.sandboxId, opts.sessionId).length > 0
  }

  /** The session was killed while still `starting`: tear the box down through
   *  the same path a failed boot uses and report a typed cancellation, so no
   *  descriptor is ever registered for it. */
  const cancelBoot = async (): Promise<SandboxBootResult> => {
    if (!(await detachOnBootFailure()) && !(await releaseSandboxAfterFailure(host))) {
      markFailedBootLedger({
        sandboxId: host.sandboxId,
        provider: actualProvider,
        state: "booted",
        ...(opts.sessionId ? { originSessionId: opts.sessionId } : {}),
        ...(opts.label ? { label: opts.label } : {}),
        ...(boxCwd ? { cwd: boxCwd } : {}),
      })
    }
    return {
      ok: false,
      code: "sandbox_boot_cancelled",
      message:
        `agent_start: sandbox boot cancelled (provider "${providerSlug}", sandbox ` +
        `"${host.sandboxId}") because the session was ended while it was still starting`,
    }
  }
  const bootCancelled = (): boolean => opts.signal?.aborted === true
  if (bootCancelled()) return cancelBoot()

  // Preflight: the box is up and healthy, nothing has been set up in it and no
  // agent runs yet. Runs before the workspace checkout so a placement that
  // cannot work is dropped in seconds, not after a clone.
  if (preflightIds.length > 0) {
    if (!host.exec) {
      bootWarnings.push(
        `agent_start: preflight ${preflightIds.join(", ")} skipped, provider "${actualProvider}" cannot run commands in the box`,
      )
    } else {
      // `host.exec` exists, so the probes that can speak for this spawn run now. The box's
      // credentials reach it through its own `agent_start` (`host.start`), never through its
      // environment, so a `postlaunch` probe would call the model unauthenticated and veto a
      // healthy placement: those are skipped, visibly. A `prelaunch` probe (installed
      // tooling, a per-IP cap no key changes) runs either way.
      //
      // Seam for the future postlaunch execution path: running a `postlaunch` probe on an
      // authed spawn needs the started box session rather than `host.exec`. It would have to
      // wait for `host.start` (and its credentials), prompt the started session through
      // the sessions registry's `sendPrompt`, classify the reply, tear the box down on `ko`
      // the same way a failed prelaunch does, and let a placement ladder move to the next
      // rung on
      // `sandbox_preflight_failed`. Until that exists, the probe is skipped here.
      //
      // Exception: `model-answers` on a FREE preset runs before the agent starts even on an
      // authenticated spawn -- exactly the spawn that most needs it, since the
      // free-tier cap is keyed on the egress IP (and the account × model pair)
      // and a fresh box does not guarantee a fresh IP. It is handed the spawn's own
      // key, for that one command; an access a command cannot reproduce skips it.
      // A zero LIST PRICE is only a hint about the target, so an `auth` refusal from
      // this probe is read as inconclusive, never as a failed placement.
      const access = opts.blindSecrets && opts.auth ? null : modelProbeAccess(opts.auth, opts.model)
      const freeTarget = isZeroCostModel(opts.model)
      const runnable = preflightIds.filter(id => {
        const phase = preflightRegistry.get(id)?.phase ?? "prelaunch"
        if (phase === "prelaunch" || !opts.auth) return id !== MODEL_ANSWERS_PROBE_ID || access !== null
        return id === MODEL_ANSWERS_PROBE_ID && freeTarget && access !== null
      })
      for (const id of preflightIds) {
        if (!runnable.includes(id)) {
          bootWarnings.push(
            `agent_start: preflight ${id} skipped, the spawn carries credentials a postlaunch probe cannot present before the agent starts`,
          )
        }
      }
      const run = await runSandboxPreflight(
        runnable,
        {
          exec: host.exec,
          ...(access?.env ? { modelEnv: access.env } : {}),
          adapter: opts.adapter,
          ...(opts.model ? { model: opts.model } : {}),
          ...(handle.defaultCwd ? { cwd: handle.defaultCwd } : {}),
          ...(host.egressIp?.publicIp ? { egressIp: host.egressIp.publicIp } : {}),
        },
        { registry: preflightRegistry, ...(opts.preflightTimeoutMs !== undefined ? { timeoutMs: opts.preflightTimeoutMs } : {}) },
      )
      for (const o of run.outcomes) {
        if (o.verdict === "unknown") bootWarnings.push(`agent_start: preflight "${o.probe}" inconclusive: ${o.detail}`)
      }
      if (
        run.failed &&
        host.egressIp?.publicIp &&
        opts.model &&
        isEgressHealthErrorClass(run.failed.errorClass)
      ) {
        egressHealthLedger.mark({
          publicIp: host.egressIp.publicIp,
          model: opts.model,
          errorClass: run.failed.errorClass,
          slot: host.egressIp.id,
          source: `preflight:${run.failed.probe}`,
        })
      }
      const authRefusal =
        opts.auth !== undefined && run.failed?.probe === MODEL_ANSWERS_PROBE_ID && run.failed.errorClass === "auth"
      if (run.failed && !authRefusal) {
        console.warn(
          `[sandbox] boot: preflight "${run.failed.probe}" failed (${actualProvider} ${host.sandboxId}` +
            `${host.egressIp?.publicIp ? `, egress ${host.egressIp.publicIp}` : ""}): ${run.failed.detail}`,
        )
        // Same teardown as a failed workspace setup: survivors keep a shared
        // box, a reused box is paused so it stays reconnectable, a fresh one dies.
        if (!(await detachOnBootFailure())) {
          await releaseSandboxAfterFailure(host, reuseSandboxId !== undefined)
        }
        return preflightFailedResult(
          { ...run, failed: run.failed },
          {
            provider: actualProvider,
            sandboxId: host.sandboxId,
            ...(host.egressIp?.publicIp ? { egressIp: host.egressIp.publicIp } : {}),
          },
        )
      }
      if (authRefusal && run.failed) {
        bootWarnings.push(
          `agent_start: preflight "${run.failed.probe}" inconclusive on a credentialed spawn: ${run.failed.detail}`,
        )
      }
      if (bootCancelled()) return cancelBoot()
    }
  }

  let deliveryTarget: SandboxDeliveryTarget | undefined
  const deliverySessionId = opts.sessionId
  const boxExec = host.exec
  const boxReadFile = host.readFile
  let tarTarget: TarCheckpointTarget | undefined
  const bootNotices: string[] = []
  if (opts.tarWorkspace && !workspacePlan && handle.defaultCwd && deliverySessionId) {
    const tar = await setupTarWorkspace({
      ...(boxExec ? { exec: boxExec } : {}),
      ...(boxReadFile ? { readFile: boxReadFile } : {}),
      ...(host.writeFile ? { writeFile: host.writeFile } : {}),
      homeDir: handle.defaultCwd,
      slug: opts.tarWorkspace.slug,
      sessionDir: sessionTranscriptDir(deliverySessionId),
      ...(opts.tarWorkspace.restoreFrom ? { restoreFrom: opts.tarWorkspace.restoreFrom } : {}),
    })
    if (!tar.ok) {
      if (await detachOnBootFailure()) {
        return {
          ok: false,
          code: "sandbox_workspace_setup_failed",
          message: `agent_start: restoring workspace "${opts.tarWorkspace.slug}" in the sandbox failed — ${tar.message}`,
        }
      }
      await releaseSandboxAfterFailure(host, reuseSandboxId !== undefined)
      return {
        ok: false,
        code: "sandbox_workspace_setup_failed",
        message: `agent_start: restoring workspace "${opts.tarWorkspace.slug}" in the sandbox failed — ${tar.message}`,
      }
    }
    bootNotices.push(...tar.notices)
    if (tar.target) {
      tarTarget = tar.target
      boxCwd = tar.target.dir
    }
  }
  if (workspacePlan && opts.workspace) {
    const slug = opts.workspace.slug
    const failSetup = async (message: string, step?: string): Promise<SandboxBootResult> => {
      // A reused box may hold earlier sessions' unpushed work: keep it
      // reconnectable (pause) rather than kill it, as the reconnect-failure
      // path does.
      // AIP-36 shared-box: survivors keep the box — detach only.
      if (!(await detachOnBootFailure())) {
        await releaseSandboxAfterFailure(host, reuseSandboxId !== undefined)
      }
      return {
        ok: false,
        code: "sandbox_workspace_setup_failed",
        message,
        ...(step ? { details: { step } } : {}),
      }
    }
    if (!boxExec) {
      return failSetup(
        `agent_start: sandbox provider "${providerSlug}" cannot run commands in the box, so workspace ` +
          `"${slug}" cannot be checked out from its remote.`,
      )
    }
    const setup = await runSandboxWorkspaceSetup(boxExec, workspacePlan)
    if (!setup.ok) {
      return failSetup(
        `agent_start: checking out workspace "${slug}" in the sandbox failed at "${setup.step}" — ${setup.message}`,
        setup.step,
      )
    }
    if (workspacePlan.branch) {
      deliveryTarget = {
        checkoutDir: workspacePlan.checkoutDir,
        branch: workspacePlan.branch,
        baseSha: setup.baseSha,
      }
    }
  }

  // One daemon-log line per boot phase, with the box id once known. The
  // provider logs create/running/daemon-healthy itself; the workspace and
  // agent phases live here.
  console.warn(`[sandbox] boot: workspace ready (${actualProvider} ${host.sandboxId})`)

  if (opts.boxCwdRequest !== undefined && handle.defaultCwd) {
    const landed = resolveBoxCwdRequest({
      requested: opts.boxCwdRequest,
      base: boxCwd,
      homeDir: workspacePlan?.homeDir ?? handle.defaultCwd,
    })
    boxCwd = landed.cwd
    if (landed.warning) bootWarnings.push(landed.warning)
  }

  // A fresh-box restart's saved conversation store: put it back at the SAME
  // path the dead box keyed it by, AFTER the code is restored and BEFORE the
  // adapter starts — the resume below (`resumeSessionId`) resolves the
  // conversation out of exactly this dir. A restore failure only notices:
  // the spawn proceeds and the adapter starts blank (today's behaviour),
  // because a missing conversation must never fail the restart itself.
  if (opts.adapterStoreRestore) {
    const restored = await restoreAdapterStore({
      ...(host.writeFile ? { writeFile: host.writeFile } : {}),
      ...(boxExec ? { exec: boxExec } : {}),
      archivePath: opts.adapterStoreRestore.restoreFrom,
    })
    if (restored.ok) {
      bootNotices.push(`restored the adapter conversation store (${restored.bytes} bytes)`)
    } else {
      bootNotices.push(`could not restore the adapter conversation store — ${restored.message}`)
    }
  }

  // BOX-LOGIN BRIDGE — upload the redacted copy of this file-based login into
  // the box BEFORE its own `agent_start` verifies one is present (the box's
  // fail-loud `verifyLocalLoginPresent` runs inside `host.start()`). Every
  // guard that fails here DEGRADES to today's behavior: no copy is written,
  // `loginFile` is never stamped, and the box verifies its own login exactly
  // as it does now — never a silent unauthenticated spawn. A device box is
  // excluded outright: its filesystem belongs to another machine, so a
  // host-side home path means nothing there.
  let boxLoginUpload: { boxPath: string; digest: string } | undefined
  let refreshBoxLogin: (() => Promise<BoxLoginRefreshOutcome>) | undefined
  if (opts.boxLogin && opts.auth?.mode === "subscription" && handle.defaultCwd && host.writeFile && !isDeviceBox) {
    const decl = opts.boxLogin
    const writeFile = host.writeFile
    const uploaded = await uploadBoxLoginCopy({
      decl,
      homeDir: handle.defaultCwd,
      writeFile,
      ...(opts.hostLoginHome !== undefined ? { hostLoginHome: opts.hostLoginHome } : {}),
    })
    if (uploaded.ok) {
      boxLoginUpload = { boxPath: uploaded.boxPath, digest: uploaded.digest }
      refreshBoxLogin = createBoxLoginRefresher({
        decl,
        path: uploaded.boxPath,
        read: () => readHostLoginJson(decl, opts.hostLoginHome),
        write: writeFile,
        digest: uploaded.digest,
      })
    } else {
      // Named file, never a token — see `uploadBoxLoginCopy`'s message rules.
      bootNotices.push(uploaded.message)
    }
  }

  // `omitCwdWhenImplicit` (device sandbox — see that field's doc): the
  // caller passed no explicit cwd, so don't forward the HOST's own
  // resolved `boxCwd` (fallback workspace/worktree path) into a box whose
  // filesystem is a whole other machine's — omit `cwd` entirely and let
  // the box's own `agent_start` apply its normal default-cwd resolution,
  // same as an ordinary non-sandboxed local spawn.
  //
  // A remote provider with no `defaultCwd` and no `omitCwdWhenImplicit`
  // declaration is also not the host filesystem (only the built-in `local`
  // passthrough is). Forwarding the host's fallback cwd into such a box would
  // reuse a host path inside the VM and fail with a missing-cwd error, so omit
  // it and let the box resolve its own default workspace directory.
  const remoteFilesystemWithoutDefault = !handle.defaultCwd && providerSlug !== "local"
  const omitCwd =
    !opts.explicitCwd &&
    opts.boxCwdRequest === undefined &&
    (handle.omitCwdWhenImplicit === true || remoteFilesystemWithoutDefault)
  // A `device:<fp>` spawn crosses the E2E host channel — the one spawn path
  // where a flapping transport is common enough to warrant ONE automatic
  // retry (see `startDeviceSessionWithRetry`). Every other provider (local,
  // e2b, Box, …) keeps the exact single-attempt behaviour.
  const deviceTarget = deviceTargetOf(opts.sandbox)
  let remoteSessionId: string
  let resolvedCwd = boxCwd
  // PARENT RELAY: mint the short-lived, single-session-scoped relay token
  // and forward the REMOTE parent into the box's own `agent_start` so a
  // session running INSIDE the box can report up to its host parent (the
  // parent lives in the HOST registry, so the box row has no local
  // `parentSessionId` (see `docs/lineage-handover.md`). Only possible when
  // the operator configured a relay URL reachable FROM the box; without one
  // nothing is forwarded and the box's `message_parent` keeps today's clear
  // "no recorded parent" error.
  const relayMint = mintRelayForBox(opts.parentRelay)
  const remoteParent = relayMint?.remoteParent
  const credentialRelay = relayMint?.credentialRelay
  const revokeRelayGrant = (): void => {
    if (relayMint) revokeParentRelayGrant(relayMint.token)
  }
  let boxResumeVia: string | undefined
  let boxSpawnEnforcedPostures: string[] | undefined
  let boxModel: string | undefined
  let modelApplyRejection: AgentSessionLike["modelApplyRejection"]
  if (bootCancelled()) {
    revokeRelayGrant()
    return cancelBoot()
  }
  const agentStartStartedAt = Date.now()
  try {
    const startArgs = {
      adapter: opts.adapter,
      ...(opts.resumeSessionId ? { resumeSessionId: opts.resumeSessionId } : {}),
      ...(omitCwd ? {} : { cwd: boxCwd }),
      // Issue #1647 — DEVICE-BRIDGE ONLY: forward an EXPLICIT
      // caller-supplied `workspaceSlug` to the target daemon's own
      // `agent_start`, marked as arriving over the device bridge so the
      // target resolves it against ITS registry and fails loudly
      // (`device_bridge_workspace_unknown`) when it can't — never
      // silently falling back to its active workspace. The device
      // provider is the ONLY provider where a "workspace" means the
      // remote machine's own registry, so no other provider gets this
      // field; a same-machine provider (e2b/local) is untouched.
      ...(isDeviceSandboxTarget(opts.sandbox) && opts.workspaceSlug !== undefined
        ? { workspaceSlug: opts.workspaceSlug, deviceBridge: true }
        : {}),
      ...(opts.mcpServers ? { mcpServers: toMcpServerMounts(opts.mcpServers) } : {}),
      ...(opts.model ? { model: opts.model } : {}),
      ...(opts.route ? { route: opts.route } : {}),
      ...(opts.effort ? { effort: opts.effort } : {}),
      ...(opts.posture !== undefined ? { posture: opts.posture } : {}),
      ...(opts.label ? { label: opts.label } : {}),
      // BOX-LOGIN BRIDGE — stamp the marker ONLY on a copy that actually
      // landed in the box (`boxLoginUpload`), so the box's own fail-loud
      // verify is skipped exactly when (and only when) the file is there.
      ...(opts.auth
        ? { auth: boxLoginUpload ? { ...opts.auth, loginFile: true } : opts.auth }
        : {}),
      // Nested orchestration — the forwarded `orchestrator` request (see the
      // opts comment above): the box daemon mints the scope and mounts
      // /mcp/orchestrator on its own loopback, reachable inside the box.
      ...(opts.orchestrator !== undefined ? { orchestrator: opts.orchestrator } : {}),
      // ROLE FORWARD — the host-resolved spawn-time role (see the opts
      // comment): the box daemon applies the same delegation gate
      // (`?denyTools=` on ITS OWN daemon self-mount) and role defaults the
      // host would have, so an executor's role is enforced consistently
      // wherever the spawn runs — no re-resolution-from-nothing box-side.
      ...(opts.role !== undefined ? { role: opts.role } : {}),
      // PARENT RELAY: the REMOTE parent (host relay) block; see the
      // `remoteParent` mint above.
      ...(remoteParent ? { remoteParent } : {}),
      // CREDENTIAL RELAY: the same grant, for a box orchestrator's nested
      // spawns (see `credential-relay.ts`).
      ...(credentialRelay ? { credentialRelay } : {}),
      // BLIND SECRETS: fakes + relay proxy + public CA only; never a real value.
      ...(opts.blindSecrets ? { blindSecrets: opts.blindSecrets } : {}),
    }
    if (opts.beforeAgentStart) await opts.beforeAgentStart()
    const remoteDesc =
      deviceTarget !== undefined
        ? await startDeviceSessionWithRetry(host, startArgs, deviceTarget)
        : await startWithinBudget(host.start(startArgs), opts.agentStartTimeoutMs)
    remoteSessionId = remoteDesc.id
    console.warn(`[sandbox] boot: agent started (${actualProvider} ${host.sandboxId}, session ${remoteSessionId})`)
    if (bootCancelled()) {
      revokeRelayGrant()
      return cancelBoot()
    }
    boxSpawnEnforcedPostures = boxSpawnEnforcedPosturesOf(remoteDesc)
    boxModel = boxModelOf(remoteDesc)
    // The box runs another model than the one it was sent: the caller records it
    // and warns, exactly as for a local session (`modelApplyMismatch`).
    modelApplyRejection = boxModelApplyRejection(remoteDesc)
    // The box resolves its own harness. Relay that harness's deprecation
    // while keeping warnings about the host's internal request in the box.
    const remoteWarnings = (remoteDesc as { warnings?: unknown }).warnings
    if (Array.isArray(remoteWarnings)) {
      const prefix = harnessDeprecationPrefix(opts.adapter)
      for (const warning of remoteWarnings) {
        if (typeof warning === "string" && warning.startsWith(prefix)) {
          bootWarnings.push(warning)
        }
      }
    }
    // The box reports `resumeVia` only when its own adapter actually
    // rehydrated the requested conversation (`resumeSessionId` above) —
    // surfaced on the boot result so the caller can keep the host
    // descriptor's resume honesty (`""` + digest fallback on a blank).
    if (typeof (remoteDesc as { resumeVia?: unknown }).resumeVia === "string") {
      boxResumeVia = (remoteDesc as { resumeVia: string }).resumeVia || undefined
    }
    if (omitCwd && remoteDesc.cwd) resolvedCwd = remoteDesc.cwd
  } catch (err) {
    // The box was fully booted but its own `agent_start` failed — reap the
    // box (kill: it holds nothing of value) and mark the ledger so the
    // failure is never a silent orphan. AIP-36 shared-box: survivors keep
    // the box — detach only.
    // Log the failure here: this path used to be invisible in daemon.log, so
    // a cold-box timeout looked like a spawn that simply vanished (2026-10-29).
    console.warn(
      `[sandbox] boot: agent_start failed (${actualProvider} ${host.sandboxId}, ` +
        `adapter ${opts.adapter}, ${Date.now() - agentStartStartedAt}ms): ` +
        `${err instanceof Error ? err.message : String(err)}`,
    )
    // The box is about to be destroyed and its own daemon log with it, so
    // pull what shows why the adapter never started while it still exists.
    if (boxExec) {
      const diagnostics = await boxStartDiagnostics(boxExec)
      if (diagnostics) {
        console.warn(`[sandbox] boot: box diagnostics (${actualProvider} ${host.sandboxId}):\n${diagnostics}`)
      }
    }
    // PARENT RELAY: the boot never completed, so the relay grant minted
    // above is dead on arrival - revoke it instead of leaving a live token
    // behind for a box session that will never exist.
    revokeRelayGrant()
    if (!(await detachOnBootFailure())) {
      await releaseSandboxAfterFailure(host)
    }
    // A device spawn whose E2E channel never came up (after the retry) is a
    // transport failure, not the host daemon rejecting the adapter — surface
    // it as its own 4xx (see `http-server.ts`) so a caller gets an actionable
    // "channel may be flapping" instead of a generic 500.
    if (err instanceof AutomaticAccessPending) throw err
    if (err instanceof DeviceSpawnUnreachableError) {
      return {
        ok: false,
        code: "device_spawn_unreachable",
        message: err.message,
        details: { target: err.target, attempts: err.attempts },
      }
    }
    const errMsg = err instanceof Error ? err.message : String(err)
    const missingCwd =
      (opts.explicitCwd || opts.boxCwdRequest !== undefined) && providerSlug !== "local"
        ? errMsg.match(/cwd '([^']+)' does not exist/)
        : null
    if (missingCwd) {
      const dir = missingCwd[1] ?? boxCwd
      const defaultDir = workspacePlan?.checkoutDir ?? tarTarget?.dir ?? handle.defaultCwd
      const defaultNote = defaultDir
        ? ` Omit \`cwd\` to use the sandbox's default workspace directory (${defaultDir}).`
        : handle.omitCwdWhenImplicit
          ? " Omit `cwd` to use the provider's default workspace directory."
          : " Omit `cwd` to use the sandbox's default workspace directory."
      return {
        ok: false,
        code: "sandbox_cwd_invalid",
        message:
          `agent_start: cwd '${dir}' does not exist inside the "${providerSlug}" sandbox.${defaultNote}`,
      }
    }
    return {
      ok: false,
      code: "sandbox_proxy_failed",
      message:
        `agent_start: the sandbox's own agent_start failed for adapter "${opts.adapter}" — ` +
        `${errMsg}`,
      ...(err instanceof AgentStartTimeoutError
        ? { details: { errorClass: "sandbox_agent_start_timeout", timeoutMs: err.timeoutMs } }
        : {}),
    }
  }

  // WP3 — install + serve the requested app INSIDE the box, then hand the
  // public URL back on the result (the caller stamps it onto the descriptor).
  let appServe: SessionAppServeInfo | undefined
  let appGithubSync: AppGithubWorkspaceAtServe | undefined
  if (opts.appServe) {
    // The app-workspace token is resolved through the daemon's secrets
    // broker (never ambient `process.env`) — the same posture the box's own
    // boot secrets resolution uses above.
    const serve = await startSandboxAppServe(host, opts.appServe, {
      github: { resolveToken: resolveGithubWorkspaceTokenFromBroker },
    })
    if (!serve.ok) {
      // PARENT RELAY: the boot failed after the grant was minted - revoke
      // it (see the `agent_start` failure path above).
      revokeRelayGrant()
      if (!(await detachOnBootFailure())) {
        await releaseSandboxAfterFailure(host)
      }
      return {
        ok: false,
        code: "sandbox_app_serve_failed",
        message: `agent_start: ${serve.message}`,
      }
    }
    appServe = serve.appServe
    // A2 — the app's declared github workspace, pulled to the box by the
    // serve bootstrap; the push-at-close hook (when the declaration opts
    // in) reuses the same declaration.
    appGithubSync = serve.githubWorkspace
  }

  // A2 — opt-in push of the app's github workspace at session close (branch
  // + PR, never the base branch). Rides the proxy's `onBeforeTeardown` —
  // the last moment the box filesystem is reachable — composed with the
  // work-branch delivery hook when both exist; each swallows its own
  // failures, so a push miss never blocks the teardown or the delivery.
  const appGithubPushHook = appGithubSync
    ? createGithubWorkspacePushAtClose({
        sync: appGithubSync.sync,
        ...(boxExec ? { exec: boxExec } : {}),
        ...(deliverySessionId ? { sessionId: deliverySessionId } : {}),
      })
    : undefined
  const trackedDeliveryOpts =
    deliveryTarget && boxExec && deliverySessionId && workspacePlan
      ? trackedSandboxDeliveryOpts({
          exec: boxExec,
          ...(boxReadFile ? { readFile: boxReadFile } : {}),
          target: deliveryTarget,
          outDir: sessionTranscriptDir(deliverySessionId),
          config: opts.checkpointConfig ?? resolveSandboxCheckpointConfig(undefined, undefined),
          baseRef: workspacePlan.baseRef,
          // The box session id the checkpoint's conversation-store
          // passenger is keyed by — the id this spawn's descriptor records
          // as `adapterSessionId` (the proxy's `sessionId`).
          adapterStore: { adapterSessionId: remoteSessionId, adapter: opts.adapter },
          // Stamps `Agentproto-Session:` trailers onto the session's
          // checkpoint commits — PR authorship attribution
          // (pr-provenance.ts `collectBranchAuthors`).
          ...(deliverySessionId ? { sessionId: deliverySessionId } : {}),
          ...(opts.onDelivery ? { onDelivery: opts.onDelivery } : {}),
          ...(opts.onCheckpoint ? { onCheckpoint: opts.onCheckpoint } : {}),
          ...(opts.onDeliveryTargetChanged ? { onTargetChanged: opts.onDeliveryTargetChanged } : {}),
        })
      : undefined
  const onBeforeTeardown = composeTeardownHooks(trackedDeliveryOpts?.onBeforeTeardown, appGithubPushHook)

  if (bootCancelled()) {
    revokeRelayGrant()
    return cancelBoot()
  }

  return {
    ok: true,
    agentSession: Object.assign(createSandboxAgentSessionProxy({
      host,
      remoteSessionId,
      lifecyclePolicy,
      // The box's own report of which postures its adapter enforces through
      // its isolated spawn config — absent from an older box daemon, which
      // then reads as advisory on the host (never over-claimed).
      ...(boxSpawnEnforcedPostures ? { spawnEnforcedPostures: boxSpawnEnforcedPostures } : {}),
      // BOX-LOGIN BRIDGE refresh — re-upload the copy when the HOST's login
      // file changes under a long-lived box (see `createBoxLoginRefresher`;
      // the proxy owns the throttle + closed/detached gate). Absent when the
      // boot-time upload never happened, so a degraded spawn stays degraded
      // instead of discovering a write path it never had.
      ...(refreshBoxLogin ? { refreshLoginFile: refreshBoxLogin } : {}),
      ledger: {
        sandboxId: host.sandboxId,
        provider: actualProvider,
        // AIP-36 shared-box refcount: `close()` detaches THIS session and
        // only kills the box when no other session is still attached.
        ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      },
      // A provider box outlives a host-daemon restart (shutdown detaches
      // instead of killing it, boot re-attaches). Device sandboxes keep the
      // old behavior: their box daemon is reached through a paired host.
      ...(deviceTarget === undefined ? { detachable: true } : {}),
      // Device spawns only: surface a first-turn failure's raw host line
      // (see `surfaceHostTurnErrors`).
      ...(deviceTarget !== undefined ? { surfaceHostTurnErrors: true } : {}),
      ...(onBeforeTeardown ? { onBeforeTeardown } : {}),
      // AIP-36 — on a shared box, a detaching session removes its own git
      // worktree of the shared clone (only when the final delivery pushed
      // everything; else the worktree stays and the removal says so).
      ...(workspacePlan?.sharedBox?.baseDir && deliveryTarget
        ? {
            worktreeTeardown: {
              baseDir: workspacePlan.sharedBox.baseDir,
              worktreeDir: deliveryTarget.checkoutDir,
              branch: deliveryTarget.branch,
              lockPath: workspacePlan.sharedBox.lockPath,
            },
          }
        : {}),
      ...(trackedDeliveryOpts?.checkpoint ? { checkpoint: trackedDeliveryOpts.checkpoint } : {}),
      // DISK GUARD — the guard's warning lands in the session's transcript
      // as a notice, the same channel the tar checkpoint's notices use.
      ...(opts.onNotice ? { onWarning: opts.onNotice } : {}),
      ...(tarTarget && deliverySessionId
        ? tarCheckpointProxyOpts({
            exec: boxExec,
            ...(boxReadFile ? { readFile: boxReadFile } : {}),
            target: tarTarget,
            outDir: sessionTranscriptDir(deliverySessionId),
            config: opts.checkpointConfig ?? resolveSandboxCheckpointConfig(undefined, undefined),
            ...(opts.onNotice ? { notify: opts.onNotice } : {}),
          })
        : {}),
      // A device target is another daemon reached over the E2E bridge, not
      // a box whose `/health` this host can probe directly.
      ...(deviceTarget === undefined ? { watchdog: {} } : {}),
    }), modelApplyRejection ? { modelApplyRejection } : {}),
    commandPreview: `sandbox:${actualProvider} → ${opts.adapter}`,
    sandboxId: host.sandboxId,
    cwd: resolvedCwd,
    provider: actualProvider,
    ...(host.choice ? { choice: host.choice } : {}),
    sandboxTeardown: lifecyclePolicy.teardown,
    ...(lifecyclePolicy.pauseAfterIdleMs !== undefined
      ? { pauseAfterIdleMs: lifecyclePolicy.pauseAfterIdleMs }
      : {}),
    ...(sessionHolder !== undefined
      ? { sandboxConfig: sandboxConfigForDescriptor(spec.config, sessionHolder) }
      : {}),
    ...(deliveryTarget ? { deliveryTarget } : {}),
    ...(bootNotices.length > 0 ? { notices: bootNotices } : {}),
    ...(bootWarnings.length > 0 ? { warnings: bootWarnings } : {}),
    ...(boxResumeVia ? { resumeVia: boxResumeVia } : {}),
    ...(boxModel ? { model: boxModel } : {}),
    // BOOTSTRAP P7a — the device provider resolves the paired host's REAL
    // fingerprint at boot (even for a name target); forward it so the
    // caller can stamp `hostFingerprint` on the descriptor.
    ...(host.device ? { deviceFingerprint: host.device.fingerprint } : {}),
    ...(host.egressIp?.publicIp ? { egressIp: { slot: host.egressIp.id, publicIp: host.egressIp.publicIp } } : {}),
    ...(host.ports && Object.keys(host.ports).length > 0 ? { sandboxPorts: host.ports } : {}),
    ...(appServe ? { appServe } : {}),
    // The proxy flattens the box's stream to text (documented limitation),
    // so cost/tokens/model never ride the event stream out of the box. Read
    // them back from the box daemon's own `session_usage` at each turn-end —
    // the same `readUsage` hook hermes uses for its state.db — so the HOST
    // descriptor (and every footer / session_usage built from it) carries
    // the amount the sandboxed session actually spent.
    ...(typeof host.usage === "function"
      ? {
          readUsage: async () => {
            // The harness's `SessionUsageSnapshot` type predates the cache
            // split, so it doesn't declare these fields — the box's answer
            // does carry them.
            const snap: RemoteUsageSnapshot = await host.usage!(remoteSessionId)
            return projectRemoteUsage(snap)
          },
        }
      : {}),
  }
}

