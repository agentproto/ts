/**
 * `agentproto app install <dir>` with no daemon: runs the daemon's own
 * `performInstall` in-process and persists the FULL record to
 * ~/.agentproto/apps.json (a bare `{appId, dir, dataDir}` made the next
 * daemon throw inside every workflow run). `dataDir` follows the AIP-53
 * data plan: explicit > `apps.dataDirs.<id>` > previous > the data root
 * (`apps.dataRoot`, else $AGENTPROTO_APP_DATA_ROOT, else
 * `<daemon dir>/app-data/<encoded id>`); the APP.md `data.dir` hint no
 * longer places data. HOME points at a temp dir and the
 * configured daemon port at a closed one, so neither the real registry nor a
 * live daemon is ever touched.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { mkdtemp, rm, readFile, mkdir, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir, homedir } from "node:os"
import { join } from "node:path"
import { execFileSync } from "node:child_process"

let home: string
let stderrText: string
const originalHome = process.env.HOME

async function closedPort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer()
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port
      s.close(() => res(port))
    })
    s.on("error", rej)
  })
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "app-install-registry-"))
  process.env.HOME = home
  await mkdir(join(home, ".agentproto"), { recursive: true })
  await writeFile(join(home, ".agentproto", "config.json"), JSON.stringify({ daemon: { port: await closedPort() } }))
  vi.resetModules()
  // The AIP-53 forbidden-locations control refuses data dirs under the
  // platform's temp tree — the package setup narrows it, and resetModules
  // may have re-evaluated the runtime module that holds the narrowed state,
  // so re-apply it (a refusal test sets the roots it wants refused).
  const { setDataLocationTempRoots } = await import("@agentproto/runtime/app-data-location")
  setDataLocationTempRoots([])
  stderrText = ""
  vi.spyOn(process.stdout, "write").mockImplementation(() => true)
  vi.spyOn(process.stderr, "write").mockImplementation((text: string | Uint8Array) => {
    stderrText += typeof text === "string" ? text : Buffer.from(text).toString()
    return true
  })
})

afterEach(async () => {
  vi.restoreAllMocks()
  process.env.HOME = originalHome
  await rm(home, { recursive: true, force: true })
})

async function writeApp(name: string, dataHint?: string, dir = join(home, name)): Promise<string> {
  await mkdir(join(dir, ".agentproto", "workflows", "do-thing"), { recursive: true })
  await mkdir(join(dir, ".agentproto", "agents", "worker"), { recursive: true })
  await writeFile(
    join(dir, ".agentproto", "APP.md"),
    [
      "---",
      "schema: app/v1",
      `id: '@t/${name}'`,
      `name: ${name}`,
      "version: 0.1.0",
      ...(dataHint ? ["data:", `  dir: ${dataHint}`] : []),
      "agents:",
      "  - id: worker",
      "    path: .agentproto/agents/worker/AGENT.md",
      "workflows:",
      "  - id: do-thing",
      "    path: .agentproto/workflows/do-thing/WORKFLOW.md",
      "---",
      "",
    ].join("\n"),
  )
  // A `data` block needs a readable dictionary for a NEW install (AIP-53).
  if (dataHint) {
    await writeFile(join(dir, ".agentproto", "DATA.md"), "---\nentries: []\n---\n")
  }
  await writeFile(
    join(dir, ".agentproto", "workflows", "do-thing", "WORKFLOW.md"),
    "---\nid: do-thing\nname: Do thing\ndescription: Does a thing.\nversion: 0.1.0\ninputs: {}\noutputs: {}\nsteps:\n  - id: step1\n    kind: tool\n    tool: known_tool\n---\n\nDoes a thing.\n",
  )
  await writeFile(
    join(dir, ".agentproto", "agents", "worker", "AGENT.md"),
    "---\nschema: agent/v1\nid: worker\ndescription: A worker agent.\nmodel: claude-sonnet-5\nworkflows:\n  - ref: do-thing\n---\n\nYou do the thing.\n",
  )
  return dir
}

async function install(...args: string[]): Promise<number> {
  const { runAppInstall } = await import("../commands/app.js")
  return runAppInstall(args)
}

async function readApps(): Promise<Record<string, unknown>[]> {
  const raw = await readFile(join(home, ".agentproto", "apps.json"), "utf8")
  return (JSON.parse(raw) as { apps: Record<string, unknown>[] }).apps
}

describe("app install <dir> without a daemon", () => {
  it("persists the full record (agents, workflows, timestamps), not a bare mapping", async () => {
    expect(homedir()).toBe(home)
    const dir = await writeApp("a")
    expect(await install(dir)).toBe(0)
    const [rec] = await readApps()
    expect(rec).toMatchObject({
      appId: "@t/a",
      dir,
      dataDir: join(home, ".agentproto", "app-data", encodeURIComponent("@t/a")),
      version: "0.1.0",
      agents: [{ id: "worker" }],
      workflows: [{ id: "do-thing" }],
      unvalidatedAgentTools: [],
    })
    expect(typeof rec!["installedAt"]).toBe("string")
    const { listInstalledApps } = await import("../app-serve.js")
    expect(listInstalledApps()).toEqual([
      { appId: "@t/a", dir, dataDir: join(home, ".agentproto", "app-data", encodeURIComponent("@t/a")), version: "0.1.0" },
    ])
  })

  it("ignores the APP.md data.dir hint (it no longer places data), records the plan default, and a bare re-install keeps it", async () => {
    const dir = await writeApp("c", "store")
    expect(await install(dir)).toBe(0)
    expect((await readApps())[0]!["dataDir"]).toBe(join(home, ".agentproto", "app-data", encodeURIComponent("@t/c")))
    expect(await install(dir)).toBe(0)
    expect((await readApps())[0]!["dataDir"]).toBe(join(home, ".agentproto", "app-data", encodeURIComponent("@t/c")))
  })

  it("an explicit --data-dir wins, `~` expands, and re-install keeps one record", async () => {
    const dir = await writeApp("d", "store")
    expect(await install(dir)).toBe(0)
    expect(await install(dir, "--data-dir", "~/big/d-data")).toBe(0)
    const apps = await readApps()
    expect(apps).toHaveLength(1)
    expect(apps[0]!["dataDir"]).toBe(join(home, "big", "d-data"))
    // A relative --data-dir resolves against the app dir, which puts it
    // inside the app's code dir — a forbidden location since AIP-53's
    // location control. Refused, with the violated rule named, and the
    // previously recorded data dir kept.
    expect(await install(dir, "--data-dir", "out")).toBe(1)
    expect(stderrText).toContain("forbidden location")
    expect(stderrText).toContain("app's code dir")
    expect((await readApps())[0]!["dataDir"]).toBe(join(home, "big", "d-data"))
  })

  it("refuses --data-dir under /tmp with the violated rule named", async () => {
    const dir = await writeApp("tmp-refused", "store")
    expect(await install(dir)).toBe(0)
    // Restore the platform's default temp roots for this one install: the
    // suite otherwise narrows them (its whole $HOME is under os.tmpdir()).
    const { setDataLocationTempRoots } = await import("@agentproto/runtime/app-data-location")
    setDataLocationTempRoots(undefined)
    expect(await install(dir, "--data-dir", "/tmp/agp-cli-refused-data")).toBe(1)
    expect(stderrText).toContain("forbidden location")
    expect(stderrText).toContain("temporary directory")
    expect((await readApps())[0]!["dataDir"]).toBe(join(home, ".agentproto", "app-data", encodeURIComponent("@t/tmp-refused")))
  })

  it("an app that fails to load exits 1 and writes nothing", async () => {
    const dir = await writeApp("e")
    await rm(join(dir, ".agentproto", "workflows", "do-thing", "WORKFLOW.md"))
    expect(await install(dir)).toBe(1)
    await expect(readFile(join(home, ".agentproto", "apps.json"), "utf8")).rejects.toThrow()
  })

  it("listInstalledApps resolves pre-field entries through the data plan, like the daemon", async () => {
    await writeFile(join(home, ".agentproto", "apps.json"), JSON.stringify({ apps: [{ appId: "@t/old", dir: "/tmp/app-old" }] }))
    const { listInstalledApps } = await import("../app-serve.js")
    expect(listInstalledApps()).toEqual([
      { appId: "@t/old", dir: "/tmp/app-old", dataDir: join(home, ".agentproto", "app-data", encodeURIComponent("@t/old")) },
    ])
  })
})

describe("app install <dir> --repoint (linked git worktree)", () => {
  function git(cwd: string, ...args: string[]): void {
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
      cwd,
      stdio: "ignore",
    })
  }

  it("refuses (exit 1) to move a live install into a worktree, and does it with --repoint", async () => {
    const main = join(home, "repo")
    const wt = join(home, "wts", "feature")
    await mkdir(main, { recursive: true })
    git(main, "init", "-q", "-b", "main")
    await writeFile(join(main, "README.md"), "x\n")
    git(main, "add", "README.md")
    git(main, "commit", "-q", "-m", "init")
    await mkdir(join(home, "wts"), { recursive: true })
    git(main, "worktree", "add", "-q", "-b", "feature", wt)
    const mainApp = await writeApp("fx", undefined, join(main, "apps", "fx"))
    const wtApp = await writeApp("fx", undefined, join(wt, "apps", "fx"))
    const errs: string[] = []
    vi.mocked(process.stderr.write).mockImplementation((chunk: unknown) => {
      errs.push(String(chunk))
      return true
    })

    expect(await install(mainApp)).toBe(0)
    expect(await install(wtApp)).toBe(1)
    expect(errs.join("")).toContain("worktree-repoint-refused")
    expect((await readApps())[0]!["dir"]).toBe(mainApp)

    expect(await install(wtApp, "--repoint")).toBe(0)
    expect((await readApps())[0]!["dir"]).toBe(wtApp)
  })
})
