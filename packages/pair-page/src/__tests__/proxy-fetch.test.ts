import { TunnelClientError } from "@agentproto/pairing"
import { describe, expect, it, vi } from "vitest"
import { fetchThroughTunnel } from "../lib/proxy-fetch"

describe("fetchThroughTunnel", () => {
  it.each(["disconnected", "offline"] as const)("retries a read once after %s", async code => {
    const request = new Request("https://gateway.example.test/apps/demo/ui/")
    const failure = new TunnelClientError(code, "channel unavailable")
    const response = new Response("app")
    const client = {
      fetch: vi.fn().mockRejectedValueOnce(failure).mockResolvedValueOnce(response),
      reconnect: vi.fn(),
    }
    await expect(fetchThroughTunnel(client, request)).resolves.toBe(response)
    expect(client.reconnect).toHaveBeenCalledOnce()
    expect(client.fetch.mock.calls).toEqual([[request], [request]])
  })

  it("propagates a second tunnel failure", async () => {
    const request = new Request("https://gateway.example.test/apps/demo/ui/")
    const failure = new TunnelClientError("offline", "channel unavailable")
    const client = { fetch: vi.fn().mockRejectedValue(failure), reconnect: vi.fn() }
    await expect(fetchThroughTunnel(client, request)).rejects.toBe(failure)
    expect(client.fetch).toHaveBeenCalledTimes(2)
    expect(client.reconnect).toHaveBeenCalledOnce()
  })

  it.each([
    ["POST", "disconnected"],
    ["GET", "revoked"],
  ] as const)("leaves %s failures with code %s to the caller", async (method, code) => {
    const request = new Request("https://gateway.example.test/api", { method })
    const failure = new TunnelClientError(code, "channel unavailable")
    const client = { fetch: vi.fn().mockRejectedValue(failure), reconnect: vi.fn() }
    await expect(fetchThroughTunnel(client, request)).rejects.toBe(failure)
    expect(client.fetch).toHaveBeenCalledOnce()
    expect(client.reconnect).not.toHaveBeenCalled()
  })
})
