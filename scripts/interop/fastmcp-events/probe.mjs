#!/usr/bin/env node
// Events interop probe: a raw MCP 2026-07-28 JSON-RPC client for the Events extension
// (events/list, events/poll, events/stream). Same checks against any host.
//
//   node probe.mjs --url http://127.0.0.1:8765/mcp --name tick.demo [--args '{"group":"manual"}']
//        [--token <bearer>] [--trigger '<tool-name>:{"json":"args"}']
//
// Prints one JSON line per check: {check, ok, detail}. Exit code 1 if any check failed.
const argv = process.argv.slice(2)
const opt = (k, d) => {
  const i = argv.indexOf(`--${k}`)
  return i >= 0 ? argv[i + 1] : d
}
const URL_ = opt("url")
const NAME = opt("name")
const ARGS = JSON.parse(opt("args", "{}"))
const TOKEN = opt("token")
const TRIGGER = opt("trigger") // "tool:{args}" -> tools/call to produce an event on demand
const TRIGGER_CMD = opt("trigger-cmd") // shell command run with $N to produce an event (e.g. edit a state file)
const SETTLE_MS = Number(opt("settle-ms", "2500")) // how long a host may take to surface a produced event
const TICK = Number(opt("tick-ms", "0")) // >0: host produces events by itself every tick; trigger is optional
if (!URL_ || !NAME) {
  console.error("usage: probe.mjs --url <mcp url> --name <event name> [--args json] [--token t] [--trigger tool:json]")
  process.exit(2)
}
import { execSync } from "node:child_process"
const VERSION = "2026-07-28"
const META = {
  "io.modelcontextprotocol/protocolVersion": VERSION,
  "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/events": {} } },
  "io.modelcontextprotocol/clientInfo": { name: "agentproto-interop-probe", version: "0" },
}
let nextId = 1
const results = []
const check = (check, ok, detail) => {
  results.push({ check, ok })
  console.log(JSON.stringify({ check, ok, detail }))
}
const headersFor = (method, params, accept) => ({
  "content-type": "application/json",
  accept,
  "mcp-protocol-version": VERSION,
  "mcp-method": method,
  ...(typeof params.name === "string" && ["events/poll", "events/stream", "events/subscribe", "events/unsubscribe", "tools/call"].includes(method)
    ? { "mcp-name": params.name }
    : {}),
  ...(TOKEN ? { authorization: `Bearer ${TOKEN}` } : {}),
})
async function rpc(method, params = {}) {
  const p = { ...params, _meta: { ...META, ...(params._meta ?? {}) } }
  const res = await fetch(URL_, {
    method: "POST",
    headers: headersFor(method, p, "application/json, text/event-stream"),
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params: p }),
  })
  const text = await res.text()
  const ct = res.headers.get("content-type") ?? ""
  let body
  if (ct.includes("text/event-stream")) {
    const frames = text.split(/\r?\n\r?\n/).map(f => f.split(/\r?\n/).filter(l => l.startsWith("data:")).map(l => l.slice(5).trim()).join("")).filter(Boolean)
    body = frames.map(f => JSON.parse(f)).find(m => m.id !== undefined) ?? {}
  } else body = text ? JSON.parse(text) : {}
  return { status: res.status, body }
}
// Opens events/stream, collects SSE messages until `until(messages)` is true or `ms` elapses, then aborts.
async function stream(params, { ms = 8000, until = () => false } = {}) {
  const ac = new AbortController()
  const id = nextId++
  const p = { ...params, _meta: { ...META } }
  const res = await fetch(URL_, {
    method: "POST",
    headers: headersFor("events/stream", p, process.env.STREAM_ACCEPT ?? "application/json, text/event-stream"),
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "events/stream", params: p }),
    signal: ac.signal,
  })
  const messages = []
  if (!(res.headers.get("content-type") ?? "").includes("text/event-stream")) {
    return { status: res.status, id, messages, error: await res.text() }
  }
  const timer = setTimeout(() => ac.abort(), ms)
  try {
    let buf = ""
    const dec = new TextDecoder()
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true })
      let i
      while ((i = buf.search(/\r?\n\r?\n/)) >= 0) {
        const frame = buf.slice(0, i)
        buf = buf.slice(i).replace(/^\r?\n\r?\n/, "")
        const data = frame.split(/\r?\n/).filter(l => l.startsWith("data:")).map(l => l.slice(5).trim()).join("")
        if (data) messages.push(JSON.parse(data))
      }
      if (until(messages)) break
    }
  } catch (e) {
    if (e?.name !== "AbortError") throw e
  } finally {
    clearTimeout(timer)
    ac.abort()
  }
  return { status: res.status, id, messages }
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
const ENVELOPE = ["eventId", "name", "timestamp", "data"]
const envelopeOk = e => ENVELOPE.every(k => k in e) && typeof e.eventId === "string" && typeof e.timestamp === "string" && !Number.isNaN(Date.parse(e.timestamp)) && e.data && typeof e.data === "object"
async function trigger(n) {
  if (TRIGGER_CMD) {
    execSync(TRIGGER_CMD, { env: { ...process.env, N: String(n) }, stdio: "inherit" })
    return
  }
  if (!TRIGGER) return
  const [tool, json] = [TRIGGER.slice(0, TRIGGER.indexOf(":")), TRIGGER.slice(TRIGGER.indexOf(":") + 1)]
  const args = JSON.parse(json.replace("__N__", String(n)))
  for (const k of Object.keys(args)) if (args[k] === "__N__") args[k] = n
  await rpc("tools/call", { name: tool, arguments: args })
}

// 1. discover + extension advertisement
{
  const r = await rpc("server/discover")
  const ext = r.body?.result?.capabilities?.extensions
  check("discover", r.status === 200, { status: r.status, extensions: ext, error: r.body?.error })
  check("discover.advertises-events-extension", !!ext && "io.modelcontextprotocol/events" in ext, ext)
}
// 2. events/list
let listed
{
  const r = await rpc("events/list")
  listed = r.body?.result?.events?.find(e => e.name === NAME)
  check("list.ok", r.status === 200 && Array.isArray(r.body?.result?.events), { status: r.status, error: r.body?.error, keys: Object.keys(r.body?.result ?? {}) })
  check("list.entry-shape", !!listed && Array.isArray(listed.delivery) && listed.delivery.length > 0, listed)
  check("list.advertises-poll-and-push", !!listed && listed.delivery.includes("poll") && listed.delivery.includes("push"), listed?.delivery)
}
// 3. poll: first poll (no cursor) -> no events + cursor; trigger; second poll -> events with envelope
let cursor
{
  const r1 = await rpc("events/poll", { name: NAME, arguments: ARGS })
  const res1 = r1.body?.result
  check("poll.first-returns-cursor", r1.status === 200 && typeof res1?.cursor === "string", { status: r1.status, error: r1.body?.error, result: res1 })
  check("poll.result-shape", !!res1 && Array.isArray(res1.events) && typeof res1.hasMore === "boolean" && Number.isInteger(res1.nextPollMs), { keys: Object.keys(res1 ?? {}), hasMore: res1?.hasMore, nextPollMs: res1?.nextPollMs, truncated: res1?.truncated })
  cursor = res1?.cursor
  await trigger(1)
  await sleep(SETTLE_MS)
  const r2 = await rpc("events/poll", { name: NAME, arguments: ARGS, cursor })
  const res2 = r2.body?.result
  const evs = res2?.events ?? []
  check("poll.sees-new-events", evs.length > 0, { status: r2.status, error: r2.body?.error, n: evs.length, first: evs[0] })
  check("poll.envelope", evs.length > 0 && evs.every(envelopeOk), evs[0])
  check("poll.event-carries-cursor-or-batch-cursor", typeof res2?.cursor === "string", { batchCursor: res2?.cursor, eventCursor: evs[0]?.cursor })
  cursor = res2?.cursor ?? cursor
  globalThis.__lastPollIds = evs.map(e => e.eventId)
}
// 4. stream from the poll cursor: must resume after it (no event already seen via poll)
let streamCursor
{
  await sleep(200)
  const s = await stream({ name: NAME, arguments: ARGS, cursor, heartbeatMs: 5000 }, { ms: 7000, until: m => m.filter(x => x.method === "notifications/events/event").length >= 2 })
  const active = s.messages.find(m => m.method === "notifications/events/active")
  check("stream.opens-with-active", s.messages[0]?.method === "notifications/events/active", { status: s.status, error: s.error, first: s.messages[0], n: s.messages.length })
  check("stream.active-carries-cursor", typeof active?.params?.cursor === "string", active?.params)
  const evs = s.messages.filter(m => m.method === "notifications/events/event")
  await trigger(2)
  check("stream.receives-events", evs.length > 0, { n: evs.length, methods: s.messages.map(m => m.method) })
  check("stream.envelope", evs.length > 0 && evs.every(m => envelopeOk(m.params) && typeof m.params.cursor === "string"), evs[0]?.params)
  check("stream.subscriptionId-meta", evs.length > 0 && evs.every(m => m.params?._meta?.["io.modelcontextprotocol/subscriptionId"] === s.id), { expected: s.id, got: evs[0]?.params?._meta })
  const seen = new Set(globalThis.__lastPollIds ?? [])
  check("cursor.poll-to-stream-no-replay", evs.length > 0 && evs.every(m => !seen.has(m.params.eventId)), { pollIds: [...seen], streamIds: evs.map(m => m.params.eventId) })
  streamCursor = evs.at(-1)?.params?.cursor
  globalThis.__streamIds = evs.map(m => m.params.eventId)
}
// 5. poll from the stream cursor: resumes after the last streamed event
{
  await sleep(1500)
  const r = await rpc("events/poll", { name: NAME, arguments: ARGS, cursor: streamCursor })
  const evs = r.body?.result?.events ?? []
  const seen = new Set(globalThis.__streamIds ?? [])
  check("cursor.stream-to-poll-accepted", r.status === 200 && !r.body?.error, { status: r.status, error: r.body?.error })
  check("cursor.stream-to-poll-no-replay", evs.every(e => !seen.has(e.eventId)), { streamIds: [...seen], pollIds: evs.map(e => e.eventId) })
}
// 6. reconnect after disconnect: reopen the stream from the last cursor, nothing already received repeats
{
  const s1 = await stream({ name: NAME, arguments: ARGS, cursor: streamCursor, heartbeatMs: 5000 }, { ms: 4000 })
  const got1 = s1.messages.filter(m => m.method === "notifications/events/event")
  const last = got1.at(-1)?.params?.cursor ?? s1.messages.filter(m => m.params?.cursor).at(-1)?.params?.cursor ?? streamCursor
  await sleep(2500) // disconnected window
  const s2 = await stream({ name: NAME, arguments: ARGS, cursor: last, heartbeatMs: 5000 }, { ms: 3000 })
  const got2 = s2.messages.filter(m => m.method === "notifications/events/event")
  const ids1 = new Set(got1.map(m => m.params.eventId))
  check("resume.after-disconnect-no-duplicates", got2.every(m => !ids1.has(m.params.eventId)), { first: [...ids1], second: got2.map(m => m.params.eventId) })
  check("resume.after-disconnect-catches-up", got2.length > 0, { n: got2.length, active: s2.messages[0]?.params })
}
// 7. error cases
{
  const r = await rpc("events/poll", { name: "no.such.event", arguments: {} })
  check("error.unknown-event", r.body?.error?.code === -32023 || r.status === 404 || !!r.body?.error, { status: r.status, error: r.body?.error })
  const r2 = await rpc("events/poll", { name: NAME, arguments: ARGS, cursor: "not-a-cursor" })
  check("error.garbage-cursor-rejected-or-truncated", !!r2.body?.error || r2.body?.result?.truncated === true, { status: r2.status, error: r2.body?.error, truncated: r2.body?.result?.truncated })
}
const failed = results.filter(r => !r.ok)
console.log(JSON.stringify({ summary: { total: results.length, failed: failed.map(f => f.check) } }))
process.exit(failed.length ? 1 : 0)
