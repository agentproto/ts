/**
 * Tests for the opt-in `gh` provenance PATH shim (gh-provenance-shim.ts).
 *
 * Two layers:
 *   - PURE units: `parseWrapGh`, `assembleShimPath`, `buildGhShimEnv`,
 *     `loadProvenanceWrapGh` (env > injected config > default), and that the
 *     generated script carries the canonical MARKER + a CommonJS shape.
 *   - BEHAVIOURAL: generate the real shim and drive it against a FAKE `gh`
 *     (a tiny `/bin/sh` script that logs its argv) — no real `gh` needed.
 *     Covers real-gh resolution (scan PATH minus the shim dir), the
 *     `pr create` → parse-URL → PATCH-footer path, exit-code passthrough
 *     (success + failure), non-targeted passthrough, and real-gh absence.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, readFileSync, existsSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"

import { MARKER } from "../git/provenance.js"
import { SESSION_ID_ENV, WORKSPACE_SLUG_ENV } from "../sessions/sessions.js"
import {
  assembleShimPath,
  buildGhShimEnv,
  DEFAULT_WRAP_GH,
  ensureGhShimDir,
  GH_PROVENANCE_ADAPTER_ENV,
  GH_PROVENANCE_ENABLE_ENV,
  GH_PROVENANCE_MODEL_ENV,
  loadProvenanceWrapGh,
  parseWrapGh,
  PROVENANCE_WRAP_GH_ENV,
  renderGhShimScript,
} from "../git/provenance-shim.js"

/** Env var the generated shim reads its opt-out list from. Written as a
 *  literal in these tests so the file still loads (and then fails on the
 *  behaviour) against a tree that predates the constant. */
const SKIP_REPOS_ENV = "AGENTPROTO_GH_PROVENANCE_SKIP_REPOS"
const OWNERS_ENV = "AGENTPROTO_GH_PROVENANCE_OWNERS"

describe("parseWrapGh", () => {
  it("recognises truthy tokens", () => {
    for (const v of ["1", "true", "TRUE", "yes", "on", " On "]) {
      expect(parseWrapGh(v)).toBe(true)
    }
  })
  it("recognises falsy tokens", () => {
    for (const v of ["0", "false", "no", "off"]) {
      expect(parseWrapGh(v)).toBe(false)
    }
  })
  it("returns undefined for absent / unrecognised", () => {
    expect(parseWrapGh(undefined)).toBeUndefined()
    expect(parseWrapGh("maybe")).toBeUndefined()
  })
})

describe("assembleShimPath", () => {
  it("prepends the shim dir with the platform delimiter", () => {
    expect(assembleShimPath("/shim", `/a${delimiter}/b`)).toBe(`/shim${delimiter}/a${delimiter}/b`)
  })
  it("tolerates an empty base path", () => {
    expect(assembleShimPath("/shim", "")).toBe("/shim")
  })
  it("is idempotent when the shim dir already leads (a re-spawn)", () => {
    const once = assembleShimPath("/shim", `/a${delimiter}/b`)
    expect(assembleShimPath("/shim", once)).toBe(once)
  })
})

describe("buildGhShimEnv", () => {
  it("carries the shimmed PATH, the enable flag, and adapter/model", () => {
    const env = buildGhShimEnv({
      shimDir: "/shim",
      basePath: "/usr/bin",
      adapter: "claude-code",
      model: "opus",
    })
    expect(env.PATH).toBe(`/shim${delimiter}/usr/bin`)
    expect(env[GH_PROVENANCE_ENABLE_ENV]).toBe("1")
    expect(env[GH_PROVENANCE_ADAPTER_ENV]).toBe("claude-code")
    expect(env[GH_PROVENANCE_MODEL_ENV]).toBe("opus")
  })
  it("omits adapter/model when unknown", () => {
    const env = buildGhShimEnv({ shimDir: "/shim", basePath: "/usr/bin" })
    expect(GH_PROVENANCE_ADAPTER_ENV in env).toBe(false)
    expect(GH_PROVENANCE_MODEL_ENV in env).toBe(false)
  })
  it("carries the footer host label when provided", () => {
    const env = buildGhShimEnv({ shimDir: "/shim", basePath: "/usr/bin", footerHost: " ci-box " })
    expect(env.AGENTPROTO_PR_FOOTER_HOST).toBe("ci-box")
    const prior = process.env.AGENTPROTO_PR_FOOTER_HOST
    try {
      delete process.env.AGENTPROTO_PR_FOOTER_HOST
      expect("AGENTPROTO_PR_FOOTER_HOST" in buildGhShimEnv({ shimDir: "/shim", basePath: "/usr/bin" })).toBe(false)
      process.env.AGENTPROTO_PR_FOOTER_HOST = "daemon-label"
      expect(buildGhShimEnv({ shimDir: "/shim", basePath: "/usr/bin" }).AGENTPROTO_PR_FOOTER_HOST).toBe("daemon-label")
    } finally {
      if (prior === undefined) delete process.env.AGENTPROTO_PR_FOOTER_HOST
      else process.env.AGENTPROTO_PR_FOOTER_HOST = prior
    }
  })
  it("carries the footer owner list when provided", () => {
    const env = buildGhShimEnv({ shimDir: "/shim", basePath: "/usr/bin", ownerOrgs: ["acme"] })
    expect(env[OWNERS_ENV]).toBe(JSON.stringify(["acme"]))
  })
  it("carries the footer skip list when provided", () => {
    const env = buildGhShimEnv({
      shimDir: "/shim",
      basePath: "/usr/bin",
      skipRepos: ["Acme/Widgets"],
    })
    expect(env[SKIP_REPOS_ENV]).toBe(JSON.stringify(["Acme/Widgets"]))
  })
})

describe("loadProvenanceWrapGh — env > config > default", () => {
  const prior = process.env[PROVENANCE_WRAP_GH_ENV]
  afterEach(() => {
    if (prior === undefined) delete process.env[PROVENANCE_WRAP_GH_ENV]
    else process.env[PROVENANCE_WRAP_GH_ENV] = prior
  })

  it("defaults to off when nothing is configured", async () => {
    delete process.env[PROVENANCE_WRAP_GH_ENV]
    expect(await loadProvenanceWrapGh(async () => ({}))).toBe(DEFAULT_WRAP_GH)
    expect(DEFAULT_WRAP_GH).toBe(false)
  })
  it("reads the config field when set", async () => {
    delete process.env[PROVENANCE_WRAP_GH_ENV]
    expect(await loadProvenanceWrapGh(async () => ({ provenance: { wrapGh: true } }))).toBe(true)
  })
  it("env overrides the config field", async () => {
    process.env[PROVENANCE_WRAP_GH_ENV] = "0"
    expect(await loadProvenanceWrapGh(async () => ({ provenance: { wrapGh: true } }))).toBe(false)
  })
  it("survives an unreadable config", async () => {
    delete process.env[PROVENANCE_WRAP_GH_ENV]
    expect(
      await loadProvenanceWrapGh(async () => {
        throw new Error("boom")
      }),
    ).toBe(DEFAULT_WRAP_GH)
  })
})

describe("renderGhShimScript", () => {
  it("carries the canonical marker, the shebang, and a CommonJS shape", () => {
    const script = renderGhShimScript({ nodePath: "/opt/node" })
    expect(script.startsWith("#!/opt/node\n")).toBe(true)
    expect(script).toContain(MARKER)
    expect(script).toContain('require("node:child_process")')
    // Self-contained: no import/require of this package (only node built-ins).
    expect(script).not.toMatch(/require\((?!"node:)/)
    expect(script).not.toContain("import ")
    expect(script).not.toContain("WORKSPACE_SLUG_ENV")
    expect(script).not.toContain("cwdLabel")
  })
})

// --- Behavioural: drive the generated shim against a fake gh ------------------

describe("generated shim — behaviour against a fake gh", () => {
  let root: string
  let shimDir: string
  let fakeDir: string
  let ghLog: string

  const PR_URL = "https://github.com/acme/widgets/pull/42"
  const COMMENT_URL = "https://github.com/acme/widgets/pull/42#issuecomment-555"
  const ISSUE_COMMENT_URL = "https://github.com/acme/widgets/issues/7#issuecomment-777"

  /** A `/bin/sh` fake `gh`: logs each arg on its own line + an invocation
   *  separator, prints a PR URL for `pr create`, echoes `$FAKE_GH_BODY` for
   *  `pr view`, and no-ops `api`. Exit code for create is `$FAKE_GH_CREATE_EXIT`. */
  const FAKE_GH = `#!/bin/sh
for a in "$@"; do printf '%s\\n' "$a" >> "$FAKE_GH_LOG"; done
printf -- '--INVOCATION--\\n' >> "$FAKE_GH_LOG"
case "$1" in
  pr)
    case "$2" in
      create) printf '%s\\n' "${PR_URL}"; exit "\${FAKE_GH_CREATE_EXIT:-0}";;
      view) printf '%s\\n' "\${FAKE_GH_BODY:-}"; exit 0;;
      comment) printf '%s\\n' "${COMMENT_URL}"; exit "\${FAKE_GH_COMMENT_EXIT:-0}";;
    esac;;
  issue)
    case "$2" in
      comment) printf '%s\\n' "${ISSUE_COMMENT_URL}"; exit "\${FAKE_GH_COMMENT_EXIT:-0}";;
    esac;;
  api)
    # A read of a comment answers {"body": $FAKE_GH_COMMENT_BODY} (or fails with
    # $FAKE_GH_COMMENT_READ_FAIL); a PATCH is only logged.
    for a in "$@"; do if [ "$a" = "PATCH" ]; then exit "\${FAKE_GH_PATCH_EXIT:-0}"; fi; done
    if [ -n "$FAKE_GH_COMMENT_READ_FAIL" ]; then exit 1; fi
    # Read with shell builtins only: the test PATH is the shim dir and this dir, so an external \`cat\` is not found.
    if [ -n "$FAKE_GH_COMMENT_BODY_FILE" ]; then
      while IFS= read -r line || [ -n "$line" ]; do printf '%s\\n' "$line"; done < "$FAKE_GH_COMMENT_BODY_FILE"
      exit 0
    fi
    printf '{"body": "%s"}\\n' "\${FAKE_GH_COMMENT_BODY:-}"
    exit 0;;
esac
exit 0
`

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "gh-shim-"))
    fakeDir = join(root, "bin")
    // ensureGhShimDir writes `<baseDir>/gh` and returns baseDir.
    shimDir = await ensureGhShimDir({
      baseDir: join(root, "shim"),
      nodePath: process.execPath,
    })
    ghLog = join(root, "gh.log")
    mkdirSync(fakeDir, { recursive: true })
    writeFileSync(join(fakeDir, "gh"), FAKE_GH)
    chmodSync(join(fakeDir, "gh"), 0o755)
  })

  function runShim(
    args: string[],
    extraEnv: Record<string, string> = {},
    path = `${shimDir}${delimiter}${fakeDir}`,
  ) {
    return spawnSync(process.execPath, [join(shimDir, "gh"), ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: path,
        FAKE_GH_LOG: ghLog,
        [OWNERS_ENV]: JSON.stringify(["acme"]),
        [SESSION_ID_ENV]: "sess-1",
        [WORKSPACE_SLUG_ENV]: "ts",
        [GH_PROVENANCE_ADAPTER_ENV]: "claude-code",
        [GH_PROVENANCE_MODEL_ENV]: "opus",
        ...extraEnv,
      },
    })
  }

  const log = () => (existsSync(ghLog) ? readFileSync(ghLog, "utf8") : "")

  it("resolves the real gh past its own dir and stamps a footer on `pr create`", () => {
    const r = runShim(["pr", "create", "--title", "t", "--body", "b"], {
      FAKE_GH_BODY: "Initial body",
    })
    expect(r.status).toBe(0)
    // gh's own stdout (the PR URL) is passed through.
    expect(r.stdout).toContain(PR_URL)
    const l = log()
    // The follow-up PATCH ran with the footer appended once to the body.
    expect(l).toContain("api")
    expect(l).toContain("PATCH")
    expect(l).toContain("repos/acme/widgets/pulls/42")
    expect(l).toContain(MARKER)
    expect(l).toContain("session `sess-1`")
    expect(l).toContain("model `opus`")
    // Original body preserved ahead of the footer.
    expect(l).toContain("body=Initial body")
  })

  it("stamps local footers without cwd or the workspace slug", () => {
    const r = runShim(["pr", "create", "--title", "t", "--body", "b"], {
      FAKE_GH_BODY: "Initial body",
      [WORKSPACE_SLUG_ENV]: "private-ws",
    })
    expect(r.status).toBe(0)
    const l = log()
    expect(l).toContain(MARKER)
    expect(l).toContain("session `sess-1`")
    expect(l).toContain("host `local`")
    expect(l).not.toContain("cwd")
    expect(l).not.toContain("private-ws")
  })

  it("stamps host `local` by default and follows AGENTPROTO_PR_FOOTER_HOST", () => {
    const prior = process.env.AGENTPROTO_PR_FOOTER_HOST
    delete process.env.AGENTPROTO_PR_FOOTER_HOST
    try {
      runShim(["pr", "create", "--title", "t", "--body", "b"], { FAKE_GH_BODY: "Initial body" })
      expect(log()).toContain("host `local`")
      rmSync(ghLog, { force: true })
      runShim(["pr", "create", "--title", "t", "--body", "b"], {
        FAKE_GH_BODY: "Initial body",
        AGENTPROTO_PR_FOOTER_HOST: "ci-box",
      })
      expect(log()).toContain("host `ci-box`")
    } finally {
      if (prior !== undefined) process.env.AGENTPROTO_PR_FOOTER_HOST = prior
    }
  })

  it("does not stamp a repo listed in the skip env, matching it case-insensitively", () => {
    const r = runShim(["pr", "create", "--title", "t", "--body", "b"], {
      FAKE_GH_BODY: "Initial body",
      [SKIP_REPOS_ENV]: JSON.stringify(["ACME/Widgets"]),
    })
    expect(r.status).toBe(0)
    expect(r.stdout).toContain(PR_URL)
    // The real create ran, but no footer view/PATCH followed.
    expect(log()).toContain("create")
    expect(log()).not.toContain("PATCH")
  })

  it("writes no footer (no host or session id) on a repo outside our owners", () => {
    const r = runShim(["pr", "create", "--title", "t", "--body", "b"], {
      FAKE_GH_BODY: "Initial body",
      [OWNERS_ENV]: JSON.stringify(["someone-else"]),
    })
    expect(r.status).toBe(0)
    expect(log()).toContain("create")
    expect(log()).not.toContain("PATCH")
    expect(log()).not.toContain("sess-1")
  })

  it("writes no footer when no owner is configured at all", () => {
    const r = runShim(["pr", "create"], { FAKE_GH_BODY: "Initial body", [OWNERS_ENV]: "" })
    expect(r.status).toBe(0)
    expect(log()).not.toContain("PATCH")
  })

  it("does not double-stamp when the body already carries the marker", () => {
    const r = runShim(["pr", "create"], {
      FAKE_GH_BODY: `Body ${MARKER} already`,
    })
    expect(r.status).toBe(0)
    // pr view ran, but the PATCH is skipped — no `api` invocation logged.
    expect(log()).not.toContain("PATCH")
  })

  it("passes the exit code through and skips stamping on a failed create", () => {
    const r = runShim(["pr", "create"], { FAKE_GH_CREATE_EXIT: "3" })
    expect(r.status).toBe(3)
    // exitCode !== 0 → no footer step at all.
    expect(log()).not.toContain("PATCH")
  })

  it("passes non-targeted subcommands straight through (no stamping)", () => {
    const r = runShim(["issue", "list"])
    expect(r.status).toBe(0)
    expect(log()).not.toContain("PATCH")
    // The real gh still ran (the passthrough).
    expect(log()).toContain("issue")
  })

  it("behaves as gh-absent (exit 127) when no real gh is on PATH", () => {
    const r = runShim(["pr", "create"], {}, shimDir)
    expect(r.status).toBe(127)
  })

  describe.each([
    { name: "gh pr comment", args: ["pr", "comment", "42", "--body", "b"], url: COMMENT_URL, id: "555" },
    { name: "gh issue comment", args: ["issue", "comment", "7", "--body", "b"], url: ISSUE_COMMENT_URL, id: "777" },
  ])("$name", ({ args, url, id }) => {
    const patched = () => log().includes("PATCH")

    it("stamps the footer after the body the server holds, through its comment endpoint", () => {
      const r = runShim(args, { FAKE_GH_COMMENT_BODY: "Initial comment" })
      expect(r.status).toBe(0)
      expect(r.stdout).toContain(url)
      const l = log()
      expect(l).toContain(`repos/acme/widgets/issues/comments/${id}`)
      expect(l).toContain("PATCH")
      expect(l).toContain("body=Initial comment\n\n---\n<sub>")
      expect(l).toContain(MARKER)
      expect(l).toContain("session `sess-1`")
      expect(l).toContain("— comment")
    })

    // 65000 is GitHub's comment size limit.
    it.each([20_000, 65_000])("keeps a long multi-line body of %i characters whole ahead of the footer", size => {
      const body = JSON.stringify(`first line\n${"x".repeat(size)}\nlast line`)
      const file = join(root, "comment.json")
      writeFileSync(file, `{"body": ${body}}`)
      const r = runShim(args, { FAKE_GH_COMMENT_BODY_FILE: file })
      expect(r.status).toBe(0)
      const l = log()
      expect(l).toContain("PATCH")
      expect(l).toContain(`body=first line\n${"x".repeat(size)}\nlast line\n\n---\n<sub>`)
    })

    it("does not double-stamp a comment that already carries a rendered footer", () => {
      const r = runShim(args, { FAKE_GH_COMMENT_BODY: `Hi\\n\\n---\\n<sub>🤖 **${MARKER}** — PR</sub>` })
      expect(r.status).toBe(0)
      expect(patched()).toBe(false)
    })

    it("stamps nothing and keeps the exit code when the comment cannot be read", () => {
      const r = runShim(args, { FAKE_GH_COMMENT_READ_FAIL: "1" })
      expect(r.status).toBe(0)
      expect(patched()).toBe(false)
    })

    it("keeps exit 0 and the URL when the footer write fails", () => {
      const r = runShim(args, { FAKE_GH_COMMENT_BODY: "Initial comment", FAKE_GH_PATCH_EXIT: "1" })
      expect(r.status).toBe(0)
      expect(r.stdout).toContain(url)
    })

    it("writes nothing when the body read back is empty", () => {
      const r = runShim(args, { FAKE_GH_COMMENT_BODY: "" })
      expect(r.status).toBe(0)
      expect(patched()).toBe(false)
    })

    it("passes the exit code through and stamps nothing on a failed comment", () => {
      const r = runShim(args, { FAKE_GH_COMMENT_EXIT: "3" })
      expect(r.status).toBe(3)
      expect(log()).not.toContain("api")
    })

    it("does not stamp a repo listed in the skip env, case-insensitively", () => {
      const r = runShim(args, {
        FAKE_GH_COMMENT_BODY: "Initial comment",
        [SKIP_REPOS_ENV]: JSON.stringify(["ACME/Widgets"]),
      })
      expect(r.status).toBe(0)
      expect(r.stdout).toContain(url)
      expect(log()).not.toContain("api")
    })

    it("writes no footer on a repo outside our owners", () => {
      const r = runShim(args, {
        FAKE_GH_COMMENT_BODY: "Initial comment",
        [OWNERS_ENV]: JSON.stringify(["someone-else"]),
      })
      expect(r.status).toBe(0)
      expect(log()).not.toContain("api")
      expect(log()).not.toContain("sess-1")
    })

    it("stamps nothing when the shim only counts (provenance off)", () => {
      const r = runShim(args, { FAKE_GH_COMMENT_BODY: "Initial comment", [GH_PROVENANCE_ENABLE_ENV]: "0" })
      expect(r.status).toBe(0)
      expect(log()).not.toContain("api")
    })

    it("passes `--edit-last` straight through, no read and no write", () => {
      const r = runShim([...args, "--edit-last"], { FAKE_GH_COMMENT_BODY: "Edited" })
      expect(r.status).toBe(0)
      expect(log()).not.toContain("api")
      expect(log()).toContain("--edit-last")
    })

    it("passes `--delete-last` straight through, no read and no write", () => {
      const r = runShim([args[0]!, "comment", args[2]!, "--delete-last", "--yes"])
      expect(r.status).toBe(0)
      expect(log()).not.toContain("api")
      expect(log()).toContain("--delete-last")
    })
  })
})

// --- Behavioural: a body rewrite keeps the runner's footer --------------------

describe("generated shim — body rewrites keep an existing footer", () => {
  let root: string
  let shimDir: string
  let fakeDir: string
  let ghLog: string
  let state: string

  const PR_URL = "https://github.com/acme/widgets/pull/42"
  const FOOTER = `<sub>🤖 **${MARKER}** — PR · session \`sess-0\` · claude-code</sub>`
  const STAMPED = `Old body\n\n---\n${FOOTER}`

  /** A stateful node fake `gh`: the PR body lives in `$FAKE_GH_STATE`, so a
   *  `pr edit` / `api -X PATCH` really replaces it and a later read sees the
   *  result. Each invocation's argv is logged as one JSON line. */
  const FAKE_GH = String.raw`#!${process.execPath}
"use strict"
const fs = require("node:fs")
const args = process.argv.slice(2)
fs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(args) + "\n")
const read = () => fs.readFileSync(process.env.FAKE_GH_STATE, "utf8")
const write = b => fs.writeFileSync(process.env.FAKE_GH_STATE, b)
const URL = "${PR_URL}"
if (args[0] === "pr" && args[1] === "view") {
  if (process.env.FAKE_GH_READ_FAIL) process.exit(1)
  process.stdout.write(JSON.stringify({ url: URL, body: read() }) + "\n")
  process.exit(0)
}
if (args[0] === "pr" && args[1] === "edit") {
  const code = Number(process.env.FAKE_GH_EDIT_EXIT || 0)
  if (code !== 0) { process.stderr.write("edit failed\n"); process.exit(code) }
  for (let i = 2; i < args.length; i++) {
    const a = args[i]
    if (a === "--body" || a === "-b") write(args[++i])
    else if (a.startsWith("--body=")) write(a.slice(7))
    else if (a === "--body-file" || a === "-F") {
      const f = args[++i]
      write(fs.readFileSync(f === "-" ? 0 : f, "utf8"))
    }
  }
  process.stdout.write(URL + "\n")
  process.exit(0)
}
if (args[0] === "repo" && args[1] === "view") {
  process.stdout.write(JSON.stringify({ owner: { login: process.env.FAKE_GH_REPO_OWNER || "acme" }, name: "widgets" }) + "\n")
  process.exit(0)
}
if (args[0] === "api") {
  const field = args.find(a => a.startsWith("body="))
  if (args.includes("PATCH") && field) {
    write(field.slice(5))
    process.stdout.write("{}\n")
    process.exit(0)
  }
  if (process.env.FAKE_GH_READ_FAIL) process.exit(1)
  process.stdout.write(JSON.stringify({ body: read() }) + "\n")
  process.exit(0)
}
process.exit(0)
`

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "gh-shim-edit-"))
    fakeDir = join(root, "bin")
    shimDir = await ensureGhShimDir({ baseDir: join(root, "shim"), nodePath: process.execPath })
    ghLog = join(root, "gh.log")
    state = join(root, "body.txt")
    mkdirSync(fakeDir, { recursive: true })
    writeFileSync(join(fakeDir, "gh"), FAKE_GH)
    chmodSync(join(fakeDir, "gh"), 0o755)
  })

  function runShim(args: string[], extraEnv: Record<string, string> = {}, input?: string) {
    return spawnSync(process.execPath, [join(shimDir, "gh"), ...args], {
      encoding: "utf8",
      ...(input !== undefined ? { input } : {}),
      env: {
        ...process.env,
        PATH: `${shimDir}${delimiter}${fakeDir}`,
        FAKE_GH_LOG: ghLog,
        FAKE_GH_STATE: state,
        [OWNERS_ENV]: JSON.stringify(["acme"]),
        [SESSION_ID_ENV]: "sess-1",
        ...extraEnv,
      },
    })
  }

  const calls = (): string[][] =>
    existsSync(ghLog)
      ? readFileSync(ghLog, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l) as string[])
      : []
  const patches = () => calls().filter(c => c[0] === "api" && c.includes("PATCH") && c.some(a => a.startsWith("body=")))
  const body = () => readFileSync(state, "utf8")
  const footerCount = (s: string) => s.split(FOOTER).length - 1

  it("`pr edit --body` keeps the footer the PR already carried", () => {
    writeFileSync(state, STAMPED)
    const r = runShim(["pr", "edit", PR_URL, "--body", "Rewritten body"])
    expect(r.status).toBe(0)
    // gh's own output is untouched.
    expect(r.stdout).toBe(`${PR_URL}\n`)
    expect(body()).toBe(`Rewritten body\n\n---\n${FOOTER}`)
    // The rewrite went through on the shared PATCH path, against the right PR.
    expect(patches()).toHaveLength(1)
    expect(patches()[0]).toContain("repos/acme/widgets/pulls/42")
  })

  it("covers the short and inline body flags (`-b`, `--body=`)", () => {
    writeFileSync(state, STAMPED)
    expect(runShim(["pr", "edit", "42", "-b", "Short flag"]).status).toBe(0)
    expect(body()).toBe(`Short flag\n\n---\n${FOOTER}`)
    writeFileSync(state, STAMPED)
    expect(runShim(["pr", "edit", "--body=Inline flag"]).status).toBe(0)
    expect(body()).toBe(`Inline flag\n\n---\n${FOOTER}`)
  })

  it("`pr edit --body-file` keeps the footer", () => {
    writeFileSync(state, STAMPED)
    const file = join(root, "new-body.md")
    writeFileSync(file, "From a file\n")
    const r = runShim(["pr", "edit", PR_URL, "--body-file", file])
    expect(r.status).toBe(0)
    expect(body()).toBe(`From a file\n\n---\n${FOOTER}`)
  })

  it("`pr edit -F -` keeps the footer and leaves stdin to gh", () => {
    writeFileSync(state, STAMPED)
    const r = runShim(["pr", "edit", PR_URL, "-F", "-"], {}, "From stdin\n")
    expect(r.status).toBe(0)
    // The fake gh read the body off stdin, so the shim's own reads never ate it.
    expect(body()).toBe(`From stdin\n\n---\n${FOOTER}`)
  })

  it("does not restore a footer on a rewrite in a skip-listed repo", () => {
    writeFileSync(state, STAMPED)
    const r = runShim(["pr", "edit", PR_URL, "--body", "Rewritten"], {
      [SKIP_REPOS_ENV]: JSON.stringify(["Acme/Widgets"]),
    })
    expect(r.status).toBe(0)
    expect(body()).toBe("Rewritten")
    expect(patches()).toHaveLength(0)
  })

  it("never re-adds a footer on `pr edit` for a repo outside our owners", () => {
    writeFileSync(state, STAMPED)
    const r = runShim(["pr", "edit", PR_URL, "--body", "Rewritten"], {
      [OWNERS_ENV]: JSON.stringify(["someone-else"]),
    })
    expect(r.status).toBe(0)
    expect(body()).toBe("Rewritten")
    expect(patches()).toHaveLength(0)
  })

  it("never duplicates a footer the new body already carries", () => {
    writeFileSync(state, STAMPED)
    const r = runShim(["pr", "edit", PR_URL, "--body", `Agent kept it\n\n---\n${FOOTER}`])
    expect(r.status).toBe(0)
    expect(footerCount(body())).toBe(1)
    expect(patches()).toHaveLength(0)
  })

  it("never adds a footer to a PR that had none", () => {
    writeFileSync(state, `Plain body that only mentions ${MARKER} in prose`)
    const r = runShim(["pr", "edit", PR_URL, "--body", "Rewritten"])
    expect(r.status).toBe(0)
    expect(body()).toBe("Rewritten")
    expect(patches()).toHaveLength(0)
  })

  it("a failed body read leaves the edit's exit code and result intact", () => {
    writeFileSync(state, STAMPED)
    const r = runShim(["pr", "edit", PR_URL, "--body", "Rewritten"], { FAKE_GH_READ_FAIL: "1" })
    expect(r.status).toBe(0)
    expect(r.stdout).toBe(`${PR_URL}\n`)
    expect(body()).toBe("Rewritten")
    expect(patches()).toHaveLength(0)
  })

  it("a failed edit keeps its own exit code and is never followed by a PATCH", () => {
    writeFileSync(state, STAMPED)
    const r = runShim(["pr", "edit", PR_URL, "--body", "Rewritten"], { FAKE_GH_EDIT_EXIT: "4" })
    expect(r.status).toBe(4)
    expect(r.stderr).toContain("edit failed")
    expect(body()).toBe(STAMPED)
    expect(patches()).toHaveLength(0)
  })

  it("an edit that doesn't touch the body passes straight through", () => {
    writeFileSync(state, STAMPED)
    const r = runShim(["pr", "edit", PR_URL, "--title", "New title"])
    expect(r.status).toBe(0)
    expect(calls()).toEqual([["pr", "edit", PR_URL, "--title", "New title"]])
  })

  it("`gh api -X PATCH .../pulls/N -f body=...` keeps the footer", () => {
    writeFileSync(state, STAMPED)
    const r = runShim(["api", "-X", "PATCH", "repos/acme/widgets/pulls/42", "-f", "body=Via the API"])
    expect(r.status).toBe(0)
    expect(body()).toBe(`Via the API\n\n---\n${FOOTER}`)
    expect(patches()).toHaveLength(2)
  })

  it("`gh api -X PATCH repos/{owner}/{repo}/...` resolves the placeholders: own repo keeps the footer", () => {
    writeFileSync(state, STAMPED)
    const r = runShim(["api", "-X", "PATCH", "repos/{owner}/{repo}/pulls/42", "-f", "body=Via the API"])
    expect(r.status).toBe(0)
    expect(body()).toBe(`Via the API\n\n---\n${FOOTER}`)
  })

  it("`gh api -X PATCH repos/{owner}/{repo}/...` on a repo outside our owners restores nothing", () => {
    writeFileSync(state, STAMPED)
    const r = runShim(["api", "-X", "PATCH", "repos/{owner}/{repo}/pulls/42", "-f", "body=Via the API"], {
      FAKE_GH_REPO_OWNER: "someone-else",
    })
    expect(r.status).toBe(0)
    expect(body()).toBe("Via the API")
  })

  it("a plain `gh api` read passes straight through", () => {
    writeFileSync(state, STAMPED)
    const r = runShim(["api", "repos/acme/widgets/pulls/42"])
    expect(r.status).toBe(0)
    expect(calls()).toEqual([["api", "repos/acme/widgets/pulls/42"]])
  })
})
