import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const { boxApiMock, configCtorMock } = vi.hoisted(() => ({
  boxApiMock: {
    stop: vi.fn(async () => ({})),
    remove: vi.fn(async () => ({})),
  },
  configCtorMock: vi.fn((opts: unknown) => opts),
}))

vi.mock("@asciidev/box-sdk", () => ({
  BoxApi: vi.fn(() => boxApiMock),
  Configuration: configCtorMock,
}))

/** The token `makeBoxApi` hands the SDK, observed through any provider call. */
async function tokenUsed(): Promise<unknown> {
  configCtorMock.mockClear()
  const { boxSandboxProvider } = await import("../provider.js")
  await boxSandboxProvider.remove!("bx_1")
  const opts = configCtorMock.mock.calls[0]?.[0] as { accessToken?: string } | undefined
  return opts?.accessToken
}

describe("Box is now boat: BOAT_API_KEY alias", () => {
  const saved = { box: process.env.BOX_API_KEY, boat: process.env.BOAT_API_KEY }
  beforeEach(() => {
    delete process.env.BOX_API_KEY
    delete process.env.BOAT_API_KEY
  })
  afterEach(() => {
    for (const [name, value] of [["BOX_API_KEY", saved.box], ["BOAT_API_KEY", saved.boat]] as const) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  it("uses BOX_API_KEY alone", async () => {
    process.env.BOX_API_KEY = "box_key"
    expect(await tokenUsed()).toBe("box_key")
  })

  it("falls back to BOAT_API_KEY when BOX_API_KEY is unset", async () => {
    process.env.BOAT_API_KEY = "boat_key"
    expect(await tokenUsed()).toBe("boat_key")
  })

  it("falls back to BOAT_API_KEY when BOX_API_KEY is an empty string", async () => {
    process.env.BOX_API_KEY = ""
    process.env.BOAT_API_KEY = "boat_key"
    expect(await tokenUsed()).toBe("boat_key")
  })

  it("BOX_API_KEY wins when both are set", async () => {
    process.env.BOX_API_KEY = "box_key"
    process.env.BOAT_API_KEY = "boat_key"
    expect(await tokenUsed()).toBe("box_key")
  })
})
