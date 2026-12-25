import { expect, it } from "vitest"
import { createFakeContext } from "./__fixtures__/fake-context.js"
import { createFakeSetup } from "./__fixtures__/fake-setup.js"
import { authStep } from "./steps/auth.js"
import { agentsStep } from "./steps/agents.js"
import { rendezvousStep } from "./steps/rendezvous.js"

it("offers the complete Claude Code setup even if the adapter cannot yet load", async () => {
  const ctx = createFakeContext({ platform: "win32" })
  const setup = createFakeSetup(ctx, { interactive: true })
  const [action] = await agentsStep.plan!([
    { id: "agents.none", status: "missing", title: "Agent harnesses", data: { unresolvable: ["claude-code"] } },
  ], ctx, new Map([
    ["daemon", [{ id: "daemon.health", title: "Daemon /health", status: "ok" }]],
  ]))

  expect(action?.default).toBe(false)
  expect(action?.choices?.[0]).toMatchObject({ value: "claude-code" })
  expect(action?.choices?.[0]?.default).toBeUndefined()
  expect(await action?.apply(setup.io, ["claude-code"])).toMatchObject({ ok: true })
  expect(setup.calls).toEqual([
    "install claude-code", "daemon restart",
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


it("offers subscription sign-in for a previously installed Claude Code and skips cancelled API key entry", async () => {
  const ctx = createFakeContext({
    platform: "win32",
    sources: { loadConfig: async () => ({}) },
    exec: cmd => ({ code: cmd === "cmd.exe" ? 0 : 1, stdout: "", stderr: "" }),
  })
  const setup = createFakeSetup(ctx, { interactive: true, answers: ["anthropic", null] })
  const checks = await authStep.detect(ctx)
  const actions = await authStep.plan!(checks, ctx, new Map())

  const subscription = actions.find(action => action.id === "auth.claude-subscription")
  expect(subscription?.needsSecret).toBe(true)
  expect(await subscription?.apply(setup.io)).toMatchObject({ ok: true })
  expect(await actions.find(action => action.id === "auth.api-key")?.apply(setup.io)).toMatchObject({ ok: true, skipped: true })
  expect(setup.calls).toEqual(["login Claude subscription"])
})
