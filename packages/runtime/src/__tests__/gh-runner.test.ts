import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { EgressMeter } from "../egress-meter.js"
import { reconcileGhRateLimit, runGh, startGhReconciler } from "../gh-runner.js"

let dir: string
let oldPath: string | undefined

function fakeGh(script: string): void {
  const f = join(dir, "gh")
  writeFileSync(f, `#!/bin/sh\n${script}\n`)
  chmodSync(f, 0o755)
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fake-gh-"))
  oldPath = process.env.PATH
  process.env.PATH = `${dir}:${oldPath ?? ""}`
})
afterEach(() => {
  process.env.PATH = oldPath
})

describe("runGh", () => {
  it("counts a successful call under its caller and bucket", async () => {
    fakeGh('echo out')
    const meter = new EgressMeter()
    const r = await runGh(["pr", "view", "1"], { caller: "t", meter })
    expect(r).toMatchObject({ exitCode: 0, stdout: "out\n" })
    expect(meter.report("github", 1000).top).toEqual([{ caller: "t", bucket: "graphql", count: 1, errors: 0 }])
  })
  it("counts a non-zero exit as an error, still sent", async () => {
    fakeGh("echo bad >&2; exit 3")
    const meter = new EgressMeter()
    const r = await runGh(["pr", "diff", "1"], { caller: "t", meter })
    expect(r.exitCode).toBe(3)
    expect(r.errorMessage).toBeDefined()
    expect(meter.report("github", 1000).top[0]).toMatchObject({ bucket: "core", count: 1, errors: 1 })
  })
  it("does not count a missing gh binary", async () => {
    process.env.PATH = dir // empty dir: no gh
    const meter = new EgressMeter()
    const r = await runGh(["pr", "view", "1"], { caller: "t", meter })
    expect(r.errorCode).toBe("ENOENT")
    expect(meter.report("github", 1000).total).toBe(0)
  })
  it("feeds input on stdin and merges env", async () => {
    fakeGh('cat; printf "|%s" "$FOO"')
    const r = await runGh(["api", "x"], { caller: "t", meter: new EgressMeter(), input: "secret", env: { FOO: "bar" } })
    expect(r.stdout).toBe("secret|bar")
  })
})

describe("reconcileGhRateLimit", () => {
  const body = JSON.stringify({ resources: { core: { limit: 5000, used: 40, reset: 2000 }, graphql: { limit: 5000, used: 7, reset: 2000 } } })
  it("parses rate_limit and reconciles per bucket, without charging itself", async () => {
    fakeGh(`echo '${body}'`)
    const meter = new EgressMeter()
    expect(await reconcileGhRateLimit(meter, 1000)).toBe(true)
    expect(meter.report("github", 1000).total).toBe(1) // counted, in the free bucket
    expect(meter.report("github", 1000).byBucket).toEqual({ none: 1 })
    expect(Object.keys(meter.report("github", 1000).unattributed).sort()).toEqual(["core", "graphql"])
  })
  it("returns false on invalid JSON or a failing gh", async () => {
    fakeGh("echo not-json")
    expect(await reconcileGhRateLimit(new EgressMeter())).toBe(false)
    fakeGh("exit 1")
    expect(await reconcileGhRateLimit(new EgressMeter())).toBe(false)
  })
})

describe("startGhReconciler stop", () => {
  it("aborts the gh call in flight and resolves only once it has exited", async () => {
    const marker = join(dir, "written-after-stop")
    // A slow `gh` that writes a file when it finishes, standing in for the
    // state files the real CLI writes under $HOME.
    fakeGh(`sleep 1; touch '${marker}'`)
    const stop = startGhReconciler({ meter: new EgressMeter() })
    await new Promise(resolve => setTimeout(resolve, 100))
    await stop()
    // No wall-clock bound on stop() itself (it would flake on a loaded
    // runner): the marker is the assertion. Without the abort the fake `gh`
    // finishes its sleep and writes it; with it, the child is killed first.
    await new Promise(resolve => setTimeout(resolve, 1500))
    expect(existsSync(marker)).toBe(false)
  })
})

describe("runGh abort", () => {
  it("honours an AbortSignal", async () => {
    fakeGh("sleep 5")
    const ac = new AbortController()
    const p = runGh(["api", "x"], { caller: "t", meter: new EgressMeter(), signal: ac.signal })
    setTimeout(() => ac.abort(), 100)
    const t0 = Date.now()
    const r = await p
    expect(r.errorCode).toBe("ABORT_ERR")
    expect(Date.now() - t0).toBeLessThan(3000)
  })
})
