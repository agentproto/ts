import { randomUUID } from "node:crypto"
import type { HostRegistry } from "../host-registry.js"
import {
  sudoPolicySchema, sudoRequestSchema, sudoResultSchema, sudoStatusSchema,
  type SudoAction, type SudoResult,
} from "./contract.js"

const REQUEST_TTL_MS = 60 * 60 * 1000
const MAX_REQUESTS = 500
export const SUDO_PATH = "/sudo/v1"
type Receipt = Extract<SudoResult, { ok: true }>

export function createSudoService(rawPolicy: unknown, hosts?: Pick<HostRegistry, "forwardHttp">) {
  const policy = sudoPolicySchema.safeParse(rawPolicy)
  const requests = new Map<string, { receipt: Receipt; requester: string; expiresAt: number }>()
  const fail = (error: Extract<SudoResult, { ok: false }>["error"]): SudoResult => ({ ok: false, error })

  async function call(
    action: SudoAction,
    input: unknown,
    requester: string,
    fromPeer = false,
  ): Promise<SudoResult> {
    if (!policy.success) return fail("sudo_disabled")
    const body = action === "request" ? sudoRequestSchema.safeParse(input) : sudoStatusSchema.safeParse(input)
    if (!body.success) return fail("invalid_input")
    const { target } = body.data
    const config = policy.data
    if (fromPeer) {
      if (target !== config.machine) return fail("wrong_machine")
    } else if (target !== "local") {
      const peers = config.peers.filter(peer => peer.machine === target)
      const peer = peers.length === 1 ? peers[0] : undefined
      if (!peer || !hosts) return fail("peer_not_configured")
      try {
        const response = await hosts.forwardHttp(peer.fingerprint, {
          method: "POST",
          path: `${SUDO_PATH}/peer/${action}`,
          headers: { "content-type": "application/json" },
          body: Buffer.from(JSON.stringify(body.data)),
        })
        if (response.status === 404 || response.status === 501) return fail("unsupported_peer_capability")
        if (response.status !== 200 || response.body.byteLength > 4096) return fail("peer_unavailable")
        const result = sudoResultSchema.safeParse(JSON.parse(Buffer.from(response.body).toString("utf8")))
        if (!result.success || (result.data.ok && result.data.machine !== target)) return fail("peer_unavailable")
        if (!result.data.ok && result.data.error === "sudo_disabled") return fail("unsupported_peer_capability")
        if (result.data.ok) {
          if ("operation" in body.data) {
            const { target: _target, ...requested } = body.data
            const received = result.data.package
            if (received.operation !== requested.operation || received.id !== requested.id ||
                received.source !== requested.source || received.version !== requested.version) {
              return fail("peer_unavailable")
            }
          } else if (result.data.id !== body.data.id) {
            return fail("peer_unavailable")
          }
        }
        return result.data
      } catch {
        return fail("peer_unavailable")
      }
    }

    const now = Date.now()
    for (const [id, request] of requests) {
      if (request.expiresAt <= now) requests.delete(id)
    }
    const value = body.data
    if (!("operation" in value)) {
      const request = requests.get(value.id)
      return request?.requester === requester ? request.receipt : fail("request_not_found")
    }
    if (!config.packages.some(entry =>
      entry.operation === value.operation && entry.id === value.id &&
      entry.source === value.source && entry.version === value.version
    )) return fail("package_not_allowed")
    if (requests.size >= MAX_REQUESTS) return fail("request_capacity")
    const { target: _target, ...operation } = value
    const receipt: Receipt = {
      ok: true,
      id: randomUUID(),
      machine: config.machine,
      status: "registered",
      package: operation,
    }
    requests.set(receipt.id, { receipt, requester, expiresAt: now + REQUEST_TTL_MS })
    return receipt
  }

  return {
    call,
    admitsAgent: (agentId: string | undefined) => policy.success &&
      agentId !== undefined && policy.data.agents.includes(agentId),
  }
}

export type SudoService = ReturnType<typeof createSudoService>
