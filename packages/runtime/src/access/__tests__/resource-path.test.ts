import { RENAMED_APPS } from "@agentproto/apps"
import { describe, expect, it } from "vitest"
import { decodeResource, encodeResource, resourceAliases, type ResourceRef } from "../resource-path.js"

describe("resource paths", () => {
  it("writes an app as one segment", () => {
    expect(encodeResource({ kind: "app", app: "@scope/name" })).toBe("host/apps/%40scope%2Fname")
    expect(encodeResource({ kind: "app-tool", app: "@scope/name", tool: "send" })).toBe("host/apps/%40scope%2Fname/tools/send")
  })

  it.each<ResourceRef>([
    { kind: "host" },
    { kind: "app", app: "@scope/name" },
    { kind: "app-data", app: "notes", part: "a/b c" },
    { kind: "app-tool", app: "notes", tool: "*" },
    { kind: "agent", agent: "session:1" },
    { kind: "folder", folder: "/home/x/*" },
    { kind: "tool-server", server: "selector:all" },
    { kind: "space", space: "100%" },
    { kind: "folder", folder: "f", path: ["sub", "a b*.txt"] },
    { kind: "space-agent", space: "s", agent: "a" },
    { kind: "space-session", space: "s", session: "1" },
    { kind: "space-data", space: "s", part: "memory" },
  ])("round trips $kind", ref => {
    const path = encodeResource(ref)
    expect(decodeResource(path)).toEqual(ref)
    expect(path).not.toContain("*")
    expect(path.startsWith("selector:")).toBe(false)
  })

  it("escapes the wildcard", () => {
    expect(encodeResource({ kind: "folder", folder: "a*" })).toBe("host/folders/a%2A")
  })

  it.each([
    ["double encoding", "host/apps/%2540scope%252Fname"],
    ["double encoded folder", "host/folders/a%252Fb"],
    ["lowercase escapes", "host/apps/%40scope%2fname"],
    ["unescaped scope", "host/apps/@scope%2Fname"],
    ["unescaped slash", "host/apps/%40scope/name"],
    ["needless escape", "host/apps/n%6Ftes"],
    ["uppercase app", "host/apps/Notes"],
    ["uppercase kind", "host/Apps/notes"],
    ["dot", "host/folders/."],
    ["dot dot", "host/folders/.."],
    ["escaped dot dot", "host/folders/%2E%2E"],
    ["empty segment", "host/apps/"],
    ["doubled slash", "host//apps/notes"],
    ["trailing slash", "host/apps/notes/"],
    ["leading slash", "/host"],
    ["wildcard segment", "host/folders/*"],
    ["trailing wildcard", "host/folders/a*"],
    ["selector", "selector:all"],
    ["selector segment", "host/folders/selector:all"],
    ["broken escape", "host/folders/%zz"],
    ["unknown kind", "host/things/a"],
    ["half a path", "host/apps"],
    ["dot dot below a folder", "host/folders/a/b/.."],
    ["empty segment below a folder", "host/folders/a//b"],
    ["double encoding below a folder", "host/folders/a/b%252Fc"],
    ["wildcard below a folder", "host/folders/a/*"],
    ["unknown part of a space", "space/s/apps/a"],
    ["below a space", "space/a/b/c"],
    ["empty", ""],
  ])("refuses %s", (_, path) => {
    expect(decodeResource(path)).toBeUndefined()
  })

  it.each(["secret/a.txt", "secret\\a.txt", "a\0b"])("refuses a separator in a name below a folder: %j", name => {
    expect(() => encodeResource({ kind: "folder", folder: "f", path: [name] })).toThrow()
    expect(decodeResource(`host/folders/f/${encodeURIComponent(name)}`)).toBeUndefined()
  })

  it("refuses a path too long", () => {
    expect(decodeResource(`host/folders/${"a".repeat(2000)}`)).toBeDefined()
    expect(decodeResource(`host/folders/${"a".repeat(2100)}`)).toBeUndefined()
  })

  it("does not write a path it could not read back", () => {
    const deep = (names: number) => ({ kind: "folder" as const, folder: "f", path: Array<string>(names).fill("abcdefghi") })
    expect(decodeResource(encodeResource(deep(200)))).toEqual(deep(200))
    expect(() => encodeResource(deep(210))).toThrow(/too long/)
  })

  it.each([2046, 2047, 2048])("skips the longer id of a renamed app when its path of %i characters leaves no room", length => {
    const [shorter, longer] = Object.entries(RENAMED_APPS)[0]!.slice().sort((a, b) => a.length - b.length)
    const at = (part: string) => encodeResource({ kind: "app-data", app: shorter!, part })
    const path = at("a".repeat(length - at("a").length + 1))
    expect(path).toHaveLength(length)
    expect(longer!.length - shorter!.length).toBeGreaterThanOrEqual(3)
    expect(resourceAliases(path)).toEqual([path])
  })

  it.each(["", ".", "..", "a%2Fb"])("cannot encode the id %j", id => {
    expect(() => encodeResource({ kind: "folder", folder: id })).toThrow()
  })
})
