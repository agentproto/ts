/**
 * The owner-opening part of the page bridge, run for real (`vm`) in a fake window: the code leaves the address, the key lives only in the
 * header of a call, a failed exchange has no fallback, a page with no code is unchanged, the plain messages, the chat window events.
 */
import { runInNewContext } from "node:vm"
import { describe, expect, it } from "vitest"
import { STANDALONE_REST_BRIDGE_SCRIPT } from "../ui-apps.js"
import { parseAppUiPagePath } from "../ui-page-path.js"

const ORIGIN = "https://h.example"
const KEY = "aok_secret-key-value"
const CODE = "aoc_one-time-code"
const tick = () => new Promise<void>(r => setImmediate(r))

interface Reply { status: number; body?: unknown; headers?: Record<string, string>; reject?: boolean }
interface Seen { url: string; init: { method?: string; headers?: Record<string, string>; redirect?: string; body?: string } }

function el(): any {
  const e: any = {
    children: [], attrs: {}, style: { cssText: "" }, nodeType: 1,
    setAttribute(k: string, v: string) { e.attrs[k] = v },
    hasAttribute: (k: string) => k in e.attrs,
    appendChild(c: any) { e.children.push(c); c.parentNode = e; return c },
    removeChild(c: any) { e.children = e.children.filter((x: any) => x !== c); c.parentNode = null },
    attachShadow() { const s = el(); e.shadow = s; return s },
  }
  return e
}

function load(opts: { hash?: string; language?: string; operator?: boolean; replies?: Reply[]; hold?: boolean; proxy?: boolean; hostname?: string; nav?: boolean; toolTarget?: string; ancestor?: string; path?: string } = {}) {
  const seen: Seen[] = []
  const replies = [...(opts.replies ?? [])]
  let releaseExchange: (() => void) | undefined
  const events: Array<[string, any]> = []
  const clock = { now: 1_000_000 }
  const listeners: Record<string, Array<(e: any) => void>> = {}
  const docListeners: Record<string, Array<(e: any) => void>> = {}
  const timers: Array<{ f: () => void; ms: number; id: number }> = []
  let timerId = 0
  const aborts: number[] = []
  const replaced: string[] = []
  const assigned: string[] = []
  const backs: number[] = []
  const loc: any = {
    hash: opts.hash ?? "", pathname: opts.path ?? "/apps/x/ui", search: "", href: ORIGIN + (opts.path ?? "/apps/x/ui"), origin: ORIGIN,
    hostname: opts.hostname ?? "h.example", protocol: "https:", ancestorOrigins: opts.ancestor === undefined ? undefined : [opts.ancestor], assign: (u: string) => assigned.push(u), reload: () => assigned.push("reload"), replace: (u: string) => assigned.push(`replace ${u}`),
  }
  const history: any = {
    state: null, length: 1,
    replaceState: (_s: unknown, _t: string, url: string) => { replaced.push(url); loc.hash = url.includes("#") ? url.slice(url.indexOf("#")) : "" },
    pushState: () => { history.length++ }, back: () => { backs.push(1) }, go: () => {},
  }
  const body = el()
  const root = el()
  root.style = { props: {} as Record<string, string>, setProperty(k: string, v: string) { this.props[k] = v } }
  const win: any = {}
  win.parent = win
  win.history = history
  if (opts.proxy !== false) win.TelegramWebviewProxy = { postEvent: (t: string, d: string) => { const v = d ? JSON.parse(d) : undefined; events.push([t, v === "" ? undefined : v]) } }
  const navListeners: Record<string, Array<(e: any) => void>> = {}
  const nav: any = { currentEntry: { index: 5 }, addEventListener: (n: string, f: (e: any) => void) => (navListeners[n] ??= []).push(f) }
  if (opts.nav) win.navigation = nav
  const sandbox: Record<string, unknown> = {
    window: win, location: loc, history, navigator: { language: opts.language ?? "en-US" },
    document: { documentElement: root, body, createElement: () => el(), addEventListener: (n: string, f: any) => (docListeners[n] ??= []).push(f) },
    addEventListener: (n: string, f: any) => (listeners[n] ??= []).push(f),
    setTimeout: (f: () => void, ms = 0) => { timers.push({ f, ms, id: ++timerId }); return timerId },
    clearTimeout: (id: number) => { const i = timers.findIndex(t => t.id === id); if (i >= 0) timers.splice(i, 1) },
    AbortController: class { signal = {}; abort() { aborts.push(1) } },
    Date: { now: () => clock.now }, URL, URLSearchParams, Promise, JSON, Error, encodeURIComponent, decodeURIComponent,
    fetch: (url: unknown, init: Seen["init"]) => (fetchRef.impl ?? fetchRef.base)(String(url), init),
  }
  const fetchRef: { impl?: (url: string, init: Seen["init"]) => Promise<any>; base: (url: string, init: Seen["init"]) => Promise<any> } = { base: (url: string, init: Seen["init"]) => {
      seen.push({ url: String(url), init })
      const isKey = String(url).endsWith("/open/telegram/key")
      if (isKey && opts.hold) return new Promise(r => { releaseExchange = () => r(res({ status: 200, body: { ok: true, key: KEY } })) })
      const r = replies.shift() ?? (isKey ? { status: 200, body: { ok: true, key: KEY } } : { status: 200, body: { ok: true } })
      return r.reject ? Promise.reject(new Error("network")) : Promise.resolve(res(r))
    },
  }
  const res = (r: Reply) => ({
    ok: r.status >= 200 && r.status < 300, status: r.status, headers: { get: (k: string) => r.headers?.[k] ?? null },
    json: () => Promise.resolve(r.body ?? {}),
  })
  let js = STANDALONE_REST_BRIDGE_SCRIPT.replace("<script>", "").replace("</script>", "")
  if (opts.toolTarget) js = js.replace('var toolTarget = "./tool-call";', `var toolTarget = ${JSON.stringify(opts.toolTarget)};`)
  if (opts.operator) js = js.replace("/* app operator */ false", "true")
  runInNewContext(js, sandbox)
  const fire = (n: string, e: any = {}) => (listeners[n] ?? []).forEach(f => f(e))
  const click = (href: string, extra: Record<string, unknown> = {}, anchor: Record<string, unknown> = {}) => {
    const a: any = { ...el(), tagName: "A", href, ...anchor }
    a.attrs.href = href
    const ev: any = { defaultPrevented: false, button: 0, target: a, preventDefault() { ev.defaultPrevented = true }, ...extra }
    ;(docListeners.click ?? []).forEach(f => f(ev))
    return ev
  }
  // Runs the short timers (settling, a retry pause); the notice's own 8 s timer stays.
  const flushTimers = () => { for (const t of timers.splice(0)) if (t.ms < 8000) t.f(); else timers.push(t) }
  // Runs the timers set for exactly ms (a request's own time limit).
  const expire = (ms: number) => { for (const t of timers.filter(x => x.ms === ms)) { timers.splice(timers.indexOf(t), 1); t.f() } }
  const navTo = (i: number) => { nav.currentEntry.index = i; (navListeners.currententrychange ?? []).forEach(f => f({})) }
  const navEvent = (e: any) => (navListeners.navigate ?? []).forEach(f => f(e))
  const tap = () => fire("pointerdown")
  return {
    fetchRef, aborts, expire, clock, history, navTo, navEvent, tap, win, loc, seen, events, replaced, assigned, backs, root, body, fire, click, flushTimers, listeners,
    release: () => releaseExchange?.(),
    types: () => events.map(e => e[0]),
    conn: () => win.McpApp.connect() as Promise<any>,
    notice: () => {
      const host = body.children[0]
      const box = host?.shadow?.children[0]
      return box ? { role: box.attrs.role as string, text: box.children[0].textContent as string, close: box.children[1] } : undefined
    },
  }
}

const hashOf = (more = "") => `#ownerCode=${CODE}${more}`
const toolCalls = (h: { seen: Seen[] }) => h.seen.filter(s => s.url.endsWith("tool-call") || s.url.includes("tool-call?"))

describe("owner code in the address", () => {
  it("leaves the address at once, keeping what belongs to the app, and the key is only ever in the header", async () => {
    const h = load({ hash: `#view=2&ownerCode=${CODE}&tgVersion=8.0&tgPlatform=ios&tgBg=%2317212b&tgHeader=%23ffffff&x=1` })
    expect(h.replaced).toEqual(["/apps/x/ui#view=2&x=1"])
    expect(h.loc.hash).toBe("#view=2&x=1")
    const conn = await h.conn()
    await conn.callTool("list_things", { a: 1 })
    await conn.callAppTool("@o/other", "read_it", {})
    const [exchange, own, cross] = h.seen
    expect(exchange!.url).toBe(`${ORIGIN}/apps/x/open/telegram/key`)
    expect(JSON.parse(exchange!.init.body!)).toEqual({ code: CODE })
    expect(own!.url).toBe(`${ORIGIN}/apps/x/tool-call`)
    expect(own!.init.headers!["x-agentproto-owner-key"]).toBe(KEY)
    expect(own!.init.redirect).toBe("error")
    expect(cross!.url).toBe(`${ORIGIN}/apps/x/tool-call?crossApp=%40o%2Fother`)
    expect(cross!.init.headers!["x-agentproto-owner-key"]).toBe(KEY)
    expect(cross!.init.redirect).toBe("error")
    // Found nowhere else: not in an url, a body, the address, the window, a notice.
    for (const s of h.seen) {
      expect(s.url).not.toContain(KEY)
      expect(s.init.body ?? "").not.toContain(KEY)
    }
    expect(JSON.stringify(h.replaced)).not.toContain(CODE)
    expect(JSON.stringify(h.seen.slice(1).map(s => s.init.body))).not.toContain(CODE)
    for (const k of Object.keys(h.win)) if (k !== "parent" && k !== "history") expect(JSON.stringify(h.win[k] ?? null) ?? "", k).not.toContain(KEY)
  })

  it("makes a call wait for the exchange", async () => {
    const h = load({ hash: hashOf(), hold: true })
    const conn = await h.conn()
    const p = conn.callTool("list_things", {})
    await tick()
    expect(h.seen).toHaveLength(1)
    h.release()
    await p
    expect(h.seen).toHaveLength(2)
    expect(h.seen[1]!.init.headers!["x-agentproto-owner-key"]).toBe(KEY)
  })

  it("has no operator fallback, before or after a failed exchange", async () => {
    const operator = "A".repeat(43)
    const h = load({ hash: `#ownerCode=${CODE}&operator=${operator}`, operator: true, hostname: "127.0.0.1", replies: [{ status: 401, body: { ok: false, error: "code_invalid" } }] })
    const conn = await h.conn()
    expect(conn.operatorSession).toBe(false)
    await expect(conn.callTool("list_things", {})).rejects.toMatchObject({ code: "owner_key_expired" })
    // One request only: the exchange. No operator session, no plain call.
    expect(h.seen).toHaveLength(1)
    expect(h.notice()!.text).toBe("Open the app again from the chat.")
  })

  it("says withdrawn access when the exchange finds it withdrawn", async () => {
    const h = load({ hash: hashOf(), replies: [{ status: 403, body: { ok: false, error: "access_withdrawn" } }] })
    const conn = await h.conn()
    await expect(conn.callTool("list_things", {})).rejects.toMatchObject({ code: "owner_access_withdrawn" })
    expect(h.notice()!.text).toBe("This account no longer has access.")
    expect(h.seen).toHaveLength(1)
  })
})

describe("other cases of the key exchange and the retry", () => {
  it("rejects visibly when the key route cannot be derived from a custom tool target", async () => {
    const h = load({ hash: hashOf(), toolTarget: "./other" })
    await expect((await h.conn()).callTool("list_things", {})).rejects.toMatchObject({ code: "bad_target" })
    expect(h.seen).toHaveLength(0)
    expect(h.notice()!.text).toBe("Open the app again from the chat.")
  })

  it("hints to open again inside a Telegram web frame, and not inside any other frame", async () => {
    const hint = async (ancestor: string | undefined) => {
      const h = load({ proxy: false, ancestor, replies: [{ status: 401, body: { error: "unauthorized" } }] })
      h.win.parent = {}
      await expect((await h.conn()).callTool("t", {})).rejects.toThrow("unauthorized")
      return h.notice()?.text
    }
    expect(await hint("https://web.telegram.org")).toBe("Open the app again from the chat.")
    expect(await hint("https://evil.example")).toBeUndefined()
    expect(await hint(undefined)).toBeUndefined() // no way to tell who the parent is
  })

  it("aborts a key exchange that never answers after 15 s, and every call then says the host is down", async () => {
    const h = load({ hash: hashOf(), hold: true })
    const conn = await h.conn()
    const p = conn.callTool("list_things", {}).catch((e: any) => e)
    await tick()
    h.expire(15000)
    expect(await p).toMatchObject({ code: "host_unreachable" })
    expect(h.aborts).toHaveLength(1)
    expect(h.notice()!.text).toBe("The host is not answering. Try again in a moment.")
    expect(h.seen).toHaveLength(1)
  })

  it("aborts a call that never answers after 65 s, frees its place and never retries it", async () => {
    const h = load({ hash: hashOf() })
    let started = 0
    h.fetchRef.impl = (url: string, init: Seen["init"]) => {
      if (url.endsWith("/open/telegram/key")) return h.fetchRef.base(url, init)
      started++
      return new Promise(() => {}) // never answers
    }
    const conn = await h.conn()
    const results = Array.from({ length: 7 }, (_, n) => conn.callTool("list_things", { n }).catch((e: any) => e))
    await tick()
    expect(started).toBe(6) // the 7th waits for a place
    h.expire(65000)
    await tick()
    expect(started).toBe(7) // the seventh started once the first six were freed
    h.expire(65000)
    const all = await Promise.all(results)
    expect(all.every((r: any) => r.code === "host_unreachable")).toBe(true)
    expect(started).toBe(7) // none retried
    expect(h.aborts).toHaveLength(7)
  })

  it("sends a name with a write verb after the read prefix once, and still retries real read names once", async () => {
    const limited: Reply = { status: 429, body: { error: "rate_limited" }, headers: { "retry-after": "1" } }
    const sentFor = async (name: string) => {
      const h = load({ hash: hashOf(), replies: [{ status: 200, body: { ok: true, key: KEY } }, limited, limited] })
      const p = (await h.conn()).callTool(name, {}).catch((e: Error) => e)
      for (let i = 0; i < 6; i++) { await tick(); h.flushTimers() }
      await p
      return toolCalls(h).length
    }
    for (const name of ["status_update", "search_replace", "read_write", "get_create"]) expect(await sentFor(name), name).toBe(1)
    for (const name of ["x_list", "list_things", "meeting.read", "workflow_status"]) expect(await sentFor(name), name).toBe(2)
  })

  it("does not retry a name that reads and writes", async () => {
    const limited: Reply = { status: 429, body: { error: "rate_limited" } }
    for (const name of ["get_or_create", "search_and_replace", "read_and_ack"]) {
      const h = load({ hash: hashOf(), replies: [{ status: 200, body: { ok: true, key: KEY } }, limited, limited] })
      await expect((await h.conn()).callTool(name, {})).rejects.toMatchObject({ code: "rate_limited" })
      expect(toolCalls(h), name).toHaveLength(1)
    }
  })
})

describe("calls in flight", () => {
  it("keeps at most 6 owner calls running, answers all 15 and starts them in order", async () => {
    const h = load({ hash: hashOf() })
    let running = 0, peak = 0
    const started: number[] = []
    const gates: Array<() => void> = []
    // Replace the fake fetch's tool-call answer by one that waits for a gate.
    const sandboxFetch = h.fetchRef
    h.fetchRef.impl = (url: string, init: Seen["init"]) => {
      if (url.endsWith("/open/telegram/key")) return sandboxFetch.base(url, init)
      running++; peak = Math.max(peak, running)
      started.push(JSON.parse(init.body!).args.n)
      return new Promise(r => gates.push(() => { running--; r({ ok: true, status: 200, headers: { get: () => null }, json: () => Promise.resolve({ ok: true }) }) }))
    }
    const conn = await h.conn()
    const all = Array.from({ length: 15 }, (_, n) => conn.callTool("send_it", { n }))
    for (let i = 0; i < 60 && (started.length < 15 || gates.length); i++) { await tick(); gates.shift()?.() }
    await Promise.all(all)
    expect(peak).toBe(6)
    expect(started).toEqual(Array.from({ length: 15 }, (_, n) => n))
  })

  it("frees a place when a call fails", async () => {
    const h = load({ hash: hashOf() })
    h.fetchRef.impl = (url: string, init: Seen["init"]) => {
      if (url.endsWith("/open/telegram/key")) return h.fetchRef.base(url, init)
      return Promise.reject(new Error("network"))
    }
    const conn = await h.conn()
    const results = await Promise.allSettled(Array.from({ length: 10 }, (_, n) => conn.callTool("send_it", { n })))
    expect(results.every(r => r.status === "rejected")).toBe(true)
  })
})

describe("a page opened with no owner code", () => {
  it("is as before: no exchange, no change of the address, plain call, nothing sent to a chat window", async () => {
    const h = load({ hash: "#view=2" })
    expect(h.replaced).toEqual([])
    const conn = await h.conn()
    await conn.callTool("list_things", {})
    expect(h.seen).toHaveLength(1)
    expect(h.seen[0]!.url).toBe("./tool-call")
    expect(Object.keys(h.seen[0]!.init.headers!)).toEqual(["content-type"])
    expect(h.seen[0]!.init.redirect).toBe("follow")
    expect(h.events).toEqual([])
    expect(h.win.Telegram).toBeUndefined()
    expect(Object.keys(h.listeners)).toEqual([])
  })

  it("only hints to open again after a refusal inside a chat window (a reloaded page has no key by design)", async () => {
    const inChat = load({ replies: [{ status: 401, body: { error: "unauthorized" } }] })
    await expect((await inChat.conn()).callTool("t", {})).rejects.toThrow("unauthorized")
    expect(inChat.notice()!.text).toBe("Open the app again from the chat.")
    const plain = load({ proxy: false, replies: [{ status: 401, body: { error: "unauthorized" } }] })
    await expect((await plain.conn()).callTool("t", {})).rejects.toThrow("unauthorized")
    expect(plain.notice()).toBeUndefined()
  })
})

describe("plain messages", () => {
  const refuse = (status: number, error: string, extra: Partial<Reply> = {}): Reply => ({ status, body: { ok: false, error }, ...extra })

  it("host_only rejects with its code; silent while loading, shown after a tap, once for a burst, in French on a French browser", async () => {
    const h = load({ hash: hashOf(), replies: [{ status: 200, body: { ok: true, key: KEY } }, refuse(403, "host_only"), refuse(403, "host_only"), refuse(403, "host_only"), refuse(403, "host_only")] })
    const conn = await h.conn()
    await expect(conn.callTool("send_it", {})).rejects.toMatchObject({ code: "host_only", status: 403 })
    expect(h.notice()).toBeUndefined() // before any tap or key press
    h.fire("pointerdown")
    await expect(conn.callTool("send_it", {})).rejects.toMatchObject({ code: "host_only" })
    expect(h.notice()).toMatchObject({ role: "status", text: "This action is done on your computer." })
    await expect(conn.callTool("send_it", {})).rejects.toMatchObject({ code: "host_only" })
    expect(h.body.children).toHaveLength(1) // never twice at once
    h.notice()!.close.onclick()
    expect(h.body.children).toHaveLength(0) // dismissible
    // A poll refused long after the last tap stays silent, however often it repeats.
    h.clock.now += 10_000
    await expect(conn.callTool("send_it", {})).rejects.toMatchObject({ code: "host_only" })
    expect(h.notice()).toBeUndefined()

    const f = load({ hash: hashOf(), language: "fr-FR", replies: [{ status: 200, body: { ok: true, key: KEY } }, refuse(403, "host_only")] })
    f.fire("keydown")
    await expect((await f.conn()).callTool("send_it", {})).rejects.toMatchObject({ code: "host_only" })
    expect(f.notice()!.text).toBe("Cette action se fait sur ton ordinateur.")
  })

  it("expired, wrong-app and withdrawn keys, and a host that does not answer", async () => {
    const cases: Array<[Reply, string, string]> = [
      [refuse(401, "owner_key_expired"), "owner_key_expired", "Open the app again from the chat."],
      [refuse(403, "owner_key_wrong_app"), "owner_key_wrong_app", "Open the app again from the chat."],
      [refuse(403, "owner_access_withdrawn"), "owner_access_withdrawn", "This account no longer has access."],
      [{ status: 200, reject: true }, "host_unreachable", "The host is not answering. Try again in a moment."],
      [refuse(503, "busy"), "busy", "The host is not answering. Try again in a moment."],
    ]
    for (const [reply, code, text] of cases) {
      const h = load({ hash: hashOf(), replies: [{ status: 200, body: { ok: true, key: KEY } }, reply] })
      await expect((await h.conn()).callTool("send_it", {})).rejects.toMatchObject({ code })
      expect(h.notice()!.text, code).toBe(text)
    }
    const fr = load({ hash: hashOf(), language: "fr", replies: [{ status: 200, body: { ok: true, key: KEY } }, refuse(403, "owner_access_withdrawn")] })
    await expect((await fr.conn()).callTool("send_it", {})).rejects.toMatchObject({ code: "owner_access_withdrawn" })
    expect(fr.notice()!.text).toBe("Ce compte n'a plus accès.")
  })

  it("tells a polling page once, not once per poll, until the next tap", async () => {
    const gone = refuse(401, "owner_key_expired")
    const h = load({ hash: hashOf(), replies: [{ status: 200, body: { ok: true, key: KEY } }, gone, gone, gone, gone, gone] })
    const conn = await h.conn()
    for (let i = 0; i < 3; i++) await expect(conn.callTool("list_things", {})).rejects.toMatchObject({ code: "owner_key_expired" })
    expect(h.notice()!.text).toBe("Open the app again from the chat.")
    h.notice()!.close.onclick()
    h.clock.now += 60_000
    await expect(conn.callTool("list_things", {})).rejects.toMatchObject({ code: "owner_key_expired" })
    expect(h.notice()).toBeUndefined() // dismissed once, no tap since: not again
    h.tap()
    await expect(conn.callTool("list_things", {})).rejects.toMatchObject({ code: "owner_key_expired" })
    expect(h.notice()!.text).toBe("Open the app again from the chat.")
  })

  it("retries a read once after a 429, and never a write", async () => {
    const limited = refuse(429, "rate_limited", { headers: { "retry-after": "1" } })
    const read = load({ hash: hashOf(), replies: [{ status: 200, body: { ok: true, key: KEY } }, limited, limited] })
    const rc = await read.conn()
    const p = rc.callTool("list_things", {}).catch((e: Error) => e)
    for (let i = 0; i < 6; i++) { await tick(); read.flushTimers() }
    expect(await p).toMatchObject({ code: "rate_limited" })
    expect(toolCalls(read)).toHaveLength(2) // once, then one retry, with the same request id
    expect(JSON.parse(toolCalls(read)[0]!.init.body!).requestId).toBe(JSON.parse(toolCalls(read)[1]!.init.body!).requestId)
    expect(read.notice()!.text).toBe("Too many requests. Try again in a moment.")

    const write = load({ hash: hashOf(), replies: [{ status: 200, body: { ok: true, key: KEY } }, limited, limited] })
    await expect((await write.conn()).callTool("send_it", {})).rejects.toMatchObject({ code: "rate_limited" })
    expect(toolCalls(write)).toHaveLength(1)
  })
})

describe("the chat window", () => {
  it("announces itself, expands, disables the swipe, then asks for fullscreen and the two safe areas on a client that has them", () => {
    const h = load({ hash: hashOf("&tgPlatform=ios&tgVersion=8.0&tgBg=%2317212b&tgHeader=%23ffffff") })
    expect(h.types()).toEqual([
      "web_app_ready",
      "web_app_expand",
      "web_app_setup_swipe_behavior",
      "web_app_request_fullscreen",
      "web_app_request_safe_area",
      "web_app_request_content_safe_area",
      "web_app_set_background_color",
      "web_app_set_header_color",
    ])
    expect(h.events.find(e => e[0] === "web_app_setup_swipe_behavior")![1]).toEqual({ allow_vertical_swipe: false })
    expect(h.events.find(e => e[0] === "web_app_set_header_color")![1]).toEqual({ color: "#ffffff" })
    expect(h.root.attrs["data-color-scheme"]).toBe("dark")
    // Asked, then followed on the element: the page is never repainted or moved here (no color-scheme, no padding, no variable).
    expect(h.root.attrs["data-tg-fullscreen"]).toBe("pending")
    expect(h.root.style.colorScheme).toBeUndefined()
    expect(h.root.style.paddingTop).toBeUndefined()
    expect(h.root.style.props).toEqual({})
  })

  it("sends no event an old client does not know, and asks for neither fullscreen nor a safe area before 8.0", () => {
    const old = load({ hash: hashOf("&tgPlatform=ios&tgVersion=6.0&tgBg=%2317212b") })
    expect(old.types()).toEqual(["web_app_ready", "web_app_expand"])
    const mid = load({ hash: hashOf("&tgPlatform=android&tgVersion=7.7") })
    expect(mid.types()).toEqual(["web_app_ready", "web_app_expand", "web_app_setup_swipe_behavior"])
    expect(load({ hash: hashOf() }).types()).toEqual(["web_app_ready", "web_app_expand"])
    for (const h of [old, mid, load({ hash: hashOf("&tgVersion=7.10") })]) {
      expect(h.types().filter(t => /fullscreen|safe_area/.test(t))).toEqual([])
      expect(h.root.attrs["data-tg-fullscreen"]).toBeUndefined()
    }
  })

  it("ignores hostile launch parameters, and the text colour is not a fact the bridge knows", () => {
    const h = load({ hash: hashOf("&tgPlatform=ios%26x&tgVersion=99%3Cb%3E&tgBg=red&tgHeader=%23zzzzzz&tgText=%23ffffff&extra=1") })
    expect(h.types()).toEqual(["web_app_ready", "web_app_expand"])
    expect(h.root.attrs["data-color-scheme"]).toBeUndefined()
    expect(h.replaced).toEqual(["/apps/x/ui#tgText=%23ffffff&extra=1"]) // the launch keys leave the address; anything else is the app's own
  })

  it("applies a theme change, and keeps an app's own receiver on each of the three the client may call", () => {
    const h = load({ hash: hashOf("&tgVersion=8.0") })
    const seen: string[] = []
    h.win.Telegram.WebView.receiveEvent = (t: string) => seen.push(`wv:${t}`)
    h.win.TelegramGameProxy.receiveEvent = (t: string) => seen.push(`gp:${t}`)
    h.win.TelegramGameProxy_receiveEvent = (t: string) => seen.push(`gpe:${t}`)
    h.events.length = 0
    h.win.Telegram.WebView.receiveEvent("theme_changed", { theme_params: { bg_color: "#ffffff", header_bg_color: "#eeeeee" } })
    expect(h.root.attrs["data-color-scheme"]).toBe("light")
    expect(h.types()).toEqual(["web_app_set_background_color", "web_app_set_header_color"])
    h.win.TelegramGameProxy.receiveEvent("x")
    h.win.TelegramGameProxy_receiveEvent("y")
    expect(seen).toEqual(["wv:theme_changed", "gp:x", "gpe:y"])
  })

  it("survives a page that chains the receiver the usual way: no recursion, the page's function once, ours once", () => {
    const h = load({ hash: hashOf("&tgVersion=8.0") })
    const calls: string[] = []
    const chain = (owner: any, key: string, label: string) => {
      const old = owner[key]
      owner[key] = function (t: string, d: unknown) { calls.push(label); old(t, d) }
    }
    chain(h.win.Telegram.WebView, "receiveEvent", "wv")
    chain(h.win.TelegramGameProxy, "receiveEvent", "gp")
    chain(h.win, "TelegramGameProxy_receiveEvent", "gpe")
    const ev = { theme_params: { bg_color: "#ffffff" } }
    for (const [fn, label] of [[() => h.win.Telegram.WebView.receiveEvent("theme_changed", ev), "wv"], [() => h.win.TelegramGameProxy.receiveEvent("theme_changed", ev), "gp"], [() => h.win.TelegramGameProxy_receiveEvent("theme_changed", ev), "gpe"]] as const) {
      calls.length = 0
      h.events.length = 0
      h.flushTimers()
      fn()
      expect(calls, label).toEqual([label])
      expect(h.types().filter(t => t === "web_app_set_background_color"), label).toHaveLength(1)
    }
  })

  it("keeps working when the client's own script later replaces the receiver objects wholesale", () => {
    const h = load({ hash: hashOf("&tgVersion=8.0") })
    const seen: string[] = []
    h.win.Telegram.WebView = { receiveEvent: (t: string) => seen.push(t) }
    h.win.TelegramGameProxy = { receiveEvent: (t: string) => seen.push(`gp:${t}`) }
    h.events.length = 0
    h.win.Telegram.WebView.receiveEvent("theme_changed", { theme_params: { bg_color: "#000000" } })
    h.win.TelegramGameProxy.receiveEvent("theme_changed", { theme_params: { bg_color: "#111111" } })
    expect(seen).toEqual(["theme_changed", "gp:theme_changed"])
    expect(h.types()).toHaveLength(4)
  })

  it("counts one event once when it arrives through two receivers, or a receiver and the message channel", () => {
    const h = load({ hash: hashOf("&tgVersion=8.0") })
    h.win.history.pushState({}, "", "/a")
    h.win.Telegram.WebView.receiveEvent("back_button_pressed", "")
    h.win.TelegramGameProxy.receiveEvent("back_button_pressed", "")
    h.win.TelegramGameProxy_receiveEvent("back_button_pressed", "")
    h.fire("message", { source: h.win.parent, origin: "https://web.telegram.org", data: JSON.stringify({ eventType: "back_button_pressed", eventData: "" }) })
    expect(h.backs).toHaveLength(1)
    h.flushTimers() // a later task: a second press is a second press
    h.win.Telegram.WebView.receiveEvent("back_button_pressed", "")
    expect(h.backs).toHaveLength(2)
  })

  it("accepts a message from a Telegram web origin only", () => {
    const h = load({ hash: hashOf("&tgVersion=8.0") })
    const msg = (origin: string) => h.fire("message", { source: h.win.parent, origin, data: JSON.stringify({ eventType: "theme_changed", eventData: { theme_params: { bg_color: "#ffffff" } } }) })
    msg("https://evil.example")
    expect(h.root.attrs["data-color-scheme"]).toBeUndefined()
    msg("https://web.telegram.org")
    expect(h.root.attrs["data-color-scheme"]).toBe("light")
  })

  it("posts to the exact Telegram web origins from a frame, and to the notify interface when that is what the client offers", () => {
    const h = load({ hash: hashOf("&tgVersion=8.0"), proxy: false })
    const posted: Array<[string, string]> = []
    h.win.parent = { postMessage: (d: string, o: string) => posted.push([d, o]) }
    h.win.Telegram.WebView.receiveEvent("theme_changed", { theme_params: { bg_color: "#ffffff" } })
    expect(posted.filter(p => JSON.parse(p[0]).eventType === "web_app_set_background_color").map(p => p[1])).toEqual(["https://web.telegram.org", "https://webk.telegram.org", "https://webz.telegram.org"])

    const n = load({ hash: hashOf("&tgVersion=8.0"), proxy: false })
    const notified: string[] = []
    n.win.external = { notify: (d: string) => notified.push(d) }
    n.win.Telegram.WebView.receiveEvent("theme_changed", { theme_params: { bg_color: "#ffffff" } })
    expect(notified.map(d => JSON.parse(d).eventType)).toEqual(["web_app_set_background_color", "web_app_set_header_color"])
  })
})

describe("back button", () => {
  const press = (h: ReturnType<typeof load>) => h.win.Telegram.WebView.receiveEvent("back_button_pressed", "")
  const forward = (h: ReturnType<typeof load>) => { h.history.length++; h.fire("hashchange") }

  it("without the navigation API: shown after a step, one step per press, hidden on the first page, never before it", () => {
    const h = load({ hash: hashOf("&tgVersion=8.0") })
    h.events.length = 0
    press(h)
    expect(h.backs).toHaveLength(0) // first page: nothing to go back to
    forward(h)
    expect(h.events).toEqual([["web_app_setup_back_button", { is_visible: true }]])
    forward(h)
    expect(h.events).toHaveLength(1) // already shown
    h.flushTimers()
    press(h)
    expect(h.backs).toHaveLength(1)
    h.fire("popstate"); h.fire("hashchange"); h.flushTimers()
    h.flushTimers()
    press(h)
    expect(h.backs).toHaveLength(2)
    h.fire("popstate"); h.fire("hashchange"); h.flushTimers()
    expect(h.events.at(-1)).toEqual(["web_app_setup_back_button", { is_visible: false }])
    h.flushTimers()
    press(h)
    expect(h.backs).toHaveLength(2)
  })

  it("without the navigation API: a hashchange that arrives after the settle timer is still not a step forward", () => {
    const h = load({ hash: hashOf("&tgVersion=8.0") })
    forward(h)
    h.flushTimers()
    press(h)
    h.fire("popstate")
    h.flushTimers() // the timer runs first, the hashchange comes in a later task
    h.fire("hashchange")
    expect(h.events.at(-1)).toEqual(["web_app_setup_back_button", { is_visible: false }])
    h.flushTimers()
    press(h)
    expect(h.backs).toHaveLength(1) // the page did not leave its first page
  })

  it("without the navigation API: replaceState and a replaced hash never show it; pushState does", () => {
    const h = load({ hash: hashOf("&tgVersion=8.0") })
    h.events.length = 0
    h.win.history.replaceState({}, "", "/apps/x/ui#a")
    h.fire("hashchange") // location.replace("#b"): the entry is replaced, the history does not grow
    h.fire("hashchange")
    expect(h.events).toEqual([])
    h.win.history.pushState({}, "", "/next")
    expect(h.events).toEqual([["web_app_setup_back_button", { is_visible: true }]])
  })

  it("with the navigation API: only the entry index against the index at load", () => {
    const h = load({ hash: hashOf("&tgVersion=8.0"), nav: true })
    h.events.length = 0
    h.navTo(5) // a replace: same index
    expect(h.events).toEqual([])
    h.win.history.pushState({}, "", "/n") // not counted here: the index is what counts
    expect(h.events).toEqual([])
    h.navTo(6)
    expect(h.events).toEqual([["web_app_setup_back_button", { is_visible: true }]])
    h.navTo(7)
    press(h)
    expect(h.backs).toHaveLength(1)
    h.navTo(6)
    expect(h.events).toHaveLength(1) // still shown
    h.navTo(5)
    expect(h.events.at(-1)).toEqual(["web_app_setup_back_button", { is_visible: false }])
    h.flushTimers()
    press(h)
    expect(h.backs).toHaveLength(1)
    h.navTo(4) // never below the first page
    expect(h.events).toHaveLength(2)
  })
})

describe("the window brick", () => {
  const press = (h: ReturnType<typeof load>) => h.win.Telegram.WebView.receiveEvent("back_button_pressed", "")
  const brick = (h: ReturnType<typeof load>) => h.win.AgentprotoWindow as any

  it("gives the app the press once no step back is left, on the button it asked for", () => {
    const h = load({ hash: hashOf("&tgVersion=8.0") })
    const seen: string[] = []
    h.events.length = 0
    brick(h).backButton.onPress(() => seen.push("press"))
    brick(h).backButton.show()
    expect(h.events).toEqual([["web_app_setup_back_button", { is_visible: true }]])
    press(h)
    expect(seen).toEqual(["press"])
    expect(h.backs).toEqual([])
    brick(h).backButton.hide()
    expect(h.events.at(-1)).toEqual(["web_app_setup_back_button", { is_visible: false }])
    // The bridge counts one event once per task: a second press arrives in a second task.
    h.flushTimers()
    press(h)
    expect(seen).toEqual(["press", "press"])
    expect(h.backs).toEqual([])
  })

  it("keeps the press while a step back exists, and never hands it to the app", () => {
    const h = load({ hash: hashOf("&tgVersion=8.0") })
    const seen: string[] = []
    brick(h).backButton.onPress(() => seen.push("press"))
    brick(h).backButton.show()
    h.win.history.pushState({}, "", "/next")
    press(h)
    expect(h.backs).toHaveLength(1)
    expect(seen).toEqual([])
  })

  it("shows no button at all to a client older than 6.1", () => {
    const h = load({ hash: hashOf("&tgVersion=6.0") })
    const seen: string[] = []
    h.events.length = 0
    brick(h).backButton.onPress(() => seen.push("press"))
    brick(h).backButton.show()
    expect(h.types()).toEqual([])
    press(h)
    expect(seen).toEqual(["press"]) // the handler is the page's own: no button was ever asked for
  })

  it("turns the two safe areas into the variables a page reads in CSS, and follows fullscreen", () => {
    const h = load({ hash: hashOf("&tgVersion=8.0") })
    h.win.Telegram.WebView.receiveEvent("safe_area_changed", { safeAreaInset: { top: 12, bottom: 34, left: 0, right: 0 } })
    h.win.Telegram.WebView.receiveEvent("content_safe_area_changed", { contentSafeAreaInset: { top: 5, bottom: 6, left: 7, right: 8 } })
    expect(h.root.style.props).toEqual({
      "--tg-safe-area-inset-top": "12px",
      "--tg-safe-area-inset-bottom": "34px",
      "--tg-safe-area-inset-left": "0px",
      "--tg-safe-area-inset-right": "0px",
      "--tg-content-safe-area-inset-top": "5px",
      "--tg-content-safe-area-inset-bottom": "6px",
      "--tg-content-safe-area-inset-left": "7px",
      "--tg-content-safe-area-inset-right": "8px",
    })
    h.win.Telegram.WebView.receiveEvent("fullscreen_changed", { is_fullscreen: true, blur_enabled: false })
    expect(h.root.attrs["data-tg-fullscreen"]).toBe("on")
    expect(brick(h).fullscreen).toBe("on")
    h.win.Telegram.WebView.receiveEvent("fullscreen_failed", { error: "UNSUPPORTED" })
    expect(brick(h).fullscreen).toBe("failed")
    expect(h.root.attrs["data-tg-fullscreen"]).toBe("failed")
  })
})

describe("links", () => {
  const sent = (h: ReturnType<typeof load>) => h.events.filter(e => e[0].startsWith("web_app_open"))

  it("sends other origins outside, t.me through its own event, and keeps same-origin links in the page", () => {
    const h = load({ hash: hashOf("&tgVersion=8.0") })
    expect(h.click("https://example.com/a?b=1").defaultPrevented).toBe(true)
    expect(sent(h)).toEqual([["web_app_open_link", { url: "https://example.com/a?b=1" }]])
    h.click("https://t.me/somebot?start=x")
    expect(sent(h).at(-1)).toEqual(["web_app_open_tg_link", { path_full: "/somebot?start=x" }])
    const same = h.click(`${ORIGIN}/apps/x/ui/page2`)
    expect(same.defaultPrevented).toBe(false)
    expect(sent(h)).toHaveLength(2)
  })

  it("never forwards another scheme, and lets a page's own handler win", () => {
    const h = load({ hash: hashOf("&tgVersion=8.0") })
    for (const href of ["javascript:alert(1)", "data:text/html,x", "mailto:a@b.c", "tg://resolve?domain=x", "file:///etc/passwd", "ftp://x/y"]) {
      expect(h.click(href).defaultPrevented, href).toBe(false)
    }
    expect(h.click("https://example.com/", { defaultPrevented: true }).defaultPrevented).toBe(true)
    expect(sent(h)).toEqual([])
  })

  it("leaves a link to the browser when no channel or no supported version can take it, and a modified click too", async () => {
    const noChannel = load({ hash: hashOf("&tgVersion=8.0"), proxy: false })
    expect(noChannel.click("https://example.com/").defaultPrevented).toBe(false)
    const conn0 = await noChannel.conn()
    const opened: string[] = []
    noChannel.win.open = (u: string) => opened.push(u)
    await conn0.openLink("https://example.com/z")
    expect(opened).toEqual(["https://example.com/z"])
    const old = load({ hash: hashOf("&tgVersion=6.0") })
    expect(old.click("https://example.com/").defaultPrevented).toBe(false)
    expect(sent(old)).toEqual([])
    const h = load({ hash: hashOf("&tgVersion=8.0") })
    for (const key of ["ctrlKey", "metaKey", "shiftKey", "altKey"]) expect(h.click("https://example.com/", { [key]: true }).defaultPrevented, key).toBe(false)
    expect(sent(h)).toEqual([])
  })

  it("handles an SVG anchor and an area like an anchor, and a t.me address with a port like any other link", () => {
    const h = load({ hash: hashOf("&tgVersion=8.0") })
    const svg = h.click("https://example.com/s", {}, { tagName: "a", href: { baseVal: "https://example.com/s" } })
    expect(svg.defaultPrevented).toBe(true)
    const area = h.click("https://example.com/area", {}, { tagName: "AREA" })
    expect(area.defaultPrevented).toBe(true)
    h.click("https://t.me:8443/somebot")
    expect(sent(h)).toEqual([
      ["web_app_open_link", { url: "https://example.com/s" }],
      ["web_app_open_link", { url: "https://example.com/area" }],
      ["web_app_open_link", { url: "https://t.me:8443/somebot" }],
    ])
  })

  it("routes openLink the same way and refuses a scheme that is not http(s)", async () => {
    const h = load({ hash: hashOf("&tgVersion=8.0") })
    const conn = await h.conn()
    await conn.openLink("https://example.com/z")
    expect(sent(h)).toEqual([["web_app_open_link", { url: "https://example.com/z" }]])
    await conn.openLink("/apps/x/ui/other")
    expect(h.assigned).toEqual([`${ORIGIN}/apps/x/ui/other`])
    await expect(conn.openLink("javascript:alert(1)")).rejects.toThrow("only http(s)")
    expect(sent(h)).toHaveLength(1)
  })
})

describe("window.open fallback", () => {
  it("opens another origin with noopener when no channel takes the link", async () => {
    const h = load({ hash: hashOf("&tgVersion=8.0"), proxy: false })
    const opened: unknown[][] = []
    h.win.open = (...a: unknown[]) => opened.push(a)
    await (await h.conn()).openLink("https://example.com/z")
    expect(opened).toEqual([["https://example.com/z", "_blank", "noopener"]])
  })
})

describe("moving to another page of the same app", () => {
  const CODE2 = "aoc_handover-one-time-code"
  const handoverReply = { status: 200, body: { ok: true, code: CODE2 } }
  const keyReply = { status: 200, body: { ok: true, key: KEY } }

  it("keeps the key out of the URL: asks handover with the key in the header, then assigns with the code and the Telegram facts in the fragment, keeping the app's own fragment", async () => {
    const h = load({ hash: `#view=2&ownerCode=${CODE}&tgPlatform=ios&tgVersion=8.0&tgBg=%2317212b`, replies: [keyReply, handoverReply] })
    const conn = await h.conn()
    await conn.navigate(`${ORIGIN}/apps/x/ui/page2#tab=3`)
    expect(h.seen).toHaveLength(2)
    const hand = h.seen[1]!
    expect(hand.url).toBe(`${ORIGIN}/apps/x/open/telegram/handover`)
    expect(hand.init.method).toBe("POST")
    expect(hand.init.redirect).toBe("error")
    expect(hand.init.headers!["x-agentproto-owner-key"]).toBe(KEY)
    expect(JSON.parse(hand.init.body!)).toEqual({})
    expect(hand.url).not.toContain(KEY)
    expect(hand.init.body).not.toContain(KEY)
    expect(h.assigned).toEqual([`${ORIGIN}/apps/x/ui/page2#tab=3&ownerCode=${CODE2}&tgPlatform=ios&tgVersion=8.0&tgBg=%2317212b&ownerTrail=%5B%22%2Fapps%2Fx%2Fui%22%5D`])
    expect(h.assigned[0]).not.toContain(KEY)
    expect(JSON.stringify(h.history.state)).not.toContain(KEY)
    for (const k of Object.keys(h.win)) if (k !== "parent" && k !== "history") expect(JSON.stringify(h.win[k] ?? null) ?? "", k).not.toContain(KEY)
  })

  it("refuses every URL that is not this app's own page, without asking for a code or navigating", async () => {
    const h = load({ hash: hashOf(), replies: [keyReply] })
    const conn = await h.conn()
    for (const url of [
      "https://evil.example/apps/x/ui/page2",
      `${ORIGIN}/apps/y/ui/page2`,
      "javascript:alert(1)",
      "data:text/html,x",
      `${ORIGIN}/apps/x/ui/../other`,
      `${ORIGIN}/apps/x/ui/%2e%2e/other`,
      `${ORIGIN}/apps/x/ui/%2fother`,
      `${ORIGIN}/apps/x/ui/..%2fother`,
      `${ORIGIN}/apps/x/other`,
      `${ORIGIN}/apps/x/ui/assets/help.html`,
      `${ORIGIN}/apps/x/ui/Assets/help.html`,
      `${ORIGIN}/apps/x/ui/icons/1`,
      `${ORIGIN}/apps/x/ui/a/b/c/d/e`,
      `${ORIGIN}/apps/x/ui//page2`,
    ]) {
      await expect(conn.navigate(url), url).rejects.toMatchObject({ code: "bad_target" })
    }
    await expect(conn.navigate("page2")).rejects.toMatchObject({ code: "bad_target" })
    expect(h.seen).toHaveLength(1) // only the opening exchange
    expect(h.assigned).toEqual([])
  })

  it("shows the existing notice and does not navigate when the handover fails", async () => {
    const h = load({ hash: hashOf(), replies: [keyReply, { status: 403, body: { ok: false, error: "owner_access_withdrawn" } }] })
    const conn = await h.conn()
    await expect(conn.navigate(`${ORIGIN}/apps/x/ui/page2`)).rejects.toMatchObject({ code: "owner_access_withdrawn" })
    expect(h.assigned).toEqual([])
    expect(h.notice()!.text).toBe("This account no longer has access.")
  })

  it("without an owner key (a paired browser or the computer): plain navigation, no request", async () => {
    const h = load({ hash: "#view=2" })
    const conn = await h.conn()
    await conn.navigate(`${ORIGIN}/apps/x/ui/page2#a=1`)
    expect(h.seen).toEqual([])
    expect(h.assigned).toEqual([`${ORIGIN}/apps/x/ui/page2#a=1`])
  })

  it("with window.navigation: intercepts a cross-document move to this app's own page and handles it like navigate", async () => {
    const h = load({ hash: hashOf(), nav: true, replies: [keyReply, handoverReply] })
    await h.conn()
    const ev: any = { cancelable: true, defaultPrevented: false, navigationType: "push", downloadRequest: null, destination: { url: `${ORIGIN}/apps/x/ui/page2#x=1`, sameDocument: false }, preventDefault() { ev.defaultPrevented = true } }
    h.navEvent(ev)
    await tick()
    await tick()
    expect(ev.defaultPrevented).toBe(true)
    expect(h.seen.at(-1)!.url).toBe(`${ORIGIN}/apps/x/open/telegram/handover`)
    expect(h.assigned).toEqual([`${ORIGIN}/apps/x/ui/page2#x=1&ownerCode=${CODE2}&ownerTrail=%5B%22%2Fapps%2Fx%2Fui%22%5D`])
  })

  it("with window.navigation: a reload of the open page gets a code too, then loads for real", async () => {
    const h = load({ hash: hashOf(), nav: true, replies: [keyReply, handoverReply] })
    await h.conn()
    const reload = (url: string): any => {
      const ev: any = { cancelable: true, defaultPrevented: false, navigationType: "reload", downloadRequest: null, destination: { url, sameDocument: false }, preventDefault() { ev.defaultPrevented = true } }
      return ev
    }
    const first = reload(`${ORIGIN}/apps/x/ui`)
    h.navEvent(first)
    await tick()
    await tick()
    expect(first.defaultPrevented).toBe(true)
    expect(h.replaced.at(-1)).toBe(`${ORIGIN}/apps/x/ui#ownerCode=${CODE2}`)
    expect(h.assigned).toEqual(["reload"])
    const second = reload(`${ORIGIN}/apps/x/ui#ownerCode=${CODE2}`)
    h.navEvent(second)
    expect(second.defaultPrevented).toBe(false)
  })

  it("the Telegram back button goes back to the page just left, with a code, in place of the current one", async () => {
    const first = load({ hash: hashOf("&tgVersion=8.0"), replies: [keyReply, handoverReply] })
    expect(first.types()).not.toContain("web_app_setup_back_button")
    await (await first.conn()).navigate("/apps/x/ui/game?view=1#secret")
    const href = first.assigned[0]!
    expect(new URLSearchParams(href.split("#")[1]).get("ownerTrail")).toBe('["/apps/x/ui"]')

    const second = load({ hash: `#ownerCode=${CODE}&tgVersion=8.0&ownerTrail=${encodeURIComponent('["/apps/x/ui"]')}`, replies: [keyReply, handoverReply] })
    second.loc.pathname = "/apps/x/ui/game"
    expect(second.replaced).toEqual(["/apps/x/ui"]) // nothing of ours stays in the address
    expect(second.events).toContainEqual(["web_app_setup_back_button", { is_visible: true }])
    const press = () => second.win.Telegram.WebView.receiveEvent("back_button_pressed", "")
    press()
    second.flushTimers()
    press() // still leaving: once only
    await tick()
    await tick()
    expect(second.backs).toHaveLength(0)
    expect(second.assigned).toEqual([`replace ${ORIGIN}/apps/x/ui#ownerCode=${CODE2}&tgVersion=8.0`])
  })

  it("asks for a code for every path the server serves as a page, and for no other", async () => {
    for (const sub of ["", "/", "/a", "/a/", "/a/b/c/d", "/a.b", "/a~_-1", "/assets", "/assets/x.js", "/tool-call", "/external-blob", "/ui", "/x/ui", "/manifest.webmanifest", "/icon.png", "/...", "/a/b/c/d/e", "/a//b", "/a%20b", `/${"a".repeat(65)}`]) {
      const h = load({ hash: hashOf(), replies: [keyReply, handoverReply] })
      const conn = await h.conn()
      const went = await conn.navigate(`${ORIGIN}/apps/x/ui${sub}`).then(() => true, () => false)
      expect(went, sub).toBe(parseAppUiPagePath(`/apps/x/ui${sub}`)?.rawAppId === "x")
    }
  })

  it("follows the server for any spelling of the app id, there and back", async () => {
    for (const id of ["x", "@s/x", "@s%2Fx", "ui", "@s/ui", "@s%2Fui"]) {
      for (const sub of ["", "/", "/a/b", "/assets/x.js", "/%2e%2e/a", "/a%2Fb"]) {
        const path = `/apps/${id}/ui${sub}`
        const h = load({ hash: hashOf(), path: `/apps/${id}/ui`, replies: [keyReply, handoverReply] })
        const went = await (await h.conn()).navigate(ORIGIN + path).then(() => true, () => false)
        expect(went, path).toBe(parseAppUiPagePath(new URL(ORIGIN + path).pathname)?.rawAppId === id)
      }
    }
    const back = load({ hash: `#ownerCode=${CODE}&tgVersion=8.0&ownerTrail=${encodeURIComponent('["/apps/@s%2Fx/ui"]')}`, path: "/apps/@s%2Fx/ui/game", toolTarget: "../tool-call" })
    expect(back.events).toContainEqual(["web_app_setup_back_button", { is_visible: true }])
  })

  it("stays inside this app after the page changed its own address", async () => {
    const h = load({ hash: hashOf(), nav: true, replies: [keyReply, handoverReply] })
    const conn = await h.conn()
    h.loc.pathname = "/apps/y/x"
    h.loc.href = `${ORIGIN}/apps/y/x`
    await expect(conn.navigate("/apps/y/ui/page")).rejects.toMatchObject({ code: "bad_target" })
    const ev: any = { cancelable: true, defaultPrevented: false, navigationType: "push", downloadRequest: null, destination: { url: `${ORIGIN}/apps/y/ui/page`, sameDocument: false }, preventDefault() { ev.defaultPrevented = true } }
    h.navEvent(ev)
    expect(ev.defaultPrevented).toBe(false)
    expect(h.seen.filter(s => s.url.endsWith("/handover"))).toEqual([])
    expect(h.assigned).toEqual([])
  })

  it("tells the page whether it was opened by its owner from a chat", () => {
    expect(load({ hash: hashOf() }).win.McpApp.ownerOpening).toBe(true)
    expect(load().win.McpApp.ownerOpening).toBe(false)
  })

  it("a trail naming another app, another origin or something else is ignored", () => {
    for (const t of ['["/apps/other/ui"]', '["//evil.example/apps/x/ui"]', '["https://evil.example/"]', '["/apps/x/ui/../../y/ui"]', '{"a":1}', "not json", "[1]", '["/apps/x/ui/game#a=1"]', '["/apps/x/ui/assets/help.html"]', JSON.stringify(["/apps/x/ui?q=" + "a".repeat(600)]), JSON.stringify(Array(600).fill("/apps/x/ui"))]) {
      const h = load({ hash: hashOf(`&tgVersion=8.0&ownerTrail=${encodeURIComponent(t)}`) })
      expect(h.types(), t).not.toContain("web_app_setup_back_button")
    }
  })

  it("with window.navigation: leaves downloads, back/forward, non-cancelable, same-document and other pages untouched", async () => {
    const h = load({ hash: hashOf(), nav: true })
    await h.conn()
    const make = (over: Record<string, unknown> = {}): any => {
      const ev: any = { cancelable: true, defaultPrevented: false, navigationType: "push", downloadRequest: null, destination: { url: `${ORIGIN}/apps/x/ui/page2`, sameDocument: false }, preventDefault() { ev.defaultPrevented = true }, ...over }
      return ev
    }
    const cases: Array<[string, any]> = [
      ["download", make({ downloadRequest: "file.bin" })],
      ["destination download", make({ destination: { url: `${ORIGIN}/apps/x/ui/page2`, sameDocument: false, download: "file.bin" } })],
      ["traverse", make({ navigationType: "traverse" })],
      ["not cancelable", make({ cancelable: false })],
      ["posted form", make({ formData: {} })],
      ["same document", make({ destination: { url: `${ORIGIN}/apps/x/ui/page2`, sameDocument: true } })],
      ["other origin", make({ destination: { url: "https://evil.example/apps/x/ui/page2", sameDocument: false } })],
      ["other app", make({ destination: { url: `${ORIGIN}/apps/y/ui/page2`, sameDocument: false } })],
      ["javascript", make({ destination: { url: "javascript:alert(1)", sameDocument: false } })],
      ["escape", make({ destination: { url: `${ORIGIN}/apps/x/ui/%2e%2e/other`, sameDocument: false } })],
      ["a file, not a page", make({ destination: { url: `${ORIGIN}/apps/x/ui/assets/help.html`, sameDocument: false } })],
      ["already carries a code", make({ destination: { url: `${ORIGIN}/apps/x/ui/page2#ownerCode=aoc_x`, sameDocument: false } })],
    ]
    for (const [name, ev] of cases) {
      h.navEvent(ev)
      expect(ev.defaultPrevented, name).toBe(false)
    }
    expect(h.assigned).toEqual([])
    expect(h.seen).toHaveLength(1)
  })

  it("with window.navigation and no owner key: never touches the browser's own navigation", async () => {
    const h = load({ hash: "#view=2", nav: true })
    await h.conn()
    const ev: any = { cancelable: true, defaultPrevented: false, navigationType: "push", downloadRequest: null, destination: { url: `${ORIGIN}/apps/x/ui/page2`, sameDocument: false }, preventDefault() { ev.defaultPrevented = true } }
    h.navEvent(ev)
    expect(ev.defaultPrevented).toBe(false)
    expect(h.assigned).toEqual([])
  })
})

describe("every code the host answers a call with", () => {
  const body = (status: number, error: string): Reply => ({ status, body: { ok: false, error } })
  // [reply, code on the promise (or "resolves"), notice text or undefined for a deliberate silence]
  const cases: Array<[string, Reply, string, string | undefined]> = [
    ["owner_key_expired", body(401, "owner_key_expired"), "owner_key_expired", "Open the app again from the chat."],
    ["owner_key_wrong_app", body(403, "owner_key_wrong_app"), "owner_key_wrong_app", "Open the app again from the chat."],
    ["owner_access_withdrawn", body(403, "owner_access_withdrawn"), "owner_access_withdrawn", "This account no longer has access."],
    ["host_only", body(403, "host_only"), "host_only", "This action is done on your computer."],
    ["too_many_calls", { ...body(429, "too_many_calls"), headers: { "retry-after": "1" } }, "too_many_calls", "Too many requests. Try again in a moment."],
    ["call_timeout", body(504, "call_timeout"), "call_timeout", "The host is not answering. Try again in a moment."],
    ["result_too_large", body(502, "result_too_large"), "result_too_large", undefined],
    ["payload_too_large", body(413, "payload_too_large"), "payload_too_large", undefined],
    ["bad_target", body(400, "bad_target"), "bad_target", "This app cannot read the other app."],
    ["call_failed", { status: 200, body: { isError: true, content: [{ type: "text", text: JSON.stringify({ ok: false, error: "call_failed" }) }] } }, "resolves", "The call could not be completed."],
    ["approval_required", { status: 200, body: { isError: true, content: [{ type: "text", text: JSON.stringify({ ok: false, error: "approval_required" }) }] } }, "resolves", "This action is done on your computer."],
  ]
  for (const [name, reply, outcome, text] of cases) {
    it(`${name}: ${outcome === "resolves" ? "resolves as a tool error" : "rejects with its code"}, ${text ? "with a notice" : "silent on purpose"}`, async () => {
      const h = load({ hash: hashOf(), replies: [{ status: 200, body: { ok: true, key: KEY } }, reply, reply] })
      h.tap()
      // A write name, so a 429 is not retried and the test needs no timer.
      const p = (await h.conn()).callTool("send_it", {})
      if (outcome === "resolves") await expect(p).resolves.toMatchObject({ isError: true })
      else await expect(p).rejects.toMatchObject({ code: outcome })
      expect(h.notice()?.text).toBe(text)
    })
  }
})
