import { expect, it } from "vitest"
import { createFakeContext } from "./__fixtures__/fake-context.js"
import { createFakeSetup } from "./__fixtures__/fake-setup.js"
import { agentsStep } from "./steps/agents.js"
import { rendezvousStep } from "./steps/rendezvous.js"

it("offers the complete Claude Code setup even if the adapter cannot yet load", async () => {
  const ctx = createFakeContext({ platform: "win32" })
  const setup = createFakeSetup(ctx, { interactive: true, answers: [true] })
  const [action] = await agentsStep.plan!([
    { id: "agents.none", status: "missing", title: "Agent harnesses", data: { unresolvable: ["claude-code"] } },
  ], ctx, new Map([
    ["daemon", [{ id: "daemon.health", title: "Daemon /health", status: "ok" }]],
  ]))

  expect(action?.choices?.[0]).toMatchObject({ value: "claude-code", default: true })
  expect(await action?.apply(setup.io, ["claude-code"])).toMatchObject({ ok: true })
  expect(setup.calls).toEqual([
    "install claude-code", "install Claude Code CLI", "login Claude subscription", "daemon restart",
  ])
})

it("probes a WebSocket upgrade with a fresh client route", async () => {
  const urls: URL[] = []
  const ctx = createFakeContext({
    dialWebSocket: async url => {
      urls.push(new URL(url))
      return { ok: true, via: "direct" }
    },
  })
  expect((await rendezvousStep.detect(ctx))[0]?.status).toBe("ok")
  await rendezvousStep.detect(ctx)
  expect(urls[0]?.searchParams.get("side")).toBe("client")
  expect(urls[0]?.searchParams.get("t")).toMatch(/^[A-Za-z0-9_-]{43}$/)
  expect(urls[0]?.searchParams.get("t")).not.toBe(urls[1]?.searchParams.get("t"))
})
