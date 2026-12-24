/** Module-level helpers shared by `spawnAgentSessionOnce` and its steps (moved out of `session-spawn.ts`, behaviour unchanged). */
import { type SessionsRegistry, type SessionDescriptor } from "../../sessions/contract.js"
import { announceNativeLines } from "../../approvals/native-lines/notes.js"
import { sessionTranscriptDir } from "../../transcripts/transcript-writer.js"
import type { OrchestratorScope } from "../../orchestration/orchestrator-gateway.js"
import { type AgentsMdResolution } from "../../agents-md.js"
import { isAbsolute, join } from "node:path"
import { type WorktreeRequest } from "../../git/isolation.js"
import { type SpawnAdmission } from "../../action-hooks/spawn-admission.js"
import type { SpawnAgentSessionInput, SpawnAgentSessionResult } from "../session-spawn.js"

/**
 * True when `p` (already absolute) sits inside `cwd` (or IS cwd). The
 * AGENTS.md read grant only ever covers paths OUTSIDE the session cwd —
 * inside-cwd files are already readable through the normal workspace
 * confinement, so granting them would be a no-op at best.
 */
export function isPathInsideCwd(p: string, cwd: string): boolean {
  return p === cwd || p.startsWith(cwd.endsWith("/") ? cwd : cwd + "/")
}


/**
 * The exact-file read grant backing an inherited AGENTS.md pointer
 * (session-spawn WP-R2): when the daemon's prompt tells the agent to read an
 * AGENTS.md that lives OUTSIDE its session cwd (pointer mode, cwd below the
 * git toplevel), the session's own workspace tools are confined to that cwd
 * and the read fails with `path … escapes the workspace` — an agent can
 * then never act on the very contract it was told to load first. The fix is
 * the narrowest grant that closes the gap: READ access to that one exact
 * file, threaded to the adapter through
 * `startSession({ additionalReadPaths })` (env + commandSandbox + the
 * mastra-agent toolset). No parent-dir exposure, no write access, no extra
 * sibling — inline mode needs nothing (content already in the prompt) and
 * absent mode has no file to grant.
 */
export function additionalReadPathsForAgentsMd(
  resolution: AgentsMdResolution,
  cwd: string,
): string[] | undefined {
  if (resolution.mode !== "pointer" || !resolution.path) return undefined
  const resolvedPath = resolution.path
  if (!isAbsolute(resolvedPath)) return undefined
  if (isPathInsideCwd(resolvedPath, cwd)) return undefined
  return [resolvedPath]
}


/** BOOTSTRAP P7a — the raw `device:<fp|name>` target a spawn pinned, when
 *  its sandbox is a paired device (bare-string or inline-spec form). The
 *  fallback `hostFingerprint` when the provider didn't resolve a real
 *  fingerprint (older runtime pieces): it stores the same idOrName string
 *  `HostRegistry.forwardHttp` accepts, so device_prompt/list reads that
 *  match on `fingerprint OR name` still resolve. */
export function deviceTargetFromSpec(
  sandbox: string | unknown,
): string | undefined {
  const slug = typeof sandbox === "string" ? sandbox : (sandbox as { provider?: string } | undefined)?.provider ?? ""
  if (!slug.startsWith("device:")) return undefined
  const target = slug.slice("device:".length).trim()
  return target.length > 0 ? target : undefined
}


/**
 * Retry-safety for the process-forking half of `agent_start`.
 *
 * Why: `agent_start` is a non-idempotent, side-effecting call (it forks a
 * real adapter process) exposed over MCP's at-least-once transport. A slow
 * or dropped response followed by a caller retry — measured in production as
 * two live agents, same label/cwd, 7.7s apart, sharing one working directory
 * for ~5 minutes before a human noticed — currently spawns TWO processes
 * with no way for the caller to detect it (the tool result only ever carries
 * the LAST spawn's id).
 *
 * The primary mechanism is deliberately CALLER-SUPPLIED (`idempotencyKey`),
 * not derived from request content (adapter+cwd+prompt+label hash). An
 * unconditional content hash was tried and rejected: this file's own test
 * suite exercises a legitimate orchestrator fan-out where two structurally-
 * identical `agent_start` calls (same adapter, cwd, no label/prompt) under
 * one caller scope are expected to spawn as TWO distinct sessions — the
 * second is meant to be rejected by the maxChildren quota check, not
 * silently answered with the first session's descriptor. Intentional
 * identical-looking concurrent spawns are a real, exercised pattern here
 * (see also `Workflow`'s `isolation: "worktree"`, which exists precisely
 * because same-cwd concurrent agents are sometimes wanted and sometimes
 * dangerous) — content alone, unconditionally, can't tell the two apart.
 *
 * WP-E (spawn-dedupe-default): omitting `idempotencyKey` is no longer a
 * byte-for-byte no-op. A guard that only works when a caller remembers to
 * ask for it is not a guard — the same argument `spawn.attach` already
 * settled for parent lineage (`config.ts`'s `SpawnConfig.attach` docblock)
 * — so by default (`spawn.dedupe: "always"`) the daemon now DERIVES an
 * implicit key from `label` + a hash of `prompt` when the caller supplies
 * none (`deriveImplicitIdempotencyKey`, `spawn-dedupe.ts`). This doesn't
 * reopen the fan-out rejection above: derivation requires a `label` to
 * produce anything at all, and the fan-out pattern this docblock protects
 * is unlabelled by construction (same adapter/cwd, no label/prompt) — so it
 * stays outside implicit dedup exactly as before. A `label`-bearing repeat
 * is the incident's actual shape (PR #803's independently-derived label+cwd
 * warning backstop below found the same boundary), not the fan-out pattern.
 * The caller's own declared intent (an explicit key) still always wins over
 * a derived guess, and a per-call `dedupe: false` opts back out entirely.
 *
 * Scope: guards only the actual fork + registry registration (the `try`
 * block below) — the one irreversible side effect. Pre-flight validation
 * (depth/quota/role checks) still re-runs for a deduped retry; those are
 * pure functions of current state, not side effects, so re-running them is
 * harmless. The one known gap: a retry that resolves `orchestrator: true`
 * still mints a fresh scope token via `buildOrchestratorMcp` before the
 * dedup check is reached, and that token is never bound (leaked) since the
 * retry returns the ORIGINAL session's descriptor — accepted as a narrower,
 * pre-existing-shape problem than the double-process bug this fixes.
 *
 * Window: a resolved (successful) claim is remembered for
 * `SPAWN_CLAIM_WINDOW_MS` so a same-key retry seconds later still hits it;
 * a FAILED claim is dropped immediately so a genuine post-error retry tries
 * fresh instead of replaying the same failure forever. Scoped per registry
 * instance (WeakMap) so independent daemons/tests never share a cache.
 *
 * Sizing `SPAWN_CLAIM_WINDOW_MS`: it must outlive the retry it exists to
 * absorb, not just "feel generous". The retry is provoked by the CALLER's
 * own idle/request timeout giving up on a slow-but-succeeding spawn and
 * trying again — measured in the incident this guards against at 300s (the
 * `agent-cli` driver's own default per-completion timeout,
 * `packages/driver/agent-cli/src/model.ts`'s `timeoutMs ?? 5 * 60 * 1000`,
 * is the same order of magnitude and the best first-party corroboration of
 * that figure). A resolved claim that's GC'd before that timeout even
 * fires is a guard that's already gone by the time the retry it was built
 * for shows up — exactly the gap the incident exposed at the old 30s
 * value. 10 minutes (2x the 300s timeout) covers the retry arriving the
 * instant the client's timer fires, plus slack for the retry's own network
 * transit and clock skew between caller and daemon, without being so long
 * that a stale claim starts looking like a memory leak.
 *
 * That alone would make the map's worst case "unboundedly many resolved
 * claims sitting for up to 10 minutes" under high spawn-rate idempotent
 * traffic — the same class of problem the original 30s GC existed to cap,
 * just with a longer fuse. `MAX_RESOLVED_CLAIMS` bounds it independently of
 * time: once resolved entries exceed the cap, the OLDEST-resolved are
 * evicted first (a size/LRU backstop), so a burst of distinct idempotency
 * keys can't grow the map without limit even inside the window.
 */
export const SPAWN_CLAIM_WINDOW_MS = 600_000


/**
 * Window for a claim staked by a DERIVED (implicit) key — see
 * `spawn-dedupe.ts` for how that key is built. Deliberately shorter than
 * `SPAWN_CLAIM_WINDOW_MS`, not just "shorter to be safe": an explicit
 * `idempotencyKey` is the caller's PROMISE that a same-key repeat within the
 * window is the same logical spawn, so it's sized to the full retry horizon
 * that promise needs to survive (see that constant's own docblock). An
 * implicit key is only a GUESS built from `label` + a prompt hash — nobody
 * told the daemon these two calls are the same spawn, it just noticed they
 * look alike. The retry this guards against still arrives on the same
 * client-timeout horizon as an explicit key's retry would (nothing about
 * being implicit changes WHEN a dropped-response retry fires) — so this
 * can't be cut down to "just cover an instant double-click" without missing
 * the exact incident-shaped retry the feature exists to catch. What
 * shrinking DOES buy: less time for a coincidence to happen. Every implicit
 * key is reachable from ANY caller that supplies a label and skips
 * `idempotencyKey` — a much wider, largely-unaudited surface than the
 * targeted opt-in explicit-key path — so a false-collision candidate
 * (automation that deliberately re-issues one label into one cwd with an
 * unchanged prompt, e.g. a periodic health-check spawn) has less time to
 * wander into the window before it's safely treated as a fresh spawn again.
 * 120s (2 minutes) is chosen as comfortably inside typical retry timers
 * (the 300s client default this repo has measured is still ~2.5x this
 * window away) while being short enough that a deliberately-repeated
 * automation run separated by anything more than a couple of minutes gets
 * its own session rather than reattaching to a stale one.
 */
export const IMPLICIT_SPAWN_CLAIM_WINDOW_MS = 120_000


/** Backstop on map growth, independent of `SPAWN_CLAIM_WINDOW_MS` — see the
 *  docblock above. Only resolved claims count against this; an in-flight
 *  claim is bounded by real concurrent spawn load, not by this cap. */
export const MAX_RESOLVED_CLAIMS = 1_000


export interface SpawnClaim {
  result: Promise<SpawnAgentSessionResult>
  /** Wall-clock time the claim settled successfully — undefined while
   *  still in-flight. Only set for `ok: true` results; see the docblock
   *  above for why a failure is dropped instead of cached. */
  resolvedAt?: number
  /** Eviction window for THIS claim, in ms. Defaults to
   *  `SPAWN_CLAIM_WINDOW_MS` (an explicit-key claim) when omitted; a claim
   *  staked from a derived implicit key sets `IMPLICIT_SPAWN_CLAIM_WINDOW_MS`
   *  instead — see that constant's docblock for why the two differ. */
  windowMs?: number
}


export const spawnClaimsByRegistry = new WeakMap<SessionsRegistry, Map<string, SpawnClaim>>()


export function claimsFor(registry: SessionsRegistry): Map<string, SpawnClaim> {
  let claims = spawnClaimsByRegistry.get(registry)
  if (!claims) {
    claims = new Map()
    spawnClaimsByRegistry.set(registry, claims)
  }
  return claims
}


/** Two independent eviction passes — see the sizing docblock above the two
 *  constants. Time first (a claim past its OWN `windowMs` — explicit and
 *  implicit claims share one map but carry different windows, see
 *  `SpawnClaim.windowMs` — is simply stale, regardless of map size), then a
 *  size/LRU pass over whatever resolved claims survive it. In-flight claims
 *  (`resolvedAt` undefined) are never touched by either pass — evicting one
 *  would let a retry that's still genuinely in-flight fork a second
 *  process, the exact bug this module exists to prevent. */
// Exported (only) so the eviction policy can be unit-tested directly against
// a synthetic map, instead of via a 1000+ real spawnAgentSession() calls.
export function gcSpawnClaims(claims: Map<string, SpawnClaim>, now: number): void {
  const resolved: [string, SpawnClaim][] = []
  for (const [k, claim] of claims) {
    if (claim.resolvedAt === undefined) continue
    const window = claim.windowMs ?? SPAWN_CLAIM_WINDOW_MS
    if (now - claim.resolvedAt > window) {
      claims.delete(k)
    } else {
      resolved.push([k, claim])
    }
  }
  const excess = resolved.length - MAX_RESOLVED_CLAIMS
  if (excess <= 0) return
  resolved.sort((a, b) => a[1].resolvedAt! - b[1].resolvedAt!)
  for (const [k] of resolved.slice(0, excess)) claims.delete(k)
}


/**
 * WP-H: does a LIVE (running/starting) session other than `excludeId`
 * already sit at `cwd` under `label`? Shared by the sync and async
 * worktree-provisioning branches, which call this ONLY once a spawn has
 * actually landed in an isolated worktree (`outcome.isolated`) — never for a
 * plain shared cwd, which stays covered by the general no-key backstop
 * further down (the `desc.label && desc.cwd` check), a WARNING, not a
 * refusal. That's a deliberate, narrower boundary than the general check:
 * an unlabelled parallel fan-out into one shared cwd is a real, exercised
 * pattern here (see `spawn-dedupe.ts`'s module docblock) and must stay
 * merely warned about at most — but a git worktree is provisioned FOR one
 * logical spawn, so two LIVE sessions sharing both its label and its cwd is
 * never that pattern; it's the retry-forked-a-duplicate incident this
 * module exists to close. Requires a non-blank `label` for the same reason
 * the implicit dedupe key does — unlabelled worktree fan-out (same slug,
 * no label) stays outside this check too.
 */
/** Where a worktree provisioning's setup-hook FULL output gets persisted —
 *  under the spawning session's own transcript dir, so it outlives a
 *  subsequently-reclaimed worktree and sits next to that session's other
 *  daemon-owned records (`events.jsonl`). Threaded onto every
 *  `provisionWorktree` call (both the sync and async-provisioning branches)
 *  as `WorktreeProvisionRequest.setupLogPath` — see that field's doc. */
export function worktreeSetupLogPath(sessionId: string): string {
  return join(sessionTranscriptDir(sessionId), "worktree-setup.log")
}


/** The caller's per-spawn boot bounds, forwarded to the provisioner as-is
 *  (omitted fields fall through to its env / config / default resolution). */
export function provisionBoundsOf(req: WorktreeRequest): { stallTimeoutMs?: number; maxMs?: number } {
  return {
    ...(req.stallTimeoutMs !== undefined ? { stallTimeoutMs: req.stallTimeoutMs } : {}),
    ...(req.maxMs !== undefined ? { maxMs: req.maxMs } : {}),
  }
}


export function findWorktreeLabelCwdCollision(
  registry: SessionsRegistry,
  excludeId: string,
  label: string | undefined,
  cwd: string,
): SessionDescriptor | undefined {
  if (!label) return undefined
  return registry
    .list()
    .find(
      s =>
        s.id !== excludeId &&
        s.label === label &&
        s.cwd === cwd &&
        (s.status === "running" || s.status === "starting"),
    )
}


/** Strip ANSI escapes and drop the ACP framing/marker noise (`── … ──`
 *  turn frames + `[thought]` / `[tool]` lines) so the lines read as plain,
 *  human-friendly text. Used by `agent_output({clean})` and the
 *  `spawnAgentSession({wait})` one-shot output. */
export function cleanAgentLines(lines: string[]): string[] {
  return lines
    .map(l => l.replace(/\x1b\[[0-9;]*m/g, ""))
    .filter(l => {
      const t = l.trim()
      // A tool ERROR must never be filtered — a failing turn is exactly when a
      // caller reads the output, and hiding it makes the session look silently
      // stuck. Only decorative framing and non-error [thought]/[tool]/[tool-result]
      // chatter is dropped in clean mode.
      if (/^\[tool-error\]/.test(t)) return true
      return !t.startsWith("──") && !/^\[(thought|tool)\b/.test(t)
    })
}


/** The `accessSlot` descriptor field for a spawn: the slot whose resolved
 *  profile is the one actually billed (`profileRefs` picks the first eligible
 *  candidate, so the slot is looked up by the billed profile id). */
export function accessSlotOf(
  echo: { profileRef: string } | undefined,
  slotByProfile: Map<string, string> | undefined,
  explicit?: string,
): { accessSlot?: string } {
  const slot = explicit ?? (echo ? slotByProfile?.get(echo.profileRef) : undefined)
  return slot ? { accessSlot: slot } : {}
}


/**
 * Recover the daemon-composed SYSTEM preamble from a spawned child's
 * composed initial prompt. `composed` is the single string the adapter
 * receives; the CALLER's own ask (`callerPrompt`) is the LAST block,
 * joined from the preamble by "\n\n". The daemon knows the split because
 * it composed the string — the adapter only ever sees the whole thing, so
 * this is recorded on the daemon's OWN event stream (as a `system-prompt`
 * record ahead of the `user-prompt`) so UIs can fold the disposition /
 * AGENTS.md / lineage text instead of rendering it as a user bubble.
 *
 * Returns the preamble text WITHOUT the trailing "\n\n" separator, or
 * undefined when there's no preamble (the whole prompt is the caller's
 * ask) or the composition invariant doesn't hold (never split rather
 * than risk mis-tagging user text as system).
 */
export function composedPreamble(
  composed: string | Record<string, unknown> | unknown[] | undefined,
  callerPrompt: string | Record<string, unknown> | unknown[] | undefined,
): string | undefined {
  // A content-block (attachment-bearing) initial prompt skips the whole
  // preamble-composition pipeline (see `SpawnAgentSessionInput.prompt`'s
  // doc) — `composed` is then the caller's blocks, verbatim, with no
  // preamble to recover.
  if (typeof callerPrompt !== "string" || typeof composed !== "string") return undefined
  if (!callerPrompt || !composed) return undefined
  const tail = `\n\n${callerPrompt}`
  if (!composed.endsWith(tail)) return undefined
  const pre = composed.slice(0, composed.length - tail.length)
  return pre || undefined
}


/**
 * The device-spawn counterpart of {@link cdContractLine} (BOOTSTRAP P5 /
 * #1637): a sentence present in the composed prompt of every `device:<fp>`
 * spawn filling the slot the controller-suppressed AGENTS.md resolution
 * would otherwise have held the cd-contract in. Unlike the local
 * cd-contract's "the daemon fixes this contract ONCE" guarantee (which a
 * remote agent_prompt-delivered turn makes FALSE from the controller's
 * seat — the controller resolved nothing), this one names the actual
 * truth: the TARGET device's own daemon is the one holding the session's
 * contract knowledge, its resolution state is the agent's own to establish
 * (an `AGENTS.md` at the session's cwd is the agent's — not the
 * controller's — to find and read), and no path the controller could
 * possibly name is readable across the pairing. Path-free by
 * construction: never names a host path, so it cannot leak a
 * `/Volumes/...` pointer onto a Windows box the way the bug did.
 *
 * `device` is the bare target name the caller pinned (`"device:<fp>"`'s
 * `<fp>`), for context only — the sentence is correct for any name.
 */
export function deviceContractLine(device: string): string {
  return (
    `This session was spawned remotely on paired device "${device}" by the ` +
    `controlling daemon — its own workspace (and any AGENTS.md along that ` +
    `path) is on ANOTHER machine and has not been injected here. If your ` +
    `resolved cwd has an AGENTS.md, treat it as binding on your next tool ` +
    `call (read it first); if you \`cd\` somewhere else (a nested repo ` +
    `included), re-resolve and re-read the AGENTS.md of wherever you end up.`
  )
}


export function workflowOwnerMeta(owner: SpawnAgentSessionInput["workflowOwner"]): Record<string, string> {
  return owner
    ? { workflowRunId: owner.runId, workflowId: owner.workflowId, workflowStepId: owner.stepId }
    : {}
}


  /**
 * The `orchestrator` request the sandbox spawn path forwards onto the BOX's
 * own `agent_start` (`bootSandboxAgentSession`) — see the sandbox branch in
 * `spawnAgentSession`.
 */
export type SandboxOrchestratorForward =
  | boolean
  | { tools?: string[]; maxDepth?: number; maxChildren?: number }


/**
 * Normalize a caller's `agent_start({ sandbox, orchestrator })` request into
 * the object the BOX daemon's own `agent_start` receives.
 *
 * The sandbox boundary never WIDENS delegated rights, so this mirrors what
 * `buildOrchestratorMcp({ caller })` mints on-host for a non-sandbox spawn
 * (`narrowOrchestratorTools`: `requested ∩ ceiling`, and the scope's own
 * maxDepth/maxChildren): when the CONTROLLER itself is a scoped orchestrator
 * (`callerScope`), the forwarded request's `tools` become the intersection
 * with the caller's toolset (a bare `true` is expanded to the caller
 * ceiling so the box cannot mint a broader scope than the parent holds),
 * and maxDepth/maxChildren are min-clamped to the caller's ceilings. With
 * no `callerScope` (a root spawn), the request passes through unchanged —
 * the box daemon applies its own default ceilings, same as the host would.
 * Pure — shared by the sandbox branch and its tests.
 */
export function narrowSandboxOrchestratorForward(
  requested: true | { tools?: string[]; maxDepth?: number; maxChildren?: number },
  callerScope?: OrchestratorScope,
): SandboxOrchestratorForward {
  if (requested === true) {
    if (callerScope === undefined) return true
    return {
      tools: Array.from(callerScope.tools),
      maxDepth: callerScope.maxDepth,
      maxChildren: callerScope.maxChildren,
    }
  }
  const requestedTools = requested.tools
  const tools =
    requestedTools === undefined
      ? callerScope === undefined
        ? undefined
        : Array.from(callerScope.tools)
      : callerScope === undefined
        ? requestedTools
        : requestedTools.filter(t => callerScope.tools.has(t))
  const maxDepth =
    requested.maxDepth === undefined
      ? callerScope?.maxDepth
      : callerScope?.maxDepth !== undefined
        ? Math.min(requested.maxDepth, callerScope.maxDepth)
        : requested.maxDepth
  const maxChildren =
    requested.maxChildren === undefined
      ? callerScope?.maxChildren
      : callerScope?.maxChildren !== undefined
        ? Math.min(requested.maxChildren, callerScope.maxChildren)
        : requested.maxChildren
  return {
    ...(tools !== undefined ? { tools } : {}),
    ...(maxDepth !== undefined ? { maxDepth } : {}),
    ...(maxChildren !== undefined ? { maxChildren } : {}),
  }
}



export function spawnAdmissionOutcome(admission: SpawnAdmission): "allow" | "reuse" | "deny" {
  switch (admission.decision.outcome) {
    case "allow":
      return "allow"
    case "reuse":
      return "reuse"
    case "deny":
      return "deny"
    case "defer":
      throw new Error("unreachable spawn admission outcome")
    default: {
      const _exhaustive: never = admission.decision
      throw new Error("unreachable spawn admission outcome")
    }
  }
}

/**
 * Says a launch's harness warnings on the new session's events (each group once, in order), then what its native lines have to say, which
 * is also added to `returned`, the warnings the launch hands back to its caller.
 */
export function emitLaunchWarnings(registry: SessionsRegistry, sessionId: string, label: string | undefined, groups: ReadonlyArray<readonly string[] | undefined>, returned: string[]): void {
  for (const group of groups) if (group?.length) registry.emitHarnessWarning(sessionId, group, label)
  announceNativeLines(registry, sessionId, label, returned)
}
