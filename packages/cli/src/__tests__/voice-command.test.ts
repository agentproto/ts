import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { runVoice } from "../commands/voice.js"

describe("agentproto voice", () => {
  let home: string
  let out: string[]
  let err: string[]
  let outSpy: ReturnType<typeof vi.spyOn>
  let errSpy: ReturnType<typeof vi.spyOn>
  const prevHome = process.env.AGENTPROTO_HOME

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "voice-cli-"))
    process.env.AGENTPROTO_HOME = home
    out = []
    err = []
    outSpy = vi.spyOn(process.stdout, "write").mockImplementation(((c: unknown) => {
      out.push(String(c))
      return true
    }) as any)
    errSpy = vi.spyOn(process.stderr, "write").mockImplementation(((c: unknown) => {
      err.push(String(c))
      return true
    }) as any)
  })

  afterEach(() => {
    outSpy.mockRestore()
    errSpy.mockRestore()
    vi.unstubAllGlobals()
    if (prevHome === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = prevHome
    delete process.env.TEST_VOICE_KEY
    fs.rmSync(home, { recursive: true, force: true })
  })

  it("prints usage on --help", async () => {
    expect(await runVoice(["--help"])).toBe(0)
    expect(out.join("")).toContain("agentproto voice")
    expect(out.join("")).toContain("setup <slug>")
  })

  it("returns 2 and usage on unknown subcommand", async () => {
    expect(await runVoice(["nope"])).toBe(2)
    expect(err.join("")).toContain("unknown subcommand")
  })

  it("returns 2 (not stack) on parse error", async () => {
    expect(await runVoice(["list", "--bogus"])).toBe(2)
    expect(err.join("")).toContain("ERR_PARSE_ARGS_UNKNOWN_OPTION")
    expect(err.join("")).toContain("Usage:")
  })

  it("refuses setup local with explanation", async () => {
    process.env.TEST_VOICE_KEY = "x"
    expect(await runVoice(["setup", "local", "--credential-env", "TEST_VOICE_KEY"])).toBe(2)
    expect(err.join("")).toContain("local")
    expect(err.join("").toLowerCase()).toContain("no api key")
  })

  it("rejects unknown slug", async () => {
    process.env.TEST_VOICE_KEY = "x"
    expect(await runVoice(["setup", "not-a-provider", "--credential-env", "TEST_VOICE_KEY"])).toBe(2)
    expect(err.join("")).toContain("unknown provider")
  })

  it("rejects extra positional args (secret-as-arg guard)", async () => {
    process.env.TEST_VOICE_KEY = "x"
    expect(await runVoice(["setup", "openai", "sk-secret-leak", "--credential-env", "TEST_VOICE_KEY"])).toBe(2)
    expect(err.join("").toLowerCase()).toContain("never be a command-line argument")
  })

  it("setup --credential-env stores key after successful access check and reports status", async () => {
    process.env.TEST_VOICE_KEY = "sk-test-123"
    const fetchMock = vi.fn().mockResolvedValue({ status: 200, ok: true })
    vi.stubGlobal("fetch", fetchMock)

    expect(await runVoice(["setup", "openai", "--credential-env", "TEST_VOICE_KEY", "--json"])).toBe(0)
    const payload = JSON.parse(out.join(""))
    expect(payload.ok).toBe(true)
    expect(payload.slug).toBe("openai")
    // status is "ready" when the provider module is installed, "supported" otherwise;
    // the credential is stored either way.
    expect(["ready", "supported", "available"]).toContain(payload.status)
    expect(payload.note).toBe("credential configured")

    // key stored in the file-backed store, not printed
    const credPath = path.join(home, "voice-creds", "openai.json")
    const stored = JSON.parse(fs.readFileSync(credPath, "utf8"))
    expect(stored.OPENAI_API_KEY).toBe("sk-test-123")
    expect(out.join("")).not.toContain("sk-test-123")

    // fetch was called (bounded check)
    expect(fetchMock).toHaveBeenCalledOnce()
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(String(url)).toContain("api.openai.com")
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer sk-test-123")
  })

  it("failed rotation keeps existing valid profile", async () => {
    process.env.TEST_VOICE_KEY = "sk-good"
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ status: 200, ok: true }))
    expect(await runVoice(["setup", "openai", "--credential-env", "TEST_VOICE_KEY"])).toBe(0)

    // Now rotate with a key that fails the access check
    process.env.TEST_VOICE_KEY = "sk-bad"
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ status: 401, ok: false }))
    out.length = 0
    err.length = 0
    expect(await runVoice(["setup", "openai", "--credential-env", "TEST_VOICE_KEY", "--json"])).toBe(1)
    const payload = JSON.parse(out.join(""))
    expect(payload.ok).toBe(false)
    expect(payload.keptExisting).toBe(true)
    expect(err.join("")).toContain("existing profile kept")

    const stored = JSON.parse(fs.readFileSync(path.join(home, "voice-creds", "openai.json"), "utf8"))
    expect(stored.OPENAI_API_KEY).toBe("sk-good")
  })

  it("setup --credential-file reads the key from a file", async () => {
    const keyFile = path.join(home, "key.txt")
    fs.writeFileSync(keyFile, "sk-from-file\n")
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ status: 200, ok: true }))
    expect(await runVoice(["setup", "groq", "--credential-file", keyFile, "--json"])).toBe(0)
    const payload = JSON.parse(out.join(""))
    expect(payload.ok).toBe(true)
    const stored = JSON.parse(fs.readFileSync(path.join(home, "voice-creds", "groq.json"), "utf8"))
    expect(stored.GROQ_API_KEY).toBe("sk-from-file")
  })

  it("treats 404/405 as inconclusive (does not store as verified)", async () => {
    process.env.TEST_VOICE_KEY = "sk-test"
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ status: 404, ok: false }))
    const code = await runVoice(["setup", "openai", "--credential-env", "TEST_VOICE_KEY", "--json"])
    const payload = JSON.parse(out.join(""))
    expect(code).toBe(1)
    expect(payload.ok).toBe(false)
    expect(payload.slug).toBe("openai")
    expect(String(payload.check?.detail ?? "")).toContain("inconclusive")
    // key must not have been stored
    expect(fs.existsSync(path.join(home, "voice-creds", "openai.json"))).toBe(false)
  })

  it("prefs shows defaults (empty) and --json shape", async () => {
    expect(await runVoice(["prefs", "--json"])).toBe(0)
    const payload = JSON.parse(out.join(""))
    expect(payload.path).toContain("voice-preferences.json")
    expect(payload.prefs).toEqual({})
  })

  it("status --json lists providers and shows configured slug", async () => {
    process.env.TEST_VOICE_KEY = "sk-test"
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ status: 200, ok: true }))
    expect(await runVoice(["setup", "groq", "--credential-env", "TEST_VOICE_KEY"])).toBe(0)
    out.length = 0
    expect(await runVoice(["status", "groq", "--json"])).toBe(0)
    const payload = JSON.parse(out.join(""))
    expect(payload[0].slug).toBe("groq")
    // status depends on whether the provider module is installed in the environment;
    // the credential was stored regardless.
    expect(["ready", "available", "supported"]).toContain(payload[0].status)
    const stored = JSON.parse(fs.readFileSync(path.join(home, "voice-creds", "groq.json"), "utf8"))
    expect(stored.GROQ_API_KEY).toBe("sk-test")
  })
})
