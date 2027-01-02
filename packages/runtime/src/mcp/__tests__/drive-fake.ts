/** A local fake of the Drive MCP endpoint, shared by the relay's tests. */
import { createServer, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"

export interface Rpc { id?: unknown; method?: string; params?: Record<string, any> }

export const question = (over: { state?: unknown; message?: string; choices?: string[]; key?: string } = {}) => ({
  resultType: "input_required",
  ...(over.state === undefined ? {} : { requestState: over.state }),
  inputRequests: {
    [over.key ?? "approval_choice"]: {
      method: "elicitation/create",
      params: {
        mode: "form",
        message: over.message ?? "Confirm share",
        requestedSchema: {
          type: "object",
          properties: { approval_choice: { type: "string", enum: over.choices ?? ["ALLOW_ONCE", "DENY_ONCE", "ALLOW_TOOL_ALWAYS"] } },
          required: ["approval_choice"],
        },
      },
    },
  },
})

/** The response the service documents for a share it applied. */
export const done = { resultType: "complete", content: [], structuredContent: { shareableLink: "https://drive.google.com/file/d/f1/view" } }

export interface Script {
  discover?: (res: ServerResponse) => boolean
  first?: (res: ServerResponse) => unknown
  second?: (res: ServerResponse) => unknown
  /** Answer `tools/call` as an event stream. */
  sse?: boolean
}

export async function driveServer(cleanups: Array<() => unknown>, script: Script = {}) {
  const posts: Rpc[] = []
  const authorizations: Array<string | undefined> = []
  const server = createServer(async (req, res) => {
    let text = ""
    for await (const part of req) text += part
    const body = (text ? JSON.parse(text) : {}) as Rpc
    posts.push(body)
    authorizations.push(req.headers.authorization)
    const send = (result: unknown) => {
      const message = JSON.stringify({ jsonrpc: "2.0", id: body.id, result })
      const sse = script.sse === true && body.method === "tools/call"
      res.writeHead(200, { "content-type": sse ? "text/event-stream" : "application/json" })
      res.end(sse ? `event: message\ndata: ${message}\n\n` : message)
    }
    if (body.method === "server/discover") {
      if (script.discover?.(res)) return
      return send({ resultType: "complete", ttlMs: 0, cacheScope: "private", supportedVersions: ["2026-07-28"], capabilities: { tools: {} }, serverInfo: { name: "drive", version: "0" } })
    }
    if (body.method !== "tools/call") return send({ resultType: "complete" })
    if (body.params?.inputResponses === undefined) {
      const first = await (script.first ?? (() => question({ state: "STATE_1" })))(res)
      if (first !== undefined) send(first)
      return
    }
    const answer = await (script.second ?? (() => done))(res)
    if (answer !== undefined) send(answer)
  })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) }))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`
  const calls = () => posts.filter(p => p.method === "tools/call")
  const replays = () => calls().filter(p => p.params?.inputResponses !== undefined)
  return { url, posts, calls, replays, authorizations }
}
