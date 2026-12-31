import { describe, expect, it } from "vitest"

import { OWNER_PAGE_SESSION_ARGS } from "../closed-set.js"
import { projectOwnerPageResult, scrubUrlsIn, projectAppUrls, projectOwnerResult, projectScheduled, projectSessionRows, stripUrlSecrets } from "../project.js"

describe("owner projections of host reads", () => {
  it("removes the user-info and the query of a URL, and nothing else", () => {
    expect(stripUrlSecrets("https://user:pw@example.com/a/b?token=abc#x")).toBe("https://example.com/a/b")
    expect(stripUrlSecrets("git+https://tok@host.example/r.git")).toBe("git+https://host.example/r.git")
    expect(stripUrlSecrets("plain text, a@b.c")).toBe("plain text, a@b.c")
  })

  it("keeps nothing of a password that holds an @", () => {
    expect(stripUrlSecrets("https://user:p@ss@host.example/x")).toBe("https://host.example/x")
  })

  it("stripUrlSecrets cleans every URL of a string, and drops the query of each (a URL inside a query goes with it)", () => {
    expect(stripUrlSecrets("https://a.example/x,https://u:p@b.example/y?token=1")).toBe("https://a.example/x,https://b.example/y")
    expect(stripUrlSecrets("https://u:p@a.example/x;https://b.example/y?q=1")).toBe("https://a.example/x;https://b.example/y")
    expect(stripUrlSecrets("https://a.example/go?to=https://u:p@b.example/y")).toBe("https://a.example/go")
  })

  it("cleans an answer of 20 000 URLs in linear time", () => {
    const text = JSON.stringify({ rows: Array.from({ length: 20_000 }, (_, i) => `https://u:p@h${i}.example/x?token=${i}&page=2`) })
    const t0 = Date.now()
    const out = scrubUrlsIn(text)
    expect(Date.now() - t0).toBeLessThan(2000)
    expect(out).not.toMatch(/u:p@|token=\d/)
    expect(out).toContain("https://h19999.example/x?token=[removed]&page=2")
  })

  it("app_list / app_catalog: every URL in the answer is cleaned", () => {
    const out = projectAppUrls([{ appId: "@a/b", source: { url: "https://u:p@h.example/x.git?access_token=1" }, catalogUrl: "https://c.example/cat.json?sig=2" }])
    expect(JSON.stringify(out)).not.toMatch(/u:p@|access_token|sig=/)
    expect(JSON.stringify(out)).toContain("https://h.example/x.git")
  })

  it("session_list: no command, argv or resume env on a row, at any depth", () => {
    const out = projectSessionRows({ sessions: [{ id: "s1", command: "claude --x", argv: ["a"], ptyResumeEnv: { K: "v" }, cwd: "/w", nested: { command: "sh" } }] })
    expect(out).toEqual({ sessions: [{ id: "s1", cwd: "/w", nested: {} }] })
  })

  it("cron_list / routine_list: no command, args or tool args", () => {
    const out = projectScheduled({ jobs: [{ id: "j", schedule: "* * * * *", action: { command: "x", args: ["y"] }, command: "z", toolArgs: {} }] })
    expect(out).toEqual({ jobs: [{ id: "j", schedule: "* * * * *" }] })
  })

  it("reaches the JSON inside the text blocks of an MCP answer, twice wrapped", () => {
    const inner = { content: [{ type: "text", text: JSON.stringify([{ id: "s1", command: "sh", argv: ["-c"] }]) }] }
    const outer = { content: [{ type: "text", text: JSON.stringify(inner) }] }
    const text = JSON.stringify(projectOwnerResult("session_list", outer))
    expect(text).not.toMatch(/command|argv|\\"sh\\"/)
    expect(text).toContain("s1")
  })

  it("a `fields` selection cannot bring a removed field back: the projection runs after it", () => {
    // what `fields: ["id","command"]` returns from a compact session row, and `fields: ["appId","source"]` from an app row
    expect(projectSessionRows([{ id: "s1", command: "claude --x" }])).toEqual([{ id: "s1" }])
    expect(JSON.stringify(projectOwnerResult("app_list", { content: [{ type: "text", text: JSON.stringify([{ appId: "@a/b", source: "https://u:p@h.example/x.git?token=1" }]) }] }))).not.toMatch(/u:p@|token=/)
    expect(JSON.stringify(projectOwnerResult("session_list", { content: [{ type: "text", text: JSON.stringify([{ id: "s1", command: "sh" }]) }] }))).not.toMatch(/command|sh\b/)
  })

  it("leaves the answer of a read with no projection as it is", () => {
    const value = { command: "kept" }
    expect(projectOwnerResult("daemon_health", value)).toBe(value)
  })

  it("takes the command line, arguments and environment out of the descriptor every session tool of the page may answer with", () => {
    const descriptor = { id: "sess_1", command: "run --token abc", argv: ["x", "--password", "pw"], env: { A: "b" }, ptyResumeEnv: { K: "v" }, label: "kept" }
    for (const tool of OWNER_PAGE_SESSION_ARGS.keys()) {
      for (const shape of [descriptor, { sessions: [descriptor] }, { content: [{ type: "text", text: JSON.stringify(descriptor) }] }]) {
        const body = JSON.stringify(projectOwnerPageResult(shape, tool))
        for (const secret of ["abc", "pw", "ptyResumeEnv", "argv"]) expect(body, `${tool} ${secret}`).not.toContain(secret)
        expect(body, tool).toContain("kept")
      }
    }
    // A tool outside the lists keeps its arguments: transcripts and tool call lists show them.
    expect(JSON.stringify(projectOwnerPageResult({ calls: [{ args: { keep: "me" } }] }, "task_list"))).toContain("keep")
  })
})
