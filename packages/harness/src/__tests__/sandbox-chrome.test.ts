import { describe, it, expect } from "vitest"
import { join } from "node:path"
import {
  CHROME_BLOCKED_ENV,
  DEFAULT_CHROME_HEADLESS_SHELL_DIR,
  DEFAULT_GUARD_SHIM_DIR,
  SANDBOX_CHROME_PATH_ENV_VARS,
  findSandboxChromeHeadlessShell,
  sandboxChromeEnv,
  sandboxChromeGuidance,
} from "../sandbox-chrome.js"

const HOME = "/Users/op"
const DIR = DEFAULT_CHROME_HEADLESS_SHELL_DIR(HOME)
const BUILD = join(
  DIR,
  "chrome-headless-shell",
  "mac_arm-154.0.8037.57",
  "chrome-headless-shell-mac-arm64",
  "chrome-headless-shell",
)
/** The command guard's refusing `chrome-headless-shell`, when the shims are installed. */
const GUARD_SHIM = join(DEFAULT_GUARD_SHIM_DIR(HOME), "chrome-headless-shell")

function installed(entries = ["mac_arm-154.0.8037.57"]): {
  dir: string
  home: string
  platform: NodeJS.Platform
  arch: string
  exists: (p: string) => boolean
  readdir: (p: string) => string[]
} {
  return {
    dir: DIR,
    home: HOME,
    platform: "darwin",
    arch: "arm64",
    exists: p => p === BUILD,
    readdir: p => (p === join(DIR, "chrome-headless-shell") ? entries : []),
  }
}

describe("findSandboxChromeHeadlessShell", () => {
  it("finds the downloaded chrome-headless-shell in the puppeteer layout", () => {
    expect(findSandboxChromeHeadlessShell(installed())).toBe(BUILD)
  })

  it("returns null when the binary is absent", () => {
    expect(
      findSandboxChromeHeadlessShell({
        ...installed(),
        exists: () => false,
      }),
    ).toBeNull()
  })
})

describe("sandboxChromeEnv", () => {
  it("exports the headless shell path, its read grant and the marker when confined under Seatbelt", () => {
    const result = sandboxChromeEnv({
      ...installed(),
      confined: true,
      backendId: "seatbelt",
    })
    for (const name of SANDBOX_CHROME_PATH_ENV_VARS) {
      expect(result.env[name]).toBe(BUILD)
    }
    // The headless shell runs here; the Chrome app bundles do not.
    expect(result.env[CHROME_BLOCKED_ENV]).toBe("app")
    expect(result.readPaths).toEqual([join(DIR, "chrome-headless-shell", "mac_arm-154.0.8037.57", "chrome-headless-shell-mac-arm64")])
  })

  it("marks the session, and exports no path, when the binary is absent", () => {
    const result = sandboxChromeEnv({
      ...installed(),
      confined: true,
      backendId: "seatbelt",
      exists: () => false,
    })
    expect(result).toEqual({ env: { [CHROME_BLOCKED_ENV]: "app" }, readPaths: [] })
  })

  it("injects nothing when the sandbox is off", () => {
    const result = sandboxChromeEnv({
      ...installed(),
      confined: false,
      backendId: "seatbelt",
    })
    expect(result).toEqual({ env: {}, readPaths: [] })
  })

  it("injects nothing unless the confinement backend is Seatbelt", () => {
    const result = sandboxChromeEnv({
      ...installed(),
      confined: true,
      backendId: "bwrap",
    })
    expect(result).toEqual({ env: {}, readPaths: [] })
  })

  it("injects nothing on a non-macOS platform", () => {
    const result = sandboxChromeEnv({
      ...installed(),
      platform: "linux",
      arch: "x64",
      confined: true,
      backendId: "seatbelt",
    })
    expect(result).toEqual({ env: {}, readPaths: [] })
  })

  it("does not replace an env var the operator already set", () => {
    const result = sandboxChromeEnv({
      ...installed(),
      confined: true,
      backendId: "seatbelt",
      env: { PUPPETEER_EXECUTABLE_PATH: "/custom/chrome" },
    })
    expect(result.env.PUPPETEER_EXECUTABLE_PATH).toBeUndefined()
    expect(result.env.AGENTPROTO_CHROME_PATH).toBe(BUILD)
    expect(result.env.CHROME_PATH).toBe(BUILD)
    expect(result.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH).toBe(BUILD)
  })

  it("picks the newest build when several are present", () => {
    const older = join(
      DIR,
      "chrome-headless-shell",
      "mac_arm-153.0.7000.1",
      "chrome-headless-shell-mac-arm64",
      "chrome-headless-shell",
    )
    const result = sandboxChromeEnv({
      dir: DIR,
      home: HOME,
      platform: "darwin",
      arch: "arm64",
      exists: p => p === BUILD || p === older,
      readdir: p =>
        p === join(DIR, "chrome-headless-shell")
          ? ["mac_arm-153.0.7000.1", "mac_arm-154.0.8037.57"]
          : [],
      confined: true,
      backendId: "seatbelt",
    })
    expect(result.env.AGENTPROTO_CHROME_PATH).toBe(BUILD)
  })
})

describe("adapter with its own sandbox (codex)", () => {
  it("points the Chrome variables at the guard's refusing shim, and marks the session", () => {
    const r = sandboxChromeEnv({
      ...installed(),
      exists: p => p === GUARD_SHIM,
      confined: false,
      backendId: null,
      ownSandbox: true,
    })
    // Inside the adapter's own sandbox even the headless shell aborts, so its
    // drivers must reach a refusal, not a binary that dies.
    for (const name of SANDBOX_CHROME_PATH_ENV_VARS) {
      expect(r.env[name], name).toBe(GUARD_SHIM)
    }
    expect(r.env[CHROME_BLOCKED_ENV]).toBe("all")
    expect(r.readPaths).toEqual([])
  })

  it("marks the session even when the guard shims are not installed", () => {
    // Nothing to point at: the app bundles are still refused by name, and the
    // variables keep the value they had (the shell, or nothing).
    const r = sandboxChromeEnv({ ...installed(), confined: false, backendId: null, ownSandbox: true })
    expect(r.env[CHROME_BLOCKED_ENV]).toBe("all")
    for (const name of SANDBOX_CHROME_PATH_ENV_VARS) {
      expect(r.env[name], name).toBeUndefined()
    }
  })

  it("does not replace a variable the operator already set", () => {
    const r = sandboxChromeEnv({
      ...installed(),
      exists: p => p === GUARD_SHIM,
      confined: false,
      backendId: null,
      ownSandbox: true,
      env: { CHROME_PATH: "/custom/chrome" },
    })
    expect(r.env.CHROME_PATH).toBeUndefined()
    expect(r.env.PUPPETEER_EXECUTABLE_PATH).toBe(GUARD_SHIM)
  })

  it("stays empty off macOS and without the flag", () => {
    expect(sandboxChromeEnv({ ...installed(), platform: "linux", confined: false, ownSandbox: true }).env).toEqual({})
    expect(sandboxChromeEnv({ ...installed(), confined: false, backendId: null }).env).toEqual({})
  })
})

describe("the Chrome marker", () => {
  it("clears a marker inherited from the host when the spawn is not sandboxed", () => {
    // A daemon started inside a sandboxed session inherits its env; its own
    // sessions can start Chrome, and must not be refused for it.
    const r = sandboxChromeEnv({
      ...installed(),
      confined: false,
      backendId: null,
      env: { [CHROME_BLOCKED_ENV]: "all" },
    })
    expect(r).toEqual({ env: { [CHROME_BLOCKED_ENV]: "" }, readPaths: [] })
  })

  it("leaves an unconfined spawn without Chrome vars alone", () => {
    const r = sandboxChromeEnv({ ...installed(), confined: false, backendId: null })
    expect(r).toEqual({ env: {}, readPaths: [] })
  })
})

describe("sandboxChromeGuidance", () => {
  it("sends an own-sandbox session to page_render, with no path and no flag", () => {
    const own = sandboxChromeGuidance({ platform: "darwin", confined: false, ownSandbox: true, shell: BUILD })
    expect(own).toContain("never launch Chrome or any Chrome app bundle")
    expect(own).toContain("page_render")
    // The capability is stated as a condition the agent can check, never assumed.
    expect(own).toContain("if it is in your tool list")
    expect(own).toContain("render:unavailable")
    expect(own).toContain("say so and stop")
    // Nothing left to launch: no binary path, no env var, no flag.
    expect(own).not.toContain(BUILD)
    expect(own).not.toContain("chrome-headless-shell")
    expect(own).not.toContain("--headless")
    expect(own).not.toContain("--print-to-pdf")
    expect(own).not.toContain("AGENTPROTO_CHROME_PATH")
    expect(own).not.toContain("OUTSIDE")
  })

  it("does not depend on a headless shell being installed for an own-sandbox session", () => {
    // page_render is the path there, so the shell's presence changes nothing.
    expect(sandboxChromeGuidance({ platform: "darwin", confined: false, ownSandbox: true, shell: null })).toBe(
      sandboxChromeGuidance({ platform: "darwin", confined: false, ownSandbox: true, shell: BUILD }),
    )
  })

  it("names the shell and forbids the Chrome app for a spawn the daemon confines", () => {
    const daemon = sandboxChromeGuidance({ platform: "darwin", confined: true, shell: BUILD })
    expect(daemon).toContain(BUILD)
    expect(daemon).toContain("never launch Chrome or any Chrome app bundle")
    expect(daemon).not.toContain("OUTSIDE")
    expect(daemon).not.toContain("page_render")
  })

  it("says what is missing, and how to install it, when no shell is installed", () => {
    const g = sandboxChromeGuidance({ platform: "darwin", confined: true, shell: null })
    expect(g).toContain("No chrome-headless-shell is installed")
    expect(g).toContain("@puppeteer/browsers install chrome-headless-shell")
  })

  it("is absent off macOS or without any sandbox", () => {
    expect(sandboxChromeGuidance({ platform: "linux", confined: true, shell: BUILD })).toBeUndefined()
    expect(sandboxChromeGuidance({ platform: "darwin", confined: false, shell: BUILD })).toBeUndefined()
  })
})
