import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("../commands/_daemon-helpers.js", () => ({
  discoverDaemon: vi.fn(),
  httpGetJson: vi.fn(),
  httpPostJson: vi.fn(),
  printNoDaemonError: vi.fn(),
  describeDaemonError: (message: string) => message,
}))

vi.mock("../lib/setup-prompts.js", () => ({ promptString: vi.fn(), promptBoolean: vi.fn() }))

const helpers = await import("../commands/_daemon-helpers.js")
const prompts = await import("../lib/setup-prompts.js")
const { runReach } = await import("../commands/reach.js")

const discoverDaemon = vi.mocked(helpers.discoverDaemon)
const httpGetJson = vi.mocked(helpers.httpGetJson)
const httpPostJson = vi.mocked(helpers.httpPostJson)
const printNoDaemonError = vi.mocked(helpers.printNoDaemonError)
const promptString = vi.mocked(prompts.promptString)
const promptBoolean = vi.mocked(prompts.promptBoolean)

describe("agentproto reach", () => {
  let out: string[]
  let err: string[]
  let spies: Array<{ mockRestore(): void }>
  let stdinTTY: PropertyDescriptor | undefined
  let stdoutTTY: PropertyDescriptor | undefined

  const setTTY = (stdin: boolean, stdout: boolean): void => {
    Object.defineProperty(process.stdin, "isTTY", { value: stdin, configurable: true })
    Object.defineProperty(process.stdout, "isTTY", { value: stdout, configurable: true })
  }

  beforeEach(() => {
    out = []
    err = []
    stdinTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY")
    stdoutTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY")
    spies = [
      vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
        out.push(String(chunk))
        return true
      }) as never),
      vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
        err.push(String(chunk))
        return true
      }) as never),
    ]
    discoverDaemon.mockResolvedValue({ found: { url: "http://127.0.0.1:18790", token: "tok" }, stale: [] })
  })

  afterEach(() => {
    for (const spy of spies) spy.mockRestore()
    if (stdinTTY) Object.defineProperty(process.stdin, "isTTY", stdinTTY)
    else delete (process.stdin as { isTTY?: boolean }).isTTY
    if (stdoutTTY) Object.defineProperty(process.stdout, "isTTY", stdoutTTY)
    else delete (process.stdout as { isTTY?: boolean }).isTTY
    vi.resetAllMocks()
  })

  it("refuses a connect without a terminal before reading any proof", async () => {
    setTTY(false, false)
    const code = await runReach(["connect", "telegram"])
    expect(code).toBe(2)
    expect(err.join("")).toContain("terminal")
    expect(promptString).not.toHaveBeenCalled()
    expect(httpPostJson).not.toHaveBeenCalled()
  })

  it("uses the masked prompt, prints the one-time code and reports the test answer", async () => {
    setTTY(true, true)
    promptString.mockResolvedValue("secret-bot-token")
    const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString()
    httpPostJson.mockResolvedValue({
      id: "abc.1234",
      kind: "telegram",
      pairingCode: "654321",
      expiresAt,
      bot: { id: "42", username: "my_bot" },
      storage: { id: "macos-keychain", label: "macOS Keychain (security)", osEncrypted: true },
    })
    httpGetJson
      .mockResolvedValueOnce({ id: "abc.1234", status: "paired", test: { state: "waiting" } })
      .mockResolvedValueOnce({
        id: "abc.1234",
        status: "completed",
        connectionId: "rc_1",
        test: { state: "answered", answer: "confirm", answeredAt: new Date().toISOString() },
      })

    const code = await runReach(["connect", "telegram"])
    expect(code).toBe(0)
    expect(promptString).toHaveBeenCalledWith(expect.stringContaining("Telegram"), { masked: true })
    expect(httpPostJson).toHaveBeenCalledWith(
      "http://127.0.0.1:18790/reach/connect",
      { kind: "telegram", proof: "secret-bot-token" },
      "tok",
      expect.objectContaining({ signal: expect.anything() }),
    )
    expect(httpGetJson).toHaveBeenCalledWith(
      "http://127.0.0.1:18790/reach/connect/abc.1234",
      expect.objectContaining({ token: "tok" }),
    )
    const text = out.join("")
    expect(text).toContain("654321")
    expect(text).toContain("one-time bearer code")
    expect(text).toContain("keep it private")
    expect(text).toContain("Press a button on the test card")
    expect(text).toContain("Test card answered: confirm")
    expect(text).toContain("Connection rc_1 saved.")
    expect(out.join("") + err.join("")).not.toContain("secret-bot-token")
  })

  it("asks about plaintext storage with default no and generates no code when declined", async () => {
    setTTY(true, true)
    promptString.mockResolvedValue("secret-bot-token")
    httpPostJson.mockRejectedValueOnce(
      new Error('HTTP 409: {"error":"plaintext_storage_required","message":"plaintext storage must be accepted"}'),
    )
    promptBoolean.mockResolvedValue(false)
    const code = await runReach(["connect", "telegram"])
    expect(code).toBe(1)
    expect(promptBoolean).toHaveBeenCalledWith(expect.stringContaining("unencrypted"), false)
    expect(httpPostJson).toHaveBeenCalledTimes(1)
    expect(out.join("")).not.toContain("pairing code")
    expect(err.join("")).toContain("plaintext storage declined")
  })

  it("retries with explicit plaintext consent after the terminal answer, or with the dedicated flag", async () => {
    setTTY(true, true)
    promptString.mockResolvedValue("secret-bot-token")
    const initial = {
      id: "abc.1234",
      kind: "telegram",
      pairingCode: "654321",
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      bot: { id: "42" },
    }
    httpPostJson
      .mockRejectedValueOnce(
        new Error('HTTP 409: {"error":"plaintext_storage_required","message":"plaintext storage must be accepted"}'),
      )
      .mockResolvedValueOnce(initial)
    promptBoolean.mockResolvedValue(true)
    httpGetJson.mockResolvedValue({
      id: "abc.1234",
      status: "completed",
      connectionId: "rc_1",
      test: { state: "answered", answer: "confirm" },
    })
    expect(await runReach(["connect", "telegram"])).toBe(0)
    expect(promptBoolean).toHaveBeenCalledWith(expect.stringContaining("unencrypted"), false)
    expect(httpPostJson).toHaveBeenNthCalledWith(
      2,
      "http://127.0.0.1:18790/reach/connect",
      { kind: "telegram", proof: "secret-bot-token", acceptPlaintextStorage: true },
      "tok",
      expect.objectContaining({ signal: expect.anything() }),
    )

    out.length = 0
    err.length = 0
    httpPostJson.mockReset().mockResolvedValue(initial)
    httpGetJson.mockReset().mockResolvedValue({
      id: "abc.1234",
      status: "completed",
      connectionId: "rc_1",
      test: { state: "answered", answer: "confirm" },
    })
    promptBoolean.mockReset()
    expect(await runReach(["connect", "telegram", "--accept-plaintext-storage"])).toBe(0)
    expect(promptBoolean).not.toHaveBeenCalled()
    expect(httpPostJson).toHaveBeenCalledWith(
      "http://127.0.0.1:18790/reach/connect",
      { kind: "telegram", proof: "secret-bot-token", acceptPlaintextStorage: true },
      "tok",
      expect.objectContaining({ signal: expect.anything() }),
    )
  })

  it("tells the user to rerun the command for a new code after bind_locked", async () => {
    setTTY(true, true)
    promptString.mockResolvedValue("secret-bot-token")
    httpPostJson.mockResolvedValue({
      id: "abc.1234",
      kind: "telegram",
      pairingCode: "654321",
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      bot: { id: "42" },
    })
    httpGetJson.mockResolvedValue({ id: "abc.1234", status: "failed", error: "bind_locked" })
    expect(await runReach(["connect", "telegram"])).toBe(1)
    expect(err.join("")).toContain("run the command again to get a new code")
  })

  it("reports a daemon restart while waiting for the connect progress", async () => {
    setTTY(true, true)
    promptString.mockResolvedValue("secret-bot-token")
    httpPostJson.mockResolvedValue({
      id: "abc.1234",
      kind: "telegram",
      pairingCode: "654321",
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      bot: { id: "42" },
    })
    httpGetJson.mockResolvedValue({
      id: "abc.1234",
      status: "failed",
      error: "daemon_restarted",
    })

    const code = await runReach(["connect", "telegram"])
    expect(code).toBe(1)
    expect(err.join("")).toContain("daemon restarted")
    expect(err.join("")).toContain("agentproto reach connect")
    expect(out.join("")).toContain("654321")
  })

  it("prints connection status with its real storage backend and state", async () => {
    httpGetJson.mockResolvedValue({
      connections: [
        {
          id: "rc_1",
          kind: "telegram",
          bot: { id: "42", username: "my_bot" },
          chatId: "777",
          senderId: "777",
          storage: { id: "linux-file", label: "0600 file under ~/.agentproto/keychain-file (no OS-level encryption)", osEncrypted: false },
          state: "poll_conflict",
          error: "poll_conflict",
          lastTest: { testId: "t1", status: "completed", answer: "confirm", answeredAt: "2026-01-01T00:00:00.000Z" },
        },
      ],
    })
    const code = await runReach(["status"])
    expect(code).toBe(0)
    expect(httpGetJson).toHaveBeenCalledWith(
      "http://127.0.0.1:18790/reach/connections",
      expect.objectContaining({ token: "tok" }),
    )
    const text = out.join("")
    expect(text).toContain("rc_1")
    expect(text).toContain("@my_bot")
    expect(text).toContain("unencrypted")
    expect(text).toContain("poll_conflict")
    expect(text).toContain('last test: completed "confirm"')

    out.length = 0
    const jsonCode = await runReach(["status", "--json"])
    expect(jsonCode).toBe(0)
    expect(JSON.parse(out.join(""))).toMatchObject({ connections: [{ id: "rc_1", state: "poll_conflict" }] })
  })

  it("dispatches a test command to the connection route and reports the answer or restart", async () => {
    const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString()
    httpPostJson.mockResolvedValue({
      id: "def.5678",
      connectionId: "rc_1",
      kind: "telegram",
      expiresAt,
    })
    httpGetJson.mockResolvedValueOnce({
      id: "def.5678",
      status: "completed",
      connectionId: "rc_1",
      test: { state: "answered", answer: "dismiss" },
    })
    expect(await runReach(["test", "rc_1"])).toBe(0)
    expect(httpPostJson).toHaveBeenCalledWith(
      "http://127.0.0.1:18790/reach/connections/rc_1/test",
      {},
      "tok",
      expect.objectContaining({ signal: expect.anything() }),
    )
    expect(out.join("")).toContain("Test card answered: dismiss")

    out.length = 0
    err.length = 0
    httpGetJson.mockResolvedValueOnce({
      id: "def.5678",
      status: "failed",
      error: "daemon_restarted",
    })
    expect(await runReach(["test", "rc_1"])).toBe(1)
    expect(err.join("")).toContain("daemon restarted")
    expect(err.join("")).toContain("agentproto reach test <id>")
  })

  it("does not claim a test card was sent when the daemon refuses to start the test", async () => {
    httpPostJson.mockRejectedValue(
      new Error('HTTP 502: {"error":"send_failed","message":"the test card could not be sent"}'),
    )
    expect(await runReach(["test", "rc_1"])).toBe(1)
    expect(out.join("")).not.toContain("Test card sent")
    expect(err.join("")).toContain("send_failed")
  })

  it("prints no-daemon errors for status and test", async () => {
    discoverDaemon.mockResolvedValue({ found: null, stale: [] })
    expect(await runReach(["status"])).toBe(2)
    expect(printNoDaemonError).toHaveBeenCalled()
    expect(await runReach(["test", "rc_1"])).toBe(2)
    expect(httpPostJson).not.toHaveBeenCalled()
  })
})
