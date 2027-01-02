/**
 * Every direct network call in the CLI is either a daemon call that goes through the common point
 * (`_daemon-helpers.ts`: `daemonFetch`, `daemonWsHeaders`, `loopbackOperatorHeaders`) or is listed here with its reason.
 * A new direct call fails this test until it is routed through the common point or listed.
 */
import { readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..")
const CALL = /\bfetch\s*\(|lib\.request\s*\(|lib\.get\s*\(|https?\.request\s*\(|https?\.get\s*\(|new WebSocket\s*\(|StreamableHTTPClientTransport\s*\(/g

/** Comment lines out, then a member access split across lines (`lib\n  .get(`) joined, so a wrapped call is seen. */
const code = (text: string): string =>
  text
    .split("\n")
    .filter(l => !/^\s*(\*|\/\/|\/\*)/.test(l))
    .join("\n")
    .replace(/\s*\n\s*\.(?=[A-Za-z_])/g, ".")

/** file -> number of call sites, and why none of them is a call that must carry the operator proof. */
const EXCEPTIONS: Record<string, { count: number; reason: string }> = {
  "app-serve.ts": { count: 2, reason: "serves an app's pages and tools to agents and browsers (its transport and the page script's own fetch): must not speak to the daemon as the operator" },
  "commands/_daemon-helpers.ts": { count: 6, reason: "the common point itself (daemonFetch and the HTTP helpers add the proof; the GET helper, wrapped over two lines, is a read)" },
  "commands/approvals-card-call.ts": { count: 1, reason: "the approval cards transport: its fetch is daemonFetch, which adds the proof" },
  "commands/approvals-secure-webhook.ts": { count: 2, reason: "api.telegram.org, not the daemon; the daemon transport goes through daemonFetch, which adds the proof" },
  "commands/auth.ts": { count: 2, reason: "daemonFetch for the reload; the two others read public provider metadata" },
  "commands/browser.ts": { count: 1, reason: "health probe of a browser adapter, not the daemon" },
  "commands/catalog.ts": { count: 1, reason: "downloads a public catalog" },
  "commands/chat-tui.ts": { count: 1, reason: "GET of a session event stream: a read, not a reserved act" },
  "commands/chat.ts": { count: 1, reason: "GET of a session event stream: a read, not a reserved act" },
  "commands/daemon.ts": { count: 1, reason: "unauthenticated /health probe" },
  "commands/daemon/linux.ts": { count: 1, reason: "unauthenticated /health probe" },
  "commands/daemon/windows.ts": { count: 1, reason: "unauthenticated /health probe" },
  "commands/ensure-daemon.ts": { count: 1, reason: "unauthenticated /health probe" },
  "commands/install.ts": { count: 2, reason: "downloads a package from a registry" },
  "commands/llm.ts": { count: 1, reason: "tests an LLM endpoint, not the daemon" },
  "commands/mcp-app.ts": { count: 1, reason: "stdio server inside the session that mounted the app: speaks for that session, never the operator" },
  "commands/mcp-bridge-call.ts": { count: 1, reason: "the URL names a caller session: that call is the session's, no proof" },
  "commands/mcp-bridge-tools-cache.ts": { count: 2, reason: "a method named fetch, no network call of its own" },
  "commands/mcp-bridge-upstream.ts": { count: 3, reason: "the bridge's transport: its fetch wrapper presents the proof" },
  "commands/sandbox.ts": { count: 2, reason: "defaultPost adds the proof through loopbackOperatorHeaders; defaultGet is a read" },
  "commands/serve.ts": { count: 2, reason: "a tunnel WebSocket to a rendezvous broker and a /health probe" },
  "commands/sessions.ts": { count: 2, reason: "GET of the events stream (a read) and a /health probe" },
  "commands/sessions/attach.ts": { count: 4, reason: "three terminal WebSockets sign through daemonWsHeaders; the fourth is a GET stream (a read)" },
  "commands/skill-install/fetch-pack.ts": { count: 2, reason: "downloads a skill pack" },
  "commands/voice.ts": { count: 1, reason: "bounded provider access-check call to the provider's own API (not the daemon) to verify a credential before storing it" },
  "commands/workspace-remote-local.ts": { count: 2, reason: "git and GitHub remotes, not the daemon" },
  "onboarding/context.ts": { count: 2, reason: "onboarding probes and a pairing socket, injected fetch" },
  "onboarding/steps/llm-gateway.ts": { count: 1, reason: "GET of the LLM endpoint status: a read" },
  "onboarding/steps/local-models.ts": { count: 1, reason: "lists local models, not the daemon" },
  "provider-catalog.ts": { count: 1, reason: "downloads a public provider catalog" },
  "registry/harness.ts": { count: 1, reason: "downloads a harness descriptor" },
  "util/pair-transport.ts": { count: 1, reason: "pairing WebSocket to a rendezvous broker" },
  "util/tunnel-serve.ts": { count: 1, reason: "tunnel to a rendezvous broker" },
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "__tests__" || name === "node_modules") continue
    const full = join(dir, name)
    if (statSync(full).isDirectory()) walk(full, out)
    else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) out.push(full)
  }
  return out
}

describe("direct network calls in the CLI", () => {
  it("sees a call split across lines, and ignores comments", () => {
    expect((code("const r = lib\n    .get(url)\nfetch (x)\n// fetch(y)\n * new WebSocket(z)").match(CALL) ?? []).length).toBe(2)
  })

  it("each one goes through the common point or is listed with its reason", () => {
    const found: Record<string, number> = {}
    for (const file of walk(SRC)) {
      const n = (code(readFileSync(file, "utf8")).match(CALL) ?? []).length
      if (n > 0) found[relative(SRC, file)] = n
    }
    const unlisted = Object.keys(found).filter(f => !(f in EXCEPTIONS))
    const changed = Object.keys(found).filter(f => f in EXCEPTIONS && EXCEPTIONS[f]!.count !== found[f])
    const gone = Object.keys(EXCEPTIONS).filter(f => !(f in found))
    expect({ unlisted, changed: changed.map(f => `${f}: ${found[f]} (listed ${EXCEPTIONS[f]!.count})`), gone }).toEqual({ unlisted: [], changed: [], gone: [] })
  })
})
