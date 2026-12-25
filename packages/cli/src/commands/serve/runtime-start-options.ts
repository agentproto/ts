/**
 * The `runtime.start(...)` options `resolveAgentAdapter`'s `startSession`
 * builds from an `agent_start` request. Extracted from `serve.ts` so a field
 * that is forgotten here (a silent drop between the spawn request and the
 * driver) can be caught by a test that exercises exactly what the daemon runs.
 */
import type { AgentAdapterResolver } from "@agentproto/runtime"

type Resolved = NonNullable<Awaited<ReturnType<AgentAdapterResolver>>>
export type StartSessionInput = Parameters<Resolved["startSession"]>[0]

export function buildRuntimeStartOptions(
  input: StartSessionInput,
  config: { mode?: string; options?: Record<string, boolean | number | string> },
) {
  const {
    cwd, resumeSessionId, configDir, mcpServers, sessionSkills, onActivity,
    permissionHold, auth, posture, contextProfile, commandSandbox,
    commandSandboxWrites, commandSandboxUnreadable, additionalReadPaths, env, fsZones,
    appSession, isolateHostContext, preCompactCommand, permissionAllow,
    appendSystemPrompt, memoryProjection, nativeSettings, rulesLook, modelIsDefault, nativeTools,
  } = input
  return {
    cwd,
    ...(resumeSessionId ? { resumeSessionId } : {}),
    ...(configDir ? { configDir } : {}),
    ...(Object.keys(config).length > 0 ? { config } : {}),
    ...(modelIsDefault ? { modelIsDefault: true } : {}),
    ...(mcpServers ? { mcpServers } : {}),
    // Imported skills to deliver into the session's isolated config
    // dir (skill imports) — forwarded to the driver's
    // `start({ sessionSkills })`. Without this the resolver silently
    // dropped the runtime's per-session skill delivery.
    ...(sessionSkills?.length ? { sessionSkills } : {}),
    ...(onActivity ? { onActivity } : {}),
    ...(permissionHold ? { permissionHold: true } : {}),
    ...(nativeTools ? { nativeTools } : {}),
    // The daemon's rules, as native lines and as the look that holds the requests they speak about (claude-code only).
    ...(nativeSettings ? { nativeSettings } : {}),
    ...(rulesLook ? { rulesLook } : {}),
    ...(auth ? { auth } : {}),
    ...(typeof posture === "string" ? { posture } : {}),
    ...(contextProfile ? { contextProfile } : {}),
    ...(commandSandbox ? { commandSandbox } : {}),
    ...(commandSandboxWrites ? { commandSandboxWrites } : {}),
    ...(commandSandboxUnreadable?.length ? { commandSandboxUnreadable } : {}),
    // Read grants for a confined adapter tree (the AGENTS.md pointer
    // file, the headless browser's install + Chrome bundle).
    ...(additionalReadPaths?.length ? { additionalReadPaths } : {}),
    ...(env ? { env } : {}),
    // App-boundary fs zones + isolated host context (the runtime only
    // passes these to adapters that advertise support below).
    ...(fsZones ? { fsZones } : {}),
    // An app's session, enforceable zones or not: the driver closes its environment.
    ...(appSession ? { appSession: true } : {}),
    ...(isolateHostContext ? { isolateHostContext: true } : {}),
    // Projected PreCompact hook (`defaults.nativeHooks`); the driver
    // writes it for claude-code only.
    ...(preCompactCommand ? { preCompactCommand } : {}),
    // Per-label permission grants (`defaults.permissionGrants`); the
    // driver writes them for claude-code only.
    ...(permissionAllow?.length ? { permissionAllow } : {}),
    // AGENT.md system-prompt text — only forwarded for adapters that
    // declare a channel (`supportsSystemPrompt` below); the runtime
    // (session-spawn.ts) already fell back to prefix+warning for the
    // ones that don't.
    ...(appendSystemPrompt ? { appendSystemPrompt } : {}),
    // AIP-72 native-dir inject (items + fallback digest), for an
    // adapter whose `memoryInject` below is `native-dir`.
    ...(memoryProjection ? { memoryProjection } : {}),
  }
}
