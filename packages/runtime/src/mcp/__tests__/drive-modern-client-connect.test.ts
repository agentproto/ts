import { afterEach, describe, expect, it, vi } from "vitest"
import { createDriveModernClient } from "../modern/drive-client.js"

/**
 * `connect()` classifies its own failures. The pinned SDK refuses a server that
 * does not offer the pinned revision inside `client.connect()`, so the one path
 * that fails *after* the discovery POST was engaged and that the real SDK cannot
 * reproduce on demand is modelled here: the fake client sends its single
 * discovery POST through the adapter's guarded fetch, then reports no discover
 * result. Everything below the client is the real adapter and the real guard;
 * nothing touches the network.
 */

const state: { fetchImpl?: typeof fetch } = {}

vi.mock("@modelcontextprotocol/client", () => {
  class StreamableHTTPClientTransport {
    constructor(_url: URL, init?: { fetch?: typeof fetch }) {
      state.fetchImpl = init?.fetch
    }

    async close(): Promise<void> {}
  }

  class Client {
    /** The pinned negotiation posts `server/discover` exactly once. */
    async connect(): Promise<void> {
      await state.fetchImpl?.("https://drive.invalid/mcp", {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover", params: {} }),
      })
    }

    getDiscoverResult(): unknown {
      return undefined
    }

    async close(): Promise<void> {}
  }

  return {
    Client,
    StreamableHTTPClientTransport,
    isInputRequiredResult: () => false,
    withInputRequired: (schema: unknown) => schema,
  }
})

const { createDriveModernClient } = await import("../modern/drive-client.js")

describe("drive modern client connect()", () => {
  afterEach(() => {
    state.fetchImpl = undefined
    vi.restoreAllMocks()
  })

  it("reports unknown, never not-sent, when the era check fails after the discovery POST", async () => {
    const sent: string[] = []
    const client = createDriveModernClient({
      url: "https://drive.invalid/mcp",
      baseFetch: async (_input, init) => {
        sent.push(String(init?.method ?? "GET"))
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
      },
      prepareHeaders: async () => ({ authorization: "Bearer t" }),
    })

    const failure = await client.connect(new AbortController().signal).catch((err: unknown) => err)

    // The discovery POST may have left, so the outcome cannot be "not-sent".
    expect(sent).toEqual(["POST"])
    expect(failure).toMatchObject({
      name: "OnePostError",
      outcome: { kind: "unknown", code: "missing_discover_result" },
    })
  })

  it("keeps not-sent for a refusal raised before the discovery POST", async () => {
    const sent: string[] = []
    const client = createDriveModernClient({
      url: "https://drive.invalid/mcp",
      baseFetch: async (_input, init) => {
        sent.push(String(init?.method ?? "GET"))
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
      },
      prepareHeaders: async () => {
        throw new Error("no credentials")
      },
    })

    const failure = await client.connect(new AbortController().signal).catch((err: unknown) => err)

    // Nothing was sent, so the honest classification stays "not-sent".
    expect(sent).toHaveLength(0)
    expect(failure).toMatchObject({
      name: "OnePostError",
      outcome: { kind: "not-sent", code: "client_error" },
    })
  })
})
