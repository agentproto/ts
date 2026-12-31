/**
 * Teardown delivery of a sandbox session's work branch: the pure decisions,
 * the generated commands, and the runner against a fake `exec`/`readFile` and a
 * temp host directory. No box, no git, no network.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import type { SandboxExecOpts, SandboxExecResult } from "@agentproto/sandbox"

import { sessionIdsFromTrailers } from "../git/provenance.js"
import {
  buildProvenanceStampCommand,
  CHECKPOINT_PUSH_WITHHELD_MARKER,
  PROVENANCE_STAMP_SKIPPED_MARKER,
  PROVENANCE_COMMIT_SUBJECT,
  DELIVERY_BUNDLE_FILE,
  DELIVERY_RECORD_FILE,
  CHECKPOINT_PATCH_FILE,
  buildBundleCommand,
  buildUncommittedPatchCommand,
  buildProbeCommand,
  buildSnapshotCommand,
  buildCheckpointPushCommand,
  buildCheckpointDeleteCommand,
  buildPushCommand,
  checkpointBranchOf,
  checkpointRefPrefixForSession,
  CHECKPOINT_BUNDLE_FILE,
  CHECKPOINT_RECORD_FILE,
  CHECKPOINT_REF_ABSENT_MARKER,
  createSandboxCheckpointer,
  decideBundle,
  isFullyDelivered,
  resolveCheckpointIntervalMs,
  resolveSandboxCheckpointConfig,
  sandboxCheckpointOpts,
  trackedSandboxDeliveryOpts,
  formatDeliveryNotice,
  formatUncommittedRescueNotice,
  parseProbe,
  runSandboxDelivery,
  shouldPush,
  withinBundleLimit,
  buildDiskFreeCommand,
  diskFreeFraction,
  parseDiskFree,
  DEFAULT_CHECKPOINT_INTERVAL_MS,
  DEFAULT_CHECKPOINT_DEADLINE_MS,
  DISK_GUARD_MIN_FREE_FRACTION,
  CHECKPOINT_BRANCH_PREFIX,
  RESCUE_BRANCH_PREFIX,
  RESCUE_NOTHING_TO_COMMIT_MARKER,
  buildRescuePushCommand,
  runRescuePush,
  type SandboxDeliveryRecord,
  type SandboxDeliveryTarget,
} from "../sandbox/delivery.js"

const FAKE_TOKEN = "ghp_fake_delivery_token_0004"
const target: SandboxDeliveryTarget = {
  checkoutDir: "/home/user/agentproto",
  branch: "wt/x",
  baseSha: "b".repeat(40),
}

function result(exitCode: number, stdout = "", stderr = ""): SandboxExecResult {
  return { exitCode, stdout, stderr, durationMs: 1 }
}

describe("delivery decisions", () => {
  it("pushes only a branch that is ahead of its base", () => {
    expect(shouldPush({ ahead: 0, uncommitted: 3 })).toBe(false)
    expect(shouldPush({ ahead: 2, uncommitted: 0 })).toBe(true)
  })

  it("bundles only commits that did not reach the remote, and only when the provider can download", () => {
    expect(decideBundle({ ahead: 0, pushStatus: "skipped", canDownload: true })).toMatchObject({ action: "skip" })
    expect(decideBundle({ ahead: 2, pushStatus: "pushed", canDownload: true })).toMatchObject({ action: "skip" })
    expect(decideBundle({ ahead: 2, pushStatus: "failed", canDownload: true })).toEqual({ action: "bundle" })
    expect(decideBundle({ ahead: 2, pushStatus: "failed", canDownload: false })).toMatchObject({ action: "skip" })
  })

  it("enforces the bundle size limit inclusively and rejects nonsense sizes", () => {
    expect(withinBundleLimit(100, 100)).toBe(true)
    expect(withinBundleLimit(101, 100)).toBe(false)
    expect(withinBundleLimit(Number.NaN, 100)).toBe(false)
    expect(withinBundleLimit(-1, 100)).toBe(false)
  })

  it("parses the probe output and rejects output without an ahead count", () => {
    expect(parseProbe("ahead=3\nuncommitted=2\n")).toEqual({ ahead: 3, uncommitted: 2 })
    expect(parseProbe("ahead=0\n")).toEqual({ ahead: 0, uncommitted: 0 })
    expect(parseProbe("ahead=0\nuncommitted=2\nuncommitted-file=src/a.ts\nuncommitted-file=notes.md\n")).toEqual({
      ahead: 0,
      uncommitted: 2,
      uncommittedPaths: ["src/a.ts", "notes.md"],
    })
    expect(parseProbe("fatal: bad revision")).toBeUndefined()
  })
})

describe("delivery commands", () => {
  it("quote the checkout, branch and base, and carry no credential", () => {
    const commands = [buildProbeCommand(target), buildPushCommand(target), buildBundleCommand(target)]
    expect(commands[0]).toContain(`'${target.baseSha}..refs/heads/wt/x'`)
    expect(commands[1]).toBe("git -C '/home/user/agentproto' push --no-verify -u origin 'wt/x'")
    expect(commands[2]).toContain(`'${target.baseSha}..wt/x'`)
    for (const command of commands) {
      expect(command).not.toContain(FAKE_TOKEN)
      expect(command).not.toMatch(/https?:\/\//)
    }
  })

  it("builds a binary patch command from the snapshot parent to the snapshot", () => {
    const cmd = buildUncommittedPatchCommand(target)
    expect(cmd).toContain("git -C '/home/user/agentproto' diff --binary 'refs/agentproto/checkpoint^' 'refs/agentproto/checkpoint'")
    expect(cmd).toContain("/tmp/agentproto-checkpoint.patch")
    expect(cmd).toContain("wc -c <")
  })

  it("skip client-side hooks on every push, so a repo's pre-push gate cannot block a checkpoint", () => {
    const pushes = [
      buildPushCommand(target),
      buildCheckpointPushCommand(target, undefined, "always"),
      buildCheckpointPushCommand(target, "custom/", "always"),
      buildCheckpointDeleteCommand(target),
    ]
    for (const command of pushes) {
      expect(command).toMatch(/ push --no-verify /)
      expect(command).not.toMatch(/ push (?!--no-verify )/)
    }
  })
})

describe("runSandboxDelivery", () => {
  let outDir: string
  beforeEach(async () => {
    outDir = await mkdtemp(join(tmpdir(), "agentproto-delivery-test-"))
  })
  afterEach(async () => {
    await rm(outDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })

  function fakeBox(opts: { ahead: number; pushExit?: number; bundleBytes?: number }) {
    const commands: SandboxExecOpts[] = []
    const exec = async (o: SandboxExecOpts): Promise<SandboxExecResult> => {
      commands.push(o)
      if (o.command.includes("rev-list")) return result(0, `ahead=${opts.ahead}\nuncommitted=1\n`)
      if (o.command.includes(" push ")) {
        return opts.pushExit ? result(opts.pushExit, "", "remote: Permission denied") : result(0)
      }
      if (o.command.includes("bundle create")) return result(0, `${opts.bundleBytes ?? 4}\n`)
      return result(1, "", "unexpected command")
    }
    return { exec, commands }
  }

  it("gives up on a hung box at the overall deadline and still records it", async () => {
    const exec = () => new Promise<SandboxExecResult>(() => undefined)
    const started = Date.now()
    const record = await runSandboxDelivery({ exec, target, outDir, deadlineMs: 50 })

    expect(Date.now() - started).toBeLessThan(2_000)
    expect(record.push.status).toBe("failed")
    expect(record.push.detail).toMatch(/deadline/)
    const persisted = JSON.parse(await readFile(join(outDir, DELIVERY_RECORD_FILE), "utf8"))
    expect(persisted.push.status).toBe("failed")
  })

  it("caps each step's exec timeout by what is left of the deadline", async () => {
    const timeouts: Array<number | undefined> = []
    const exec = async (opts: SandboxExecOpts): Promise<SandboxExecResult> => {
      timeouts.push(opts.timeoutMs)
      return result(0, "ahead=0\nuncommitted=0\n")
    }
    await runSandboxDelivery({ exec, target, outDir, deadlineMs: 5_000 })

    // probe + the stale-checkpoint delete of a clean, safe teardown.
    expect(timeouts).toHaveLength(2)
    for (const timeoutMs of timeouts) expect(timeoutMs).toBeLessThanOrEqual(5_000)
  })

  it("keeps a slice of the deadline for the bundle when the push hangs", async () => {
    const commands: SandboxExecOpts[] = []
    const exec = async (o: SandboxExecOpts): Promise<SandboxExecResult> => {
      commands.push(o)
      if (o.command.includes("rev-list")) return result(0, "ahead=2\nuncommitted=0\n")
      if (o.command.includes(" push ")) return new Promise<SandboxExecResult>(() => undefined)
      if (o.command.includes("bundle create")) return result(0, "4\n")
      return result(1, "", "unexpected command")
    }
    const record = await runSandboxDelivery({
      exec,
      readFile: async () => new Uint8Array([1, 2, 3, 4]),
      target,
      outDir,
      deadlineMs: 1_500,
      bundleReserveMs: 1_000,
    })

    expect(record.push.status).toBe("failed")
    const push = commands.find(c => c.command.includes(" push "))
    expect(push?.timeoutMs).toBeLessThanOrEqual(500)
    expect(record.bundle.status).toBe("saved")
    expect(await readFile(join(outDir, DELIVERY_BUNDLE_FILE))).toEqual(Buffer.from([1, 2, 3, 4]))
  })

  it("pushes an ahead branch and skips the bundle", async () => {
    const box = fakeBox({ ahead: 2 })
    const record = await runSandboxDelivery({ exec: box.exec, readFile: async () => new Uint8Array(), target, outDir })
    expect(record.push).toEqual({ status: "pushed" })
    expect(record.bundle.status).toBe("skipped")
    expect(record.ahead).toBe(2)
    expect(record.uncommittedFiles).toBe(1)
    expect(box.commands.some(c => c.command.includes("bundle create"))).toBe(false)
    const persisted = JSON.parse(await readFile(join(outDir, DELIVERY_RECORD_FILE), "utf8"))
    expect(persisted.push.status).toBe("pushed")
  })

  it("skips the push and bundle when no commits are ahead of base, but still cleans up a stale checkpoint", async () => {
    const box = fakeBox({ ahead: 0 })
    const record = await runSandboxDelivery({ exec: box.exec, readFile: async () => new Uint8Array(), target, outDir })
    expect(record.push.status).toBe("skipped")
    expect(record.bundle.status).toBe("skipped")
    // Teardown of a clean, safe worktree always tries the checkpoint delete.
    expect(record.checkpointCleanup).toEqual({ status: "deleted", ref: "agentproto-checkpoint/wt/x" })
    expect(box.commands).toHaveLength(2)
    expect(box.commands[1]?.command).toContain("push --no-verify origin --delete")
  })

  it("falls back to a bundle saved on the host when the push fails", async () => {
    const box = fakeBox({ ahead: 2, pushExit: 128, bundleBytes: 4 })
    const bytes = new Uint8Array([1, 2, 3, 4])
    const paths: string[] = []
    const record = await runSandboxDelivery({
      exec: box.exec,
      readFile: async path => {
        paths.push(path)
        return bytes
      },
      target,
      outDir,
    })
    expect(record.push.status).toBe("failed")
    expect(record.push.detail).toContain("Permission denied")
    expect(record.bundle).toEqual({ status: "saved", path: join(outDir, DELIVERY_BUNDLE_FILE), bytes: 4 })
    expect(paths).toEqual(["/tmp/agentproto-delivery.bundle"])
    expect(new Uint8Array(await readFile(join(outDir, DELIVERY_BUNDLE_FILE)))).toEqual(bytes)
  })

  it("leaves an oversized bundle in the box and reports it", async () => {
    const box = fakeBox({ ahead: 1, pushExit: 1, bundleBytes: 500 })
    let downloaded = false
    const record = await runSandboxDelivery({
      exec: box.exec,
      readFile: async () => {
        downloaded = true
        return new Uint8Array()
      },
      target,
      outDir,
      maxBytes: 100,
    })
    expect(downloaded).toBe(false)
    expect(record.bundle.status).toBe("skipped")
    expect(record.bundle.detail).toContain("over the 100 byte limit")
  })

  it("reports a provider that cannot download instead of attempting a bundle", async () => {
    const box = fakeBox({ ahead: 1, pushExit: 1 })
    const record = await runSandboxDelivery({ exec: box.exec, target, outDir })
    expect(record.bundle).toMatchObject({ status: "skipped", detail: "provider cannot download files from the box" })
    expect(box.commands.some(c => c.command.includes("bundle create"))).toBe(false)
  })

  it("never throws: a dead box yields a failed record", async () => {
    const record = await runSandboxDelivery({
      exec: async () => {
        throw new Error("sandbox is gone")
      },
      target,
      outDir,
    })
    expect(record.push.status).toBe("failed")
    expect(record.push.detail).toContain("sandbox is gone")
    expect(record.ahead).toBeUndefined()
  })

  it("summarises the outcome for the transcript", async () => {
    const box = fakeBox({ ahead: 2, pushExit: 128 })
    const record = await runSandboxDelivery({ exec: box.exec, readFile: async () => new Uint8Array(4), target, outDir })
    const notice = formatDeliveryNotice(record)
    expect(notice).toContain("wt/x")
    expect(notice).toContain("2 commit(s) ahead of bbbbbbb")
    expect(notice).toContain("push: failed")
    expect(notice).toContain("bundle: saved")
    expect(notice).toContain("1 uncommitted file(s) NOT delivered")
  })
})

const HEAD = "a".repeat(40)
const SNAP = "d".repeat(40)
const TREE = "e".repeat(40)

describe("uncommitted-work snapshot", () => {
  let outDir: string
  beforeEach(async () => {
    outDir = await mkdtemp(join(tmpdir(), "agentproto-checkpoint-test-"))
  })
  afterEach(async () => {
    await rm(outDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })

  function snapshotBox(opts: { ahead: number; tree?: string; pushExit?: number; checkpointPushExit?: number }) {
    const commands: SandboxExecOpts[] = []
    const exec = async (o: SandboxExecOpts): Promise<SandboxExecResult> => {
      commands.push(o)
      if (o.command.includes("rev-list")) {
        return result(
          0,
          `ahead=${opts.ahead}\nuncommitted=2\nhead=${HEAD}\nsnapshot=${SNAP}\ntree=${opts.tree ?? TREE}\n`,
        )
      }
      if (o.command.includes("refs/agentproto/checkpoint:")) {
        return opts.checkpointPushExit ? result(opts.checkpointPushExit, "", "rejected") : result(0)
      }
      if (o.command.includes(" push ")) return opts.pushExit ? result(opts.pushExit, "", "denied") : result(0)
      if (o.command.includes("bundle create")) return result(0, "4\n")
      return result(1, "", "unexpected command")
    }
    return { exec, commands }
  }

  it("parses the snapshot and keys it on content, not on the commit sha", () => {
    expect(parseProbe(`ahead=1\nuncommitted=2\nhead=${HEAD}\nsnapshot=${SNAP}\ntree=${TREE}\n`)).toEqual({
      ahead: 1,
      uncommitted: 2,
      head: HEAD,
      snapshot: SNAP,
      snapshotTree: TREE,
    })
    // A failed snapshot is reported, never mistaken for one.
    expect(parseProbe(`ahead=1\nuncommitted=2\nhead=${HEAD}\nsnapshot=failed\n`)?.snapshot).toBeUndefined()
  })

  it("snapshots through a throwaway index and never touches the agent's own", () => {
    const probe = buildProbeCommand(target)
    expect(probe).toContain('GIT_INDEX_FILE="$idx" git add -A')
    expect(probe).toContain("git update-ref refs/agentproto/checkpoint")
    expect(probe).not.toMatch(/git (stash|reset|checkout|commit )/)
    expect(probe.match(/git add/g)).toHaveLength(1)
    expect(buildCheckpointPushCommand(target, undefined, "always")).toBe(
      "git -C '/home/user/agentproto' push --no-verify origin '+refs/agentproto/checkpoint:refs/heads/agentproto-checkpoint/wt/x'",
    )
  })

  it("keeps the index mtime on the throwaway copy so a racy same-size edit is not skipped", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sandbox-delivery-racy-"))
    try {
      const git = (...args: string[]): string => {
        const r = spawnSync("git", args, { cwd: dir, encoding: "utf8" })
        if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`)
        return r.stdout
      }
      const run = (command: string): string => {
        const r = spawnSync("bash", ["-c", command], { cwd: dir, encoding: "utf8" })
        if (r.status !== 0) throw new Error(`bash: ${r.stderr}`)
        return r.stdout
      }
      git("init", "-q", "-b", "wt/racy", ".")
      git("config", "user.email", "a@b.c")
      git("config", "user.name", "t")
      // Ignore ctime so only the mtime and size decide whether an entry is
      // stat-clean; the original index and the entry then share mtime T.
      git("config", "core.trustctime", "false")

      const file = join(dir, "a.txt")
      const t = new Date("2020-01-01T00:00:00.000Z")
      writeFileSync(file, "v1\n")
      utimesSync(file, t, t)
      git("add", "-A")
      git("commit", "-qm", "init")
      const baseSha = git("rev-parse", "HEAD").trim()
      utimesSync(join(dir, ".git", "index"), t, t)

      // Same size, same mtime: only a racy index makes git re-hash it.
      writeFileSync(file, "v2\n")
      utimesSync(file, t, t)

      const probe = run(buildSnapshotCommand({ checkoutDir: dir, branch: "wt/racy", baseSha }))
      const snap = /^snapshot=([0-9a-f]{40,64})$/m.exec(probe)?.[1]
      expect(snap).toMatch(/^[0-9a-f]{40}$/)
      expect(git("show", `${snap}:a.txt`)).toBe("v2\n")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("pushes uncommitted work even with no commits ahead, and stops reporting it as lost", async () => {
    const box = snapshotBox({ ahead: 0 })
    const record = await runSandboxDelivery({ exec: box.exec, target, outDir })
    expect(record.push.status).toBe("skipped")
    expect(record.checkpoint).toEqual({
      status: "pushed",
      ref: "agentproto-checkpoint/wt/x",
      sha: SNAP,
    })
    expect(record.bundle.status).toBe("skipped")
    expect(formatDeliveryNotice(record)).not.toContain("NOT delivered")
    expect(box.commands.find(c => c.command.includes("rev-list"))?.env).toMatchObject({ GIT_OPTIONAL_LOCKS: "0" })
  })

  it("bundles up to the snapshot when its push fails", async () => {
    const box = snapshotBox({ ahead: 1, checkpointPushExit: 1 })
    const record = await runSandboxDelivery({
      exec: box.exec,
      readFile: async () => new Uint8Array([9, 9, 9, 9]),
      target,
      outDir,
      mode: "checkpoint",
    })
    expect(record.push.status).toBe("pushed")
    expect(record.checkpoint?.status).toBe("failed")
    expect(record.bundle).toMatchObject({ status: "saved", path: join(outDir, CHECKPOINT_BUNDLE_FILE) })
    const bundle = box.commands.find(c => c.command.includes("bundle create"))?.command ?? ""
    expect(bundle).toContain(`'${target.baseSha}..refs/agentproto/checkpoint'`)
    expect(bundle).toContain("/tmp/agentproto-checkpoint.bundle")
    const persisted = JSON.parse(await readFile(join(outDir, CHECKPOINT_RECORD_FILE), "utf8"))
    expect(persisted.mode).toBe("checkpoint")
    expect(formatDeliveryNotice(record)).toMatch(/^\[sandbox checkpoint\]/)
  })

  it("a checkpointer skips the pushes while nothing changed, and retries after a failure", async () => {
    let tree = TREE
    let checkpointPushExit = 1
    const commands: string[] = []
    const exec = async (o: SandboxExecOpts): Promise<SandboxExecResult> => {
      commands.push(o.command)
      if (o.command.includes("rev-list")) {
        return result(0, `ahead=0\nuncommitted=1\nhead=${HEAD}\nsnapshot=${SNAP}\ntree=${tree}\n`)
      }
      if (o.command.includes(" push ")) return result(checkpointPushExit)
      return result(1)
    }
    const seen: string[] = []
    const records: SandboxDeliveryRecord[] = []
    const checkpointer = createSandboxCheckpointer({
      exec,
      target,
      outDir,
      onCheckpoint: r => {
        records.push(r)
        seen.push(r.unchanged ? "unchanged" : (r.checkpoint?.status ?? "none"))
      },
    })
    await checkpointer.run()
    checkpointPushExit = 0
    await checkpointer.run() // the failed push is retried, not skipped
    await checkpointer.run() // now unchanged
    tree = "f".repeat(40)
    await checkpointer.run() // new content
    expect(seen).toEqual(["failed", "pushed", "unchanged", "pushed"])
    expect(records[2]).toMatchObject({
      unchanged: true,
      checkpoint: { status: "pushed", ref: "agentproto-checkpoint/wt/x", sha: SNAP },
    })
    expect(commands.filter(c => c.includes(" push ")).length).toBe(3)
  })

  it("does not advance the checkpointer past a withheld snapshot that only saved a host patch", async () => {
    const pushes: string[] = []
    const exec = async (o: SandboxExecOpts): Promise<SandboxExecResult> => {
      if (o.command.includes("rev-list")) {
        return result(0, `ahead=0\nuncommitted=1\nhead=${HEAD}\nsnapshot=${SNAP}\ntree=${TREE}\n`)
      }
      if (o.command.includes("refs/agentproto/checkpoint:")) {
        pushes.push(o.command)
        return result(0, `${CHECKPOINT_PUSH_WITHHELD_MARKER}: repository visibility is public\n`)
      }
      if (o.command.includes("diff --binary")) return result(0, "4\n")
      if (o.command.includes("bundle create")) return result(0, "4\n")
      return result(1)
    }
    const records: SandboxDeliveryRecord[] = []
    const checkpointer = createSandboxCheckpointer({
      exec,
      readFile: async () => new Uint8Array([1, 2, 3, 4]),
      target,
      outDir,
      onCheckpoint: r => records.push(r),
    })
    await checkpointer.run()
    await checkpointer.run()
    expect(records.map(r => r.unchanged === true)).toEqual([false, false])
    expect(records.every(r => r.checkpoint?.status === "skipped")).toBe(true)
    expect(records[1]?.patch?.status).toBe("saved")
    expect(pushes).toHaveLength(2)
  })

  it("concurrent checkpoint runs share one in-flight run", async () => {
    let probes = 0
    const exec = async (o: SandboxExecOpts): Promise<SandboxExecResult> => {
      if (o.command.includes("rev-list")) {
        probes++
        await new Promise(resolve => setTimeout(resolve, 20))
        return result(0, "ahead=0\nuncommitted=0\n")
      }
      return result(1)
    }
    const checkpointer = createSandboxCheckpointer({ exec, target, outDir })
    await Promise.all([checkpointer.run(), checkpointer.run(), checkpointer.run()])
    expect(probes).toBe(1)
  })

  it("isFullyDelivered: pushed, bundled, or nothing to deliver", () => {
    const base = { at: "t", branch: "wt/x", baseSha: target.baseSha, key: "k" }
    expect(isFullyDelivered({ ...base, ahead: 0, push: { status: "skipped" }, bundle: { status: "skipped" } })).toBe(true)
    expect(isFullyDelivered({ ...base, ahead: 2, push: { status: "failed" }, bundle: { status: "skipped" } })).toBe(false)
    expect(isFullyDelivered({ ...base, ahead: 2, push: { status: "failed" }, bundle: { status: "saved" } })).toBe(true)
    expect(
      isFullyDelivered({
        ...base,
        ahead: 0,
        push: { status: "skipped" },
        checkpoint: { status: "failed", ref: "r" },
        bundle: { status: "skipped" },
      }),
    ).toBe(false)
    const { key: _key, ...noKey } = base
    expect(isFullyDelivered({ ...noKey, push: { status: "failed" }, bundle: { status: "skipped" } })).toBe(false)
  })

  it("defaults the periodic checkpoint interval to three minutes", () => {
    expect(DEFAULT_CHECKPOINT_INTERVAL_MS).toBe(3 * 60_000)
    expect(resolveCheckpointIntervalMs({})).toBe(180_000)
    expect(resolveSandboxCheckpointConfig(undefined, undefined, {}).intervalMs).toBe(180_000)
  })

  it("resolves the checkpoint interval from the env, 0 turning it off", () => {
    expect(resolveCheckpointIntervalMs({})).toBe(180_000)
    expect(resolveCheckpointIntervalMs({ AGENTPROTO_SANDBOX_CHECKPOINT_INTERVAL_MS: "60000" })).toBe(60_000)
    expect(resolveCheckpointIntervalMs({ AGENTPROTO_SANDBOX_CHECKPOINT_INTERVAL_MS: "0" })).toBe(0)
    expect(resolveCheckpointIntervalMs({ AGENTPROTO_SANDBOX_CHECKPOINT_INTERVAL_MS: "soon" })).toBe(180_000)
  })

  it("a checkpoint may outlive the interval; the next tick joins the in-flight run instead of overlapping", () => {
    // A periodic checkpoint may legitimately run up to its deadline (5 min),
    // longer than the 3-minute interval. `createSandboxCheckpointer` serializes
    // runs, so a tick that lands mid-run coalesces instead of starting a second
    // probe/push against the same snapshot ref.
    expect(DEFAULT_CHECKPOINT_INTERVAL_MS).toBeLessThan(DEFAULT_CHECKPOINT_DEADLINE_MS)
  })

  it("two periodic ticks over an unchanged box push only once", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "agentproto-checkpoint-quiet-"))
    const probe = `ahead=0\nuncommitted=1\nhead=${HEAD}\nsnapshot=${SNAP}\ntree=${TREE}\n`
    let pushes = 0
    const exec = async (o: SandboxExecOpts): Promise<SandboxExecResult> => {
      if (o.command.includes("rev-list")) return result(0, probe)
      if (o.command.includes(" push ")) {
        pushes++
        return result(0)
      }
      return result(1)
    }
    const checkpointer = createSandboxCheckpointer({ exec, target, outDir })
    await checkpointer.run()
    await checkpointer.run()
    expect(pushes).toBe(1)
    await rm(outDir, { recursive: true, force: true })
  })

  it("stamps the turn number onto the snapshot commit message and the record", async () => {
    const box = snapshotBox({ ahead: 0 })
    const record = await runSandboxDelivery({ exec: box.exec, target, outDir, turn: 7 })
    expect(record.turn).toBe(7)
    const probe = box.commands.find(c => c.command.includes("rev-list"))?.command ?? ""
    expect(probe).toContain("agentproto checkpoint: uncommitted work on wt/x turn 7")
  })

  it("a checkpointer stamps whichever turn started the coalesced run", async () => {
    const box = snapshotBox({ ahead: 0 })
    const checkpointer = createSandboxCheckpointer({ exec: box.exec, target, outDir })
    const [a, b] = await Promise.all([checkpointer.run(3), checkpointer.run(99)])
    expect(a.turn).toBe(3)
    expect(b.turn).toBe(3)
  })

  it("skips the snapshot entirely when snapshotUncommitted is false — count only, like teardown before checkpoints existed", async () => {
    const commands: SandboxExecOpts[] = []
    const exec = async (o: SandboxExecOpts): Promise<SandboxExecResult> => {
      commands.push(o)
      return result(0, `ahead=0\nuncommitted=3\nhead=${HEAD}\n`)
    }
    const record = await runSandboxDelivery({ exec, target, outDir, snapshotUncommitted: false })
    expect(record.uncommittedFiles).toBe(3)
    expect(record.checkpoint).toBeUndefined()
    const probe = commands[0]!.command
    expect(probe).not.toContain("git commit-tree")
    expect(probe).not.toContain("GIT_INDEX_FILE")
    // Clean, nothing ahead, teardown: the stale-checkpoint delete still runs.
    expect(record.checkpointCleanup).toEqual({ status: "deleted", ref: "agentproto-checkpoint/wt/x" })
  })

  it("buildProbeCommand with snapshotUncommitted:false drops the snapshot subshell but keeps the counts", () => {
    const full = buildProbeCommand(target)
    const countOnly = buildProbeCommand(target, { snapshotUncommitted: false })
    expect(full).toContain("git commit-tree")
    expect(countOnly).not.toContain("git commit-tree")
    expect(countOnly).toContain("uncommitted=$n")
    expect(countOnly).toContain("head=$(git rev-parse HEAD)")
  })

  it("stamps the authoring session id as an Agentproto-Session trailer on the snapshot commit", () => {
    const cmd = buildProbeCommand(target, { sessionId: "sess_box1" })
    // commit-tree takes the message as ONE argv (shellSingle-quoted): the
    // trailer is a literal multi-line suffix, octal-safe through the shell.
    expect(cmd).toContain("agentproto checkpoint: uncommitted work on wt/x")
    expect(cmd).toContain("\n\nAgentproto-Session: sess_box1")
    // No credit without a session id (older callers keep the old message).
    expect(buildProbeCommand(target)).not.toContain("Agentproto-Session")
  })

  it("checkpointBranchOf/buildCheckpointPushCommand take a custom refPrefix, defaulting to the legacy one", () => {
    expect(checkpointBranchOf("wt/x")).toBe("agentproto-checkpoint/wt/x")
    expect(checkpointBranchOf("wt/x", "custom/")).toBe("custom/wt/x")
    expect(buildCheckpointPushCommand(target, "custom/", "always")).toBe(
      "git -C '/home/user/agentproto' push --no-verify origin '+refs/agentproto/checkpoint:refs/heads/custom/wt/x'",
    )
  })

  it("buildCheckpointDeleteCommand deletes the checkpoint ref, quoting both, and treats a missing ref as success", () => {
    expect(buildCheckpointDeleteCommand(target)).toBe(
      "git -C '/home/user/agentproto' push --no-verify origin --delete 'agentproto-checkpoint/wt/x' 2>&1 || " +
        "{ git ls-remote --exit-code origin 'refs/heads/agentproto-checkpoint/wt/x' >/dev/null; " +
        "test $? -eq 2 && echo checkpoint-ref-absent; }",
    )
    expect(buildCheckpointDeleteCommand(target, "custom/")).toBe(
      "git -C '/home/user/agentproto' push --no-verify origin --delete 'custom/wt/x' 2>&1 || " +
        "{ git ls-remote --exit-code origin 'refs/heads/custom/wt/x' >/dev/null; " +
        "test $? -eq 2 && echo checkpoint-ref-absent; }",
    )
  })

  it("pushes the checkpoint snapshot to a custom refPrefix end to end", async () => {
    const box = snapshotBox({ ahead: 0 })
    const record = await runSandboxDelivery({ exec: box.exec, target, outDir, refPrefix: "custom/" })
    expect(record.checkpoint).toMatchObject({ status: "pushed", ref: "custom/wt/x" })
    const push = box.commands.find(c => c.command.includes("refs/agentproto/checkpoint:"))?.command ?? ""
    expect(push).toContain("refs/heads/custom/wt/x")
  })
})

describe("work-branch provenance stamp", () => {
  let outDir: string
  beforeEach(async () => {
    outDir = await mkdtemp(join(tmpdir(), "agentproto-provenance-stamp-"))
  })
  afterEach(async () => {
    await rm(outDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })

  function cleanBox(opts: { ahead: number }) {
    const commands: SandboxExecOpts[] = []
    const exec = async (o: SandboxExecOpts): Promise<SandboxExecResult> => {
      commands.push(o)
      if (o.command.includes("rev-list")) return result(0, `ahead=${opts.ahead}\nuncommitted=0\nhead=${HEAD}\n`)
      if (o.command.includes("commit-tree")) return result(0)
      if (o.command.includes(" push ")) return result(0)
      return result(1, "", "unexpected command")
    }
    return { exec, commands }
  }

  it("teardown with a session id stamps the trailer before pushing the work branch", async () => {
    const box = cleanBox({ ahead: 2 })
    const record = await runSandboxDelivery({ exec: box.exec, target, outDir, sessionId: "sess_box1" })
    expect(record.push.status).toBe("pushed")
    const stampAt = box.commands.findIndex(c => c.command.includes(PROVENANCE_COMMIT_SUBJECT))
    const pushAt = box.commands.findIndex(c => c.command.includes(" push ") && !c.command.includes("--delete"))
    expect(stampAt).toBeGreaterThan(-1)
    expect(stampAt).toBeLessThan(pushAt)
    expect(box.commands[stampAt]!.command).toContain("Agentproto-Session: sess_box1")
  })

  it("never stamps without a session id, with nothing ahead, or in checkpoint mode", async () => {
    for (const run of [
      { ahead: 2, input: {} },
      { ahead: 0, input: { sessionId: "sess_box1" } },
      { ahead: 2, input: { sessionId: "sess_box1", mode: "checkpoint" as const } },
    ]) {
      const box = cleanBox({ ahead: run.ahead })
      await runSandboxDelivery({ exec: box.exec, target, outDir, ...run.input })
      expect(box.commands.some(c => c.command.includes(PROVENANCE_COMMIT_SUBJECT))).toBe(false)
    }
  })

  it("a failing stamp never blocks the push", async () => {
    const commands: string[] = []
    const exec = async (o: SandboxExecOpts): Promise<SandboxExecResult> => {
      commands.push(o.command)
      if (o.command.includes("rev-list")) return result(0, `ahead=1\nuncommitted=0\nhead=${HEAD}\n`)
      if (o.command.includes("commit-tree")) throw new Error("box hiccup")
      return result(0)
    }
    const record = await runSandboxDelivery({ exec, target, outDir, sessionId: "sess_box1" })
    expect(record.push.status).toBe("pushed")
  })

  it("a stamp that fails once is retried before the push, and recorded as stamped", async () => {
    for (const failure of ["throw", "exit"] as const) {
      const commands: string[] = []
      let stampCalls = 0
      const exec = async (o: SandboxExecOpts): Promise<SandboxExecResult> => {
        commands.push(o.command)
        if (o.command.includes("rev-list")) return result(0, `ahead=1\nuncommitted=0\nhead=${HEAD}\n`)
        if (o.command.includes(PROVENANCE_COMMIT_SUBJECT)) {
          stampCalls++
          if (stampCalls === 1) {
            if (failure === "throw") throw new Error("box hiccup")
            return result(1, "", "cannot lock ref")
          }
          return result(0)
        }
        return result(0)
      }
      const record = await runSandboxDelivery({ exec, target, outDir, sessionId: "sess_box1" })
      expect(stampCalls).toBe(2)
      expect(record.provenanceStamp).toEqual({ status: "stamped" })
      expect(record.push.status).toBe("pushed")
      const lastStamp = commands.map(c => c.includes(PROVENANCE_COMMIT_SUBJECT)).lastIndexOf(true)
      const firstPush = commands.findIndex(c => c.includes(" push ") && !c.includes("--delete"))
      expect(lastStamp).toBeLessThan(firstPush)
    }
  })

  it("a stamp still failing after the push is retried once more and the stamped tip re-pushed", async () => {
    const commands: string[] = []
    let stampCalls = 0
    const exec = async (o: SandboxExecOpts): Promise<SandboxExecResult> => {
      commands.push(o.command)
      if (o.command.includes("rev-list")) return result(0, `ahead=1\nuncommitted=0\nhead=${HEAD}\n`)
      if (o.command.includes(PROVENANCE_COMMIT_SUBJECT)) {
        stampCalls++
        return stampCalls <= 2 ? result(1, "", "cannot lock ref") : result(0)
      }
      return result(0)
    }
    const record = await runSandboxDelivery({ exec, target, outDir, sessionId: "sess_box1" })
    expect(record.provenanceStamp).toEqual({ status: "stamped" })
    const lastStamp = commands.map(c => c.includes(PROVENANCE_COMMIT_SUBJECT)).lastIndexOf(true)
    const pushes = commands
      .map((c, i) => (c.includes(" push ") && !c.includes("--delete") ? i : -1))
      .filter(i => i >= 0)
    expect(pushes.length).toBe(2)
    expect(pushes[1]).toBeGreaterThan(lastStamp)
  })

  it("a stamp that never lands is recorded as failed, never blocks the push nor counts against delivery", async () => {
    const exec = async (o: SandboxExecOpts): Promise<SandboxExecResult> => {
      if (o.command.includes("rev-list")) return result(0, `ahead=1\nuncommitted=0\nhead=${HEAD}\n`)
      if (o.command.includes(PROVENANCE_COMMIT_SUBJECT)) return result(1, "", "cannot lock ref")
      return result(0)
    }
    const record = await runSandboxDelivery({ exec, target, outDir, sessionId: "sess_box1" })
    expect(record.push.status).toBe("pushed")
    expect(record.provenanceStamp?.status).toBe("failed")
    expect(record.provenanceStamp?.detail).toContain("cannot lock ref")
    expect(isFullyDelivered(record)).toBe(true)
  })

  it("never stamps the work branch when the uncommitted-work snapshot exists", async () => {
    // The snapshot commit ALREADY carries the session trailer, and stamping
    // the branch would move its tip to a sibling of the snapshot, the
    // restore path then rejects the checkpoint and the uncommitted work is
    // lost on restart.
    const commands: string[] = []
    const exec = async (o: SandboxExecOpts): Promise<SandboxExecResult> => {
      commands.push(o.command)
      if (o.command.includes("rev-list")) {
        return result(0, `ahead=1\nuncommitted=2\nhead=${HEAD}\nsnapshot=${"c".repeat(40)}\n`)
      }
      if (o.command.includes(" push ")) return result(0)
      return result(0)
    }
    const record = await runSandboxDelivery({ exec, target, outDir, sessionId: "sess_box1" })
    expect(commands.some(c => c.includes(PROVENANCE_COMMIT_SUBJECT))).toBe(false)
    expect(record.provenanceStamp?.status).toBe("skipped")
    // The snapshot is still pushed to the checkpoint ref, it is the carrier.
    expect(record.checkpoint?.status).toBe("pushed")
    expect(record.push.status).toBe("pushed")
  })

  it("a failed checkpoint push re-stamps the work branch so the trailer survives", async () => {
    // The snapshot commit carries the session trailer and was the branch
    // stamp's ONLY carrier — but its push FAILED, so NEITHER the remote
    // checkpoint NOR a trailer on the work branch exists: attribution is
    // lost exactly when the snapshot rescue failed. The recovery stamps
    // the work branch after all and re-pushes it (the checkpoint is not
    // the restore source in that case, so the sibling-of-snapshot hazard
    // the normal skip guards against does not apply).
    const commands: string[] = []
    const exec = async (o: SandboxExecOpts): Promise<SandboxExecResult> => {
      commands.push(o.command)
      if (o.command.includes("rev-list")) {
        return result(0, `ahead=1\nuncommitted=2\nhead=${HEAD}\nsnapshot=${"c".repeat(40)}\n`)
      }
      if (o.command.includes(" push ") && o.command.includes("agentproto-checkpoint/")) return result(1, "", "cannot lock ref")
      if (o.command.includes(" push ")) return result(0)
      return result(0)
    }
    const record = await runSandboxDelivery({ exec, target, outDir, sessionId: "sess_box1" })
    expect(record.provenanceStamp?.status).toBe("stamped")
    expect(record.checkpoint?.status).toBe("failed")
    expect(record.push.status).toBe("pushed")
    const stamps = commands.map(c => c.includes(PROVENANCE_COMMIT_SUBJECT))
    const checkpointPushes = commands.map(c => c.includes(" push ") && c.includes("agentproto-checkpoint/"))
    expect(stamps.lastIndexOf(true)).toBeGreaterThan(checkpointPushes.indexOf(true))
  })

  it("producer/consumer: the stamp command's commit is read back by the PR trailer reader, idempotently", () => {
    const git = (cwd: string, ...args: string[]) => {
      const r = spawnSync("git", args, { cwd, encoding: "utf8" })
      if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`)
      return r.stdout
    }
    const repo = join(outDir, "repo")
    spawnSync("mkdir", ["-p", repo])
    git(repo, "init", "-q", "-b", "main")
    git(repo, "config", "user.email", "t@example.com")
    git(repo, "config", "user.name", "t")
    git(repo, "config", "commit.gpgsign", "false")
    git(repo, "commit", "-q", "--allow-empty", "-m", "base")
    const baseSha = git(repo, "rev-parse", "HEAD").trim()
    git(repo, "checkout", "-q", "-b", "wt/x")
    git(repo, "commit", "-q", "--allow-empty", "-m", "real work commit")
    const tgt: SandboxDeliveryTarget = { checkoutDir: repo, branch: "wt/x", baseSha }

    const before = git(repo, "log", "--format=%B", "wt/x")
    expect(sessionIdsFromTrailers(before)).toEqual([])

    const sh = (command: string) => spawnSync("sh", ["-c", command], { encoding: "utf8" })
    const first = sh(buildProvenanceStampCommand(tgt, "sess_box1"))
    expect(first.status).toBe(0)
    expect(git(repo, "rev-list", "--count", `${baseSha}..wt/x`).trim()).toBe("2")
    expect(sessionIdsFromTrailers(git(repo, "log", "--format=%B", "wt/x"))).toEqual(["sess_box1"])

    // Re-running adds nothing (the tip already carries this session's trailer).
    expect(sh(buildProvenanceStampCommand(tgt, "sess_box1")).status).toBe(0)
    expect(git(repo, "rev-list", "--count", `${baseSha}..wt/x`).trim()).toBe("2")
  })
})

describe("checkpoint cleanup", () => {
  let outDir: string
  beforeEach(async () => {
    outDir = await mkdtemp(join(tmpdir(), "agentproto-checkpoint-cleanup-"))
  })
  afterEach(async () => {
    await rm(outDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })

  /** Clean checkout (no snapshot), optional push outcome and delete outcome. */
  function cleanBox(opts: { ahead: number; pushExit?: number; deleteExit?: number; deleteStdout?: string }) {
    const commands: SandboxExecOpts[] = []
    const exec = async (o: SandboxExecOpts): Promise<SandboxExecResult> => {
      commands.push(o)
      if (o.command.includes("rev-list")) return result(0, `ahead=${opts.ahead}\nuncommitted=0\nhead=${HEAD}\n`)
      if (o.command.includes("--delete")) {
        return result(opts.deleteExit ?? 0, opts.deleteStdout ?? "", opts.deleteExit ? "rejected" : "")
      }
      if (o.command.includes(" push ")) return opts.pushExit ? result(opts.pushExit, "", "denied") : result(0)
      return result(1, "", "unexpected command")
    }
    return { exec, commands }
  }

  it("teardown, clean tree, branch pushed: deletes the checkpoint branch", async () => {
    const box = cleanBox({ ahead: 2 })
    const record = await runSandboxDelivery({ exec: box.exec, target, outDir })
    expect(record.push.status).toBe("pushed")
    expect(record.checkpointCleanup).toEqual({ status: "deleted", ref: "agentproto-checkpoint/wt/x" })
    const deleteCmd = box.commands.find(c => c.command.includes("--delete"))?.command ?? ""
    expect(deleteCmd).toContain("push --no-verify origin --delete 'agentproto-checkpoint/wt/x'")
    expect(formatDeliveryNotice(record)).toContain("checkpoint cleanup: deleted")
  })

  it("teardown, the ref is already gone: absent, not a failure", async () => {
    const box = cleanBox({ ahead: 2, deleteStdout: `${CHECKPOINT_REF_ABSENT_MARKER}\n` })
    const record = await runSandboxDelivery({ exec: box.exec, target, outDir })
    expect(record.checkpointCleanup).toEqual({ status: "absent", ref: "agentproto-checkpoint/wt/x" })
  })

  it("a failing delete is recorded, never thrown", async () => {
    const box = cleanBox({ ahead: 2, deleteExit: 128 })
    const record = await runSandboxDelivery({ exec: box.exec, target, outDir })
    expect(record.checkpointCleanup).toMatchObject({ status: "failed", ref: "agentproto-checkpoint/wt/x" })
    expect(record.checkpointCleanup?.detail).toContain("exit 128")
    expect(record.push.status).toBe("pushed")
  })

  it("a snapshot this run means the checkpoint is still needed: no delete", async () => {
    const commands: SandboxExecOpts[] = []
    const exec = async (o: SandboxExecOpts): Promise<SandboxExecResult> => {
      commands.push(o)
      if (o.command.includes("rev-list")) {
        return result(0, `ahead=2\nuncommitted=1\nhead=${HEAD}\nsnapshot=${SNAP}\ntree=${TREE}\n`)
      }
      if (o.command.includes(" push ")) return result(0)
      return result(1, "", "unexpected command")
    }
    const record = await runSandboxDelivery({ exec, target, outDir })
    expect(record.checkpoint?.status).toBe("pushed")
    expect(record.checkpointCleanup).toBeUndefined()
    expect(commands.some(c => c.command.includes("--delete"))).toBe(false)
  })

  it("a failed branch push means the checkpoint may be the only copy: no delete", async () => {
    const box = cleanBox({ ahead: 2, pushExit: 128 })
    const record = await runSandboxDelivery({ exec: box.exec, readFile: async () => new Uint8Array(4), target, outDir })
    expect(record.push.status).toBe("failed")
    expect(record.checkpointCleanup).toBeUndefined()
    expect(box.commands.some(c => c.command.includes("--delete"))).toBe(false)
  })

  it("checkpoint mode only deletes when a checkpoint was pushed earlier in the session", async () => {
    const idle = cleanBox({ ahead: 1 })
    const without = await runSandboxDelivery({ exec: idle.exec, target, outDir, mode: "checkpoint", checkpointPushed: false })
    expect(without.checkpointCleanup).toBeUndefined()
    expect(idle.commands.some(c => c.command.includes("--delete"))).toBe(false)

    const active = cleanBox({ ahead: 1 })
    const withPrior = await runSandboxDelivery({ exec: active.exec, target, outDir, mode: "checkpoint", checkpointPushed: true })
    expect(withPrior.checkpointCleanup).toEqual({ status: "deleted", ref: "agentproto-checkpoint/wt/x" })
  })

  it("clean tree, nothing ahead, a prior checkpoint push: the delete still happens on the early-return path", async () => {
    const box = cleanBox({ ahead: 0 })
    const record = await runSandboxDelivery({ exec: box.exec, target, outDir, mode: "checkpoint", checkpointPushed: true })
    expect(record.push.status).toBe("skipped")
    expect(record.bundle.status).toBe("skipped")
    expect(record.checkpointCleanup).toEqual({ status: "deleted", ref: "agentproto-checkpoint/wt/x" })
  })

  it("a checkpointer tracks checkpointPushed across records and passes it to later runs", async () => {
    let dirty = true
    const commands: string[] = []
    const exec = async (o: SandboxExecOpts): Promise<SandboxExecResult> => {
      commands.push(o.command)
      if (o.command.includes("rev-list")) {
        return dirty
          ? result(0, `ahead=0\nuncommitted=1\nhead=${HEAD}\nsnapshot=${SNAP}\ntree=${TREE}\n`)
          : result(0, "ahead=0\nuncommitted=0\n")
      }
      return result(0)
    }
    const checkpointer = createSandboxCheckpointer({ exec, target, outDir })
    await checkpointer.run() // pushes a checkpoint
    dirty = false
    const record = await checkpointer.run() // clean now: the prior checkpoint is stale
    expect(record.checkpointCleanup).toEqual({ status: "deleted", ref: "agentproto-checkpoint/wt/x" })
    expect(commands.some(c => c.includes("--delete"))).toBe(true)
  })
})

describe("resolveSandboxCheckpointConfig", () => {
  it("defaults to enabled, all three triggers, the legacy ref prefix, and the env-derived interval", () => {
    const resolved = resolveSandboxCheckpointConfig(undefined, undefined, {})
    expect(resolved).toEqual({
      enabled: true,
      onTurnEnd: true,
      onTeardown: true,
      onInterval: true,
      refPrefix: CHECKPOINT_BRANCH_PREFIX,
      push: "private-only",
      minIntervalMs: DEFAULT_CHECKPOINT_INTERVAL_MS,
      intervalMs: DEFAULT_CHECKPOINT_INTERVAL_MS,
      timeoutMs: DEFAULT_CHECKPOINT_DEADLINE_MS,
    })
  })

  it("the periodic timer rides on both \"interval\" and legacy \"turn-end\" configs", () => {
    // Back-compat: before the "interval" trigger existed, an explicit
    // ["turn-end", "teardown"] wired the timer — it must keep doing so.
    expect(resolveSandboxCheckpointConfig({ on: ["turn-end", "teardown"] }, undefined, {}).onInterval).toBe(true)
    expect(resolveSandboxCheckpointConfig({ on: ["interval"] }, undefined, {}).onInterval).toBe(true)
    expect(resolveSandboxCheckpointConfig({ on: ["interval"] }, undefined, {}).onTurnEnd).toBe(false)
  })

  it("intervalMs wins over minIntervalMs, per-spawn over global", () => {
    const resolved = resolveSandboxCheckpointConfig(
      { intervalMs: 30_000, minIntervalMs: 40_000 },
      { intervalMs: 50_000 },
      {},
    )
    expect(resolved.intervalMs).toBe(50_000)
    expect(
      resolveSandboxCheckpointConfig({ intervalMs: 30_000, minIntervalMs: 40_000 }, undefined, {}).intervalMs,
    ).toBe(30_000)
    expect(
      resolveSandboxCheckpointConfig({ minIntervalMs: 40_000 }, undefined, {}).intervalMs,
    ).toBe(40_000)
  })

  it("intervalMs <= 0 disables the periodic timer and turn-end hook", () => {
    const resolved = resolveSandboxCheckpointConfig({ intervalMs: 0 }, undefined, {})
    expect(resolved.onInterval).toBe(false)
    expect(resolved.onTurnEnd).toBe(false)
  })

  it("falls back to the legacy env var only when neither config layer sets minIntervalMs", () => {
    const env = { AGENTPROTO_SANDBOX_CHECKPOINT_INTERVAL_MS: "90000" }
    expect(resolveSandboxCheckpointConfig(undefined, undefined, env).minIntervalMs).toBe(90_000)
    expect(resolveSandboxCheckpointConfig({ minIntervalMs: 1_000 }, undefined, env).minIntervalMs).toBe(1_000)
    expect(resolveSandboxCheckpointConfig(undefined, { minIntervalMs: 2_000 }, env).minIntervalMs).toBe(2_000)
  })

  it("minIntervalMs <= 0 disables turn-end checkpoints, same as the legacy env off-switch", () => {
    expect(resolveSandboxCheckpointConfig({ minIntervalMs: 0 }, undefined, {}).onTurnEnd).toBe(false)
    expect(resolveSandboxCheckpointConfig(undefined, undefined, { AGENTPROTO_SANDBOX_CHECKPOINT_INTERVAL_MS: "0" }).onTurnEnd).toBe(
      false,
    )
  })

  it("per-spawn wins key-by-key over the global default", () => {
    const resolved = resolveSandboxCheckpointConfig(
      { on: ["turn-end", "teardown"], refPrefix: "global/", minIntervalMs: 10_000 },
      { on: ["turn-end"], timeoutMs: 5_000 },
      {},
    )
    expect(resolved.onTurnEnd).toBe(true)
    expect(resolved.onTeardown).toBe(false)
    expect(resolved.refPrefix).toBe("global/")
    expect(resolved.minIntervalMs).toBe(10_000)
    expect(resolved.timeoutMs).toBe(5_000)
  })

  it("per-spawn false disables both triggers for this spawn regardless of the global config", () => {
    const resolved = resolveSandboxCheckpointConfig({ enabled: true, on: ["turn-end", "teardown"] }, false, {})
    expect(resolved.enabled).toBe(false)
    expect(resolved.onTurnEnd).toBe(false)
    expect(resolved.onTeardown).toBe(false)
  })

  it("global enabled:false disables both triggers absent a per-spawn override", () => {
    const resolved = resolveSandboxCheckpointConfig({ enabled: false }, undefined, {})
    expect(resolved.onTurnEnd).toBe(false)
    expect(resolved.onTeardown).toBe(false)
  })

  it("on omitting a trigger turns off only that one", () => {
    expect(resolveSandboxCheckpointConfig({ on: ["teardown"] }, undefined, {})).toMatchObject({
      onTurnEnd: false,
      onTeardown: true,
    })
    expect(resolveSandboxCheckpointConfig({ on: ["turn-end"] }, undefined, {})).toMatchObject({
      onTurnEnd: true,
      onTeardown: false,
    })
  })
})

describe("sandboxCheckpointOpts", () => {
  it("wires the checkpoint object only when onTurnEnd is true, carrying minIntervalMs/timeoutMs/refPrefix through", () => {
    const config = resolveSandboxCheckpointConfig(
      { on: ["turn-end"], minIntervalMs: 42, timeoutMs: 999, refPrefix: "custom/" },
      undefined,
      {},
    )
    const opts = sandboxCheckpointOpts({ exec: async () => result(1), target, outDir: "/tmp" }, config)
    expect(opts.checkpoint?.intervalMs).toBe(42)
  })

  it("returns no checkpoint object when onTurnEnd is false", () => {
    const config = resolveSandboxCheckpointConfig({ on: ["teardown"] }, undefined, {})
    const opts = sandboxCheckpointOpts({ exec: async () => result(1), target, outDir: "/tmp" }, config)
    expect(opts.checkpoint).toBeUndefined()
  })

  it("on: [\"interval\"] alone wires the checkpoint object with periodic on and the turn-end hook off", () => {
    const config = resolveSandboxCheckpointConfig({ on: ["interval"], intervalMs: 60_000 }, undefined, {})
    const opts = sandboxCheckpointOpts({ exec: async () => result(1), target, outDir: "/tmp" }, config)
    expect(opts.checkpoint).toMatchObject({ intervalMs: 60_000, periodic: true, onTurnEnd: false })
  })

  it("on: [\"turn-end\"] wires the checkpoint object with the periodic timer ON (legacy compat)", () => {
    const config = resolveSandboxCheckpointConfig({ on: ["turn-end"] }, undefined, {})
    const opts = sandboxCheckpointOpts({ exec: async () => result(1), target, outDir: "/tmp" }, config)
    expect(opts.checkpoint).toMatchObject({ periodic: true, onTurnEnd: true })
  })
})

describe("createSandboxCheckpointer force", () => {
  it("opts.force bypasses the unchanged-since-last-checkpoint skip", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "agentproto-checkpoint-force-"))
    const probe = `ahead=0\nuncommitted=1\nhead=${HEAD}\nsnapshot=${SNAP}\ntree=${TREE}\n`
    const exec = vi.fn(async (): Promise<SandboxExecResult> => result(0, probe))
    const checkpointer = createSandboxCheckpointer({ exec, target, outDir })
    await checkpointer.run()
    expect(exec.mock.calls.length).toBeGreaterThan(1)
    // Same tree again: a normal run skips the pushes…
    const probeCalls = exec.mock.calls.length
    const unchanged = await checkpointer.run()
    expect(unchanged.unchanged).toBe(true)
    const afterUnchanged = exec.mock.calls.length
    // …a forced one runs the probe + pushes anyway.
    const forced = await checkpointer.run(undefined, { force: true })
    expect(forced.unchanged).toBeUndefined()
    expect(exec.mock.calls.length).toBeGreaterThan(afterUnchanged)
    expect(probeCalls).toBeGreaterThan(0)
    await rm(outDir, { recursive: true, force: true })
  })

  it("a forced run SERIALIZES behind the in-flight one instead of overlapping it", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "agentproto-checkpoint-force-"))
    const probe = `ahead=0\nuncommitted=1\nhead=${HEAD}\nsnapshot=${SNAP}\ntree=${TREE}\n`
    let concurrent = 0
    let maxConcurrent = 0
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const exec = vi.fn(async (o: SandboxExecOpts): Promise<SandboxExecResult> => {
      concurrent++
      maxConcurrent = Math.max(maxConcurrent, concurrent)
      try {
        // The PROBE (rev-list) of run 1 hangs on the gate: run 2 (forced)
        // must wait for it, never start on top of it.
        if (o.command.includes("rev-list") && concurrent === 1) await gate
        return result(0, probe)
      } finally {
        concurrent--
      }
    })
    const checkpointer = createSandboxCheckpointer({ exec, target, outDir })
    const first = checkpointer.run()
    const forced = checkpointer.run(undefined, { force: true })
    let settled = false
    void forced.then(() => {
      settled = true
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(settled).toBe(false) // the forced run is chained behind the hung first one
    release()
    await Promise.all([first, forced])
    expect(maxConcurrent).toBe(1) // never overlapped
    await rm(outDir, { recursive: true, force: true })
  })
})

describe("disk guard", () => {
  it("builds a POSIX df probe of the box root", () => {
    expect(buildDiskFreeCommand()).toBe("df -Pk '/'")
  })

  it("parses the / row of df -Pk output into total and free bytes", () => {
    const out =
      "Filesystem 1024-blocks Used Available Capacity Mounted on\n" +
      "/dev/sda1 8412340 1412340 7000000 17% /\n" +
      "tmpfs 64000 0 64000 0% /run\n"
    expect(parseDiskFree(out)).toEqual({ totalBytes: 8_412_340 * 1024, freeBytes: 7_000_000 * 1024 })
    expect(parseDiskFree("Filesystem 1024-blocks Used Available Capacity Mounted on\n")).toBeUndefined()
  })

  it("diskFreeFraction reads an unknown total as never-low", () => {
    expect(diskFreeFraction({ totalBytes: 1000, freeBytes: 100 })).toBe(0.1)
    expect(diskFreeFraction({ totalBytes: 0, freeBytes: 0 })).toBe(1)
  })
})

describe("formatUncommittedRescueNotice", () => {
  const base: SandboxDeliveryRecord = {
    at: "t",
    branch: "wt/x",
    baseSha: target.baseSha,
    push: { status: "pushed" },
    bundle: { status: "skipped" },
  }

  it("names the ref and gives a fetch command when uncommitted work was rescued", () => {
    const notice = formatUncommittedRescueNotice({
      ...base,
      uncommittedFiles: 2,
      checkpoint: { status: "pushed", ref: "agentproto-checkpoint/wt/x", sha: SNAP },
    })
    expect(notice).toContain("2 uncommitted file(s)")
    expect(notice).toContain("agentproto-checkpoint/wt/x")
    expect(notice).toContain("git fetch origin agentproto-checkpoint/wt/x && git checkout FETCH_HEAD -- .")
  })

  it("is undefined when there is nothing uncommitted", () => {
    expect(formatUncommittedRescueNotice({ ...base, uncommittedFiles: 0 })).toBeUndefined()
    expect(formatUncommittedRescueNotice(base)).toBeUndefined()
  })

  it("is undefined when the rescue snapshot never reached the remote — nothing to fetch", () => {
    expect(
      formatUncommittedRescueNotice({
        ...base,
        uncommittedFiles: 2,
        checkpoint: { status: "failed", ref: "agentproto-checkpoint/wt/x", detail: "denied" },
      }),
    ).toBeUndefined()
  })
})

describe("buildRescuePushCommand — the host-side rescue push command", () => {
  it("stages everything, commits (hooks off, empty allowed) and force-pushes HEAD to the rescue branch", () => {
    const cmd = buildRescuePushCommand({ checkoutDir: "/home/user/agentproto", branch: "wt/x", baseSha: "a".repeat(40) }, "rescue/sess-1")
    expect(cmd).toContain("cd '/home/user/agentproto' && git add -A")
    expect(cmd).toContain("git commit --no-verify -m ")
    // empty commit is NOT a failure: the marker swallows its exit code
    expect(cmd).toContain(`|| echo ${RESCUE_NOTHING_TO_COMMIT_MARKER}: $?; }`)
    expect(cmd).toContain("git push --no-verify origin 'HEAD:refs/heads/rescue/sess-1'")
  })

  it("shell-quotes a path with spaces and a branch refspec verbatim", () => {
    const cmd = buildRescuePushCommand({ checkoutDir: "/home/odd dir co", branch: "wt/odd branch", baseSha: "a".repeat(40) }, "rescue/sess 2")
    expect(cmd).toContain("cd '/home/odd dir co'")
    expect(cmd).toContain("'HEAD:refs/heads/rescue/sess 2'")
  })

  it("never leaks token-like content — everything is a static string", () => {
    const cmd = buildRescuePushCommand({ checkoutDir: "/home/u", branch: "wt/x", baseSha: "a".repeat(40) }, "rescue/s")
    expect(cmd).not.toContain(FAKE_TOKEN)
  })
})

describe("runRescuePush — outcome recording, never throwing", () => {
  const rescueTarget = { checkoutDir: "/home/user/agentproto", branch: "wt/x", baseSha: "a".repeat(40) }
  it("exit 0 is a `pushed` record with the default `rescue/<branch>` naming", async () => {
    const calls: SandboxExecOpts[] = []
    const record = await runRescuePush({
      exec: async (opts) => {
        calls.push(opts)
        return { exitCode: 0, stdout: "", stderr: "", durationMs: 5 }
      },
      target: rescueTarget,
      now: () => new Date("2026-10-20T00:00:00Z"),
    })
    expect(record).toEqual({
      at: "2026-10-20T00:00:00.000Z",
      branch: "wt/x",
      rescueBranch: "rescue/wt/x",
      status: "pushed",
    })
    // one exec, with the pushed-command string and non-interactive git env
    expect(calls).toHaveLength(1)
    expect(calls[0]!.command).toContain("git push --no-verify origin 'HEAD:refs/heads/rescue/wt/x'")
    expect(calls[0]!.env).toEqual({ GIT_TERMINAL_PROMPT: "0" })
  })

  it("an explicit rescueBranch overrides the default (`rescue/<session>` from the proxy)", async () => {
    const record = await runRescuePush({
      exec: async () => ({ exitCode: 0, stdout: "", stderr: "", durationMs: 5 }),
      target: rescueTarget,
      rescueBranch: `${RESCUE_BRANCH_PREFIX}sess-9`,
    })
    expect(record.rescueBranch).toBe("rescue/sess-9")
  })

  it("a non-zero push exit is a `failed` record carrying the exit code", async () => {
    const record = await runRescuePush({
      exec: async () => ({ exitCode: 128, stdout: "", stderr: "fatal: could not read from remote", durationMs: 5 }),
      target: rescueTarget,
    })
    expect(record.status).toBe("failed")
    expect(record.detail).toContain("exit 128")
    expect(record.detail).toContain("could not read from remote")
  })

  it("an exec THROW (wedged box) is still a non-throwing `failed` record", async () => {
    const record = await runRescuePush({
      exec: async () => {
        throw new Error("box unreachable")
      },
      target: rescueTarget,
    })
    expect(record.status).toBe("failed")
    expect(record.detail).toContain("box unreachable")
  })
})

describe("checkpointRefPrefixForSession", () => {
  it("prefers the session's own per-spawn override over the global default", () => {
    expect(checkpointRefPrefixForSession({ sandboxCheckpointOverride: { refPrefix: "custom/" } }, "global/")).toBe("custom/")
    expect(checkpointRefPrefixForSession({ sandboxCheckpointOverride: { refPrefix: "custom/" } })).toBe("custom/")
  })

  it("falls back to the global default, then to the legacy prefix", () => {
    expect(checkpointRefPrefixForSession({}, "global/")).toBe("global/")
    expect(checkpointRefPrefixForSession({ sandboxCheckpointOverride: false }, "global/")).toBe("global/")
    expect(checkpointRefPrefixForSession({})).toBe(CHECKPOINT_BRANCH_PREFIX)
    expect(checkpointRefPrefixForSession(undefined)).toBe(CHECKPOINT_BRANCH_PREFIX)
  })
})

describe("checkpoint push visibility gate", () => {
  let outDir: string
  beforeEach(async () => {
    outDir = await mkdtemp(join(tmpdir(), "agentproto-checkpoint-gate-"))
  })
  afterEach(async () => {
    await rm(outDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })

  const HEAD = "a".repeat(40)
  const SNAP = "c".repeat(40)
  const TREE = "d".repeat(40)

  function dirtyBox(checkpointStdout: string) {
    const commands: SandboxExecOpts[] = []
    const exec = async (o: SandboxExecOpts): Promise<SandboxExecResult> => {
      commands.push(o)
      if (o.command.includes("rev-list")) {
        return result(0, `ahead=0\nuncommitted=2\nhead=${HEAD}\nsnapshot=${SNAP}\ntree=${TREE}\n`)
      }
      if (o.command.includes("refs/agentproto/checkpoint:")) return result(0, checkpointStdout)
      if (o.command.includes("diff --binary")) return result(0, "4\n")
      if (o.command.includes("bundle create")) return result(0, "4\n")
      return result(1, "", "unexpected command")
    }
    return { exec, commands }
  }

  it("defaults to private-only: the generated push asks the host API and withholds on anything but a 404", () => {
    const gated = buildCheckpointPushCommand(target, undefined, "private-only")
    expect(gated).toContain("api.github.com/repos/")
    expect(gated).toContain(CHECKPOINT_PUSH_WITHHELD_MARKER)
    expect(resolveSandboxCheckpointConfig(undefined, undefined).push).toBe("private-only")
    expect(buildCheckpointPushCommand(target)).toContain("api.github.com")
    expect(buildCheckpointPushCommand(target, undefined, "always")).not.toContain("api.github.com")
  })

  it("saves the snapshot as a private host patch and bundle, and records it skipped, when the push is withheld", async () => {
    const box = dirtyBox(`${CHECKPOINT_PUSH_WITHHELD_MARKER}: repository visibility is public\n`)
    const patchBytes = new TextEncoder().encode("PRIVATE PATCH CONTENT")
    const record = await runSandboxDelivery({
      exec: box.exec,
      readFile: async () => patchBytes,
      target,
      outDir,
      mode: "checkpoint",
    })
    expect(record.checkpoint).toMatchObject({ status: "skipped" })
    expect(record.checkpoint?.detail).toContain("visibility is public")
    expect(record.checkpoint?.detail).toContain("not pushed to the remote")
    expect(record.checkpoint?.detail).not.toContain("kept on the host")
    expect(record.bundle.status).toBe("saved")
    const patchPath = join(outDir, CHECKPOINT_PATCH_FILE)
    expect(record.patch).toMatchObject({ status: "saved", path: patchPath, bytes: patchBytes.byteLength })
    expect((await stat(patchPath)).mode & 0o777).toBe(0o600)
    expect(await readFile(patchPath)).toEqual(Buffer.from(patchBytes))
    const notice = formatDeliveryNotice(record)
    expect(notice).toContain(patchPath)
    expect(notice).not.toContain("PRIVATE PATCH CONTENT")
    expect(notice).not.toContain("kept on the host")
    expect(isFullyDelivered(record)).toBe(true)
  })

  it("says no private patch was saved when the provider cannot download the snapshot", async () => {
    const box = dirtyBox(`${CHECKPOINT_PUSH_WITHHELD_MARKER}: repository visibility is public\n`)
    const record = await runSandboxDelivery({ exec: box.exec, target, outDir, mode: "checkpoint" })
    expect(record.checkpoint?.status).toBe("skipped")
    expect(record.patch).toMatchObject({ status: "skipped" })
    expect(record.patch?.detail).toContain("no private patch was saved on the host")
    expect(record.bundle.status).toBe("skipped")
    const notice = formatDeliveryNotice(record)
    expect(notice).toContain("2 uncommitted file(s) NOT delivered")
    expect(notice).toContain("no private copy of the uncommitted work was saved on the host")
    expect(notice).not.toContain("kept on the host")
    expect(isFullyDelivered(record)).toBe(false)
  })

  it("records a failed private patch when the box-side diff fails, without throwing", async () => {
    const box = dirtyBox(`${CHECKPOINT_PUSH_WITHHELD_MARKER}: repository visibility is public\n`)
    const failingExec: typeof box.exec = async opts =>
      opts.command.includes("diff --binary") ? result(1, "", "fatal: bad revision") : box.exec(opts)
    const record = await runSandboxDelivery({
      exec: failingExec,
      readFile: async () => new Uint8Array([1]),
      target,
      outDir,
      mode: "checkpoint",
    })
    expect(record.patch?.status).toBe("failed")
    expect(record.patch?.detail).toContain("no private patch was saved on the host")
  })

  it("never pushes the snapshot when the policy is \"never\"", async () => {
    const box = dirtyBox("")
    const record = await runSandboxDelivery({
      exec: box.exec,
      readFile: async () => new Uint8Array([1, 2, 3, 4]),
      target,
      outDir,
      mode: "checkpoint",
      checkpointPush: "never",
    })
    expect(record.checkpoint?.status).toBe("skipped")
    expect(box.commands.some(c => c.command.includes("refs/agentproto/checkpoint:"))).toBe(false)
    expect(record.bundle.status).toBe("saved")
  })

  it("withholds when the origin is not a recognised host (real shell: unknown visibility)", () => {
    const repo = join(outDir, "repo")
    const git = (...args: string[]) => spawnSync("git", args, { cwd: repo, encoding: "utf8" })
    spawnSync("mkdir", ["-p", repo])
    git("init", "-q", "-b", "main")
    git("remote", "add", "origin", join(outDir, "elsewhere.git"))
    const tgt = { checkoutDir: repo, branch: "wt/x", baseSha: HEAD }
    const run = spawnSync("sh", ["-c", buildCheckpointPushCommand(tgt, undefined, "private-only")], { encoding: "utf8" })
    expect(run.status).toBe(0)
    expect(run.stdout).toContain(CHECKPOINT_PUSH_WITHHELD_MARKER)
    expect(run.stdout).toContain("visibility is unknown")
  })
})

describe("provenance stamp adds no commit to a published branch", () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "agentproto-stamp-published-"))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })

  function git(cwd: string, ...args: string[]): string {
    const r = spawnSync("git", args, { cwd, encoding: "utf8" })
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`)
    return r.stdout.trim()
  }

  it("leaves a branch the remote already has untouched, and stamps one it does not have", () => {
    const origin = join(dir, "origin.git")
    spawnSync("git", ["init", "-q", "--bare", "-b", "main", origin])
    const repo = join(dir, "repo")
    spawnSync("git", ["init", "-q", "-b", "main", repo])
    git(repo, "config", "user.email", "t@example.com")
    git(repo, "config", "user.name", "t")
    git(repo, "config", "commit.gpgsign", "false")
    git(repo, "remote", "add", "origin", origin)
    git(repo, "commit", "-q", "--allow-empty", "-m", "base")
    const baseSha = git(repo, "rev-parse", "HEAD")
    git(repo, "checkout", "-q", "-b", "wt/pr")
    git(repo, "commit", "-q", "--allow-empty", "-m", "work")
    const tgt: SandboxDeliveryTarget = { checkoutDir: repo, branch: "wt/pr", baseSha }
    const sh = (command: string) => spawnSync("sh", ["-c", command], { encoding: "utf8" })

    // Not yet on the remote: stamped.
    const first = sh(buildProvenanceStampCommand(tgt, "sess_a"))
    expect(first.stdout).not.toContain(PROVENANCE_STAMP_SKIPPED_MARKER)
    expect(git(repo, "rev-list", "--count", `${baseSha}..wt/pr`)).toBe("2")

    // Published (a PR branch): nothing is added, whatever the session.
    git(repo, "push", "-q", "origin", "wt/pr")
    const second = sh(buildProvenanceStampCommand(tgt, "sess_b"))
    expect(second.status).toBe(0)
    expect(second.stdout).toContain(PROVENANCE_STAMP_SKIPPED_MARKER)
    expect(git(repo, "rev-list", "--count", `${baseSha}..wt/pr`)).toBe("2")
  })

  it("fails, adds nothing, and does not claim \"published\" when the remote cannot be asked", () => {
    const repo = join(dir, "repo2")
    spawnSync("git", ["init", "-q", "-b", "main", repo])
    git(repo, "config", "user.email", "t@example.com")
    git(repo, "config", "user.name", "t")
    git(repo, "config", "commit.gpgsign", "false")
    git(repo, "remote", "add", "origin", join(dir, "missing.git"))
    git(repo, "commit", "-q", "--allow-empty", "-m", "base")
    const baseSha = git(repo, "rev-parse", "HEAD")
    git(repo, "checkout", "-q", "-b", "wt/x")
    const tgt: SandboxDeliveryTarget = { checkoutDir: repo, branch: "wt/x", baseSha }
    const run = spawnSync("sh", ["-c", buildProvenanceStampCommand(tgt, "sess_a")], { encoding: "utf8" })
    expect(run.status).not.toBe(0)
    expect(run.stdout).not.toContain(PROVENANCE_STAMP_SKIPPED_MARKER)
    expect(run.stderr).toContain("could not ask the remote")
    expect(git(repo, "rev-list", "--count", `${baseSha}..wt/x`)).toBe("0")
  })

  it("records the stamp as skipped when the command reports it added nothing", async () => {
    const exec = async (o: SandboxExecOpts): Promise<SandboxExecResult> => {
      if (o.command.includes("rev-list")) return result(0, `ahead=1\nuncommitted=0\nhead=${"a".repeat(40)}\n`)
      if (o.command.includes(PROVENANCE_COMMIT_SUBJECT)) return result(0, `${PROVENANCE_STAMP_SKIPPED_MARKER}\n`)
      if (o.command.includes(" push ")) return result(0)
      return result(1, "", "unexpected command")
    }
    const record = await runSandboxDelivery({ exec, target, outDir: dir, sessionId: "sess_a" })
    expect(record.provenanceStamp?.status).toBe("skipped")
    expect(record.push.status).toBe("pushed")
  })
})

describe("teardown delivery honours the configured push policy", () => {
  const HEAD = "a".repeat(40)
  const SNAP = "c".repeat(40)
  const TREE = "d".repeat(40)

  async function teardownWith(push: "never" | "always") {
    const outDir = await mkdtemp(join(tmpdir(), "agentproto-teardown-policy-"))
    const commands: string[] = []
    const exec = async (o: SandboxExecOpts): Promise<SandboxExecResult> => {
      commands.push(o.command)
      if (o.command.includes("rev-list")) {
        return result(0, `ahead=0\nuncommitted=1\nhead=${HEAD}\nsnapshot=${SNAP}\ntree=${TREE}\n`)
      }
      if (o.command.includes("bundle create")) return result(0, "4\n")
      return result(0)
    }
    const opts = trackedSandboxDeliveryOpts({
      exec,
      readFile: async () => new Uint8Array([1, 2, 3, 4]),
      target,
      outDir,
      config: resolveSandboxCheckpointConfig({ push, on: ["teardown"] }, undefined),
      baseRef: "origin/main",
      // The hook only runs the delivery when a recorder is attached.
      onDelivery: () => undefined,
    })
    await opts.onBeforeTeardown()
    await rm(outDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    return commands.filter(c => c.includes("refs/agentproto/checkpoint:"))
  }

  it("never: the teardown snapshot is not pushed", async () => {
    expect(await teardownWith("never")).toHaveLength(0)
  })

  it("always: the teardown push is not visibility-gated", async () => {
    const pushes = await teardownWith("always")
    expect(pushes).toHaveLength(1)
    expect(pushes[0]).not.toContain("api.github.com")
  })
})
