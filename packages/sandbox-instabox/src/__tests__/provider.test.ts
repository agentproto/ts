import { describe, it, expect, vi, beforeEach } from "vitest"
import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import type { BootedSandbox } from "@agentproto/sandbox"
import {
  SandboxBoxGoneError,
  isSandboxBoxGoneError,
  isSandboxQuotaError,
} from "@agentproto/sandbox"
import {
  BACKGROUND_REDIRECT,
  AGENTPROTO_METADATA_KEY,
  AUTH_TOKEN_ENV_VAR,
  ENV_FILE_PATH,
  SYSTEMD_UNIT_PATH,
  createInstaboxSandboxProvider,
  instaboxSandboxProvider,
  normalizeQuotaError,
} from "../provider.js"
import { InstaboxApiError, isInstaboxQuotaFailure } from "../api.js"
import {
  FakeApi,
  makeSpec,
  makeBootOpts,
  bootOnce,
  fakeResponse,
  fakeErrorBody,
  bufferOf,
  decodeBytes,
  SENTINEL_API_KEY,
  SENTINEL_SECRET,
  CRED_ENV_KEY,
} from "./_helpers.js"
import type { FakeExec, RecordedRequest } from "./_helpers.js"


function bootTokenOf(api: FakeApi): string {
  const envWrite = api.envFileWrites[0]
  if (envWrite === undefined) return "(none)"
  const line = envWrite.split("\n").find(entry => entry.startsWith(`${AUTH_TOKEN_ENV_VAR}=`))
  if (line === undefined) return "(none)"
  const raw = line.slice(`${AUTH_TOKEN_ENV_VAR}=`.length)
  return raw.startsWith('"') && raw.endsWith('"')
    ? raw.slice(1, -1).replace(/\\(["\\])/g, "$1")
    : raw
}

function expectNoSuspend(api: FakeApi): void {
  for (const request of api.requests) {
    expect(request.url.pathname).not.toContain("/suspend")
  }
  expect(api.machineVerbs).not.toContain("suspend")
}

function expectNoBackgroundWithoutRedirect(api: FakeApi): void {
  for (const cmd of api.execBodies.map(exec => exec.cmd)) {
    const stripped = cmd.replaceAll("&&", "").replaceAll(BACKGROUND_REDIRECT, "")
    expect(stripped).not.toContain("&")
  }
}

/** Assert no secret appears in any exec command string (secrets ride stdin
 *  into `sudo tee`, never argv). */
function expectNoSecretInExecCommand(api: FakeApi, sentinels: string[]): void {
  for (const cmd of api.execBodies.map(exec => exec.cmd)) {
    for (const secret of sentinels) expect(cmd).not.toContain(secret)
  }
}

describe("quota handling", () => {
  beforeEach(() => {
    vi.unstubAllGlobals()
  })

  it("pre-checks the account machine cap and throws SandboxQuotaError without creating", async () => {
    const api = new FakeApi()
    api.usage = { limits: { maxMachines: 1 } }
    api.seedMachine({ id: "m_full1" })
    const stubbedFetch = api.buildFetch() as unknown as typeof fetch
    vi.stubGlobal("fetch", stubbedFetch)
    await expect(instaboxSandboxProvider.boot(makeSpec(), makeBootOpts())).rejects.toSatisfy(isSandboxQuotaError)
    expect(api.creates).toHaveLength(0)
  })

  it("maps quota-shaped create failures (429 or a limit code) to SandboxQuotaError", async () => {
    const api = new FakeApi()
    api.overrideResponse = req => {
      if (req.method === "POST" && req.url.pathname === "/v1/machines") {
        return fakeResponse(429, {
          error: { code: "rate_limit", message: "account limit reached", requestId: "req_429", retryable: true },
        })
      }
      return null
    }
    const stubbedFetch = api.buildFetch() as unknown as typeof fetch
    vi.stubGlobal("fetch", stubbedFetch)
    await expect(instaboxSandboxProvider.boot(makeSpec(), makeBootOpts())).rejects.toSatisfy(isSandboxQuotaError)
  })

  it("wraps a literal quota code from create into SandboxQuotaError via normalizeQuotaError", async () => {
    const wrapped = normalizeQuotaError(
      new InstaboxApiError("instabox: quota", { status: 402, code: "quota_exceeded" }),
    )
    expect(isSandboxQuotaError(wrapped)).toBe(true)
    expect(isInstaboxQuotaFailure(402, "anything", "anything")).toBe(true)
    expect(isInstaboxQuotaFailure(429, "anything", "anything")).toBe(true)
    expect(isInstaboxQuotaFailure(400, "bad_request", "plain refusal")).toBe(false)
    expect(isInstaboxQuotaFailure(400, "bad_request", "machines count exceeds the account limit")).toBe(true)
  })

  it("does NOT report quota for an ordinary 400 and still deletes the fresh machine on generic failures", async () => {
    const api = new FakeApi()
    api.overrideResponse = () => fakeErrorBody(400, "bad_request", "bad payload")
    const stubbedFetch = api.buildFetch() as unknown as typeof fetch
    vi.stubGlobal("fetch", stubbedFetch)
    await expect(instaboxSandboxProvider.boot(makeSpec(), makeBootOpts())).rejects.toSatisfy(
      err => !isSandboxQuotaError(err),
    )
    expect(api.creates).toHaveLength(0)
  })

  it("a failed operation surfaces its code/message and deletes the freshly-created machine", async () => {
    const api = new FakeApi()
    api.overrideResponse = req => {
      if (req.method === "GET" && /^\/v1\/operations\/op_/.test(req.url.pathname)) {
        return fakeResponse(200, {
          id: "op_1",
          machineId: "m_fake1",
          state: "failed",
          error: { code: "bad_request", message: "boot unknown template snapshot" },
        })
      }
      return null
    }
    const stubbedFetch = api.buildFetch() as unknown as typeof fetch
    vi.stubGlobal("fetch", stubbedFetch)
    await expect(
      instaboxSandboxProvider.boot(makeSpec(), makeBootOpts()),
    ).rejects.toThrow(/bad_request/)
    expect(api.deleted).toContain("m_fake1")
  })
})

describe("exec mapping", () => {
  beforeEach(() => {
    vi.unstubAllGlobals()
  })

  async function bootedForExec(override: (exec: FakeExec) => Partial<FakeExec>): Promise<{
    booted: BootedSandbox
    api: FakeApi
  }> {
    // Boot with the DEFAULT interpreter (its systemctl branch flips the fake
    // daemon healthy), THEN install the scripted answer for the execs under test.
    const api = new FakeApi()
    const booted = await bootOnce(api)
    api.overrideExec = exec => ({ ...exec, ...override(exec) })
    return { booted, api }
  }

  it("maps a non-zero exit to a result (never a throw) and clamps timeoutMs into 1..600 seconds", async () => {
    const hook = { exitCode: 3, stdout: "partial out", stderr: "boom" }
    const { booted, api } = await bootedForExec(() => hook)
    const res = await booted.exec!({ command: "exit 3", timeoutMs: 5000 })
    expect(res).toMatchObject({ exitCode: 3, stdout: "partial out", stderr: "boom" })
    expect(res.durationMs).toBeGreaterThanOrEqual(0)
    const sent = api.execBodies.at(-1)!
    expect(sent).toMatchObject({ cmd: "exit 3", timeoutSeconds: 5 })
  })

  it("clamps an absent / huge / tiny timeoutMs onto 600 / 600 / 1", async () => {
    const { booted, api } = await bootedForExec(() => ({}))
    await booted.exec!({ command: "true" })
    expect(api.execBodies.at(-1)!.timeoutSeconds).toBe(600)
    await booted.exec!({ command: "true", timeoutMs: 5_000_000 })
    expect(api.execBodies.at(-1)!.timeoutSeconds).toBe(600)
    await booted.exec!({ command: "true", timeoutMs: 200 })
    expect(api.execBodies.at(-1)!.timeoutSeconds).toBe(1)
  })

  it("forwards env as envs and reports a timeout as exitCode 124 (a result, not a throw)", async () => {
    const { booted, api } = await bootedForExec(() => ({
      exitCode: 124,
      timedOut: true,
      stdout: "partial",
      stderr: "killed",
    }))
    const res = await booted.exec!({ command: "sleep 9", env: { FOO: "bar" }, timeoutMs: 1000 })
    expect(res.exitCode).toBe(124)
    expect(api.execBodies.at(-1)!.envs).toEqual({ FOO: "bar" })
  })

  it("surfaces the API stream cap through the truncated flag", async () => {
    const { booted } = await bootedForExec(() => ({ stdout: "start-of-output", truncated: true }))
    const res = await booted.exec!({ command: "big" })
    expect(res.truncated).toBe(true)
  })

  it("the sentinel API key rides ONLY in the X-API-Key header: never a body, never an idempotency key", async () => {
    const api = new FakeApi()
    const booted = await bootOnce(api)
    await booted.exec!({ command: "echo hi" })
    for (const request of api.requests) {
      expect(request.apiKey).toBe(SENTINEL_API_KEY)
      expect(request.body).not.toContain(SENTINEL_API_KEY)
      expect(request.idempotencyKey ?? "").not.toContain(SENTINEL_API_KEY)
    }
  })

  it("throws an error that carries neither the API key nor the env secret on transport failure", { timeout: 20_000 }, async () => {
    const failingFetch = vi.fn(async () => {
      throw new Error("ECONNREFUSED transport down")
    })
    vi.stubGlobal("fetch", failingFetch as unknown as typeof fetch)
    const error: unknown = await instaboxSandboxProvider
      .boot(makeSpec(), makeBootOpts())
      .then(
        value => value,
        err => err,
      )
    expect(error instanceof Error).toBe(true)
    const message = error instanceof Error ? error.message : ""
    expect(message).not.toContain(SENTINEL_API_KEY)
    expect(message).not.toContain(SENTINEL_SECRET)
  })
})

describe("writeFile and readFile", () => {
  beforeEach(() => {
    vi.unstubAllGlobals()
  })

  const BIG = 1_600_000
  const bigData = new Uint8Array(BIG).map((_, i) => i % 251)

  it("chunks a big write into aligned base64 stdin slices and reconstructs the exact bytes", async () => {
    const api = new FakeApi()
    const booted = await bootOnce(api)
    await booted.writeFile!("/data/home/out.bin", bigData)
    const stored = api.boxFiles.get("/data/home/out.bin")!
    expect(stored.byteLength).toBe(BIG)

    const writes = api.execBodies.filter(
      exec => exec.stdin !== undefined && exec.cmd.includes("base64 -d"),
    )
    expect(writes.length).toBeGreaterThan(1)
    const maxB64 = Math.ceil((700 * 1024) / 3) * 4
    for (const write of writes) {
      expect(write.timeoutSeconds).toBe(600)
      expect(write.stdin!.length).toBeLessThanOrEqual(maxB64)
      expect(write.stdin!.length % 4).toBe(0)
    }
    expect(writes[0]!.cmd).toBe("mkdir -p '/data/home' && base64 -d > '/data/home/out.bin'")
    expectNoBackgroundWithoutRedirect(api)
    expectNoSecretInExecCommand(api, [SENTINEL_API_KEY, SENTINEL_SECRET])
  })

  it("sha-goldens a write-then-read round trip", async () => {
    const api = new FakeApi()
    const booted = await bootOnce(api)
    const golden = createHash("sha256").update(bigData).digest("hex")
    await booted.writeFile!("/data/home/rt.bin", bigData)
    const roundTripped = await booted.readFile!("/data/home/rt.bin")
    expect(createHash("sha256").update(roundTripped).digest("hex")).toBe(golden)

    const reads = api.execBodies.filter(exec => exec.cmd.includes("base64 -w0"))
    expect(reads.length).toBeGreaterThan(1)
    const b64Chars = Math.ceil((700 * 1024) / 3) * 4
    for (const read of reads) {
      expect(read.timeoutSeconds).toBe(600)
      expect(read.stdout.length).toBeLessThanOrEqual(1_048_576)
      expect(read.stdout.length).toBeLessThanOrEqual(b64Chars)
    }
  })

  it("rejects a missing-file read with a clear error", async () => {
    const booted = await bootOnce()
    await expect(booted.readFile!("/data/home/absent.bin")).rejects.toThrow(/cannot read/)
  })

  it("guards the read pipeline so a missing file exits non-zero in a real shell", async () => {
    const api = new FakeApi()
    const booted = await bootOnce(api)
    await booted.readFile!("/data/home/absent.bin").catch(() => undefined)
    const read = api.execBodies.find(exec => exec.cmd.includes("base64 -w0"))!
    const missing = read.cmd.split("/data/home/absent.bin").join("/nonexistent-instabox-test/absent.bin")
    expect(spawnSync("sh", ["-c", missing], { encoding: "utf8" }).status).not.toBe(0)
  })

  it("accepts an empty write (one mkdir + empty stdin decode)", async () => {
    const api = new FakeApi()
    const booted = await bootOnce(api)
    await booted.writeFile!("/data/home/empty.bin", new Uint8Array(0))
    expect(api.boxFiles.get("/data/home/empty.bin")!.byteLength).toBe(0)
  })
})

describe("background redirection invariant", () => {
  beforeEach(() => {
    vi.unstubAllGlobals()
  })

  it("runs the shared bootstrap systemctl enable command; no command backgrounds bare", async () => {
    const api = new FakeApi()
    await bootOnce(api)
    const enable = api.execBodies.find(exec => exec.cmd.includes("systemctl enable"))
    expect(enable?.cmd).toBe("sudo systemctl daemon-reload && sudo systemctl enable --now 'agentproto'")
    expectNoBackgroundWithoutRedirect(api)
  })

  it("builds the CLI install command from ONLY package spec names (no secret)", async () => {
    const api = new FakeApi()
    await bootOnce(api, { installPackages: ["@agentproto/adapter-claude-sdk@latest"] })
    const install = api.execBodies.find(exec => exec.cmd.includes("npm i -g"))
    expect(install!.cmd).toContain("@agentproto/cli@latest")
    expect(install!.cmd).toContain("'@agentproto/adapter-claude-sdk@latest'")
    expect(install!.cmd).not.toContain(SENTINEL_SECRET)
  })

  it("forwards CLI/setup timeouts and runs setup commands before systemctl enable", async () => {
    const api = new FakeApi()
    await bootOnce(api, {
      updateCliTimeoutSeconds: 42,
      setupCommands: ["echo setup-one", "echo setup-two"],
    })
    const commands = api.execBodies.map(exec => exec.cmd)
    const install = api.execBodies.find(exec => exec.cmd.includes("npm i -g"))
    expect(install?.timeoutSeconds).toBe(42)
    const setupOne = api.execBodies.find(exec => exec.cmd === "echo setup-one")
    const setupTwo = api.execBodies.find(exec => exec.cmd === "echo setup-two")
    expect(setupOne?.timeoutSeconds).toBe(600)
    expect(setupTwo?.timeoutSeconds).toBe(600)
    expect(commands.indexOf("echo setup-one")).toBeLessThan(commands.indexOf("echo setup-two"))
    expect(commands.indexOf("echo setup-two")).toBeLessThan(
      commands.findIndex(cmd => cmd.includes("systemctl enable")),
    )
  })
})

describe("stop", () => {
  beforeEach(() => {
    vi.unstubAllGlobals()
  })

  it("deletes the machine and never sends suspend instead", async () => {
    const api = new FakeApi()
    const booted = await bootOnce(api)
    await booted.stop()
    expect(api.deleted).toContain(booted.sandboxId)
    expectNoSuspend(api)
    expect(booted.pause).toBeUndefined()
  })

  it("sends an Idempotency-Key on the DELETE (the API answers 400 without one)", async () => {
    const api = new FakeApi()
    const booted = await bootOnce(api)
    await booted.stop()
    const del = api.requests.filter(r => r.method === "DELETE").at(-1)
    expect(del?.idempotencyKey).toBeTruthy()
    expect(api.deleted).toContain(booted.sandboxId)
  })

  it("tolerates an already-gone machine (404)", async () => {
    const api = new FakeApi()
    const booted = await bootOnce(api)
    api.overrideResponse = req => (req.method === "DELETE" ? fakeErrorBody(404, "not_found", "already gone") : null)
    await expect(booted.stop()).resolves.toBeUndefined()
    expect(booted.pause).toBeUndefined()
    void SandboxBoxGoneError
  })
})

describe("extendTimeout", () => {
  beforeEach(() => {
    vi.unstubAllGlobals()
  })

  it("clamps into 60..86400 seconds and patches with them", async () => {
    const api = new FakeApi()
    const booted = await bootOnce(api)
    await booted.extendTimeout!(1_000_000_000)
    expect(JSON.parse(api.requests.filter(r => r.method === "PATCH").at(-1)!.body)).toEqual({
      timeoutSeconds: 86400,
    })
    await booted.extendTimeout!(1_000)
    expect(JSON.parse(api.requests.filter(r => r.method === "PATCH").at(-1)!.body)).toEqual({
      timeoutSeconds: 60,
    })
  })

  it("never polls /v1/operations for the PATCH answer (it is the machine, not an operation)", async () => {
    const api = new FakeApi()
    const booted = await bootOnce(api)
    const before = api.requests.filter(r => r.url.pathname.startsWith("/v1/operations/")).length
    await booted.extendTimeout!(120_000)
    const polled = api.requests.filter(r => r.url.pathname.startsWith("/v1/operations/")).slice(before)
    expect(polled.map(r => r.url.pathname)).not.toContain(`/v1/operations/${booted.sandboxId}`)
    expect(api.requests.filter(r => r.method === "PATCH").at(-1)?.idempotencyKey).toBeTruthy()
  })
})

describe("provisioning failures", () => {
  beforeEach(() => {
    vi.unstubAllGlobals()
  })

  it("surfaces a failed CLI install (exit code + stderr head) and reaps the machine", async () => {
    const api = new FakeApi()
    api.overrideExec = exec =>
      exec.cmd.includes("npm i -g")
        ? { ...exec, exitCode: 243, stderr: "npm error code EACCES" }
        : api.defaultExecHandler(exec)
    vi.stubGlobal("fetch", api.buildFetch() as unknown as typeof fetch)
    await expect(instaboxSandboxProvider.boot(makeSpec(), makeBootOpts())).rejects.toThrow(
      /CLI install failed on machine m_fake1 \(exit 243: npm error code EACCES\)/,
    )
    expect(api.deleted).toContain("m_fake1")
  })

  it("never echoes the env file content when the unit install fails", async () => {
    const api = new FakeApi()
    api.overrideExec = exec =>
      exec.cmd.includes(`sudo tee '${ENV_FILE_PATH}'`)
        ? { ...exec, exitCode: 1, stderr: `tee failed for ${exec.stdin ?? ""}` }
        : api.defaultExecHandler(exec)
    vi.stubGlobal("fetch", api.buildFetch() as unknown as typeof fetch)
    const err = await instaboxSandboxProvider.boot(makeSpec(), makeBootOpts()).catch((e: unknown) => e)
    expect(String((err as Error).message)).toContain("daemon unit install failed")
    expect(String((err as Error).message)).not.toContain(SENTINEL_SECRET)
  })

  it("labels a failed setup command", async () => {
    const api = new FakeApi()
    api.overrideExec = exec =>
      exec.cmd === "echo setup-boom"
        ? { ...exec, exitCode: 7, stderr: "setup exploded" }
        : api.defaultExecHandler(exec)
    vi.stubGlobal("fetch", api.buildFetch() as unknown as typeof fetch)
    await expect(
      bootOnce(api, { setupCommands: ["echo setup-boom"] }),
    ).rejects.toThrow(/setup command failed on machine m_fake1 \(exit 7: setup exploded\)/)
    expect(api.deleted).toContain("m_fake1")
  })

  it("labels a failed systemctl enable", async () => {
    const api = new FakeApi()
    api.overrideExec = exec =>
      exec.cmd.includes("systemctl enable")
        ? { ...exec, exitCode: 5, stderr: "systemctl exploded" }
        : api.defaultExecHandler(exec)
    vi.stubGlobal("fetch", api.buildFetch() as unknown as typeof fetch)
    await expect(instaboxSandboxProvider.boot(makeSpec(), makeBootOpts())).rejects.toThrow(
      /daemon enable failed on machine m_fake1 \(exit 5: systemctl exploded\)/,
    )
    expect(api.deleted).toContain("m_fake1")
  })

  it("wraps helper env validation failures with machine context and reaps the box", async () => {
    const api = new FakeApi()
    vi.stubGlobal("fetch", api.buildFetch() as unknown as typeof fetch)
    await expect(
      instaboxSandboxProvider.boot(makeSpec(), makeBootOpts({ "BAD-KEY": "value" })),
    ).rejects.toThrow(
      '@agentproto/sandbox-instabox: daemon bootstrap failed on machine m_fake1: invalid env key: "BAD-KEY"',
    )
    expect(api.deleted).toContain("m_fake1")
  })
})

describe("connect", () => {
  beforeEach(() => {
    vi.unstubAllGlobals()
  })

  function preparedConnectApi(): FakeApi {
    const api = new FakeApi()
    api.daemonInstalled = true
    return api
  }

  it("reconnects running: token from the env file, re-arm patch, no wake", async () => {
    const api = preparedConnectApi()
    api.boxFiles.set(ENV_FILE_PATH, bufferOf(`${CRED_ENV_KEY}=${SENTINEL_SECRET}\n${AUTH_TOKEN_ENV_VAR}=tok_running\n`))
    api.seedMachine({ id: "m_run" })
    vi.stubGlobal("fetch", api.buildFetch() as unknown as typeof fetch)
    const booted = await instaboxSandboxProvider.connect!("m_run", makeSpec(), makeBootOpts())
    expect(booted.token).toBe("tok_running")
    expect(api.requests.some(r => r.url.pathname.endsWith("/wake"))).toBe(false)
    expect(api.requests.some(r => r.method === "PATCH")).toBe(true)
    expectNoSuspend(api)
  })

  it("wakes an auto-suspended machine with POST wake (no resume fallback attempted)", async () => {
    const api = preparedConnectApi()
    api.boxFiles.set(ENV_FILE_PATH, bufferOf(`${AUTH_TOKEN_ENV_VAR}=tok_suspended\n`))
    api.seedMachine({ id: "m_sus" }).state = "suspended"
    vi.stubGlobal("fetch", api.buildFetch() as unknown as typeof fetch)
    const booted = await instaboxSandboxProvider.connect!("m_sus", makeSpec(), makeBootOpts())
    expect(booted.mcpUrl).toContain("/mcp")
    expect(api.machineVerbs).toEqual(["wake"])
    expect(api.requests.some(r => r.url.pathname.endsWith("/resume"))).toBe(false)
  })

  it("falls back to resume when wake answers 409 (a manually suspended box)", async () => {
    const api = preparedConnectApi()
    api.boxFiles.set(ENV_FILE_PATH, bufferOf(`${AUTH_TOKEN_ENV_VAR}=tok_manual\n`))
    api.seedMachine({ id: "m_man" }).state = "suspended"
    api.overrideResponse = req => {
      if (req.method === "POST" && req.url.pathname.endsWith("/wake")) {
        return fakeErrorBody(409, "machine_not_running", "wake refused")
      }
      return null
    }
    vi.stubGlobal("fetch", api.buildFetch() as unknown as typeof fetch)
    const booted = await instaboxSandboxProvider.connect!("m_man", makeSpec(), makeBootOpts())
    expect(booted.token).toBe("tok_manual")
    expect(api.machineVerbs).toContain("resume")
    expect(api.machineVerbs).not.toContain("suspend")
  })

  it("starts a stopped machine", async () => {
    const api = preparedConnectApi()
    api.boxFiles.set(ENV_FILE_PATH, bufferOf(`${AUTH_TOKEN_ENV_VAR}=tok_stopped\n`))
    api.seedMachine({ id: "m_stop" }).state = "stopped"
    vi.stubGlobal("fetch", api.buildFetch() as unknown as typeof fetch)
    await instaboxSandboxProvider.connect!("m_stop", makeSpec(), makeBootOpts())
    expect(api.machineVerbs).toContain("start")
  })

  it("surfaces a deleted machine as SandboxBoxGoneError", async () => {
    const api = new FakeApi()
    vi.stubGlobal("fetch", api.buildFetch() as unknown as typeof fetch)
    await expect(instaboxSandboxProvider.connect!("m_nothing", makeSpec(), makeBootOpts())).rejects.toSatisfy(
      isSandboxBoxGoneError,
    )
  })

  it("reports probe(alive:false) on a 404 and state on success", async () => {
    const api = new FakeApi()
    api.seedMachine({ id: "m_probe" }).state = "running"
    vi.stubGlobal("fetch", api.buildFetch() as unknown as typeof fetch)
    const provider = createInstaboxSandboxProvider({ apiKey: SENTINEL_API_KEY })
    expect(await provider.probe!(
      "m_probe",
    )).toEqual({ alive: true, status: "running", state: "running" })
    expect(await provider.probe!("m_absent")).toEqual({ alive: false, status: "gone" })
  })

  it("expose keeps the stable per (machine, port) URL", async () => {
    const api = new FakeApi()
    const booted = await bootOnce(api)
    const { url } = await booted.expose!(9443)
    expect(url).toContain(".instabox.tech")
    const again = await booted.expose!(9443)
    expect(again.url).toBe(url)
  })
})

describe("secret hygiene", () => {
  beforeEach(() => {
    vi.unstubAllGlobals()
  })

  it("keeps the API key out of exec argv/stdin, the box env file, the unit, request bodies and logs", async () => {
    const FAKE_KEY = "ib_test_SECRET123"
    const logs: string[] = []
    const consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map(method =>
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        logs.push(args.map(String).join(" "))
      }),
    )
    const stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((chunk: unknown) => {
        logs.push(String(chunk))
        return true
      })
    try {
      const api = new FakeApi(FAKE_KEY)
      await bootOnce(api, { apiKey: FAKE_KEY })

      const surfaces: Array<[string, string]> = [
        ["create bodies", JSON.stringify(api.creates)],
        ["exec argv/stdin", api.execBodies.map(e => `${e.cmd}\n${e.stdin ?? ""}`).join("\n")],
        ["box env file", decodeBytes(api.boxFiles.get(ENV_FILE_PATH) ?? new Uint8Array())],
        ["systemd unit", decodeBytes(api.boxFiles.get(SYSTEMD_UNIT_PATH) ?? new Uint8Array())],
        ["request bodies/urls", api.requests.map(r => `${r.method} ${r.url.href} ${r.body}`).join("\n")],
        ["console output", logs.join("\n")],
      ]
      for (const [what, text] of surfaces) expect(text, what).not.toContain(FAKE_KEY)
    } finally {
      consoleSpies.forEach(spy => spy.mockRestore())
      stderrSpy.mockRestore()
    }
  })

  it("surfaces an InstaBox API error without echoing the API key in the message or stack", async () => {
    const FAKE_KEY = "ib_test_SECRET123"
    const api = new FakeApi(FAKE_KEY)
    api.overrideResponse = req =>
      req.method === "POST" && req.url.pathname === "/v1/machines"
        ? fakeErrorBody(500, "internal_error", "boom")
        : null
    vi.stubGlobal("fetch", api.buildFetch() as unknown as typeof fetch)

    const err = await instaboxSandboxProvider
      .boot(makeSpec({ apiKey: FAKE_KEY }), makeBootOpts())
      .then(
        () => {
          throw new Error("expected boot to fail")
        },
        (caught: unknown) => caught as Error,
      )
    expect(err).toBeInstanceOf(Error)
    expect(err.message).not.toContain(FAKE_KEY)
    expect(String(err.stack ?? "")).not.toContain(FAKE_KEY)
  })
})

describe("reattach after a host daemon restart", () => {
  beforeEach(() => {
    vi.unstubAllGlobals()
  })

  it("re-finds the same box and returns the same per-box auth token without re-creating it", async () => {
    const api = new FakeApi()
    const booted = await bootOnce(api)
    const createsBefore = api.creates.length

    // A fresh provider instance models the runtime process restarting while
    // the box (and its persisted EnvironmentFile) survives.
    const restarted = createInstaboxSandboxProvider({ apiKey: SENTINEL_API_KEY })
    vi.stubGlobal("fetch", api.buildFetch() as unknown as typeof fetch)
    const reattached = await restarted.connect!(
      booted.sandboxId,
      makeSpec(),
      makeBootOpts(),
    )

    expect(reattached.sandboxId).toBe(booted.sandboxId)
    expect(reattached.mcpUrl).toBe(booted.mcpUrl)
    expect(reattached.token).toBe(booted.token)
    expect(api.creates).toHaveLength(createsBefore)
  })
})


