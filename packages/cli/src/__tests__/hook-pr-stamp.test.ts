import { describe, expect, it } from "vitest"
import { externalPrFooter, prUrlFromPayload, runPrStamp, type GhRun } from "../commands/hook-pr-stamp.js"

const URL = "https://github.com/agentproto/ts/pull/2447"
const payload = {
  session_id: "cc-123",
  cwd: "/repo",
  tool_name: "Bash",
  tool_input: { command: "gh pr create --title t --body-file /tmp/b.md" },
  tool_response: { stdout: `${URL}\n`, stderr: "" },
}

function fakeGh(body: string): { run: GhRun; edits: string[] } {
  const edits: string[] = []
  const run: GhRun = async args => {
    if (args[1] === "view") return { exitCode: 0, stdout: `${body}\n` }
    if (args[1] === "edit") edits.push(args[4] as string)
    return { exitCode: 0, stdout: "" }
  }
  return { run, edits }
}

/** No daemon on this host: the footer tests never touch real discovery. */
const NO_DAEMON = { discoverDaemonEndpoint: async () => undefined }

describe("prUrlFromPayload", () => {
  it("finds the url of a gh pr create Bash call", () => {
    expect(prUrlFromPayload(payload)).toBe(URL)
  })
  it("ignores other commands and other tools", () => {
    expect(prUrlFromPayload({ ...payload, tool_input: { command: "gh pr view 2447" } })).toBeUndefined()
    expect(prUrlFromPayload({ ...payload, tool_name: "Read" })).toBeUndefined()
  })
  it("prefers the url on stdout over one elsewhere in the response", () => {
    const tool_response = { stderr: "see https://github.com/agentproto/ts/pull/1\n", stdout: `${URL}\n` }
    expect(prUrlFromPayload({ ...payload, tool_response })).toBe(URL)
  })
  it("falls back to the whole response when stdout carries no url", () => {
    expect(prUrlFromPayload({ ...payload, tool_response: `created ${URL}` })).toBe(URL)
    expect(prUrlFromPayload({ ...payload, tool_response: { stdout: "", output: URL } })).toBe(URL)
  })
})

describe("runPrStamp", () => {
  it("appends the footer once to a PR without one", async () => {
    const { run, edits } = fakeGh("Body.")
    expect(await runPrStamp(JSON.stringify(payload), { run, host: "mac", env: {}, ...NO_DAEMON })).toBe(0)
    expect(edits).toHaveLength(1)
    expect(edits[0]).toMatch(/^Body\.\n\n---\n<sub>.*@agentproto-bot.*session `cc-123`.*host `mac`/)
  })
  it("uses `local` as the host label by default and the injected env override", async () => {
    const a = fakeGh("Body.")
    await runPrStamp(JSON.stringify(payload), { run: a.run, env: {}, ...NO_DAEMON })
    expect(a.edits[0]).toContain("host `local`")
    const b = fakeGh("Body.")
    await runPrStamp(JSON.stringify(payload), { run: b.run, env: { AGENTPROTO_PR_FOOTER_HOST: " ci-box " }, ...NO_DAEMON })
    expect(b.edits[0]).toContain("host `ci-box`")
  })
  it("leaves a PR that already has a footer", async () => {
    const { run, edits } = fakeGh(`Body.${externalPrFooter(payload, "mac")}`)
    await runPrStamp(JSON.stringify(payload), { run, host: "mac", env: {}, ...NO_DAEMON })
    expect(edits).toEqual([])
  })
  it("skips a daemon-spawned session but not the desktop default id", async () => {
    const a = fakeGh("Body.")
    await runPrStamp(JSON.stringify(payload), { run: a.run, env: { AGENTPROTO_SESSION_ID: "sess_abc" }, ...NO_DAEMON })
    expect(a.edits).toEqual([])
    const b = fakeGh("Body.")
    await runPrStamp(JSON.stringify(payload), { run: b.run, env: { AGENTPROTO_SESSION_ID: "claude-desktop" }, ...NO_DAEMON })
    expect(b.edits).toHaveLength(1)
  })
  it("never throws on garbage input", async () => {
    expect(await runPrStamp("not json", { env: {} })).toBe(0)
  })
})

describe("recording the opened PR on the daemon", () => {
  /** A daemon seam capturing every POST (url, body) in order. */
  function fakeDaemon(): {
    deps: { discoverDaemonEndpoint: () => Promise<{ url: string; token?: string }>; postJson: (url: string, body: unknown, token?: string) => Promise<unknown> }
    posts: Array<{ url: string; body: unknown }>
  } {
    const posts: Array<{ url: string; body: unknown }> = []
    return {
      posts,
      deps: {
        discoverDaemonEndpoint: async () => ({ url: "http://127.0.0.1:4242", token: "tok" }),
        postJson: async (url, body) => {
          posts.push({ url, body })
          return {}
        },
      },
    }
  }
  const openedPrsPosts = (d: ReturnType<typeof fakeDaemon>) =>
    d.posts.filter(p => p.url.endsWith("/opened-prs"))

  it("touches the row then posts the PR url to /sessions/cc:<id>/opened-prs", async () => {
    const d = fakeDaemon()
    const { run } = fakeGh("Body.")
    expect(await runPrStamp(JSON.stringify(payload), { run, host: "mac", env: {}, ...d.deps })).toBe(0)
    expect(d.posts.map(p => p.url)).toEqual([
      "http://127.0.0.1:4242/sessions/cc%3Acc-123/touch",
      "http://127.0.0.1:4242/sessions/cc%3Acc-123/opened-prs",
    ])
    expect(d.posts[0]?.body).toMatchObject({ host: "claude-desktop", cwd: "/repo" })
    expect(openedPrsPosts(d)).toEqual([{ url: "http://127.0.0.1:4242/sessions/cc%3Acc-123/opened-prs", body: { url: URL } }])
  })

  it("records the PR even when the footer is already there", async () => {
    const d = fakeDaemon()
    const { run, edits } = fakeGh(`Body.${externalPrFooter(payload, "mac")}`)
    await runPrStamp(JSON.stringify(payload), { run, host: "mac", env: {}, ...d.deps })
    expect(edits).toEqual([])
    expect(openedPrsPosts(d).map(p => p.body)).toEqual([{ url: URL }])
  })

  it("still records when gh itself fails, and skips a missing daemon silently", async () => {
    const d = fakeDaemon()
    const run: GhRun = async () => ({ exitCode: 1, stdout: "" })
    await runPrStamp(JSON.stringify(payload), { run, env: {}, ...d.deps })
    expect(openedPrsPosts(d).map(p => p.body)).toEqual([{ url: URL }])

    const gone = fakeDaemon()
    Object.assign(gone.deps, { discoverDaemonEndpoint: async () => undefined })
    const { run: run2 } = fakeGh("Body.")
    expect(await runPrStamp(JSON.stringify(payload), { run: run2, env: {}, ...gone.deps })).toBe(0)
    expect(gone.posts).toEqual([])
  })

  it("skips daemon-spawned (sess_) sessions and payloads without a session id", async () => {
    const a = fakeDaemon()
    await runPrStamp(JSON.stringify(payload), { run: fakeGh("Body.").run, env: { AGENTPROTO_SESSION_ID: "sess_abc" }, ...a.deps })
    expect(a.posts).toEqual([])

    const b = fakeDaemon()
    const noId: { session_id?: string } = { ...payload }
    delete noId.session_id
    await runPrStamp(JSON.stringify(noId), { run: fakeGh("Body.").run, env: {}, ...b.deps })
    expect(b.posts).toEqual([])
  })
})
