import { type IncomingMessage, type ServerResponse } from "node:http"
import { join } from "node:path"
import { type SpawnAgentSessionDeps } from "../../spawn/session-spawn.js"
import { ADAPTER_FIELD_DEPRECATION } from "../../harness-alias.js"
import { makeSandboxCredsStore, makeSandboxResolver } from "../../sandbox/adapters.js"
import { readSandboxLedger, recordSandboxLiveness } from "../../sandbox/ledger.js"
import { probeEgressSlots, readEgressHealth, sandboxEgressProbeInputSchema } from "../../egress-health-report.js"
import { execSandboxCommand, sandboxExecChoicesFromInput, sandboxExecInputSchema } from "../../sandbox/exec.js"
import { readJsonBody } from "../http-request-body.js"

/**
 * Sandbox ledger routes. `GET /sandboxes/:id/alive` — probe the box's
 * provider (`SandboxProvider.probe`) and stamp `sandboxAlive`/
 * `sandboxCheckedAt` into the ledger (also flipping a dead row to "gone").
 *
 * Statuses: 200 `{alive:true,state,checkedAt}` · 410 `{alive:false,...}`
 * when the provider answers the box is gone · 404 when the id is not in
 * the ledger · 501 when the provider can't probe · 502 when the provider
 * itself (resolution or probe call) failed — "unknown", never "dead".
 */
export async function handleSandboxes(
  _req: IncomingMessage,
  res: ServerResponse,
  path: string,
  resolveSandboxProvider?: SpawnAgentSessionDeps["resolveSandboxProvider"],
): Promise<boolean> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }
  // POST /sandboxes/exec — the CLI twin of the `sandbox_exec` MCP tool (same
  // input schema, same function). Token-gated by the caller (non-GET). Runs in
  // the daemon so `envProfiles` resolve against the daemon's keychain/profiles;
  // the response never carries a resolved secret (redacted in execSandboxCommand).
  if (path === "/sandboxes/exec") {
    if (_req.method !== "POST") return false
    // A client that hangs up cancels the call, so its ephemeral box is destroyed.
    const abort = new AbortController()
    res.on("close", () => {
      if (!res.writableEnded) abort.abort()
    })
    const parsed = sandboxExecInputSchema.safeParse(await readJsonBody(_req))
    if (!parsed.success) {
      json(400, {
        ok: false,
        code: "sandbox_exec_invalid_input",
        message: `sandbox_exec: invalid request body — ${parsed.error.issues
          .map(i => `${i.path.join(".") || "(root)"}: ${i.message}`)
          .join("; ")}`,
      })
      return true
    }
    const result = await execSandboxCommand(sandboxExecChoicesFromInput(parsed.data), {
      signal: abort.signal,
      ...(resolveSandboxProvider ? { resolveSandboxProvider } : {}),
    })
    json(result.ok ? 200 : 422, result)
    return true
  }
  // GET /sandboxes/egress-health[?provider&model] - the egress pool with the
  // per-IP model cooldowns; read-only, boots nothing.
  if (path === "/sandboxes/egress-health") {
    if (_req.method !== "GET") return false
    const query = new URL(_req.url ?? "/", "http://localhost").searchParams
    const provider = query.get("provider") || undefined
    const model = query.get("model") || undefined
    const report = await readEgressHealth(
      { ...(provider ? { provider } : {}), ...(model ? { model } : {}) },
      { ...(resolveSandboxProvider ? { resolveSandboxProvider } : {}) },
    )
    json(report.ok ? 200 : report.code === "egress_provider_not_found" ? 404 : report.code === "egress_pool_unsupported" ? 501 : 502, report)
    return true
  }
  // POST /sandboxes/egress-health/probe - boots one box per pool slot and
  // re-probes the model from each address (token-gated by the caller).
  if (path === "/sandboxes/egress-health/probe") {
    if (_req.method !== "POST") return false
    const parsed = sandboxEgressProbeInputSchema.safeParse(await readJsonBody(_req))
    if (!parsed.success) {
      json(400, {
        ok: false,
        code: "egress_probe_invalid_input",
        message: `sandbox egress-health: invalid request body - ${parsed.error.issues
          .map(i => `${i.path.join(".") || "(root)"}: ${i.message}`)
          .join("; ")}`,
      })
      return true
    }
    const report = await probeEgressSlots(
      {
        model: parsed.data.model,
        ...(parsed.data.provider ? { provider: parsed.data.provider } : {}),
        ...((parsed.data.harness ?? parsed.data.adapter) ? { adapter: parsed.data.harness ?? parsed.data.adapter } : {}),
      },
      { ...(resolveSandboxProvider ? { resolveSandboxProvider } : {}) },
    )
    json(
      report.ok ? 200 : report.code === "egress_provider_not_found" ? 404 : report.code === "egress_pool_unsupported" ? 501 : 502,
      parsed.data.adapter !== undefined
        ? { ...report, warnings: [`sandbox egress-health probe: ${ADAPTER_FIELD_DEPRECATION}`] }
        : report,
    )
    return true
  }
  const match = path.match(/^\/sandboxes\/([^/]+)\/alive$/)
  if (!match || _req.method !== "GET") return false
  const sandboxId = decodeURIComponent(match[1]!)
  const row = readSandboxLedger().find(e => e.sandboxId === sandboxId)
  if (!row) {
    json(404, {
      error: `sandbox "${sandboxId}" is not in the sandbox ledger (~/.agentproto/sandboxes.json)`,
    })
    return true
  }
  const resolver = resolveSandboxProvider ?? makeSandboxResolver(makeSandboxCredsStore())
  let handle: Awaited<ReturnType<typeof resolver>>
  try {
    handle = await resolver(row.provider)
  } catch (err) {
    json(502, {
      alive: null,
      state: row.state,
      error: `sandbox provider "${row.provider}" could not be resolved — ${
        err instanceof Error ? err.message : String(err)
      }`,
    })
    return true
  }
  if (!handle?.provider?.probe) {
    json(501, {
      alive: null,
      state: row.state,
      error: `sandbox provider "${row.provider}" has no probe() — liveness unknown`,
    })
    return true
  }
  let probe: { alive: boolean; state?: string }
  try {
    probe = await handle.provider.probe(row.sandboxId)
  } catch (err) {
    json(502, {
      alive: null,
      state: row.state,
      error: `liveness probe failed — ${err instanceof Error ? err.message : String(err)}`,
    })
    return true
  }
  recordSandboxLiveness(row.sandboxId, probe.alive)
  const checkedAt = new Date().toISOString()
  if (!probe.alive) {
    json(410, { alive: false, state: "gone", checkedAt })
    return true
  }
  json(200, { alive: true, ...(probe.state ? { state: probe.state } : { state: row.state }), checkedAt })
  return true
}
