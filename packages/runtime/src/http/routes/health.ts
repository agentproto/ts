import type { IncomingMessage, ServerResponse } from "node:http"
import { daemonRegistryHealth } from "../../agentproto-dir.js"
import { agentprotoHome } from "../../agentproto-home.js"
import { bearerFromHeader, bearerTokenMatches } from "../http-auth.js"
import type { RuntimeHttpServerOptions } from "../http-server-options.js"

/** Stable fields a handler is built with; the writer never mutates them. */
export interface HealthRouteContext {
  startedAt: number
  instanceId: string
}

/** Pure `/health` body builder (process reads only, no response side effects). */
export function buildHealthBody(
  meta: RuntimeHttpServerOptions["meta"],
  ctx: HealthRouteContext,
): Record<string, unknown> {
  return {
    status: "ok",
    instanceId: ctx.instanceId,
    // The agentproto home this daemon serves; a CLI from another home uses it
    // to refuse writes into the wrong registry.
    home: agentprotoHome(),
    workspace: meta.workspace,
    registered: meta.registered,
    uptimeMs: Date.now() - ctx.startedAt,
    startedAt: new Date(ctx.startedAt).toISOString(),
    // What is actually running — version, process, and the exact
    // node+entry pair launchd (or the shell) exec'd. Lifecycle tooling
    // (`agentproto daemon start/stop/status`) reports these.
    version: meta.version ?? null,
    build: meta.build ?? null,
    pid: process.pid,
    node: process.execPath,
    entry: process.argv[1] ?? null,
    // The PATH the daemon captured at start (recap B4): doctor compares
    // it against the login shell's to diagnose "installed in your shell
    // but not visible to the daemon". Additive — older CLI readers
    // ignore the field, and it is absent when a daemon predates it.
    path: process.env["PATH"] ?? null,
    resumeSessionsOnBoot: meta.resumeSessionsOnBoot === true,
    memory: process.memoryUsage(),
    bootResumePolicy: meta.bootResumePolicy ?? "all",
    resumeServicesOnBoot: meta.resumeServicesOnBoot !== false,
    continueInterruptedOnBoot: meta.continueInterruptedOnBoot === true,
    idleReapAfterMs: meta.idleReapAfterMs ?? 0,
    sandboxIdleReapAfterMs: meta.sandboxIdleReapAfterMs ?? 0,
    crashDetectIntervalMs: meta.crashDetectIntervalMs ?? 0,
    restartSweepIntervalMs: meta.restartSweepIntervalMs ?? 0,
    turnStallAfterMs: meta.turnStallAfterMs ?? 0,
    warnings: meta.warnings?.() ?? [],
    appRegistryIssues: meta.appRegistryIssues?.() ?? [],
    appRegistryRepairs: meta.appRegistryRepairs?.() ?? [],
    modelCooldowns: meta.modelCooldowns?.() ?? [],
    ...(meta.ingressHealth ? { ingress: meta.ingressHealth() } : {}),
    ...(meta.appBackup ? { appBackup: meta.appBackup() } : {}),
    ...(meta.sandboxSessions ? { sandboxSessions: meta.sandboxSessions() } : {}),
    // `status: "degraded"` + `daemonRegistry` when the registry entry could not be written.
    ...daemonRegistryHealth(),
  }
}

/** What an anonymous request that is not proven local may read: liveness and the version, nothing about the host. */
export function buildMinimalHealthBody(
  meta: RuntimeHttpServerOptions["meta"],
  _ctx: HealthRouteContext,
): Record<string, unknown> {
  const registryHealth = daemonRegistryHealth()
  return {
    status: registryHealth["status"] ?? "ok",
    version: meta.version ?? null,
  }
}

/** Write the `GET /health` response; `detailed: false` (a request neither loopback nor token-authenticated) gets the minimal body. */
export function handleHealth(
  _req: IncomingMessage,
  res: ServerResponse,
  meta: RuntimeHttpServerOptions["meta"],
  ctx: HealthRouteContext,
  detailed = true,
): void {
  res.writeHead(200, { "content-type": "application/json" })
  res.end(JSON.stringify(detailed ? buildHealthBody(meta, ctx) : buildMinimalHealthBody(meta, ctx)))
}


/** Unlike the liveness probe, environment status always requires the
 * per-boot daemon credential in the Authorization header. */
export async function handleDaemonEnvStatus(
  req: IncomingMessage,
  res: ServerResponse,
  token: string | undefined,
  readStatus: NonNullable<RuntimeHttpServerOptions["daemonEnvStatus"]>,
): Promise<void> {
  const headers = { "content-type": "application/json", "cache-control": "no-store" }
  if (!token || !bearerTokenMatches({ mode: "bearer", token }, bearerFromHeader(req.headers.authorization))) {
    res.writeHead(401, headers)
    res.end(JSON.stringify({ error: "operator_bearer_required" }))
    return
  }
  const { applied, stale, agentEnv } = await readStatus()
  res.writeHead(200, headers)
  res.end(JSON.stringify({ applied, stale, ...(agentEnv ? { agentEnv } : {}) }))
}
