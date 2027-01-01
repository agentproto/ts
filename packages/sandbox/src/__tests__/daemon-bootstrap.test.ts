import { describe, it, expect } from "vitest"
import {
  bootstrapDaemon,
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
  onExec?: (command: string) => { exitCode: number; stdout?: string; stderr?: string } | undefined
}

function fakeSandbox(init: FakeOptions = {}) {
  let healthy = init.healthy ?? false
  let nowMs = 0
  const resolvedPorts: number[] = []
  const commands: string[] = []
  const writes: { path: string; content: string; mode?: number }[] = []

  const primitives: DaemonBootstrapPrimitives = {
    async exec(command, opts) {
      commands.push(command)
      void opts
      const custom = init.onExec?.(command)
      if (custom) return custom
      if (init.healthyAfterStart !== false && /systemctl enable|setsid nohup/.test(command)) {
        healthy = true
      }
      return { exitCode: 0, stdout: "", stderr: "" }
    },
    async writeFile(path, content, opts) {
      writes.push({ path, content, ...(opts?.mode !== undefined ? { mode: opts.mode } : {}) })
    },
    resolveUrl(port) {
      resolvedPorts.push(port)
      return "https://box.example.test/"
    },
    async fetch() {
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
    expect(envWrite?.content).toContain("FOO=bar\n")
    expect(envWrite?.content).toContain(`AGENTPROTO_AUTH_TOKEN=${SECRET}\n`)

    const unitWrite = fake.writes.find(w => w.path === "/etc/systemd/system/agentproto.service")
    expect(unitWrite).toBeDefined()
    expect(unitWrite?.mode).toBe(0o644)
    expect(unitWrite?.content).toContain("Restart=always")
    expect(unitWrite?.content).toContain("EnvironmentFile=-/etc/agentproto/agentproto.env")
    expect(unitWrite?.content).toContain("--auth-token ${AGENTPROTO_AUTH_TOKEN}")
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
})

describe("bootstrapDaemon — detached-loop", () => {
  it("writes a detached restart loop script and launches it idempotently", async () => {
    const fake = fakeSandbox({ healthyAfterStart: true })
    const result = await bootstrapDaemon(
      fake.primitives,
      baseOptions({
        supervisor: "detached-loop",
        detachedLoopDir: "/var/tmp/agentproto-loop",
        env: { FOO: "bar" },
      }),
    )

    expect(result.supervisor).toBe("detached-loop")
    expect(result.mcpUrl).toBe("https://box.example.test/mcp")

    const scriptWrite = fake.writes.find(w => w.path === "/var/tmp/agentproto-loop/supervise.sh")
    expect(scriptWrite).toBeDefined()
    expect(scriptWrite?.mode).toBe(0o700)
    expect(scriptWrite?.content).toContain("while true; do")
    expect(scriptWrite?.content).toContain(". '/etc/agentproto/agentproto.env'")
    expect(scriptWrite?.content).toContain('--auth-token "$AGENTPROTO_AUTH_TOKEN"')
    expect(scriptWrite?.content).not.toContain(SECRET)

    const envWrite = fake.writes.find(w => w.path === "/etc/agentproto/agentproto.env")
    expect(envWrite?.mode).toBe(0o600)
    expect(envWrite?.content).toContain(SECRET)

    expect(fake.writes.some(w => w.path.includes("systemd"))).toBe(false)
    expect(fake.commands.some(c => c.includes("systemctl"))).toBe(false)
    const launch = fake.commands.find(c => c.includes("setsid nohup"))
    expect(launch).toBeDefined()
    expect(launch).toContain("/var/tmp/agentproto-loop/supervise.sh")
    expect(launch).toContain("kill -0")
    expect(launch).toContain("/var/tmp/agentproto-loop/supervisor.pid")
    for (const command of fake.commands) {
      expect(command).not.toContain(SECRET)
    }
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
})
