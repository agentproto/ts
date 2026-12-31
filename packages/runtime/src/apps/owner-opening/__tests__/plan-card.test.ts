import { describe, expect, it } from "vitest"

import { planPresentation, sourceLabel } from "../plan-card.js"

describe("what a card says of an install plan's source", () => {
  it.each([
    [{ kind: "git", url: "https://u:pw@git.example/tok-123/acme/notes.git?token=x#f", sha: "a" }, "git.example acme/notes"],
    [{ kind: "git", url: "git@git.example:acme/notes.git", sha: "a" }, "git.example acme/notes"],
    [{ kind: "agentapp", url: "https://cdn.example/secret-segment/notes-1.0.agentapp?sig=abc", sha256: "a", version: "1" }, "cdn.example notes-1.0.agentapp"],
    [{ kind: "dir", dir: "/home/someone/private/notes-source" }, "local directory notes-source"],
    [{ kind: "local" }, "local directory"],
    [{ kind: "git", url: "not a url at all, key=abc", sha: "a" }, "unnamed source"],
    ["a raw string with a password=hunter2", "unnamed source"],
    [undefined, "unnamed source"],
  ])("names %j as %s", (source, label) => {
    expect(sourceLabel(source)).toBe(label)
  })

  it("lists each step with its version, its source and what it asks for, and whether a build runs", () => {
    const shown = planPresentation({ root: "@a/b", steps: [{ appId: "@a/b", version: "1.0.0", source: { kind: "local" }, ownerOpens: ["x"] }, { appId: "@a/c", source: { kind: "local" } }] }, { allowBuild: true })
    expect(shown).toEqual({ root: "@a/b", steps: [{ appId: "@a/b", version: "1.0.0", source: "local directory", asksRemoteOpening: ["x"] }, { appId: "@a/c", source: "local directory" }], runsBuild: true })
  })

  it("names the pinned revision of a download, and says that what it opens is not known yet", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567"
    const shown = planPresentation({ root: "@a/b", steps: [{ appId: "@a/b", source: { kind: "git", url: "https://git.example/a/b.git", sha } }] }, {})
    expect(shown).toEqual({ root: "@a/b", steps: [{ appId: "@a/b", source: "git.example a/b", revision: "0123456789ab", asksRemoteOpening: "not known before the download" }], runsBuild: false })
  })
})
