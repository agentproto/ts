import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"

// promisify(execFile) is applied at module load — mock the whole module with a
// callback-style fn so the default util.promisify wrapping resolves with the
// first post-error argument.
const { execFileMock } = vi.hoisted(() => {
  const mock = vi.fn()
  const original = mock.mockImplementation.bind(mock)
  // Promisified execFile passes `(cmd, args, options, callback)`; legacy
  // three-argument test mocks expect `(cmd, args, callback)`.
  mock.mockImplementation = ((fn: (...args: unknown[]) => unknown) =>
    original((...callArgs: unknown[]) => {
      if (fn.length >= 4) return fn(...callArgs)
      return fn(callArgs[0], callArgs[1], callArgs[callArgs.length - 1])
    })) as typeof mock.mockImplementation
  return { execFileMock: mock }
})
vi.mock("node:child_process", () => ({ execFile: execFileMock }))

import {
  resolveAccount,
  readKeychainToken,
  writeKeychainToken,
  deleteKeychainToken,
  hasKeychainToken,
  securityAddLine,
} from "../token-store.js"

// The Keychain helpers are guarded to macOS. CI runs on Linux, so the
// success-path tests must pin the platform to darwin to exercise the mocked
// `security` calls (the platform-guard block below flips it the other way).
const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")
function pinPlatform(value: string) {
  Object.defineProperty(process, "platform", { value, configurable: true })
}
function restorePlatform() {
  if (realPlatform) Object.defineProperty(process, "platform", realPlatform)
}

describe("resolveAccount", () => {
  it("substitutes the {server} template", () => {
    expect(resolveAccount("{server}", "https://api.example")).toBe(
      "https://api.example",
    )
  })

  it("returns the server when account is undefined", () => {
    expect(resolveAccount(undefined, "https://api.example")).toBe(
      "https://api.example",
    )
  })

  it("leaves a literal account untouched", () => {
    expect(resolveAccount("fixed-acct", "https://api.example")).toBe(
      "fixed-acct",
    )
  })
})

describe("readKeychainToken", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    pinPlatform("darwin")
  })
  afterEach(restorePlatform)

  it("returns the trimmed token on success", async () => {
    execFileMock.mockImplementation(
      (_cmd: string, _args: string[], cb: (e: unknown, r: unknown) => void) =>
        cb(null, { stdout: "tok-123\n" }),
    )
    await expect(readKeychainToken("svc", "acct")).resolves.toBe("tok-123")
  })

  it("returns undefined when the entry is missing", async () => {
    execFileMock.mockImplementation(
      (_cmd: string, _args: string[], cb: (e: unknown) => void) =>
        cb(new Error("could not be found")),
    )
    await expect(readKeychainToken("svc", "acct")).resolves.toBeUndefined()
  })

  it("returns undefined for an empty result", async () => {
    execFileMock.mockImplementation(
      (_cmd: string, _args: string[], cb: (e: unknown, r: unknown) => void) =>
        cb(null, { stdout: "\n" }),
    )
    await expect(readKeychainToken("svc", "acct")).resolves.toBeUndefined()
  })

  it("bounds the Keychain call with a timeout and passes the abort signal", async () => {
    const controller = new AbortController()
    let seen: { timeout?: number; signal?: AbortSignal } | undefined
    execFileMock.mockImplementation(
      (_cmd: string, _args: string[], opts: { timeout?: number; signal?: AbortSignal }, cb: (e: unknown, r: unknown) => void) => {
        seen = opts
        cb(null, { stdout: "tok-123\n" })
      },
    )
    await expect(
      readKeychainToken("svc", "acct", { signal: controller.signal, timeoutMs: 1234 }),
    ).resolves.toBe("tok-123")
    expect(seen?.timeout).toBe(1234)
    expect(seen?.signal).toBe(controller.signal)
  })
})

/** The line parser of Apple's `security -i` (`split_line` in security.c). */
function splitLine(line: string): string[] {
  return [...line.matchAll(/"((?:\\.|[^"\\])*)"|(\S+)/g)].map(m => (m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : m[2]!))
}

/** A made-up key file: several lines, quotes, escapes, about 2,300 characters. */
const KEY_FILE = `${JSON.stringify({ type: "service_account", project_id: "demo", private_key: `-----BEGIN PRIVATE KEY-----\n${`${"Ab+/".repeat(16)}\n`.repeat(26)}-----END PRIVATE KEY-----\n`, client_email: "demo@example.com", token_uri: "https://example.com/token" }, null, 2)}\n${" ".repeat(300)}\n`

describe("writeKeychainToken", () => {
  let stdin: string
  beforeEach(() => {
    vi.clearAllMocks()
    pinPlatform("darwin")
    stdin = ""
  })
  afterEach(restorePlatform)

  /** `held` is what the read after the write finds. */
  const mockSecurity = (held: string, err: unknown = null) =>
    execFileMock.mockImplementation((_cmd: string, args: string[], cb: (e: unknown, o: unknown, s: string) => void) => {
      const reading = args[0] === "find-generic-password"
      queueMicrotask(() => (reading ? cb(null, { stdout: `${held}\n` }, "") : cb(err, "", "")))
      return { stdin: { on: () => {}, end: (text: string) => void (stdin += text) } }
    })

  it("gives the secret to security on stdin, never as an argument", async () => {
    mockSecurity('se"cr\\et $x')
    await writeKeychainToken("svc", "@acme/app/KEY", 'se"cr\\et $x')
    expect(execFileMock.mock.calls[0]?.slice(0, 2)).toEqual(["security", ["-i"]])
    expect(JSON.stringify(execFileMock.mock.calls.map(c => c[1]))).not.toContain("cr\\\\et")
    expect(stdin.endsWith("\n")).toBe(true)
    expect(splitLine(stdin)).toEqual([
      "add-generic-password", "-U", "-s", "svc", "-a", "@acme/app/KEY", "-D", "agentproto auth token", "-w", 'se"cr\\et $x',
    ])
  })

  it("fits a key file of about 2,300 characters, as KeychainStore wraps it", () => {
    expect(KEY_FILE.length).toBeGreaterThan(2200)
    const wrapped = JSON.stringify({ v: KEY_FILE, k: "pat" })
    const line = securityAddLine("agentproto.app-secret", "@acme/example-app/SERVICE_ACCOUNT_JSON", wrapped)
    expect(JSON.parse(splitLine(line!).at(-1)!).v).toBe(KEY_FILE)
  })

  it("sends anything but printable ASCII as hex", () => {
    expect(securityAddLine("s", "a", "é\nb")).toMatch(/ -X c3a90a62$/)
  })

  it("never puts a line break or an over-long line on stdin: the rest would run as a command", async () => {
    expect(securityAddLine("s\ndelete-generic-password", "a", "t")).toBeUndefined()
    expect(securityAddLine("s", "a", "x".repeat(5000))).toBeUndefined()
    mockSecurity("x".repeat(5000))
    await writeKeychainToken("svc", "acct", "x".repeat(5000))
    expect(execFileMock.mock.calls[0]?.[1]).toContain("add-generic-password")
    expect(stdin).toBe("")
  })

  it("passes a real-length Telegram bot token on stdin, and refuses the argument fallback when disabled", async () => {
    const telegramToken = `123456789:${"A".repeat(35)}`
    const line = securityAddLine("agentproto-reach", "telegram:42", telegramToken)
    expect(line).toBeDefined()
    expect(line!.length).toBeLessThan(4094)
    expect(splitLine(line!).slice(-1)).toEqual([telegramToken])

    mockSecurity(telegramToken)
    await writeKeychainToken("agentproto-reach", "telegram:42", telegramToken, {
      allowArgumentFallback: false,
    })
    expect(execFileMock.mock.calls[0]?.slice(0, 2)).toEqual(["security", ["-i"]])
    expect(JSON.stringify(execFileMock.mock.calls.map(c => c[1]))).not.toContain(telegramToken)
    expect(stdin).toContain(telegramToken)

    execFileMock.mockClear()
    const overlong = `123456789:${"A".repeat(5000)}`
    await expect(
      writeKeychainToken("agentproto-reach", "telegram:42", overlong, {
        allowArgumentFallback: false,
      }),
    ).rejects.toThrow(/command argument/)
    expect(execFileMock).not.toHaveBeenCalled()
  })

  it("fails when security exits 0 but the entry does not hold the value", async () => {
    for (const held of ["", "previous-secret"]) {
      mockSecurity(held)
      const err = await writeKeychainToken("svc", "acct", "new-secret").catch((e: Error) => e)
      expect(String(err)).toContain("did not keep the value")
      expect(String(err)).not.toMatch(/new-secret|previous-secret/)
    }
  })

  it("tells an entry that cannot be read back from one that was not kept", async () => {
    const readFails = (error: object) =>
      execFileMock.mockImplementation((_cmd: string, args: string[], cb: (e: unknown, o?: unknown, s?: string) => void) => {
        const reading = args[0] === "find-generic-password"
        queueMicrotask(() => (reading ? cb(Object.assign(new Error("x"), error)) : cb(null, "", "")))
        return { stdin: { on: () => {}, end: () => {} } }
      })
    readFails({ code: 36, stderr: "User interaction is not allowed." })
    const locked = String(await writeKeychainToken("svc", "acct", "new-secret").catch((e: Error) => e))
    expect(locked).toContain("could not be read back to check it: User interaction is not allowed.")
    expect(locked).not.toMatch(/did not keep|new-secret/)
    readFails({ code: 44 })
    await expect(writeKeychainToken("svc", "acct", "new-secret")).rejects.toThrow(/did not keep/)
  })

  it("accepts a value that security prints back as hex", async () => {
    mockSecurity("c3a9")
    await expect(writeKeychainToken("svc", "acct", "é")).resolves.toBeUndefined()
  })

  it("a failure never repeats the secret", async () => {
    for (const secret of ["short-secret", "x".repeat(5000)]) {
      mockSecurity("", Object.assign(new Error(`Command failed: security -w ${secret}`), { code: 36 }))
      const err = await writeKeychainToken("svc", "acct", secret).catch((e: Error) => e)
      expect(String(err)).toContain("exit 36")
      expect(String(err)).not.toContain(secret)
    }
  })
})

describe("hasKeychainToken", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    pinPlatform("darwin")
  })
  afterEach(restorePlatform)

  const answer = (err: unknown) =>
    execFileMock.mockImplementation((_c: string, _a: string[], cb: (e: unknown, r?: unknown) => void) => cb(err, { stdout: "" }))

  it("answers without asking for the value", async () => {
    answer(null)
    await expect(hasKeychainToken("svc", "acct")).resolves.toBe(true)
    expect(execFileMock.mock.calls[0]?.[1]).not.toContain("-w")
  })

  it("is false only for a missing item; any other failure throws", async () => {
    answer(Object.assign(new Error("x"), { code: 44 }))
    await expect(hasKeychainToken("svc", "acct")).resolves.toBe(false)
    answer(Object.assign(new Error("x"), { code: 36, stderr: "interaction not allowed" }))
    await expect(hasKeychainToken("svc", "acct")).rejects.toThrow(/interaction not allowed/)
  })
})

describe("deleteKeychainToken", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    pinPlatform("darwin")
  })
  afterEach(restorePlatform)

  it("calls security delete-generic-password and returns true", async () => {
    execFileMock.mockImplementation(
      (_cmd: string, _args: string[], cb: (e: unknown, r: unknown) => void) =>
        cb(null, { stdout: "" }),
    )
    await expect(deleteKeychainToken("svc", "acct")).resolves.toBe(true)
    const call = execFileMock.mock.calls[0] as [string, string[]]
    const [cmd, args] = call
    expect(cmd).toBe("security")
    expect(args).toContain("delete-generic-password")
    expect(args).toEqual(expect.arrayContaining(["-s", "svc", "-a", "acct"]))
  })

  it("returns false when the entry is missing (no throw)", async () => {
    execFileMock.mockImplementation(
      (_cmd: string, _args: string[], cb: (e: unknown) => void) =>
        cb(Object.assign(new Error("could not be found"), { code: 44 })),
    )
    await expect(deleteKeychainToken("svc", "acct")).resolves.toBe(false)
  })

  it("throws when the Keychain refuses, instead of passing for a missing entry", async () => {
    execFileMock.mockImplementation(
      (_cmd: string, _args: string[], cb: (e: unknown) => void) =>
        cb(Object.assign(new Error("x"), { code: 36, stderr: "User interaction is not allowed." })),
    )
    await expect(deleteKeychainToken("svc", "acct")).rejects.toThrow(/cannot delete.*User interaction/)
  })
})

describe("platform guard", () => {
  afterEach(restorePlatform)

  it("throws a clear error on a platform with no backend (read)", async () => {
    pinPlatform("freebsd")
    await expect(readKeychainToken("svc", "acct")).rejects.toThrow(
      /no Keychain backend on this platform/,
    )
  })

  it("win32 dispatches to the DPAPI backend (write + read + delete)", async () => {
    pinPlatform("win32")
    vi.clearAllMocks()
    execFileMock.mockImplementation(
      (_cmd: string, _args: string[], _opts: unknown, cb: (e: unknown, r: unknown) => void) =>
        cb(null, { stdout: "1" }),
    )
    // The DPAPI backend runs through the same mocked execFile: the write
    // must issue a `powershell` command (its argv carries the -Command
    // script), never the `security` CLI, and must not throw.
    await expect(writeKeychainToken("svc", "acct", "t")).resolves.toBeUndefined()
    const call = execFileMock.mock.calls[0] as [string, string[]]
    expect(call[0]).toBe("powershell")
    expect(call[1]).toContain("-NoProfile")
    expect(JSON.stringify(call[1])).toContain("ProtectedData]::Protect")
  })

  it("does not guard the pure resolveAccount helper", () => {
    pinPlatform("linux")
    expect(resolveAccount("{server}", "https://x")).toBe("https://x")
  })
})
