/**
 * `agentproto daemon restart` from inside a daemon session must not die with
 * the daemon after `launchctl bootout`: the critical launchd sequence runs in
 * a detached, reparented worker whose stdio is ignored and whose environment
 * carries no session marker. From a regular terminal the foreground CLI waits
 * for that worker's result (bootstrap + fresh pid included) before returning.
 */

import { describe, it, expect, vi, afterEach } from "vitest"
import { EventEmitter } from "node:events"
import { promises as fs } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  buildRestartHelperSpawnOptions,
  detachedRestartEnv,
  restartHandoffMode,
  runRestartDetached,
  runRestartLauncher,
  runRestartWorker,
  type RestartHandoffResult,
  type RestartHandoffTask,
} from "../commands/daemon.js"

afterEach(() => {
  vi.restoreAllMocks()
})

async function makeTaskDir(): Promise<string> {
  return await fs.mkdtemp(join(tmpdir(), "agentproto-restart-test-"))
}

async function writeTask(dir: string, task: RestartHandoffTask): Promise<string> {
  const taskPath = join(dir, "task.json")
  await fs.writeFile(taskPath, JSON.stringify(task), "utf8")
  return taskPath
}

describe("detached restart environment and spawn options", () => {
  it("strips session identity but preserves HOME/PATH and config env", () => {
    const env: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      HOME: "/Users/me",
      AGENTPROTO_HOME: "/Users/me/.agentproto",
      AGENTPROTO_SESSION_ID: "sess_abc",
      AGENTPROTO_PARENT_SESSION_ID: "sess_parent",
    }
    const out = detachedRestartEnv(env)
    expect(out).toEqual({
      PATH: "/usr/bin",
      HOME: "/Users/me",
      AGENTPROTO_HOME: "/Users/me/.agentproto",
    })
    // The caller's env is untouched.
    expect(env.AGENTPROTO_SESSION_ID).toBe("sess_abc")
  })

  it("classifies a session-marked CLI as in-daemon (detached) and others as waiters", () => {
    expect(restartHandoffMode({ AGENTPROTO_SESSION_ID: "sess_abc" })).toBe("detached")
    expect(restartHandoffMode({ AGENTPROTO_PARENT_SESSION_ID: "sess_parent" })).toBe("detached")
    expect(restartHandoffMode({ HOME: "/Users/me" })).toBe("wait")
  })

  it("spawns the helper detached with ignored stdio and a cleaned env", () => {
    const opts = buildRestartHelperSpawnOptions(
      {
        HOME: "/Users/me",
        AGENTPROTO_SESSION_ID: "sess_abc",
        AGENTPROTO_PARENT_SESSION_ID: "sess_parent",
      },
      "/work/space",
    )
    expect(opts.detached).toBe(true)
    expect(opts.stdio).toBe("ignore")
    expect(opts.cwd).toBe("/work/space")
    expect(opts.env).toEqual({ HOME: "/Users/me" })
  })
})

describe("restart launcher hop", () => {
  it("spawns the worker detached, ignores stdio, strips session env, and unrefs", async () => {
    const spawned: unknown[][] = []
    const child = new EventEmitter() as EventEmitter & {
      pid: number
      unref: () => void
    }
    child.pid = 456
    child.unref = vi.fn()
    const fakeSpawn = vi.fn((...args: unknown[]) => {
      spawned.push(args)
      queueMicrotask(() => child.emit("spawn"))
      return child
    })
    const code = await runRestartLauncher("/tmp/restart-task.json", {
      spawn: fakeSpawn as unknown as typeof import("node:child_process").spawn,
      entry: "/opt/agentproto/cli.mjs",
      cwd: "/work/space",
      env: { HOME: "/Users/me", AGENTPROTO_SESSION_ID: "sess_abc" },
    })

    expect(code).toBe(0)
    expect(fakeSpawn).toHaveBeenCalledTimes(1)
    const call = spawned[0] ?? []
    expect(call[0]).toBe(process.execPath)
    expect(call[1]).toEqual([
      "/opt/agentproto/cli.mjs",
      "daemon",
      "__restart-worker",
      "/tmp/restart-task.json",
    ])
    const opts = call[2] as {
      detached: boolean
      stdio: string
      env: NodeJS.ProcessEnv
      cwd: string
    }
    expect(opts.detached).toBe(true)
    expect(opts.stdio).toBe("ignore")
    expect(opts.cwd).toBe("/work/space")
    expect(opts.env).toEqual({ HOME: "/Users/me" })
    expect(child.unref).toHaveBeenCalled()
  })
})

describe("restart worker hop", () => {
  it("waits for reparenting, writes the result after bootstrap output, and captures exit code", async () => {
    const dir = await makeTaskDir()
    const events: string[] = []
    const task: RestartHandoffTask = {
      mode: "wait",
      parentPid: process.pid,
      readyPath: join(dir, "ready"),
      resultPath: join(dir, "result.json"),
      logPath: join(dir, "daemon.log"),
    }
    const taskPath = await writeTask(dir, task)
    try {
      const code = await runRestartWorker(taskPath, {
        waitForReparent: async () => {
          events.push("reparent")
        },
        waitForParentExit: async () => {
          events.push("parent-exit")
        },
        runRestart: async () => {
          events.push("run")
          await fs.access(task.readyPath)
          process.stdout.write("agentproto daemon: reloaded launchd job (service definition updated)\n")
          process.stderr.write("agentproto daemon: warning\n")
          return 7
        },
      })

      expect(code).toBe(0)
      // Wait mode must not wait for the foreground CLI to disappear.
      expect(events).toEqual(["reparent", "run"])
      expect((await fs.readFile(task.readyPath, "utf8")).trim()).toBe(String(process.pid))
      const result = JSON.parse(
        await fs.readFile(task.resultPath, "utf8"),
      ) as RestartHandoffResult
      expect(result).toEqual({
        code: 7,
        stdout: "agentproto daemon: reloaded launchd job (service definition updated)\n",
        stderr: "agentproto daemon: warning\n",
      })
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it("in detached mode waits for the foreground CLI to exit before restarting, logs output, and cleans up", async () => {
    const dir = await makeTaskDir()
    const logDir = await makeTaskDir()
    const logPath = join(logDir, "daemon.log")
    const events: string[] = []
    const task: RestartHandoffTask = {
      mode: "detached",
      parentPid: 424242,
      readyPath: join(dir, "ready"),
      resultPath: join(dir, "result.json"),
      logPath,
    }
    const taskPath = await writeTask(dir, task)
    try {
      const code = await runRestartWorker(taskPath, {
        waitForReparent: async () => {
          events.push("reparent")
        },
        waitForParentExit: async (pid) => {
          events.push(`parent-exit:${pid}`)
        },
        runRestart: async () => {
          events.push("run")
          process.stdout.write("agentproto daemon: reloaded launchd job (service definition updated)\n")
          return 0
        },
      })

      expect(code).toBe(0)
      expect(events).toEqual(["reparent", "parent-exit:424242", "run"])
      expect(await fs.readFile(logPath, "utf8")).toContain("reloaded launchd job")
      await expect(fs.access(task.resultPath)).rejects.toThrow()
      await expect(fs.access(dir)).rejects.toThrow()
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
      await fs.rm(logDir, { recursive: true, force: true })
    }
  })
})

describe("runRestartDetached foreground behavior", () => {
  it("from a regular terminal waits for the detached worker's bootstrap + result before returning", async () => {
    const base = await makeTaskDir()
    const events: string[] = []
    const chunks: string[] = []
    const outSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk))
      return true
    })
    try {
      let resolved = false
      let resultPath = ""
      // The ready file exists as soon as the launcher returns, so the first poll means
      // the command is now waiting for the worker's result.
      let onPoll = () => {}
      const waitingForResult = new Promise<void>((resolve) => {
        onPoll = resolve
      })
      const run = runRestartDetached({
        env: { HOME: "/Users/me" },
        entry: "/opt/agentproto/cli.mjs",
        cwd: "/work/space",
        guardNode: async () => null,
        tmpDirRoot: base,
        // A frozen clock: how fast the machine is cannot trigger a timeout.
        now: () => 0,
        sleep: async () => {
          onPoll()
          await new Promise((resolve) => setTimeout(resolve, 5))
        },
        logPath: join(base, "daemon.log"),
        spawnLauncher: async (taskPath) => {
          const task = JSON.parse(await fs.readFile(taskPath, "utf8")) as RestartHandoffTask
          events.push(`spawn:${task.mode}`)
          await fs.writeFile(task.readyPath, String(process.pid))
          resultPath = task.resultPath
          return 999
        },
      }).then((code) => {
        resolved = true
        events.push("resolved")
        return code
      })

      // `run` is in the race so that a command that returns too early fails here
      // instead of hanging the test.
      await Promise.race([waitingForResult, run])
      expect(resolved).toBe(false)
      expect(events).toEqual(["spawn:wait"])

      events.push("bootstrap")
      await fs.writeFile(
        resultPath,
        JSON.stringify({
          code: 0,
          stdout:
            "agentproto daemon: reloaded launchd job (service definition updated)\n" +
            "agentproto daemon: restarted\n",
          stderr: "",
        } satisfies RestartHandoffResult),
      )
      expect(await run).toBe(0)
      expect(events).toEqual(["spawn:wait", "bootstrap", "resolved"])
      expect(chunks.join("")).toContain("reloaded launchd job")
      expect(chunks.join("")).toContain("restarted")
    } finally {
      outSpy.mockRestore()
      await fs.rm(base, { recursive: true, force: true })
    }
  })

  it("from inside a daemon session arms the worker, exits cleanly, and does not claim a restart before bootstrap", async () => {
    const base = await makeTaskDir()
    const chunks: string[] = []
    const outSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk))
      return true
    })
    const seen: { task?: RestartHandoffTask } = {}
    try {
      const code = await runRestartDetached({
        env: { HOME: "/Users/me", AGENTPROTO_SESSION_ID: "sess_abc" },
        entry: "/opt/agentproto/cli.mjs",
        cwd: "/work/space",
        guardNode: async () => null,
        tmpDirRoot: base,
        pollMs: 5,
        readyTimeoutMs: 500,
        resultTimeoutMs: 100,
        logPath: join(base, "daemon.log"),
        spawnLauncher: async (taskPath) => {
          const task = JSON.parse(await fs.readFile(taskPath, "utf8")) as RestartHandoffTask
          seen.task = task
          await fs.writeFile(task.readyPath, String(process.pid))
          return 999
        },
      })

      expect(code).toBe(0)
      expect(seen.task).toBeDefined()
      expect(seen.task?.mode).toBe("detached")
      expect(seen.task?.parentPid).toBe(process.pid)
      const text = chunks.join("")
      expect(text).toContain("handed off")
      expect(text).not.toContain("agentproto daemon: restarted")
      expect(await fs.readFile(seen.task!.readyPath, "utf8")).toBe(String(process.pid))
    } finally {
      outSpy.mockRestore()
      await fs.rm(base, { recursive: true, force: true })
    }
  })
})
