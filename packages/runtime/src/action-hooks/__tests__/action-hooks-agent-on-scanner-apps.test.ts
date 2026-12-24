import { afterEach, describe, expect, it } from "vitest"
import { join } from "node:path"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"

import { createAgentOnScanner, type ScannedApp } from "../agent-on-scanner.js"

const dirs: string[] = []
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "agent-on-scanner-apps-"))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const ARCHIVE_ON = ["on:", "  agentproto:session-completed: session:archive"]

function writeCard(root: string, folder: string, id: string, on: string[] = []): string {
  const target = join(root, folder)
  mkdirSync(target, { recursive: true })
  const path = join(target, "AGENT.md")
  writeFileSync(
    path,
    [
      "---",
      "schema: agent/v1",
      `id: "${id}"`,
      `description: Agent ${id}`,
      "model: test-model",
      ...on,
      "---",
      "",
      `You are ${id}.`,
      "",
    ].join("\n"),
  )
  return path
}

function app(appId: string, agents: { id: string; path: string }[]): ScannedApp {
  return { appId, agents } as ScannedApp
}

describe("createAgentOnScanner with apps", () => {
  it("binds both of two apps' cards with the same id under their own app source, with no error", async () => {
    const ws = tmp()
    const a = writeCard(tmp(), "coach", "coach", ARCHIVE_ON)
    const b = writeCard(tmp(), "coach", "coach", ARCHIVE_ON)
    const scanner = createAgentOnScanner({
      workspace: ws,
      apps: () => [app("first", [{ id: "coach", path: a }]), app("second", [{ id: "coach", path: b }])],
      log: () => {},
    })
    const result = await scanner.rescan()
    expect(result.errors).toEqual([])
    expect(result.bindings.map(binding => binding.bindingId)).toEqual([
      "app/first/coach/agentproto:session-completed/0",
      "app/second/coach/agentproto:session-completed/0",
    ])
  })

  it("binds only the first card when one app lists the same agent id twice, and reports the other", async () => {
    const ws = tmp()
    const a = writeCard(tmp(), "coach", "coach", ARCHIVE_ON)
    const b = writeCard(tmp(), "coach", "coach", ARCHIVE_ON)
    const scanner = createAgentOnScanner({
      workspace: ws,
      apps: () => [
        app("notes", [
          { id: "coach", path: a },
          { id: "coach", path: b },
        ]),
      ],
      log: () => {},
    })
    const result = await scanner.rescan()
    expect(result.bindings.map(binding => binding.bindingId)).toEqual([
      "app/notes/coach/agentproto:session-completed/0",
    ])
    expect(result.errors).toEqual([{ agentId: "app/notes/coach", error: "duplicate agent id" }])
  })

  it("reports a same-app duplicate even when the cards have no `on`", async () => {
    const ws = tmp()
    const a = writeCard(tmp(), "coach", "coach")
    const b = writeCard(tmp(), "coach", "coach")
    const scanner = createAgentOnScanner({
      workspace: ws,
      apps: () => [
        app("notes", [
          { id: "coach", path: a },
          { id: "coach", path: b },
        ]),
      ],
      log: () => {},
    })
    const result = await scanner.rescan()
    expect(result.bindings).toEqual([])
    expect(result.errors).toEqual([{ agentId: "app/notes/coach", error: "duplicate agent id" }])
  })

  it("binds nothing and reports nothing for two apps with the same id when neither has `on`", async () => {
    const ws = tmp()
    const a = writeCard(tmp(), "coach", "coach")
    const b = writeCard(tmp(), "coach", "coach")
    const scanner = createAgentOnScanner({
      workspace: ws,
      apps: () => [app("first", [{ id: "coach", path: a }]), app("second", [{ id: "coach", path: b }])],
      log: () => {},
    })
    expect(await scanner.rescan()).toEqual({ bindings: [], errors: [] })
  })

  it("still binds both app cards when a workspace card has the same id", async () => {
    const ws = tmp()
    writeCard(join(ws, ".agents"), "coach", "coach", ARCHIVE_ON)
    const a = writeCard(tmp(), "coach", "coach", ARCHIVE_ON)
    const b = writeCard(tmp(), "coach", "coach", ARCHIVE_ON)
    const scanner = createAgentOnScanner({
      workspace: ws,
      apps: () => [app("first", [{ id: "coach", path: a }]), app("second", [{ id: "coach", path: b }])],
      log: () => {},
    })
    const result = await scanner.rescan()
    expect(result.errors).toEqual([])
    expect(result.bindings).toHaveLength(3)
    expect(result.bindings.map(binding => binding.bindingId)[0]).toBe(
      "coach/on/agentproto:session-completed/0",
    )
  })

  it("logs a missing app card once and skips it", async () => {
    const ws = tmp()
    const lines: string[] = []
    const gone = join(tmp(), "gone", "AGENT.md")
    const scanner = createAgentOnScanner({
      workspace: ws,
      apps: () => [app("first", [{ id: "gone", path: gone }])],
      log: line => lines.push(line),
    })
    expect(await scanner.rescan()).toEqual({ bindings: [], errors: [] })
    await scanner.rescan()
    expect(lines).toHaveLength(1)
  })

  it("orders bindings: workspace folders sorted, then apps in order, then each app's agents", async () => {
    const ws = tmp()
    writeCard(join(ws, ".agents"), "b-dir", "bravo", ARCHIVE_ON)
    writeCard(join(ws, ".agents"), "a-dir", "alpha", ARCHIVE_ON)
    const root = tmp()
    const x1 = writeCard(root, "x1", "xray", ARCHIVE_ON)
    const x2 = writeCard(root, "x2", "yankee", ARCHIVE_ON)
    const z1 = writeCard(root, "z1", "zulu", ARCHIVE_ON)
    const scanner = createAgentOnScanner({
      workspace: ws,
      apps: () => [
        app("one", [
          { id: "xray", path: x1 },
          { id: "yankee", path: x2 },
        ]),
        app("two", [{ id: "zulu", path: z1 }]),
      ],
      log: () => {},
    })
    const result = await scanner.rescan()
    expect(result.bindings.map(binding => binding.bindingId)).toEqual([
      "alpha/on/agentproto:session-completed/0",
      "bravo/on/agentproto:session-completed/0",
      "app/one/xray/agentproto:session-completed/0",
      "app/one/yankee/agentproto:session-completed/0",
      "app/two/zulu/agentproto:session-completed/0",
    ])
  })
})
