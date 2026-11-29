import { createServer, type Server } from "node:http"
import { appendFileSync, readFileSync, readdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { type FakeServer, cleanStores, cli, startServer, workdir } from "./helpers"

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "../../../collect/src/__tests__/fixtures/web")
const TYPES: Record<string, string> = { html: "text/html; charset=utf-8", pdf: "application/pdf" }

let server: Server
let base = ""
let fake: FakeServer
beforeAll(async () => {
  fake = await startServer()
  server = createServer((req, res) => {
    const name = (req.url ?? "/").replace(/^\//, "")
    if (name === "latin.html") {
      // windows-1252 bytes, with the charset only in the response header.
      const text = `<p>Un caf\u00e9 cr\u00e8me \u00e0 la fran\u00e7aise, ${"words that make the paragraph long enough to count as an article text, ".repeat(3)}</p><p>${"Another paragraph with plain words and a comma, again and again, to be sure. ".repeat(2)}</p>`
      const page = `<!doctype html><html lang="fr"><head><title>Caf\u00e9</title></head><body><article>${text}</article></body></html>`
      res.writeHead(200, { "content-type": "text/html; charset=windows-1252" }).end(Buffer.from(page, "latin1"))
      return
    }
    try {
      const body = readFileSync(join(FIXTURES, name))
      res.writeHead(200, { "content-type": TYPES[name.split(".").pop()!] ?? "application/octet-stream" }).end(body)
    } catch {
      res.writeHead(404, { "content-type": "text/plain" }).end("nothing here")
    }
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})
afterAll(async () => {
  await fake.close()
  await new Promise<void>((r) => server.close(() => r()))
  cleanStores()
})

describe("collect run --source web", () => {
  it("reads local pages end to end and exports the items", async () => {
    const dir = workdir("web")
    const args = ["run", "--source", "web", "--subject", "local", "--rate-ms", "0", "--json", "--store", "store"]
    for (const page of ["news.html", "docs.html", "report.pdf", "shell.html"]) args.push("--query", `${base}/${page}`)
    expect((await cli(["init", "store"], { cwd: dir })).code).toBe(0)
    const r = await cli(args, { cwd: dir })
    const report = r.json<{ connectors: Array<{ newItems: number; tasks: { done: number; failed: number }; failures: Record<string, number> }> }>()
    // The shell is an empty extraction (no browser transport in the CLI yet): one failed task, the PDF is kept without an item.
    expect(report.connectors[0]).toMatchObject({ newItems: 2, tasks: { done: 3, failed: 1 }, failures: { empty: 1 } })
    expect(r.code).toBe(1)

    const exported = await cli(["export", "--store", "store", "--source", "web"], { cwd: dir })
    expect(exported.code).toBe(0)
    const rows = exported.stdout.trim().split("\n").map((l) => JSON.parse(l) as { title: string; subjects: Array<{ label: string }>; authorRef?: string; ext: { extraction: string } })
    expect(rows.map((x) => x.title).sort()).toEqual(["Configuring retries", "Harbour council approves new ferry timetable"])
    expect(rows.every((x) => x.subjects[0]?.label === "local" && x.ext.extraction === "ok")).toBe(true)
    expect(rows.find((x) => x.authorRef)?.authorRef).toMatch(/^web:127\.0\.0\.1\/marta-oyelaran$/)
  }, 30_000)

  it("reparse decodes a stored windows-1252 page the way it was served", async () => {
    const dir = workdir("web-latin")
    expect((await cli(["init", "store"], { cwd: dir })).code).toBe(0)
    const r = await cli(["run", "--source", "web", "--subject", "s", "--query", `${base}/latin.html`, "--rate-ms", "0", "--store", "store", "-q"], { cwd: dir })
    expect(r.code).toBe(0)
    const rows = async (store: string) =>
      (await cli(["export", "--store", store, "--source", "web"], { cwd: dir })).stdout.trim().split("\n").map((l) => JSON.parse(l) as { text: string; contentId: string })
    const [first] = await rows("store")
    expect(first!.text).toContain("Un caf\u00e9 cr\u00e8me \u00e0 la fran\u00e7aise")
    expect((await cli(["reparse", "--store", "store", "--into", "rebuilt"], { cwd: dir })).code).toBe(0)
    const [second] = await rows("rebuilt")
    expect(second!.text).toBe(first!.text)
    expect(second!.contentId).toBe(first!.contentId)
    // The rebuilt store keeps the content type and the run records of its raws: a second reparse is clean.
    const again = await cli(["reparse", "--store", "rebuilt", "--into", "rebuilt2", "--json"], { cwd: dir })
    expect(again.code).toBe(0)
    expect(again.stderr).not.toContain("no recorded task")
    expect(again.json<{ legacyTaskFallbacks: number; parsed: number }>()).toMatchObject({ legacyTaskFallbacks: 0, parsed: 1 })
    const [third] = await rows("rebuilt2")
    expect(third!.text).toBe(first!.text)
    expect(third!.contentId).toBe(first!.contentId)
    // And a third time, from the second copy.
    expect((await cli(["reparse", "--store", "rebuilt2", "--into", "rebuilt3"], { cwd: dir })).code).toBe(0)
    const runs = await cli(["runs", "--store", "rebuilt2", "--json"], { cwd: dir })
    expect(runs.code).toBe(0)
  }, 30_000)

  it("reparse reports a task log line it could not read", async () => {
    const dir = workdir("web-badlog")
    expect((await cli(["init", "store"], { cwd: dir })).code).toBe(0)
    expect((await cli(["run", "--source", "web", "--subject", "s", "--query", `${base}/docs.html`, "--rate-ms", "0", "--store", "store", "-q"], { cwd: dir })).code).toBe(0)
    const runId = readdirSync(join(dir, "store", "runs"))[0]!
    appendFileSync(join(dir, "store", "runs", runId, "tasks.jsonl"), "{not json\n")
    const r = await cli(["reparse", "--store", "store", "--into", "rebuilt"], { cwd: dir })
    expect(r.code).toBe(1)
    expect(r.stderr).toContain("unreadable line(s) in its task log were not copied")
  }, 30_000)

  it("a run copied by reparse is for reparsing only: status says so and resume is refused", async () => {
    const dir = workdir("web-origin")
    expect((await cli(["init", "store"], { cwd: dir })).code).toBe(0)
    expect((await cli(["run", "--source", "web", "--subject", "s", "--query", `${base}/docs.html`, "--rate-ms", "0", "--store", "store", "-q"], { cwd: dir })).code).toBe(0)
    expect((await cli(["reparse", "--store", "store", "--into", "rebuilt"], { cwd: dir })).code).toBe(0)
    const runId = readdirSync(join(dir, "rebuilt", "runs"))[0]!
    const status = await cli(["status", runId, "--store", "rebuilt"], { cwd: dir })
    expect(status.stdout).toContain("reparsed")
    expect(status.stdout).not.toContain("collect resume")
    expect(status.stdout).toContain("not resumed")
    expect(JSON.parse((await cli(["runs", "--store", "rebuilt", "--json"], { cwd: dir })).stdout)[0].state).toBe("reparsed")
    const resume = await cli(["resume", runId, "--store", "rebuilt"], { cwd: dir })
    expect(resume.code).toBe(2)
    expect(resume.stderr).toContain("cannot be resumed")
    // The original run is still resumable-looking as before.
    expect((await cli(["status", runId, "--store", "store"], { cwd: dir })).stdout).not.toContain("reparsed")
  }, 30_000)

  it("a user module with the id of a shipped connector replaces it, with an info line", async () => {
    const dir = workdir("web-override")
    const custom = join(dirname(fileURLToPath(import.meta.url)), "fixtures/custom-web.mjs")
    const listed = await cli(["connectors", "--connector", custom, "--json"], { cwd: dir })
    expect(listed.code).toBe(0)
    expect(listed.stderr).toContain('info: connector "web"')
    expect(listed.stderr).toContain("replaces the shipped one")
    const rows = listed.json<Array<{ id: string; version: string }>>()
    expect(rows.filter((c) => c.id === "web")).toEqual([expect.objectContaining({ version: "1.0.0" })])
    // And it is the one that runs: the fake connector reads JSON posts, the shipped one reads HTML.
    expect((await cli(["init", "store"], { cwd: dir })).code).toBe(0)
    // The fake connector reads its base from the process environment.
    process.env.FAKE_BASE = fake.base
    const run = await cli(["run", "--source", "web", "--subject", "s", "--query", "hello", "--connector", custom, "--rate-ms", "0", "--store", "store", "--json", "-q"], { cwd: dir }).finally(() => delete process.env.FAKE_BASE)
    expect(run.code).toBe(0)
    expect(run.json<{ connectors: Array<{ newItems: number }> }>().connectors[0]!.newItems).toBe(2)
  }, 30_000)

  it("plans a task per URL on a dry run", async () => {
    const dir = workdir("web-dry")
    const r = await cli(["run", "--source", "web", "--subject", "s", "--query", `${base}/news.html`, "--query", `${base}/news.html/`, "--query", `${base}/docs.html`, "--dry-run", "--json"], { cwd: dir })
    expect(r.code).toBe(0)
    // The two spellings of the same page are one task.
    expect(r.json<{ tasks: unknown[] }>().tasks).toHaveLength(2)
  })
})
