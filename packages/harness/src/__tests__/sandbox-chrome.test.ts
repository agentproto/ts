import { describe, it, expect } from "vitest"
import { join } from "node:path"
import {
  DEFAULT_CHROME_HEADLESS_SHELL_DIR,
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
  it("exports the headless shell path and its read grant when confined under Seatbelt", () => {
    const result = sandboxChromeEnv({
      ...installed(),
      confined: true,
      backendId: "seatbelt",
    })
    for (const name of SANDBOX_CHROME_PATH_ENV_VARS) {
      expect(result.env[name]).toBe(BUILD)
    }
    expect(result.readPaths).toEqual([join(DIR, "chrome-headless-shell", "mac_arm-154.0.8037.57", "chrome-headless-shell-mac-arm64")])
  })

  it("injects nothing when the binary is absent", () => {
    const result = sandboxChromeEnv({
      ...installed(),
      confined: true,
      backendId: "seatbelt",
      exists: () => false,
    })
    expect(result).toEqual({ env: {}, readPaths: [] })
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
  it("exports the shell env on macOS even though the daemon does not confine the spawn", () => {
    const r = sandboxChromeEnv({ ...installed(), confined: false, backendId: null, ownSandbox: true })
    expect(r.env.CHROME_PATH).toBe(BUILD)
    expect(r.readPaths).toEqual([])
  })

  it("stays empty off macOS and without the flag", () => {
    expect(sandboxChromeEnv({ ...installed(), platform: "linux", confined: false, ownSandbox: true }).env).toEqual({})
    expect(sandboxChromeEnv({ ...installed(), confined: false, backendId: null }).env).toEqual({})
  })
})

describe("sandboxChromeGuidance", () => {
  it("names the shell and forbids the Chrome app; own-sandbox sessions are told to run it outside", () => {
    const own = sandboxChromeGuidance({ platform: "darwin", confined: false, ownSandbox: true, shell: BUILD })
    expect(own).toContain(BUILD)
    expect(own).toContain("never launch /Applications/Google Chrome.app")
    expect(own).toContain("OUTSIDE the sandbox")
    const daemon = sandboxChromeGuidance({ platform: "darwin", confined: true, shell: BUILD })
    expect(daemon).toContain(BUILD)
    expect(daemon).not.toContain("OUTSIDE")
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
