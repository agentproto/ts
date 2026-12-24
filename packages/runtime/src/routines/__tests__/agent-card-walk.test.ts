import { afterEach, describe, expect, it } from "vitest"
import { join } from "node:path"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"

import { walkAgentCards } from "../agent-card-walk.js"

const dirs: string[] = []
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "agent-card-walk-"))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function writeCard(root: string, folder: string, id: string): string {
  const target = join(root, folder)
  mkdirSync(target, { recursive: true })
  const path = join(target, "AGENT.md")
  writeFileSync(
    path,
    `---\nschema: agent/v1\nid: "${id}"\ndescription: Agent ${id}\nmodel: test-model\n---\n\nYou are ${id}.\n`,
  )
  return path
}

describe("walkAgentCards", () => {
  it("returns a workspace card with its origin", async () => {
    const ws = tmp()
    const path = writeCard(join(ws, ".agents"), "coach", "coach")
    const walk = await walkAgentCards({ workspace: ws })
    expect(walk.cards.map(c => [c.agentId, c.origin, c.path])).toEqual([
      ["coach", { kind: "workspace" }, path],
    ])
    expect(walk.unreadable).toEqual([])
    expect(walk.conflicts).toEqual([])
  })

  it("returns an app card with its app id", async () => {
    const ws = tmp()
    const appDir = tmp()
    const path = writeCard(appDir, "researcher", "researcher")
    const walk = await walkAgentCards({
      workspace: ws,
      apps: [{ appId: "notes", agents: [{ id: "researcher", path }] }],
    })
    expect(walk.cards.map(c => [c.agentId, c.origin])).toEqual([
      ["researcher", { kind: "app", appId: "notes" }],
    ])
  })

  it("keeps the workspace card over an app card with the same id", async () => {
    const ws = tmp()
    const appDir = tmp()
    writeCard(join(ws, ".agents"), "coach", "coach")
    const appPath = writeCard(appDir, "coach", "coach")
    const walk = await walkAgentCards({
      workspace: ws,
      apps: [{ appId: "notes", agents: [{ id: "coach", path: appPath }] }],
    })
    expect(walk.cards.map(c => c.origin)).toEqual([{ kind: "workspace" }])
    expect(walk.shadowed.map(c => c.origin)).toEqual([{ kind: "app", appId: "notes" }])
    expect(walk.conflicts).toEqual([])
  })

  it("gives no winner when two apps ship the same id, and reports it", async () => {
    const ws = tmp()
    const a = writeCard(tmp(), "coach", "coach")
    const b = writeCard(tmp(), "coach", "coach")
    const walk = await walkAgentCards({
      workspace: ws,
      apps: [
        { appId: "first", agents: [{ id: "coach", path: a }] },
        { appId: "second", agents: [{ id: "coach", path: b }] },
      ],
    })
    expect(walk.cards).toEqual([])
    expect(walk.readable.map(c => c.path)).toEqual([a, b])
    expect(walk.conflicts).toHaveLength(1)
    expect(walk.conflicts[0]).toMatchObject({
      agentId: "coach",
      kind: "app-duplicate",
      origins: [
        { kind: "app", appId: "first" },
        { kind: "app", appId: "second" },
      ],
    })
  })

  it("reports a folder without AGENT.md as missing, not as a card", async () => {
    const ws = tmp()
    mkdirSync(join(ws, ".agents", "ghost"), { recursive: true })
    const walk = await walkAgentCards({ workspace: ws })
    expect(walk.cards).toEqual([])
    expect(walk.unreadable.map(u => [u.listedId, u.state])).toEqual([["ghost", "missing"]])
  })

  it("reports an unparsable card as unreadable with its id", async () => {
    const ws = tmp()
    mkdirSync(join(ws, ".agents", "broken"), { recursive: true })
    writeFileSync(join(ws, ".agents", "broken", "AGENT.md"), "# not a manifest\n")
    const walk = await walkAgentCards({ workspace: ws })
    expect(walk.cards).toEqual([])
    expect(walk.unreadable).toHaveLength(1)
    expect(walk.unreadable[0]).toMatchObject({ listedId: "broken", state: "unreadable" })
    expect(walk.unreadable[0]?.error).not.toBe("")
  })

  it("keeps the first workspace folder when two share an id", async () => {
    const ws = tmp()
    writeCard(join(ws, ".agents"), "a-first", "dup")
    writeCard(join(ws, ".agents"), "b-second", "dup")
    const walk = await walkAgentCards({ workspace: ws })
    expect(walk.cards.map(c => c.path)).toEqual([join(ws, ".agents", "a-first", "AGENT.md")])
    expect(walk.conflicts.map(c => [c.agentId, c.error])).toEqual([["dup", "duplicate agent id"]])
  })

  it("reports an app card whose path is missing as missing", async () => {
    const ws = tmp()
    const path = join(tmp(), "gone", "AGENT.md")
    const walk = await walkAgentCards({
      workspace: ws,
      apps: [{ appId: "notes", agents: [{ id: "gone", path }] }],
    })
    expect(walk.cards).toEqual([])
    expect(walk.unreadable.map(u => [u.listedId, u.path, u.state])).toEqual([["gone", path, "missing"]])
  })

  it("does not let an app card win while the workspace card of that id is unreadable", async () => {
    const ws = tmp()
    mkdirSync(join(ws, ".agents", "coach"), { recursive: true })
    writeFileSync(join(ws, ".agents", "coach", "AGENT.md"), "# not a manifest\n")
    const appPath = writeCard(tmp(), "coach", "coach")
    const walk = await walkAgentCards({
      workspace: ws,
      apps: [{ appId: "notes", agents: [{ id: "coach", path: appPath }] }],
    })
    expect(walk.cards).toEqual([])
    expect(walk.shadowed.map(c => c.path)).toEqual([appPath])
    expect(walk.unreadable).toHaveLength(1)
  })

  it("says so when one app ships the same id twice", async () => {
    const ws = tmp()
    const a = writeCard(tmp(), "coach", "coach")
    const b = writeCard(tmp(), "coach", "coach")
    const walk = await walkAgentCards({
      workspace: ws,
      apps: [
        {
          appId: "notes",
          agents: [
            { id: "coach", path: a },
            { id: "coach", path: b },
          ],
        },
      ],
    })
    expect(walk.cards).toEqual([])
    expect(walk.conflicts[0]?.error).toContain("more than once by notes")
    expect(walk.conflicts[0]?.cards.map(c => c.path)).toEqual([a, b])
  })

  it("gives a workspace duplicate both paths", async () => {
    const ws = tmp()
    const first = writeCard(join(ws, ".agents"), "a-first", "dup")
    const second = writeCard(join(ws, ".agents"), "b-second", "dup")
    const walk = await walkAgentCards({ workspace: ws })
    expect(walk.conflicts[0]?.cards.map(c => c.path)).toEqual([first, second])
    expect(walk.conflicts[0]?.origins).toEqual([{ kind: "workspace" }])
    expect(walk.readable.map(c => c.path)).toEqual([first])
  })

  it("lets an app card win over an empty workspace folder of the same name", async () => {
    const ws = tmp()
    mkdirSync(join(ws, ".agents", "coach"), { recursive: true })
    const appPath = writeCard(tmp(), "coach", "coach")
    const walk = await walkAgentCards({
      workspace: ws,
      apps: [{ appId: "notes", agents: [{ id: "coach", path: appPath }] }],
    })
    expect(walk.cards.map(c => [c.agentId, c.origin])).toEqual([
      ["coach", { kind: "app", appId: "notes" }],
    ])
    expect(walk.shadowed).toEqual([])
  })
})
