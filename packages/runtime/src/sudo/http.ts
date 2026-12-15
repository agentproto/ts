import type { IncomingMessage, ServerResponse } from "node:http"
import { readBoundedJson } from "../http/http-request-body.js"
import { HOST_SCOPE_HEADER, PAIRING_FINGERPRINT_HEADER } from "../http/routes/shared.js"
import { SUDO_PATH, type SudoService } from "./service.js"

export async function handleSudoHttp(
  path: string, req: IncomingMessage, res: ServerResponse, service: SudoService, token: string | undefined,
): Promise<boolean> {
  const match = new RegExp(`^${SUDO_PATH}/(peer/)?(request|status)$`).exec(path)
  if (req.method !== "POST" || !match) return false
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" })
    res.end(JSON.stringify(body))
  }
  const peer = match[1] !== undefined
  const scope = req.headers[HOST_SCOPE_HEADER]
  const fingerprint = req.headers[PAIRING_FINGERPRINT_HEADER]
  if (!token || req.headers.authorization !== `Bearer ${token}` ||
      (peer ? scope !== "1" || typeof fingerprint !== "string" || !/^[a-f0-9]{32}$/.test(fingerprint) : scope !== undefined || fingerprint !== undefined) || req.headers.origin !== undefined) {
    send(403, { ok: false, error: "sudo_unauthorized" })
    return true
  }
  let body: unknown
  try {
    body = await readBoundedJson(req, 4096)
  } catch {
    send(413, { ok: false, error: "invalid_input" })
    return true
  }
  const action = match[2] === "status" ? "status" : "request"
  const peerId = peer && typeof fingerprint === "string" ? fingerprint : undefined
  send(200, await service.call(action, body, peerId ? "peer:" + peerId : "operator", peerId))
  return true
}
