import { createHmac } from "node:crypto"
import { sudoResultSchema, type SudoAction, type SudoPolicy, type SudoRequest, type SudoResult, type SudoStatus } from "./contract.js"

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
      if ("operation" in request) {
        const pkg = receipt.package
        if (pkg.id !== request.id || pkg.version !== request.version ||
            pkg.operation !== request.operation || pkg.source !== request.source) return fail
      } else if (receipt.id !== request.id) {
        return fail
      }
      if (projectStatus) {
        const envelope = receipt.status === "ticket_issued" && body && typeof body === "object" &&
          "ticket" in body && typeof body.ticket === "string" && body.ticket.length <= 8192
          ? body.ticket : undefined
        return projectStatus(receipt, envelope)
      }
    }
    return result.data
  } catch {
    return fail
  }
}
