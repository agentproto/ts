import { describe, expect, it } from "vitest"
import { appProcessEnv } from "../index.js"

describe("the environment of an app's process", () => {
  const env = {
    PATH: "/bin", HOME: "/home/u", LANG: "C", LC_ALL: "C", TERM: "xterm", https_proxy: "http://proxy", HTTPS_PROXY: "http://proxy",
    NODE_EXTRA_CA_CERTS: "/ca.pem", AGENTPROTO_HOME: "/state",
  }

  it("holds what a program needs to run and to reach the network, and nothing it does not know", () => {
    const secrets = {
      SSH_AUTH_SOCK: "/sock", OPENAI_API_KEY: "k", NPM_TOKEN: "k", GITHUB_TOKEN: "k", DATABASE_URL: "k", AWS_PROFILE: "p", ACME_SETTING: "x",
      NODE_OPTIONS: "--require x", AGENTPROTO_SESSION_ID: "s", LC_SECRET_KEY: "k",
    }
    expect(appProcessEnv({ ...env, ...secrets, EMPTY: undefined }, { platform: "linux" })).toEqual(env)
  })

  it("adds the names the caller keeps", () => {
    expect(appProcessEnv({ ...env, OPENAI_API_KEY: "k", NPM_TOKEN: "k" }, { platform: "linux", keep: ["OPENAI_API_KEY", "ABSENT"] })).toEqual({ ...env, OPENAI_API_KEY: "k" })
  })

  it("knows the Windows names, whatever their case, only on Windows", () => {
    const windows = { Path: "C:\\bin", SystemRoot: "C:\\Windows", "ProgramFiles(x86)": "C:\\P" }
    expect(appProcessEnv({ ...windows, Npm_Token: "k" }, { platform: "win32" })).toEqual(windows)
    expect(appProcessEnv(windows, { platform: "linux" })).toEqual({})
  })
})
