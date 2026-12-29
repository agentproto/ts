/**
 * A login followed without a terminal: the steps a client sees, what is never
 * shown, and when an existing login is left alone. No real login program runs;
 * the last block runs small node scripts to exercise the real process handling.
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { LoginOperations, loginEnv, type LoginChild } from "../login-operation.js"
import { addAuthProfile } from "../profile-store.js"
import {
  isHeadlessHost,
  registerReauthAdapter,
  unregisterReauthAdapter,
  type HeadlessLoginPlan,
  type ParentAccountInfo,
  type ReauthAdapter,
} from "../reauth.js"

const LIFETIME = 60_000
let home: string
let prevHome: string | undefined
let parent: ParentAccountInfo
let children: FakeChild[]
let ops: LoginOperations

class FakeChild implements LoginChild {
  signals: string[] = []
  written: string[] = []
  write(line: string) {
    this.written.push(line)
  }
  print: (text: string) => void = () => {}
  end: Parameters<LoginChild["onEnd"]>[0] = () => {}
  onOutput(l: (text: string) => void) {
    this.print = l
  }
  onEnd(l: Parameters<LoginChild["onEnd"]>[0]) {
    this.end = l
  }
  kill(signal: string) {
    this.signals.push(signal)
  }
}

const plan = (over: Partial<HeadlessLoginPlan> = {}): HeadlessLoginPlan => ({
  command: "fake-cli",
  args: ["login"],
  description: "fake-cli login",
  lifetimeMs: LIFETIME,
  readPrompt: o => {
    const m = /go to (https:\S+) code (\S+)\n/.exec(o)
    return m ? { url: m[1]!, userCode: m[2]!, instructions: "enter it" } : undefined
  },
  readFailure: o => (o.includes("404") ? { code: "device_code_disabled", message: "turn it on" } : undefined),
  ...over,
})

function adapter(over: Partial<ReauthAdapter> = {}): ReauthAdapter {
  return {
    source: "codex",
    aliases: ["openai"],
    displayName: "Codex",
    inspect: async () => ({ ...parent }),
    plan: () => ({ kind: "manual", instructions: "" }),
    headless: () => plan(),
    verify: async () => ({ status: "verified", checked: ["stored"], notChecked: ["accepted"], problems: [], sideEffects: [], parent }),
    ...over,
  }
}

const settle = () => new Promise(r => setImmediate(r))

beforeEach(() => {
  prevHome = process.env.HOME
  home = mkdtempSync(join(tmpdir(), "login-op-"))
  process.env.HOME = home
  parent = { loggedIn: false }
  children = []
  ops = new LoginOperations({
    spawn: () => {
      const c = new FakeChild()
      children.push(c)
      return c
    },
  })
  registerReauthAdapter(adapter())
})
afterEach(() => {
  unregisterReauthAdapter("codex")
  vi.useRealTimers()
  if (prevHome === undefined) delete process.env.HOME
  else process.env.HOME = prevHome
  rmSync(home, { recursive: true, force: true })
})

describe("steps", () => {
  it("starting, waiting with the link and code, then succeeded with the account and without the code", async () => {
    const { id, state } = await ops.start("openai")
    expect(state).toBe("starting")
    children[0]!.print("go to https://login.example.test ")
    expect(ops.get(id).state).toBe("starting")
    children[0]!.print("code \u001b[94mFAKE-CODE1\u001b[0m\n")
    const waiting = ops.get(id)
    expect(waiting).toMatchObject({ state: "waiting", prompt: { url: "https://login.example.test", userCode: "FAKE-CODE1" } })
    expect(Date.parse(waiting.expiresAt!) - Date.now()).toBeGreaterThan(LIFETIME - 5_000)

    parent = { loggedIn: true, id: "acct_1", fingerprint: "digest" }
    children[0]!.end({ exitCode: 0 })
    await settle()
    const done = ops.get(id)
    expect(done).toMatchObject({
      state: "succeeded",
      result: { account: { id: "acct_1" }, loginExpiresAt: null, checked: ["stored"], notChecked: ["accepted"] },
    })
    expect(JSON.stringify(done)).not.toMatch(/FAKE-CODE1|digest/)
  })

  it("a refused device code is named, and the program's own output is not relayed", async () => {
    const { id } = await ops.start("codex")
    children[0]!.print("error 404 secret-looking-text")
    children[0]!.end({ exitCode: 1 })
    expect(ops.get(id)).toMatchObject({ state: "failed", error: { code: "device_code_disabled", message: "turn it on" } })
    expect(JSON.stringify(ops.list())).not.toContain("secret-looking-text")
  })

  it("an unknown failure gives the exit code, not the output", async () => {
    const { id } = await ops.start("codex")
    children[0]!.print("weird secret-looking-text")
    children[0]!.end({ exitCode: 7 })
    expect(ops.get(id).error).toMatchObject({ code: "login_failed", message: expect.stringContaining("exit code 7") })
    expect(ops.get(id).error!.message).not.toContain("secret-looking-text")
  })

  it("a login that finishes but does not verify is failed, with the reason", async () => {
    registerReauthAdapter(
      adapter({
        verify: async () => ({ status: "failed", checked: [], notChecked: [], problems: ["a different account"], sideEffects: [] }),
      }),
    )
    const { id } = await ops.start("codex")
    children[0]!.end({ exitCode: 0 })
    await settle()
    expect(ops.get(id)).toMatchObject({ state: "failed", error: { code: "verification_failed", message: "a different account" } })
  })

  it("tells listeners once when a login is over, even if one of them fails", async () => {
    const seen: string[] = []
    ops.onFinished(() => {
      throw new Error("listener")
    })
    const stop = ops.onFinished(l => seen.push(l.state))
    ops.cancel((await ops.start("codex")).id)
    children[0]!.end({ exitCode: null })
    stop()
    ops.cancel((await ops.start("codex")).id)
    expect(seen).toEqual(["cancelled"])
  })

  it("cancel stops the program and drops the code; what it prints or returns afterwards changes nothing", async () => {
    const { id } = await ops.start("codex")
    children[0]!.print("go to https://login.example.test code FAKE-CODE1\n")
    expect(ops.cancel(id)).toMatchObject({ state: "cancelled" })
    expect(ops.get(id).prompt).toBeUndefined()
    expect(children[0]!.signals).toEqual(["SIGTERM"])
    children[0]!.print("go to https://login.example.test code FAKE-CODE2\n")
    children[0]!.end({ exitCode: 0 })
    await settle()
    expect(ops.get(id).state).toBe("cancelled")
  })

  it("expires when nobody completes it, and stops the program for good", async () => {
    vi.useFakeTimers()
    const { id } = await ops.start("codex")
    children[0]!.print("go to https://login.example.test code FAKE-CODE1\n")
    vi.advanceTimersByTime(LIFETIME + 15_000)
    expect(ops.get(id)).toMatchObject({ state: "expired", error: { code: "expired" } })
    vi.advanceTimersByTime(5_000)
    expect(children[0]!.signals).toEqual(["SIGTERM", "SIGKILL"])
  })
})

it("the time limit does not cut short the check of a login that was completed", async () => {
  let done = () => {}
  registerReauthAdapter(
    adapter({
      verify: () => new Promise(r => (done = () => r({ status: "verified", checked: ["stored"], notChecked: [], problems: [], sideEffects: [] }))),
    }),
  )
  vi.useFakeTimers()
  const { id } = await ops.start("codex")
  children[0]!.end({ exitCode: 0 })
  vi.advanceTimersByTime(LIFETIME * 2)
  expect(ops.get(id).state).toBe("verifying")
  vi.useRealTimers()
  done()
  await settle()
  expect(ops.get(id).state).toBe("succeeded")
})

describe("a login made aside", () => {
  let calls: string[]
  let installs: () => Promise<string[]>
  beforeEach(() => {
    calls = []
    installs = async () => ["open to others"]
    registerReauthAdapter(
      adapter({
        headless: target =>
          plan({
            stage: async () => ({
              target: { ...target, codexHome: "/aside" },
              env: { CODEX_HOME: "/aside" },
              install: async ({ replace }) => (calls.push(`install ${replace}`), installs()),
              discard: async () => void calls.push("discard"),
            }),
          }),
        verify: async t => (
          calls.push(`verify ${t.codexHome}`),
          { status: "verified", checked: [], notChecked: [], problems: [], sideEffects: [], parent }
        ),
      }),
    )
  })

  it("is checked aside, then put in place, then cleaned up", async () => {
    parent = { loggedIn: true }
    const { id } = await ops.start("codex", { replace: true })
    children[0]!.end({ exitCode: 0 })
    await settle()
    expect(calls).toEqual(["verify /aside", "install true", "discard"])
    expect(ops.get(id)).toMatchObject({ state: "succeeded", result: { sideEffects: ["open to others"] } })
  })

  it("cancelled, expired, failed or refused by the check: never put in place", async () => {
    const cancelled = await ops.start("codex")
    ops.cancel(cancelled.id)
    // The program had just finished: its login is dropped all the same.
    children[0]!.end({ exitCode: 0 })
    await settle()
    await ops.start("codex")
    children[1]!.end({ exitCode: 1 })
    await settle()
    expect(calls).toEqual(["discard", "discard"])
  })

  it("a login that cannot be put in place is failed, and says that nothing changed", async () => {
    installs = async () => {
      throw new Error("EXDEV /private/path")
    }
    const { id } = await ops.start("codex")
    children[0]!.end({ exitCode: 0 })
    await settle()
    expect(ops.get(id)).toMatchObject({ state: "failed", error: { code: "verification_failed", message: expect.stringMatching(/unchanged/) } })
    expect(ops.get(id).error!.message).not.toContain("/private/path")
    expect(calls.at(-1)).toBe("discard")
  })
})

describe("a login that waits for a code brought back from the page", () => {
  beforeEach(() => {
    registerReauthAdapter(
      adapter({
        headless: () =>
          plan({
            readInput: t => (t.startsWith("FAKE-") ? t : undefined),
            readFailure: o => (o.includes("refused") ? { code: "code_refused", message: "start again" } : undefined),
          }),
      }),
    )
  })
  const waiting = async () => {
    const { id } = await ops.start("codex")
    children.at(-1)!.print("go to https://login.example.test code -\n")
    return id
  }

  it("the code goes to the program once and is never shown again", async () => {
    const id = await waiting()
    const sending = ops.submit(id, "  FAKE-PASTED\n")
    // Taken once, even while the first one is still on its way.
    await expect(ops.submit(id, "FAKE-PASTED")).rejects.toMatchObject({ code: "input_not_expected" })
    const sent = await sending
    expect(sent.state).toBe("confirming")
    expect(sent.prompt).toBeUndefined()
    expect(sent.expiresAt).toBeUndefined()
    expect(children[0]!.written).toEqual(["FAKE-PASTED"])
    children[0]!.end({ exitCode: 0 })
    await settle()
    expect(ops.get(id).state).toBe("succeeded")
    expect(JSON.stringify(ops.list())).not.toContain("FAKE-PASTED")
  })

  it("something else than a code is refused without quoting it, and the login keeps waiting", async () => {
    const id = await waiting()
    for (const bad of ["nope-secret", "", "FAKE-a\nFAKE-b", "FAKE-\u0003", `FAKE-${"x".repeat(5000)}`]) {
      let error: Error | undefined
      try {
        await ops.submit(id, bad)
      } catch (e) {
        error = e as Error
      }
      expect(error).toMatchObject({ code: "invalid_input" })
      if (bad) expect(error!.message).not.toContain(bad)
    }
    expect(children[0]!.written).toEqual([])
    expect(ops.get(id).state).toBe("waiting")
  })

  it("a code the provider refuses is named", async () => {
    const id = await waiting()
    await ops.submit(id, "FAKE-OLD")
    children[0]!.print("refused")
    children[0]!.end({ exitCode: 1 })
    expect(ops.get(id)).toMatchObject({ state: "failed", error: { code: "code_refused" } })
  })

  it("an access stored while waiting is not replaced: the code is not used", async () => {
    for (const stored of [{ loggedIn: true, fingerprint: "other" }, { loggedIn: false, occupied: true }]) {
      parent = { loggedIn: false }
      const id = await waiting()
      parent = stored
      expect(await ops.submit(id, "FAKE-1")).toMatchObject({ state: "failed", error: { code: "login_exists" } })
      const child = children.at(-1)!
      expect(child.written).toEqual([])
      expect(child.signals).toEqual(["SIGTERM"])
      child.end({ exitCode: null })
      await settle()
    }
    parent = { loggedIn: true, fingerprint: "old" }
    const { id } = await ops.start("codex", { replace: true })
    children.at(-1)!.print("go to https://login.example.test code -\n")
    await ops.submit(id, "FAKE-1")
    expect(children.at(-1)!.written).toEqual(["FAKE-1"])
  })

  it("cancelled before the code is handed over: the code is not used", async () => {
    const id = await waiting()
    const sending = ops.submit(id, "FAKE-1")
    expect(ops.cancel(id).state).toBe("cancelled")
    expect((await sending).state).toBe("cancelled")
    expect(children[0]!.written).toEqual([])
  })

  it("cancelled once the code is handed over: the end says what got stored", async () => {
    const first = await waiting()
    await ops.submit(first, "FAKE-1")
    expect(ops.cancel(first).state).toBe("confirming")
    ops.cancel(first)
    expect(children[0]!.signals).toEqual(["SIGTERM"])
    children[0]!.end({ exitCode: null })
    await settle()
    expect(ops.get(first).state).toBe("cancelled")

    const second = await waiting()
    await ops.submit(second, "FAKE-2")
    ops.cancel(second)
    parent = { loggedIn: true, id: "acct_1", fingerprint: "new" }
    children[1]!.end({ exitCode: null })
    await settle()
    expect(ops.get(second)).toMatchObject({
      state: "succeeded",
      result: { account: { id: "acct_1" }, sideEffects: [expect.stringMatching(/already been stored when it was cancelled/)] },
    })
  })

  it("out of time once the code is handed over: expired, unless the login got stored", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    for (const [i, stored] of [false, true].entries()) {
      parent = { loggedIn: false }
      const id = await waiting()
      await ops.submit(id, "FAKE-1")
      vi.advanceTimersByTime(LIFETIME + 20_000)
      if (stored) parent = { loggedIn: true, fingerprint: "new" }
      children[i]!.end({ exitCode: null })
      await settle()
      expect(ops.get(id)).toMatchObject(stored ? { state: "succeeded" } : { state: "expired", error: { code: "expired" } })
    }
  })

  it("no code is taken by a login that does not ask for one, or before the link is there", async () => {
    const { id } = await ops.start("codex")
    await expect(ops.submit(id, "FAKE-1")).rejects.toMatchObject({ code: "input_not_expected" })
    children[0]!.end({ exitCode: 1 })
    registerReauthAdapter(adapter())
    const other = await waiting()
    await expect(ops.submit(other, "FAKE-1")).rejects.toMatchObject({ code: "input_not_expected" })
  })
})

describe("what start refuses", () => {
  it("something stored that cannot be read is not an absence", async () => {
    parent = { loggedIn: false, occupied: true, note: "closed file" }
    await expect(ops.start("codex")).rejects.toMatchObject({ code: "login_exists", message: expect.stringContaining("closed file") })
    expect(children).toHaveLength(0)
    await expect(ops.start("codex", { replace: true })).resolves.toMatchObject({ state: "starting" })
  })

  it("a second login while the first one is being checked", async () => {
    let done = () => {}
    registerReauthAdapter(
      adapter({ verify: () => new Promise(r => (done = () => r({ status: "verified", checked: [], notChecked: [], problems: [], sideEffects: [] }))) }),
    )
    await ops.start("codex")
    children[0]!.end({ exitCode: 0 })
    await settle()
    await expect(ops.start("codex", { replace: true })).rejects.toMatchObject({ code: "login_in_progress" })
    done()
    await settle()
    await expect(ops.start("codex", { replace: true })).resolves.toMatchObject({ state: "starting" })
  })

  it("an existing login is left alone unless replacing it is asked for", async () => {
    parent = { loggedIn: true, id: "acct_1" }
    await expect(ops.start("codex")).rejects.toMatchObject({ code: "login_exists" })
    expect(children).toHaveLength(0)
    await expect(ops.start("codex", { replace: true })).resolves.toMatchObject({ state: "starting" })
  })

  it("two logins at the same place, even started together; another Codex home is independent", async () => {
    // Either may come first: each reads the profile store before it takes the place.
    const results = await Promise.allSettled([ops.start("codex"), ops.start("codex")])
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1)
    expect(results.find(r => r.status === "rejected")).toMatchObject({ reason: { code: "login_in_progress" } })
    expect(children).toHaveLength(1)
    await expect(ops.start("codex", { codexHome: join(home, "other") })).resolves.toMatchObject({ codexHome: join(home, "other") })
  })

  it("the same directory spelled another way is the same place", async () => {
    mkdirSync(join(home, "work"))
    symlinkSync(join(home, "work"), join(home, "link"))
    vi.stubEnv("CODEX_HOME", "")
    await expect(ops.start("codex", { codexHome: join(home, "work") })).resolves.toMatchObject({ state: "starting" })
    for (const codexHome of ["~/work", `${home}/x/../work/`, join(home, "link")]) {
      await expect(ops.start("codex", { codexHome })).rejects.toMatchObject({ code: "login_in_progress" })
    }
    await ops.start("codex")
    await expect(ops.start("codex", { codexHome: "~/.codex" })).rejects.toMatchObject({ code: "login_in_progress" })
    vi.unstubAllEnvs()
  })

  it("also before the directory exists, through a symlinked parent", async () => {
    mkdirSync(join(home, "real"))
    symlinkSync(join(home, "real"), join(home, "link"))
    await ops.start("codex", { codexHome: join(home, "link", "new") })
    await expect(ops.start("codex", { codexHome: join(home, "real", "new") })).rejects.toMatchObject({ code: "login_in_progress" })
  })

  it("a relative Codex home is refused before anything runs", async () => {
    await expect(ops.start("codex", { codexHome: "work" })).rejects.toMatchObject({ code: "invalid_target" })
    expect(children).toHaveLength(0)
  })

  it("a cancelled login still blocks its place until its program is gone", async () => {
    const { id } = await ops.start("codex")
    ops.cancel(id)
    await expect(ops.start("codex")).rejects.toMatchObject({ code: "login_in_progress" })
    children[0]!.end({ exitCode: null })
    expect(children[0]!.signals.at(-1)).toBe("SIGKILL")
    await settle()
    await expect(ops.start("codex")).resolves.toMatchObject({ state: "starting" })
  })

  it("an unknown name, a stored key, a source without a headless login, a home that does not apply", async () => {
    await addAuthProfile({ id: "key", endpoint: "openai", method: "api-key", credentialRef: "slot" })
    await addAuthProfile({ id: "work", endpoint: "openai", method: "oauth-bearer", source: "codex", codexHome: "/h/work" })
    await expect(ops.start("nope")).rejects.toMatchObject({ code: "unknown_target" })
    await expect(ops.start("key")).rejects.toMatchObject({ code: "unknown_target" })
    await expect(ops.start("work", { codexHome: "/h/x" })).rejects.toMatchObject({ code: "invalid_target" })
    await expect(ops.start("work")).resolves.toMatchObject({ profile: "work", codexHome: "/h/work" })
    registerReauthAdapter(adapter({ headless: undefined }))
    await expect(ops.start("codex")).rejects.toMatchObject({ code: "headless_unsupported" })
    expect(() => ops.get("login_nope")).toThrow(/no login operation/)
  })
})

describe.skipIf(process.platform === "win32")("with a real process", () => {
  const node = (script: string, over: Partial<HeadlessLoginPlan> = {}) =>
    registerReauthAdapter(adapter({ headless: () => plan({ command: process.execPath, args: ["-e", script], ...over }) }))
  const until = (id: string, state: string) => vi.waitFor(() => expect(real.get(id).state).toBe(state), { timeout: 10_000 })
  let real: LoginOperations
  beforeEach(() => {
    real = new LoginOperations()
  })

  it("creates the login directory owner-only and does not pass provider keys on", async () => {
    vi.stubEnv("OPENAI_API_KEY", "FAKE-KEY")
    const dir = join(home, "new", "codex")
    node('process.exit(process.env.OPENAI_API_KEY ? 3 : process.env.CODEX_HOME ? 0 : 4)', { env: { CODEX_HOME: dir }, ensureDir: dir })
    const { id } = await real.start("codex")
    await until(id, "succeeded")
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    vi.unstubAllEnvs()
  })

  it("cancel also stops the program behind a launcher", async () => {
    const pidFile = join(home, "pid")
    const inner = `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); console.log("go to https://x.test code A-1"); setInterval(()=>{},1e3)`
    node(`require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(inner)}], { stdio: "inherit" })`)
    const { id } = await real.start("codex")
    await until(id, "waiting")
    expect(existsSync(pidFile)).toBe(true)
    const pid = Number((await import("node:fs")).readFileSync(pidFile, "utf8"))
    real.cancel(id)
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 10_000 })
  })

  it("the program reads the code on its stdin", async () => {
    node(
      'console.log("go to https://x.test code -"); require("readline").createInterface({ input: process.stdin }).once("line", l => process.exit(l === "FAKE-IN" ? 0 : 9))',
      { readInput: t => t },
    )
    const { id } = await real.start("codex")
    await until(id, "waiting")
    await real.submit(id, "FAKE-IN")
    await until(id, "succeeded")
  })

  it("a program that is not installed is said so", async () => {
    registerReauthAdapter(adapter({ headless: () => plan({ command: "agentproto-no-such-program" }) }))
    const { id } = await real.start("codex")
    await until(id, "failed")
    expect(real.get(id).error!.code).toBe("program_missing")
  })
})

describe("environment", () => {
  it("only known-harmless variables reach the login program", () => {
    expect(loginEnv({ PATH: "/bin", LC_ALL: "C", https_proxy: "p", OPENAI_API_KEY: "k", AGENTPROTO_TOKEN: "t", X: undefined })).toEqual({
      PATH: "/bin",
      LC_ALL: "C",
      https_proxy: "p",
    })
  })

  it("headless: SSH anywhere, Linux without a display; never a desktop", () => {
    expect(isHeadlessHost({ platform: "linux", env: {} })).toBe(true)
    expect(isHeadlessHost({ platform: "darwin", env: { SSH_CONNECTION: "x" } })).toBe(true)
    expect(isHeadlessHost({ platform: "linux", env: { DISPLAY: ":0" } })).toBe(false)
    expect(isHeadlessHost({ platform: "linux", env: { WSL_DISTRO_NAME: "Ubuntu" } })).toBe(false)
    expect(isHeadlessHost({ platform: "darwin", env: {} })).toBe(false)
    expect(isHeadlessHost({ platform: "win32", env: {} })).toBe(false)
  })
})

describe("a network failure under a waiting code", () => {
  const netPlan = () =>
    plan({ readFailure: o => (o.includes("net down") ? { code: "network", message: "no network" } : undefined) })
  const withNetPlan = (retryDelayMs = 1, now?: () => number, failSpawnAt?: number) => {
    let spawns = 0
    unregisterReauthAdapter("codex")
    registerReauthAdapter(adapter({ headless: () => netPlan() }))
    return new LoginOperations({
      retryDelayMs,
      ...(now ? { now } : {}),
      spawn: () => {
        if (spawns++ === failSpawnAt) throw new Error("spawn failed")
        const c = new FakeChild()
        children.push(c)
        return c
      },
    })
  }
  const code = (c: FakeChild, n: string) => c.print(`go to https://login.example.test code ${n}\n`)
  const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

  it("starts the program again and shows the new code, instead of failing", async () => {
    ops = withNetPlan()
    const { id } = await ops.start("codex")
    code(children[0]!, "OLD-CODE1")
    children[0]!.print("net down")
    children[0]!.end({ exitCode: 1 })
    await settle()
    expect(ops.get(id)).toMatchObject({ state: "starting", notice: expect.stringContaining("no longer works") })
    expect(ops.get(id).prompt).toBeUndefined()
    await sleep(20)
    expect(children).toHaveLength(2)
    code(children[1]!, "NEW-CODE2")
    expect(ops.get(id)).toMatchObject({ state: "waiting", prompt: { userCode: "NEW-CODE2" }, notice: expect.any(String) })
    parent = { loggedIn: true, id: "acct_1", fingerprint: "digest" }
    children[1]!.end({ exitCode: 0 })
    await settle()
    expect(ops.get(id).state).toBe("succeeded")
  })

  it("keeps trying through repeated failures while time remains, waiting longer each time", async () => {
    vi.useFakeTimers()
    ops = withNetPlan(1_000)
    const { id } = await ops.start("codex")
    const waits = [1_000, 2_000, 4_000, 8_000]
    for (let i = 0; i < waits.length; i++) {
      children[i]!.print("net down")
      children[i]!.end({ exitCode: 1 })
      await vi.advanceTimersByTimeAsync(waits[i]! - 1)
      expect(children).toHaveLength(i + 1)
      await vi.advanceTimersByTimeAsync(1)
      expect(children).toHaveLength(i + 2)
    }
    expect(ops.get(id).state).toBe("starting")
  })

  it("starts again from the short wait once a code was obtained", async () => {
    vi.useFakeTimers()
    ops = withNetPlan(1_000)
    await ops.start("codex")
    for (let i = 0; i < 2; i++) {
      children[i]!.print("net down")
      children[i]!.end({ exitCode: 1 })
      await vi.advanceTimersByTimeAsync(1_000 * 2 ** i)
    }
    code(children[2]!, "GOT-CODE3")
    children[2]!.print("net down")
    children[2]!.end({ exitCode: 1 })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(children).toHaveLength(4)
  })

  it("fails with the network error once its own time is up", async () => {
    let t = 1_000_000
    ops = withNetPlan(1, () => t)
    const { id } = await ops.start("codex")
    t += LIFETIME + 20_000
    children[0]!.print("net down")
    children[0]!.end({ exitCode: 1 })
    await settle()
    expect(ops.get(id)).toMatchObject({ state: "failed", error: { code: "network" } })
    expect(children).toHaveLength(1)
  })

  it("does not retry a real refusal", async () => {
    ops = withNetPlan()
    const { id } = await ops.start("codex")
    children[0]!.print("error 404")
    children[0]!.end({ exitCode: 1 })
    await settle()
    expect(ops.get(id).state).toBe("failed")
    await sleep(20)
    expect(children).toHaveLength(1)
  })

  it("can be cancelled while it waits to try again, and frees its place", async () => {
    ops = withNetPlan(50)
    const { id } = await ops.start("codex")
    children[0]!.print("net down")
    children[0]!.end({ exitCode: 1 })
    await settle()
    expect(ops.cancel(id).state).toBe("cancelled")
    await sleep(100)
    expect(children).toHaveLength(1)
    await expect(ops.start("codex")).resolves.toMatchObject({ state: "starting" })
  })

  it("still expires at its own deadline when the restarted program never exits", async () => {
    vi.useFakeTimers()
    ops = withNetPlan(1_000)
    const { id } = await ops.start("codex")
    children[0]!.print("net down")
    children[0]!.end({ exitCode: 1 })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(children).toHaveLength(2)
    code(children[1]!, "NEW-CODE2")
    const view = ops.get(id)
    expect(Date.parse(view.expiresAt!)).toBeLessThanOrEqual(Date.now() + LIFETIME)
    await vi.advanceTimersByTimeAsync(LIFETIME + 20_000)
    expect(ops.get(id)).toMatchObject({ state: "expired" })
    expect(children[1]!.signals).toContain("SIGTERM")
    children[1]!.end({ exitCode: null }) // its place is free once the program is really gone
    await vi.advanceTimersByTimeAsync(0)
    await expect(ops.start("codex")).resolves.toMatchObject({ state: "starting" })
  })

  it("expires during the wait before a restart, and the restart never happens", async () => {
    vi.useFakeTimers()
    ops = withNetPlan(5_000)
    const { id } = await ops.start("codex")
    for (let i = 0; i < 6; i++) {
      children[i]!.print("net down")
      children[i]!.end({ exitCode: 1 })
      await vi.advanceTimersByTimeAsync(5_000 * Math.min(2 ** i, 12))
      if (ops.get(id).state === "failed" || ops.get(id).state === "expired") break
    }
    await vi.advanceTimersByTimeAsync(2 * LIFETIME)
    expect(["failed", "expired"]).toContain(ops.get(id).state)
    const n = children.length
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(children).toHaveLength(n)
  })

  it("frees the location when the program cannot be started again", async () => {
    ops = withNetPlan(1, undefined, 1)
    const { id } = await ops.start("codex")
    children[0]!.print("net down")
    children[0]!.end({ exitCode: 1 })
    await sleep(30)
    expect(ops.get(id)).toMatchObject({ state: "failed", error: { code: "network" } })
    await expect(ops.start("codex")).resolves.toMatchObject({ state: "starting" })
  })
})
