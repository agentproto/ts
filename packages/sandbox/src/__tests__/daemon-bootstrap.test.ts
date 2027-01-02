import { describe, it, expect } from "vitest"
import {
  bootstrapDaemon,
  daemonAuthConfigCommand,
  DaemonBootstrapError,
  DaemonBootstrapExecError,
  DaemonBootstrapHealthTimeoutError,
  DaemonBootstrapSecretError,
  type DaemonBootstrapOptions,
  type DaemonBootstrapPrimitives,
} from "../daemon-bootstrap.js"

const SECRET = "daemon-secret-token-should-never-leak-123456"

interface FakeOptions {
  healthy?: boolean
  healthyAfterStart?: boolean
  withReadEnvValue?: boolean
  withReadFile?: boolean
  onExec?: (command: string) => { exitCode: number; stdout?: string; stderr?: string } | undefined
  throwOnExec?: (command: string) => Error | undefined
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function systemdDoubleQuote(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
}

function fakeSandbox(init: FakeOptions = {}) {
  let healthy = init.healthy ?? false
  let nowMs = 0
  let fetchCalls = 0
  let readFileCalls = 0
  let readEnvValueCalls = 0
  const resolvedPorts: number[] = []
  const commands: string[] = []
  const writes: { path: string; content: string; mode?: number }[] = []
  const files = new Map<string, string>()

  const primitives: DaemonBootstrapPrimitives = {
    async exec(command, opts) {
      commands.push(command)
      void opts
      const thrown = init.throwOnExec?.(command)
      if (thrown) throw thrown
      const custom = init.onExec?.(command)
      if (custom) return custom
      if (init.healthyAfterStart !== false && /systemctl enable|setsid nohup/.test(command)) {
        healthy = true
      }
      return { exitCode: 0, stdout: "", stderr: "" }
    },
    async writeFile(path, content, opts) {
      writes.push({ path, content, ...(opts?.mode !== undefined ? { mode: opts.mode } : {}) })
      files.set(path, content)
    },
    resolveUrl(port) {
      resolvedPorts.push(port)
      return "https://box.example.test/"
    },
    ...(init.withReadEnvValue === false
      ? {}
      : {
          async readEnvValue(path: string, key: string): Promise<string | undefined> {
            readEnvValueCalls++
            const content = files.get(path)
            if (content === undefined) return undefined
            const prefix = `${key}=`
            const line = content.split(/\r?\n/).find(entry => entry.startsWith(prefix))
            return line?.slice(prefix.length)
          },
        }),
    ...(init.withReadFile === false
      ? {}
      : {
          async readFile(path: string): Promise<string> {
            readFileCalls++
            const content = files.get(path)
            if (content === undefined) throw new Error(`ENOENT: ${path}`)
            return content
          },
        }),
    async fetch() {
      fetchCalls++
      return { ok: healthy }
    },
    async sleep(ms) {
      nowMs += ms
    },
    now() {
      return nowMs
    },
  }

  return {
    primitives,
    commands,
    writes,
    resolvedPorts,
    setHealthy(value: boolean) {
      healthy = value
    },
    get healthy() {
      return healthy
    },
    get fetchCalls() {
      return fetchCalls
    },
    get readFileCalls() {
      return readFileCalls
    },
    get readEnvValueCalls() {
      return readEnvValueCalls
    },
  }
}

function baseOptions(overrides: DaemonBootstrapOptions = {}): DaemonBootstrapOptions {
  return {
    port: 18790,
    supervisor: "systemd",
    authToken: SECRET,
    workspace: "/home/user",
    alreadyUpProbeTimeoutMs: 0,
    healthTimeoutMs: 0,
    healthPollIntervalMs: 1,
    healthFetchTimeoutMs: 1,
    ...overrides,
  }
}

describe("bootstrapDaemon — systemd", () => {
  it("writes the env file at 0600 and a Restart=always unit without the token in commands", async () => {
    const fake = fakeSandbox({ healthyAfterStart: true })
    const result = await bootstrapDaemon(
      fake.primitives,
      baseOptions({
        cliVersion: "1.2.3",
        cliExtras: ["@agentproto/adapter-demo"],
        env: { FOO: "bar" },
        sudo: true,
      }),
    )

    expect(result.mcpUrl).toBe("https://box.example.test/mcp")
    expect(result.supervisor).toBe("systemd")
    expect(result.token).toBe(SECRET)
    expect(fake.resolvedPorts).toEqual([18790])
    await expect(result.probe()).resolves.toBeUndefined()

    const envWrite = fake.writes.find(w => w.path === "/etc/agentproto/agentproto.env")
    expect(envWrite).toBeDefined()
    expect(envWrite?.mode).toBe(0o600)
    expect(envWrite?.content).toContain(`FOO=${systemdDoubleQuote("bar")}\n`)
    expect(envWrite?.content).toContain(`AGENTPROTO_AUTH_TOKEN=${systemdDoubleQuote(SECRET)}\n`)

    const unitWrite = fake.writes.find(w => w.path === "/etc/systemd/system/agentproto.service")
    expect(unitWrite).toBeDefined()
    expect(unitWrite?.mode).toBe(0o644)
    expect(unitWrite?.content).toContain("Restart=always")
    expect(unitWrite?.content).toContain("EnvironmentFile=-/etc/agentproto/agentproto.env")
    expect(unitWrite?.content).toContain('--bind "0.0.0.0"')
    expect(unitWrite?.content).toContain(`ExecStartPre=${daemonAuthConfigCommand("AGENTPROTO_AUTH_TOKEN")}\n`)
    expect(unitWrite?.content).toContain("ExecStart=env -u AGENTPROTO_AUTH_TOKEN agentproto serve ")
    expect(unitWrite?.content).not.toContain("--auth-token")
    expect(unitWrite?.content).not.toContain(SECRET)

    const install = fake.commands.find(c => c.includes("npm i -g"))
    expect(install).toBeDefined()
    expect(install).toContain("@agentproto/cli@1.2.3")
    expect(install).toContain("@agentproto/adapter-demo")
    expect(install).toContain("sudo")
    expect(fake.commands.some(c => c.includes("systemctl daemon-reload"))).toBe(true)
    expect(fake.commands.some(c => c.includes("systemctl enable --now"))).toBe(true)

    for (const command of fake.commands) {
      expect(command).not.toContain(SECRET)
    }
  })

  it("quotes env values safely, supports a custom token var and omits User= when empty", async () => {
    const tricky = `a b 'c' "d" $(id) \`id\``
    const fake = fakeSandbox({ healthyAfterStart: true })
    await bootstrapDaemon(
      fake.primitives,
      baseOptions({
        authTokenEnvVar: "CUSTOM_TOKEN",
        systemdUser: "",
        env: { CUSTOM_TOKEN: "forged", TRICKY: tricky },
      }),
    )

    const envWrite = fake.writes.find(w => w.path === "/etc/agentproto/agentproto.env")
    expect(envWrite?.content).toContain(`CUSTOM_TOKEN=${systemdDoubleQuote(SECRET)}`)
    expect(envWrite?.content).not.toContain("forged")
    expect(envWrite?.content).toContain(`TRICKY=${systemdDoubleQuote(tricky)}`)

    const unitWrite = fake.writes.find(w => w.path === "/etc/systemd/system/agentproto.service")
    expect(unitWrite?.content).toContain(`ExecStartPre=${daemonAuthConfigCommand("CUSTOM_TOKEN")}\n`)
    expect(unitWrite?.content).not.toContain("User=")
  })
})

describe("bootstrapDaemon — unauthenticated daemon", () => {
  it("omits the token from the env file, unit and start command when requireAuth is false", async () => {
    const fake = fakeSandbox({ healthyAfterStart: true })
    const result = await bootstrapDaemon(
      fake.primitives,
      baseOptions({
        requireAuth: false,
        authToken: undefined,
        env: { FOO: "bar", AGENTPROTO_AUTH_TOKEN: "must-not-be-written" },
      }),
    )

    expect(result.token).toBe("")
    const envWrite = fake.writes.find(w => w.path === "/etc/agentproto/agentproto.env")
    expect(envWrite?.mode).toBe(0o600)
    expect(envWrite?.content).toBe(`FOO=${systemdDoubleQuote("bar")}\n`)
    expect(envWrite?.content).not.toContain("AGENTPROTO_AUTH_TOKEN")

    const unitWrite = fake.writes.find(w => w.path === "/etc/systemd/system/agentproto.service")
    expect(unitWrite?.content).not.toContain("--auth-token")
    expect(unitWrite?.content).not.toContain("AGENTPROTO_AUTH_TOKEN")
    expect(fake.writes.some(w => w.content.includes("AGENTPROTO_AUTH_TOKEN"))).toBe(false)
  })

  it("does not recover a token on an already-healthy re-run and still runs setup hooks", async () => {
    const fake = fakeSandbox({ healthy: true, withReadEnvValue: false, withReadFile: false })
    const result = await bootstrapDaemon(
      fake.primitives,
      baseOptions({
        requireAuth: false,
        authToken: undefined,
        setupCommands: ["echo hook"],
      }),
    )

    expect(result.token).toBe("")
    expect(fake.commands).toEqual(["echo hook"])
    expect(fake.writes).toHaveLength(0)
    expect(fake.readEnvValueCalls).toBe(0)
    expect(fake.readFileCalls).toBe(0)
  })

  it("rejects an explicit authToken combined with requireAuth false", async () => {
    const fake = fakeSandbox({ healthyAfterStart: true })
    await expect(
      bootstrapDaemon(fake.primitives, baseOptions({ requireAuth: false, authToken: SECRET })),
    ).rejects.toMatchObject({ code: "invalid_options" })
  })
})

describe("bootstrapDaemon — beforeConfigure hook", () => {
  it("runs after the CLI install and before file writes on the provisioning path", async () => {
    const events: string[] = []
    const fake = fakeSandbox({ healthyAfterStart: true })
    const primitives: DaemonBootstrapPrimitives = {
      ...fake.primitives,
      async exec(command, opts) {
        if (command.includes("npm i -g")) events.push("install")
        return fake.primitives.exec(command, opts)
      },
      async writeFile(path, content, opts) {
        if (path === "/etc/agentproto/agentproto.env") events.push("env-file")
        return fake.primitives.writeFile(path, content, opts)
      },
    }

    await bootstrapDaemon(
      primitives,
      baseOptions({
        beforeConfigure: () => {
          events.push("hook")
        },
      }),
    )

    expect(events).toEqual(["install", "hook", "env-file"])
  })

  it("runs with alreadyUp true before setup commands and writes nothing when the daemon is healthy", async () => {
    const events: string[] = []
    const fake = fakeSandbox({ healthy: true })
    const primitives: DaemonBootstrapPrimitives = {
      ...fake.primitives,
      async exec(command, opts) {
        events.push(`exec:${command}`)
        return fake.primitives.exec(command, opts)
      },
    }

    await bootstrapDaemon(
      primitives,
      baseOptions({
        setupCommands: ["echo hook"],
        beforeConfigure: ({ alreadyUp }) => {
          events.push(`before:${alreadyUp}`)
        },
      }),
    )

    expect(events).toEqual(["before:true", "exec:echo hook"])
    expect(fake.writes).toHaveLength(0)
  })
})

describe("bootstrapDaemon — detached-loop", () => {
  it("writes a shell-safe detached restart loop script and launches it idempotently", async () => {
    const tricky = `a b 'c' "d" $(id) \`id\``
    const fake = fakeSandbox({ healthyAfterStart: true })
    const result = await bootstrapDaemon(
      fake.primitives,
      baseOptions({
        supervisor: "detached-loop",
        detachedLoopDir: "/var/lib/agentproto/loop",
        env: { FOO: "bar", TRICKY: tricky },
      }),
    )

    expect(result.supervisor).toBe("detached-loop")
    expect(result.mcpUrl).toBe("https://box.example.test/mcp")

    const scriptWrite = fake.writes.find(w => w.path === "/var/lib/agentproto/loop/supervise.sh")
    expect(scriptWrite).toBeDefined()
    expect(scriptWrite?.mode).toBe(0o700)
    expect(scriptWrite?.content).toContain("while true; do")
    expect(scriptWrite?.content).toContain(". '/etc/agentproto/agentproto.env'")
    expect(scriptWrite?.content).toContain(
      `${daemonAuthConfigCommand("AGENTPROTO_AUTH_TOKEN")} && env -u AGENTPROTO_AUTH_TOKEN agentproto serve `,
    )
    expect(scriptWrite?.content).not.toContain("--auth-token")
    expect(scriptWrite?.content).not.toContain(SECRET)

    const envWrite = fake.writes.find(w => w.path === "/etc/agentproto/agentproto.env")
    expect(envWrite?.mode).toBe(0o600)
    expect(envWrite?.content).toContain(`FOO=${shellSingleQuote("bar")}`)
    expect(envWrite?.content).toContain(`TRICKY=${shellSingleQuote(tricky)}`)
    expect(envWrite?.content).toContain(`AGENTPROTO_AUTH_TOKEN=${shellSingleQuote(SECRET)}`)

    expect(fake.writes.some(w => w.path.includes("systemd"))).toBe(false)
    expect(fake.commands.some(c => c.includes("systemctl"))).toBe(false)
    const dirSetup = fake.commands.find(c => c.includes("chmod 700"))
    expect(dirSetup).toContain("/var/lib/agentproto/loop")
    expect(dirSetup).toContain("[ -L")
    const launch = fake.commands.find(c => c.includes("setsid nohup"))
    expect(launch).toBeDefined()
    expect(launch).toContain("/var/lib/agentproto/loop/supervise.sh")
    expect(launch).toContain("kill -0")
    expect(launch).toContain("/var/lib/agentproto/loop/supervisor.pid")
    for (const command of fake.commands) {
      expect(command).not.toContain(SECRET)
    }
  })
})

describe("bootstrapDaemon — detached-process", () => {
  it("passes the auth token via process env (not command line) and writes a 0600 env file for recovery", async () => {
    let healthy = false
    const fake = fakeSandbox({ healthyAfterStart: false })
    const started: Array<Parameters<NonNullable<DaemonBootstrapPrimitives["startDetachedProcess"]>>[0]> = []
    const primitives: DaemonBootstrapPrimitives = {
      ...fake.primitives,
      async fetch() {
        return { ok: healthy }
      },
      async startDetachedProcess(spec) {
        started.push(spec)
        healthy = true
      },
    }
    const result = await bootstrapDaemon(
      primitives,
      baseOptions({
        supervisor: "detached-process",
        authToken: SECRET,
        workspace: "/work/home",
        allowOrigin: "https://box.example.test",
        env: { FOO: "bar" },
        setupCommands: ["echo hook"],
      }),
    )

    expect(result.supervisor).toBe("detached-process")
    expect(result.token).toBe(SECRET)
    expect(started).toHaveLength(1)
    expect(started[0]).toEqual({
      command:
        `${daemonAuthConfigCommand("AGENTPROTO_AUTH_TOKEN")} && ` +
        "env -u AGENTPROTO_AUTH_TOKEN agentproto serve --port 18790 --bind '0.0.0.0' --workspace '/work/home' --allow-origin 'https://box.example.test'",
      env: { FOO: "bar", AGENTPROTO_AUTH_TOKEN: SECRET },
      workspace: "/work/home",
      port: 18790,
    })
    expect(started[0]!.command).not.toContain(SECRET)
    const envWrite = fake.writes.find(w => w.path === "/etc/agentproto/agentproto.env")
    expect(envWrite?.mode).toBe(0o600)
    expect(envWrite?.content).toContain(`AGENTPROTO_AUTH_TOKEN=${systemdDoubleQuote(SECRET)}`)
    expect(fake.writes.some(w => w.path.endsWith(".service"))).toBe(false)
    expect(fake.commands).toEqual(["npm i -g '@agentproto/cli@latest'", "echo hook"])
  })

  it("requires a startDetachedProcess primitive for detached-process supervisor", async () => {
    const fake = fakeSandbox({ healthyAfterStart: true })
    await expect(
      bootstrapDaemon(fake.primitives, baseOptions({ supervisor: "detached-process", authToken: SECRET })),
    ).rejects.toMatchObject({ code: "invalid_options" })
  })
})

describe("bootstrapDaemon — secrets and errors", () => {
  it("refuses a setup command that carries the token verbatim", async () => {
    const fake = fakeSandbox({ healthyAfterStart: true })
    await expect(
      bootstrapDaemon(
        fake.primitives,
        baseOptions({ setupCommands: [`echo ${SECRET}`] }),
      ),
    ).rejects.toBeInstanceOf(DaemonBootstrapSecretError)
  })

  it("throws a typed health timeout error when the daemon never becomes healthy", async () => {
    const fake = fakeSandbox({ healthyAfterStart: false })
    const error = await bootstrapDaemon(
      fake.primitives,
      baseOptions({ healthTimeoutMs: 0 }),
    ).catch((err: unknown) => err)

    expect(error).toBeInstanceOf(DaemonBootstrapHealthTimeoutError)
    const timeout = error as DaemonBootstrapHealthTimeoutError
    expect(timeout.code).toBe("health_timeout")
    expect(timeout.url).toBe("https://box.example.test/health")
    expect(timeout.timeoutMs).toBe(0)
    expect(timeout.message).not.toContain(SECRET)
  })

  it("bounds the health wait to the configured timeout", async () => {
    const fake = fakeSandbox({ healthyAfterStart: false })
    await expect(
      bootstrapDaemon(
        fake.primitives,
        baseOptions({ healthTimeoutMs: 100, healthPollIntervalMs: 60, healthFetchTimeoutMs: 5_000 }),
      ),
    ).rejects.toBeInstanceOf(DaemonBootstrapHealthTimeoutError)

    // 1 initial already-up probe + 2 bounded post-start probes (t=0, t=60);
    // a third probe at t=100 must not run with the full 5s fetch timeout.
    expect(fake.fetchCalls).toBe(3)
  })

  it("redacts the token from exec failure details", async () => {
    const fake = fakeSandbox({
      healthyAfterStart: true,
      onExec: command =>
        command.includes("npm i -g")
          ? { exitCode: 1, stdout: "", stderr: `failed while handling ${SECRET}` }
          : undefined,
    })
    const error = await bootstrapDaemon(fake.primitives, baseOptions()).catch((err: unknown) => err)

    expect(error).toBeInstanceOf(DaemonBootstrapExecError)
    const execError = error as DaemonBootstrapExecError
    expect(execError.code).toBe("exec_failed")
    expect(execError.exitCode).toBe(1)
    expect(execError.stderr).toContain("[REDACTED]")
    expect(execError.message).not.toContain(SECRET)
  })

  it("redacts the token from a thrown exec error and its cause", async () => {
    const thrown = new Error(`transport exploded with ${SECRET}`)
    const fake = fakeSandbox({
      healthyAfterStart: true,
      throwOnExec: command => (command.includes("npm i -g") ? thrown : undefined),
    })
    const error = await bootstrapDaemon(fake.primitives, baseOptions()).catch((err: unknown) => err)

    expect(error).toBeInstanceOf(DaemonBootstrapExecError)
    const execError = error as DaemonBootstrapExecError
    expect(execError.message).not.toContain(SECRET)
    const cause = execError.cause as Error
    expect(cause).toBeInstanceOf(Error)
    expect(cause.message).not.toContain(SECRET)
    expect(cause.message).toContain("[REDACTED]")
    expect(cause.stack ?? "").not.toContain(SECRET)
  })

  it("rejects invalid options and env lines", async () => {
    const fake = fakeSandbox({ healthyAfterStart: true })
    await expect(bootstrapDaemon(fake.primitives, baseOptions({ port: 0 }))).rejects.toMatchObject({
      code: "invalid_options",
    })
    await expect(
      bootstrapDaemon(fake.primitives, baseOptions({ authToken: "line1\nline2" })),
    ).rejects.toMatchObject({ code: "invalid_options" })
    await expect(
      bootstrapDaemon(fake.primitives, baseOptions({ authToken: "sh" })),
    ).rejects.toMatchObject({ code: "invalid_options" })
    await expect(
      bootstrapDaemon(fake.primitives, baseOptions({ authToken: `bad token with spaces` })),
    ).rejects.toMatchObject({ code: "invalid_options" })
    await expect(
      bootstrapDaemon(fake.primitives, baseOptions({ authTokenEnvVar: "bad-name" })),
    ).rejects.toMatchObject({ code: "invalid_options" })
    await expect(
      bootstrapDaemon(fake.primitives, baseOptions({ env: { "bad-key": "x" } })),
    ).rejects.toMatchObject({ code: "invalid_options" })
    await expect(
      bootstrapDaemon(fake.primitives, baseOptions({ env: { FOO: "a\nAGENTPROTO_AUTH_TOKEN=forged" } })),
    ).rejects.toMatchObject({ code: "invalid_options" })
    expect(fake.commands).toHaveLength(0)
  })

  it("wraps resolveUrl failures in a typed, redacted error", async () => {
    const fake = fakeSandbox({ healthyAfterStart: true })
    const error = await bootstrapDaemon(
      {
        ...fake.primitives,
        resolveUrl() {
          throw new Error(`no route with ${SECRET}`)
        },
      },
      baseOptions(),
    ).catch((err: unknown) => err)

    expect(error).toBeInstanceOf(DaemonBootstrapError)
    const typed = error as DaemonBootstrapError
    expect(typed.code).toBe("resolve_url_failed")
    expect(typed.message).not.toContain(SECRET)
    expect((typed.cause as Error).message).not.toContain(SECRET)
  })
})

describe("bootstrapDaemon — idempotent re-run", () => {
  it("skips install, writes and start when the daemon is already healthy", async () => {
    const fake = fakeSandbox({ healthyAfterStart: true })
    const first = await bootstrapDaemon(fake.primitives, baseOptions())
    const firstCommandCount = fake.commands.length
    const firstWriteCount = fake.writes.length
    expect(firstCommandCount).toBe(2)
    expect(firstWriteCount).toBe(2)

    const second = await bootstrapDaemon(fake.primitives, baseOptions())

    expect(second.mcpUrl).toBe(first.mcpUrl)
    expect(second.token).toBe(first.token)
    expect(second.supervisor).toBe(first.supervisor)
    expect(fake.commands.length).toBe(firstCommandCount)
    expect(fake.writes.length).toBe(firstWriteCount)
    expect(fake.writes.filter(w => w.path === "/etc/agentproto/agentproto.env")).toHaveLength(1)
    await expect(second.probe()).resolves.toBeUndefined()
  })

  it("recovers the generated token from the env file on an omitted-token re-run", async () => {
    const fake = fakeSandbox({ healthyAfterStart: true })
    const opts = baseOptions({ authToken: undefined })

    const first = await bootstrapDaemon(fake.primitives, opts)
    const firstCommandCount = fake.commands.length
    const firstWriteCount = fake.writes.length
    expect(first.token.length).toBeGreaterThan(0)

    const second = await bootstrapDaemon(fake.primitives, opts)

    expect(second.token).toBe(first.token)
    expect(fake.commands.length).toBe(firstCommandCount)
    expect(fake.writes.length).toBe(firstWriteCount)
    expect(fake.readEnvValueCalls).toBeGreaterThan(0)
    expect(fake.readFileCalls).toBe(0)
  })

  it("falls back to readFile for token recovery when readEnvValue is unavailable", async () => {
    const fake = fakeSandbox({ healthyAfterStart: true, withReadEnvValue: false })
    const opts = baseOptions({ authToken: undefined })
    const first = await bootstrapDaemon(fake.primitives, opts)
    const second = await bootstrapDaemon(fake.primitives, opts)
    expect(second.token).toBe(first.token)
    expect(fake.readFileCalls).toBeGreaterThan(0)
  })

  it("fails fast when an already-healthy daemon has no token and no read primitive", async () => {
    const fake = fakeSandbox({ healthy: true, withReadEnvValue: false, withReadFile: false })
    await expect(
      bootstrapDaemon(fake.primitives, baseOptions({ authToken: undefined })),
    ).rejects.toMatchObject({ code: "token_recovery_failed" })
  })

  it("tells the user to recreate a healthy sandbox that has no daemon token", async () => {
    for (const withReadEnvValue of [true, false]) {
      const fake = fakeSandbox({ healthy: true, withReadEnvValue })
      // A healthy daemon whose env file exists but carries no token entry.
      await fake.primitives.writeFile("/etc/agentproto/agentproto.env", "FOO=bar\n", { mode: 0o600 })
      await expect(
        bootstrapDaemon(fake.primitives, baseOptions({ authToken: undefined })),
      ).rejects.toMatchObject({
        code: "token_recovery_failed",
        message: expect.stringContaining(
          "created by a version that set no daemon token: recreate it (nothing is deleted automatically)",
        ),
      })
      expect(fake.commands).toEqual([])
    }
  })

  it("runs setup hooks on the already-up path without reinstalling", async () => {
    const fake = fakeSandbox({ healthy: true })
    const result = await bootstrapDaemon(
      fake.primitives,
      baseOptions({ setupCommands: ["echo hook"] }),
    )

    expect(result.mcpUrl).toBe("https://box.example.test/mcp")
    expect(fake.commands).toEqual(["echo hook"])
    expect(fake.writes).toHaveLength(0)
  })
})
