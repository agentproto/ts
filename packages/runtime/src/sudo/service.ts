import { randomUUID } from "node:crypto"
import { createWindowsSudoBroker } from "./windows-broker.js"
import { callSudoAuthority } from "./authority-client.js"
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
  const broker = policy.success && policy.data.broker === "windows" ? createWindowsSudoBroker() : undefined
  const requests = new Map<string, { receipt: Receipt; requester: string; expiresAt: number }>()
  const fail = (error: Extract<SudoResult, { ok: false }>["error"]): SudoResult => ({ ok: false, error })

  async function call(
    action: SudoAction,
    input: unknown,
    requester: string,
    fromPeer?: string,
  ): Promise<SudoResult> {
    if (!policy.success) return fail("sudo_disabled")
    const request = action === "request" ? sudoRequestSchema.safeParse(input).data : undefined
    const status = action === "status" ? sudoStatusSchema.safeParse(input).data : undefined
    const body = request ?? status
    if (!body) return fail("invalid_input")
    const { target } = body
    const config = policy.data
    if (fromPeer !== undefined) {
      if (!config.incomingPeers.includes(fromPeer)) return fail("peer_not_authorized")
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
          body: Buffer.from(JSON.stringify(body)),
        })
        if (response.status === 404 || response.status === 501) return fail("unsupported_peer_capability")
        if (response.status !== 200 || response.body.byteLength > 4096) return fail("peer_unavailable")
        const result = sudoResultSchema.safeParse(JSON.parse(Buffer.from(response.body).toString("utf8")))
        if (!result.success || (result.data.ok && result.data.machine !== target)) return fail("peer_unavailable")
        if (!result.data.ok && result.data.error === "sudo_disabled") return fail("unsupported_peer_capability")
        if (result.data.ok) {
          if (request) {
            const received = result.data.package
            if (received.operation !== request.operation || received.id !== request.id ||
                received.source !== request.source || received.version !== request.version) {
              return fail("peer_unavailable")
            }
          } else if (result.data.id !== body.id) {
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
    if (!request) {
      if (config.authority) {
        return callSudoAuthority(config.authority, "status", { id: body.id, target: config.machine }, requester,
          config.broker ? async (receipt, envelope) => {
            if (!broker) return fail("broker_unavailable")
            const { ticket: _ticket, ...safe } = receipt
            const workerStatus = await broker.read(safe)
            if (workerStatus) return { ...safe, status: workerStatus }
            if (!envelope) return safe
            try {
              return { ...safe, status: await broker.enqueue(safe, envelope) }
            } catch {
              return fail("broker_unavailable")
            }
          } : undefined,
        )
      }
      const registered = requests.get(body.id)
      return registered?.requester === requester ? registered.receipt : fail("request_not_found")
    }
    if (!config.packages.some(entry =>
      entry.operation === request.operation && entry.id === request.id &&
      entry.source === request.source && entry.version === request.version
    )) return fail("package_not_allowed")
    if (config.authority) {
      if (config.broker && !broker) return fail("broker_unavailable")
      return callSudoAuthority(config.authority, "request", { ...request, target: config.machine }, requester)
    }
    if (requests.size >= MAX_REQUESTS) return fail("request_capacity")
    const { target: _target, ...operation } = request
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
