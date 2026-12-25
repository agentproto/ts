/** `zones.localPorts`: this machine's own addresses closed except the listed ports. Servers and sockets made by the test only. */
import { spawn } from "node:child_process"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { createServer, type AddressInfo, type Server } from "node:net"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import { buildBwrapArgs, buildSeatbeltProfile, bwrapSandbox, seatbeltSandbox, type SandboxPolicy } from "../index.js"
import { probeSeatbelt } from "./seatbelt-capability.js"

const dirs: string[] = []
const servers: Server[] = []
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise<void>(r => s.close(() => r()))
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
// A short path: a Unix socket's is limited to about a hundred signs.
const mk = (): string => { const d = realpathSync(mkdtempSync("/tmp/lp-")); dirs.push(d); return d }
const listen = (...at: [number, string] | [string]): Promise<Server> =>
  new Promise((resolve, reject) => {
    const s = createServer(c => c.destroy())
    servers.push(s)
    s.once("error", reject)
    s.listen(...(at as [number, string]), () => resolve(s))
  })
const portOf = (s: Server): number => (s.address() as AddressInfo).port
const policy = (ws: string, localPorts?: number[], extra: Partial<SandboxPolicy> = {}): SandboxPolicy => ({
  workspace: ws, extraReadPaths: [], network: "allow", zones: { readOnly: [], writable: [ws], ...(localPorts ? { localPorts } : {}) }, ...extra,
})

describe("zones.localPorts: the policy", () => {
  it("adds nothing when it is not set", () => {
    expect(buildSeatbeltProfile(policy(mk()))).not.toMatch(/network/)
  })
  it("opens the ports after both denies, and a full network deny still comes last", () => {
    const profile = buildSeatbeltProfile(policy(mk(), [4242], { network: "deny" }))
    const at = (rule: string) => { const i = profile.indexOf(rule); expect(i, rule).toBeGreaterThan(-1); return i }
    const port = at('(allow network-outbound (remote ip "localhost:4242"))')
    expect(port).toBeGreaterThan(at('(deny network-outbound (remote ip "localhost:*"))'))
    expect(port).toBeGreaterThan(at("(deny network-outbound (remote unix-socket))"))
    expect(at("(deny network*)")).toBeGreaterThan(port)
  })
  it("refuses what is not a port", () => {
    for (const bad of [0, 70000, 1.5, Number.NaN]) expect(() => buildSeatbeltProfile(policy(mk(), [bad]))).toThrow(/not a port/)
  })
  it("is refused by bubblewrap, which cannot enforce it, unless the whole network is closed", () => {
    expect(bwrapSandbox.closesThisMachine).toBeUndefined()
    expect(() => buildBwrapArgs(["true"], policy(mk(), []))).toThrow(/cannot close/)
    expect(buildBwrapArgs(["true"], policy(mk(), [], { network: "deny" }))).toContain("--unshare-net")
  })
})

describe.skipIf(!probeSeatbelt().supported)("zones.localPorts: a real confined process", () => {
  it("joins the listed port only, whatever name or address is used", async () => {
    const ws = mk(), elsewhere = mk()
    const open = portOf(await listen(0, "127.0.0.1")), closed = portOf(await listen(0, "::"))
    await listen(join(ws, "s"))
    await listen(join(elsewhere, "s"))
    const targets: Record<string, unknown[]> = {
      port: [open, "127.0.0.1"], v4: [closed, "127.0.0.1"], v6: [closed, "::1"], name: [closed, "localhost"], any: [closed, "0.0.0.0"], mapped: [closed, "::ffff:127.0.0.1"],
      own: [join(ws, "s")], other: [join(elsewhere, "s")],
    }
    const child = `const net=require("net");Promise.all(Object.entries(${JSON.stringify(targets)}).map(([k,a])=>new Promise(r=>{const s=net.connect(...a);const d=v=>{s.destroy();r([k,v])};s.on("connect",()=>d("open"));s.on("error",()=>d("closed"))}))).then(x=>console.log(JSON.stringify(Object.fromEntries(x))))`
    const run = (p: SandboxPolicy) => new Promise<unknown>((resolve, reject) => {
      const [bin, ...args] = seatbeltSandbox.wrap([process.execPath, "-e", child], p) as [string, ...string[]]
      const c = spawn(bin, args, { cwd: ws })
      let out = "", err = ""
      c.stdout.on("data", d => (out += d))
      c.stderr.on("data", d => (err += d))
      c.on("close", () => { try { resolve(JSON.parse(out)) } catch { reject(new Error(err)) } })
    })
    const readNode = { extraReadPaths: [join(process.execPath, "..", "..")] }
    expect(await run(policy(ws, [open], readNode))).toEqual({ port: "open", v4: "closed", v6: "closed", name: "closed", any: "closed", mapped: "closed", own: "open", other: "closed" })
    expect(Object.values((await run(policy(ws, undefined, readNode))) as object).every(v => v === "open")).toBe(true)
  })
})
