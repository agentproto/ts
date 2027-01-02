/**
 * Shared types for pluggable sandbox providers.
 *
 * The sandbox family is a `@agentproto/provider-kit` consumer, same shape as
 * the tunnel family (`remote-providers/types.ts`): {@link SandboxProviderHandle}
 * extends the kit's generic `AdapterHandle` (slug/name/version/description/
 * requiresSetup/check) with the AIP-36 capability namespace and the concrete
 * `@agentproto/sandbox` `SandboxProvider` (`boot()`) the handle wraps.
 */

import type { AdapterHandle, SetupField } from "@agentproto/provider-kit"
import type { SandboxProvider } from "@agentproto/sandbox"

/**
 * Declared capabilities of a sandbox provider — pure metadata, surfaced in
 * `list_sandbox_providers`. Never carries secrets. Namespace mirrors AIP-36
 * SANDBOX.md (`network.egress`, `mounts`, `lifecycle.pause_after_idle`,
 * `read_only`, `limits.timeout_ms`).
 */
export interface SandboxProviderCapabilities {
  /** Sandbox can be given a network egress allowlist (AIP-36 `network.egress`). */
  networkEgress: boolean
  /** Sandbox supports mounting external filesystems (AIP-36 `mounts`). */
  mounts: boolean
  /** Sandbox can be paused (not just killed) between turns (AIP-36 `lifecycle.pause_after_idle`). */
  lifecyclePause: boolean
  /** The strongest way a box that stopped running comes back: on inbound HTTP
   *  traffic (`http-inbound`, where the provider is configured for it), only
   *  through a provider API call such as `connect()` (`api-call`), or not at
   *  all (`none`). Every built-in and catalog provider declares it; absent on a
   *  hand-built handle means unknown. */
  wake?: "http-inbound" | "api-call" | "none"
  /** What the provider does to a box when its lifetime lapses, under the
   *  provider package's default config. Absent when the default has no
   *  lifetime or none is declared. */
  timeoutAction?: "pause" | "kill" | "stop"
  /** Longest lifetime the provider package can ask for at once, in ms. A
   *  renewable lease can be re-armed; an account plan may cap the total run
   *  lower. Absent when the package declares no cap. */
  maxSessionMs?: number
  /** Sandbox can be started read-only (AIP-36 `read_only`). */
  readOnly: boolean
  /** Sandbox's own `BootedSandbox` handle exposes `exec()` — the seam the
   *  `sandbox_exec` MCP tool shells through. Metadata only; the tool itself
   *  checks the live handle's `exec` presence. */
  exec?: boolean
  /** Hard cap on `limits.timeout_ms`, when the provider enforces one. */
  maxTimeoutMs?: number
  /** Provider honours `config.autoResume` (E2B traffic-triggered resume) and
   *  reports the sandbox's real setting from `probe()`. */
  autoResume?: boolean
  /** Provider honours `config.network.exposeLocalhostPorts` (closing
   *  loopback-bound services to the public edge). */
  exposeLocalhostPorts?: boolean
  /**
   * Descriptive metadata only — no runtime behaviour reads this yet.
   * Marks a provider whose booted box is ADVERTISED as shareable by several
   * agentproto sessions (e.g. the `computer` provider, whose daemon runs
   * exactly one self-hosted microVM). Providers whose boot contract assumes
   * a single-tenant surface leave this false. No reader in the registry or
   * reuse path consumes this flag today.
   */
  sharedSessions?: boolean
  /** An idle box goes to sleep (`probe()` status `paused`) and wakes on its
   *  own, so a sleeping box is its normal state: the keep-alive pass neither
   *  resumes nor reports it. */
  sleepsWhenIdle?: boolean
}

/**
 * A sandbox provider as an adapter-kit handle. Rides on the kit's generic
 * {@link AdapterHandle} and adds the sandbox-specific `capabilities` plus
 * the `@agentproto/sandbox` `SandboxProvider` the handle wraps — the thing
 * `createSandboxAgentSessionHost` actually boots.
 */
export interface SandboxProviderHandle extends AdapterHandle {
  readonly provider: SandboxProvider
  readonly capabilities: SandboxProviderCapabilities
  /**
   * Credential fields this provider accepts via `setup_sandbox_provider`
   * (e.g. e2b's `apiKey`). Omit (or empty) when the provider needs no
   * credentials (e.g. `local`).
   */
  readonly setupFields?: readonly SetupField[]
  /**
   * The directory INSIDE the box a spawned agent session should default to
   * when the caller passed no explicit `cwd` — e.g. e2b/Box's login home
   * `/home/user`. Absent for a same-machine passthrough provider (`local`),
   * where the HOST's own resolved cwd is already a valid path in the box
   * (they're the same filesystem) and forwarding it as-is is correct. Any
   * other provider without it gets no implicit `cwd`: the box picks its own.
   * Presence of this field is also the signal `bootSandboxAgentSession`
   * uses to reject an explicit HOST-only path (e.g. `/Volumes/...`) instead
   * of forwarding it into a box where it can never resolve.
   */
  readonly defaultCwd?: string
  /**
   * When true, `bootSandboxAgentSession` omits `cwd` from the box's own
   * `agent_start` call entirely (rather than forwarding the HOST's resolved
   * cwd) whenever the caller passed no explicit `agent_start.cwd` — letting
   * the box's own `agent_start` apply ITS normal default-cwd resolution,
   * exactly like an ordinary non-sandboxed local spawn. For a `device:<name>`
   * target the "box" is another user's own machine with its own filesystem
   * layout (its default workspace), so forwarding the driving daemon's
   * host-shaped `cwd` (e.g. `/Volumes/...`) would almost always ENOENT
   * there. Distinct from `defaultCwd`: that field substitutes a KNOWN
   * in-box path (e2b/Box's `/home/user`); this one substitutes NOTHING,
   * deferring entirely to the remote's own resolution. An explicit
   * `agent_start.cwd` is still forwarded as-is regardless of this flag.
   */
  readonly omitCwdWhenImplicit?: boolean
}
