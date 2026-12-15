import { createHmac } from "node:crypto"
import {
  sudoRequestSchema, sudoResultSchema, type SudoAction, type SudoPolicy, type SudoRequest, type SudoResult, type SudoStatus,
} from "./contract.js"

export async function callSudoAuthority(
  config: NonNullable<SudoPolicy["authority"]>,
  action: SudoAction,
  request: SudoRequest | SudoStatus,
  requester: string,
  projectStatus?: (receipt: Extract<SudoResult, { ok: true }>, envelope: string | undefined) => Promise<SudoResult>,
): Promise<SudoResult> {
  const fail = { ok: false, error: "authority_unavailable" } as const
  try {
    const url = new URL(config.url)
    const token = process.env[config.tokenEnv]
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
        url.pathname !== "/" || !token || !/^[A-Za-z0-9_-]{43,128}$/.test(token)) return fail
    const owner = createHmac("sha256", token).update(JSON.stringify([request.target, requester])).digest("hex")
    const response = await fetch(new URL(`/${action}`, url), {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({ owner, request }),
    })
    if (!response.ok) return fail
    const body: unknown = await response.json()
    const result = sudoResultSchema.safeParse(body)
    if (!result.success) return fail
    if (result.data.ok) {
      const receipt = result.data
      if (receipt.machine !== request.target) return fail
      if (action === "request") {
        const requested = sudoRequestSchema.safeParse(request)
        if (!requested.success) return fail
        const pkg = receipt.package
        if (pkg.id !== requested.data.id || pkg.version !== requested.data.version ||
            pkg.operation !== requested.data.operation || pkg.source !== requested.data.source) return fail
      } else if (receipt.id !== request.id) {
        return fail
      }
      const envelope = receipt.status === "ticket_issued" ? receipt.ticket : undefined
      if (receipt.status === "ticket_issued" && !envelope) return fail
      const projected = envelope ? receipt : { ...receipt, ticket: undefined }
      return projectStatus ? projectStatus(projected, envelope) : projected
    }
    return result.data
  } catch {
    return fail
  }
}
