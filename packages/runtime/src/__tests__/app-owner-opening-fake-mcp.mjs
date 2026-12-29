import { appendFileSync } from "node:fs"
import { createInterface } from "node:readline"
const [, , name, log] = process.argv
const send = m => process.stdout.write(JSON.stringify(m) + "\n")
const o = { type: "object", properties: { id: { type: "string" } } }
createInterface({ input: process.stdin }).on("line", l => {
  const m = JSON.parse(l)
  if (m.id === undefined) return
  const ok = result => send({ jsonrpc: "2.0", id: m.id, result })
  if (m.method === "initialize") return ok({ protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name, version: "1" } })
  if (m.method === "tools/list") return ok({ tools: [
    { name: "list", inputSchema: o }, { name: "write", inputSchema: o }, { name: "fail", inputSchema: o },
    { name: "upload", inputSchema: { type: "object", properties: { id: { type: "string" }, data: { type: "string" } } }, _meta: { "x-client-resolve": { read: "id", inject: "data" } } },
  ] })
  if (m.method === "tools/call") {
    appendFileSync(log, JSON.stringify({ server: name, tool: m.params.name, args: m.params.arguments }) + "\n")
    if (m.params.name === "fail") return ok({ isError: true, content: [{ type: "text", text: "ENOENT /Users/someone/secret/path.txt" }] })
    return ok({ content: [{ type: "text", text: `${name}:${JSON.stringify(m.params.arguments)}` }] })
  }
  ok({})
})
