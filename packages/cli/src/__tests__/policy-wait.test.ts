/**
 * Direct tests for `waitForPolicy` (`commands/_policy-wait.ts`), the shared
 * long-poll behind `sessions wait --policy` and `policy wait`. The daemon
 * call is mocked; exit codes and messages are read off the code.
 */
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest"

vi.mock("../commands/_daemon-helpers.js", async importOriginal => {
  const orig = await importOriginal<typeof import("../commands/_daemon-helpers.js")>()
  return { ...orig, httpGetJson: vi.fn() }
})

const helpers = await import("../commands/_daemon-helpers.js")
const httpGetJson = vi.mocked(helpers.httpGetJson)
const { waitForPolicy } = await import("../commands/_policy-wait.js")

const endpoint = { url: "http://127.0.0.1:18790", token: "t" } as unknown as Parameters<
  typeof waitForPolicy
>[0]["endpoint"]

let out: string[]
let err: string[]

beforeEach(() => {
  out = []
  err = []
  vi.spyOn(process.stdout, "write").mockImplementation((c: unknown) => {
    out.push(String(c))
    return true
  })
  vi.spyOn(process.stderr, "write").mockImplementation((c: unknown) => {
    err.push(String(c))
    return true
  })
  httpGetJson.mockReset()
})

afterEach(() => {
  vi.restoreAllMocks()
})

function run(json = false, totalTimeoutMs = 60_000): Promise<number> {
  return waitForPolicy({ endpoint, policyId: "pol 1", totalTimeoutMs, json, verb: "agentproto policy wait" })
}

describe("waitForPolicy", () => {
  it("done → exit 0, prints the status, calls the encoded wait URL", async () => {
    httpGetJson.mockResolvedValueOnce({ status: "done" })
    expect(await run()).toBe(0)
    expect(out.join("")).toBe("agentproto policy wait: policy pol 1 → done\n")
    expect(err.join("")).toContain('for policy "pol 1"…\n')
    const url = String(httpGetJson.mock.calls[0]![0])
    expect(url.startsWith("http://127.0.0.1:18790/policies/pol%201/wait?timeoutMs=")).toBe(true)
    expect(url).toContain("timeoutMs=50000")
  })

  it("blocked and cancelled → exit 2; awaiting-ack → exit 0", async () => {
    httpGetJson.mockResolvedValueOnce({ status: "blocked" })
    expect(await run()).toBe(2)
    httpGetJson.mockResolvedValueOnce({ status: "cancelled" })
    expect(await run()).toBe(2)
    httpGetJson.mockResolvedValueOnce({ status: "awaiting-ack" })
    expect(await run()).toBe(0)
  })

  it("re-polls after a per-call timedOut slice", async () => {
    httpGetJson.mockResolvedValueOnce({ timedOut: true }).mockResolvedValueOnce({ status: "done" })
    expect(await run()).toBe(0)
    expect(httpGetJson).toHaveBeenCalledTimes(2)
  })

  it("HTTP 404 / 501 / other errors → exit 3 with a message", async () => {
    httpGetJson.mockRejectedValueOnce(new Error("HTTP 404: not found"))
    expect(await run()).toBe(3)
    expect(err.join("")).toContain('agentproto policy wait: no policy "pol 1".\n')
    httpGetJson.mockRejectedValueOnce(new Error("HTTP 501: nope"))
    expect(await run()).toBe(3)
    expect(err.join("")).toContain(
      "agentproto policy wait: daemon does not expose the policy wait endpoint (HTTP 501: nope).\n",
    )
    httpGetJson.mockRejectedValueOnce(new Error("socket hang up"))
    expect(await run()).toBe(3)
    expect(err.join("")).toContain("agentproto policy wait: socket hang up\n")
  })

  it("--json prints the result plus the timeout fields and no stderr preamble", async () => {
    httpGetJson.mockResolvedValueOnce({ status: "done", id: "pol 1" })
    expect(await run(true)).toBe(0)
    expect(err).toEqual([])
    const doc = JSON.parse(out.join(""))
    expect(doc.status).toBe("done")
    expect(doc.id).toBe("pol 1")
    expect(doc.timeoutMs).toBe(60_000)
    expect(typeof doc.timeout).toBe("string")
  })

  it("an exhausted budget → exit 2 without calling the daemon", async () => {
    expect(await run(true, 0)).toBe(2)
    expect(httpGetJson).not.toHaveBeenCalled()
    const doc = JSON.parse(out.join(""))
    expect(doc).toMatchObject({ timedOut: true, policyId: "pol 1", timeoutMs: 0, timeout: "0ms" })
  })
})
