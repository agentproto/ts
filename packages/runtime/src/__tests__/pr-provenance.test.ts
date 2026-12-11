import { footerHasCost, replaceProvenanceFooter, MARKER as FOOTER_MARKER, buildFooter as buildFooterForRefresh } from "../pr-provenance.js"
/**
 * Unit tests for the pure PR-provenance footer core (pr-provenance.ts):
 *   - buildFooter stays BYTE-IDENTICAL to the runner-lane format that
 *     scripts/lib/__tests__/provenance-footer.test.mjs pins (one format,
 *     re-exported — not a parallel one), and renders the daemon-lane
 *     additions (auth profile, supervisor, source "daemon" host/cwd)
 *   - sessionFooterProvenance maps a SessionDescriptor-shaped executor +
 *     supervisor onto the footer's provenance shape
 *   - parseGhPrCreate recognises a `gh pr create` and extracts url + number
 *   - pickExecutorSession attributes a command to the right agent session
 *   - appendFooterOnce is idempotent on the marker
 */

import { describe, expect, it } from "vitest"
import {
  appendFooterOnce,
  buildFooter,
  buildSessionPrFooter,
  commitMessageWithSessionTrailer,
  collectBranchAuthors,
  MARKER,
  parseGhPrCreate,
  detectShellPrCreate,
  detectShellWorkflowDispatch,
  hasProvenanceFooter,
  footerSessionId,
  footerAuthors,
  footerOpenedBy,
  footerIsRicherThan,
  pickExecutorSession,
  sessionFooterProvenance,
  sessionIdsFromTrailers,
  type FooterSession,
} from "../pr-provenance.js"

describe("buildFooter — format parity with the runner lanes", () => {
  const baseProv = {
    sessionId: "sess_abc123",
    label: "fix-foo",
    adapter: "claude-code",
    model: "kimi-k2.7-code",
    tokensIn: 12345,
    tokensOut: 67890,
    costUsd: 0.1234,
  }

  it("CI shape is byte-identical to the existing render (run link, no host/cwd)", () => {
    const footer = buildFooter({
      prov: { ...baseProv, source: "adapter" },
      authMode: "subscription",
      runId: "123456789",
      runUrl: "https://github.com/agentproto/ts/actions/runs/123456789",
      sha: "abcdef1234567890",
      kind: "PR",
    })
    expect(footer).toBe(
      "\n\n---\n" +
        "<sub>🤖 **@agentproto-bot** — PR · session `sess_abc123` (`fix-foo`) · " +
        "claude-code / subscription · model `kimi-k2.7-code` · 12.3k in / 67.9k out · $0.1234 · " +
        "run [123456789](https://github.com/agentproto/ts/actions/runs/123456789) · " +
        "sha `abcdef1234567890`</sub>",
    )
  })

  it("local shape renders host/cwd + cost and omits the run link", () => {
    const footer = buildFooter({
      prov: {
        ...baseProv,
        source: "local",
        host: "jeremy-mac-studio",
        cwd: "/Volumes/SSD/Code/_agentproto-worktrees/ts/local-pr-provenance-audit",
        workspaceSlug: "ts",
      },
      authMode: "subscription",
      sha: "abcdef1234567890",
      kind: "PR",
    })
    expect(footer).toBe(
      "\n\n---\n" +
        "<sub>🤖 **@agentproto-bot** — PR · session `sess_abc123` (`fix-foo`) · " +
        "claude-code / subscription · model `kimi-k2.7-code` · 12.3k in / 67.9k out · $0.1234 (local) · " +
        "host `jeremy-mac-studio` · cwd `ts/local-pr-provenance-audit` · " +
        "sha `abcdef1234567890`</sub>",
    )
  })

  it("cwd without a workspaceSlug falls back to the bare leaf (back-compat)", () => {
    const footer = buildFooter({
      prov: { ...baseProv, source: "local", cwd: "/work/some-worktree" },
      authMode: "subscription",
      kind: "PR",
    })
    expect(footer).toContain("cwd `some-worktree`")
  })

  it("cwd at the workspace root (leaf == slug) renders the slug once, not doubled", () => {
    const footer = buildFooter({
      prov: {
        ...baseProv,
        source: "local",
        cwd: "/Volumes/Work/acme/demo-app/projects/agentproto/ts",
        workspaceSlug: "ts",
      },
      authMode: "subscription",
      kind: "PR",
    })
    expect(footer).toContain("cwd `ts`")
    expect(footer).not.toContain("cwd `ts/ts`")
  })

  it("never renders the auth-profile label (public PR body)", () => {
    const footer = buildFooter({
      prov: { ...baseProv, authProfile: "example-profile", source: "adapter" },
      authMode: "subscription",
      kind: "PR",
    })
    expect(footer).not.toContain("auth-profile")
    expect(footer).not.toContain("example-profile")
  })

  it("exposes the deterministic marker", () => {
    expect(MARKER).toBe("@agentproto-bot")
  })
})

describe("buildFooter — daemon-lane additions", () => {
  it("does not render the bound auth-profile identity between engine and model", () => {
    const footer = buildFooter({
      prov: {
        sessionId: "sess_d1",
        label: "daemon-run",
        adapter: "claude-code",
        authProfile: "example-profile",
        model: "opus-4.8",
        source: "daemon",
      },
      authMode: "subscription",
      kind: "PR",
    })
    expect(footer).toContain("claude-code / subscription · model `opus-4.8`")
    expect(footer).not.toContain("example-profile")
  })

  it("renders the supervisor and, for source=daemon, host/cwd (no run link)", () => {
    const footer = buildFooter({
      prov: {
        sessionId: "sess_child",
        adapter: "codex",
        parentSessionId: "sess_parent",
        source: "daemon",
        host: "build-box",
        cwd: "/work/pr-provenance-daemon-path",
      },
      authMode: "api-key",
      // A runId is present but source=daemon must still prefer host/cwd:
      runId: "999",
      runUrl: "https://x/999",
      kind: "PR",
    })
    expect(footer).toContain("supervisor `sess_parent`")
    expect(footer).toContain("host `build-box` · cwd `pr-provenance-daemon-path`")
    expect(footer).not.toContain("run [999]")
  })
})

describe("sessionFooterProvenance", () => {
  const session: FooterSession = {
    id: "sess_exec",
    kind: "agent-cli",
    status: "running",
    startedAt: "2026-07-21T10:00:00.000Z",
    label: "open-pr",
    cwd: "/work/wt",
    workspaceSlug: "ts",
    adapterSlug: "claude-code",
    harness: "claude-code",
    model: "opus-4.8",
    costUsd: 0.5,
    tokensIn: 100,
    tokensOut: 200,
    auth: { mode: "subscription" },
    accessProfile: { profileRef: "prof_1", label: "example-profile" },
  }

  it("maps executor + supervisor onto the footer prov shape (identity, not secret)", () => {
    const { prov, authMode } = sessionFooterProvenance(session, {
      supervisor: { id: "sess_super" },
      host: "build-box",
    })
    expect(prov).toMatchObject({
      sessionId: "sess_exec",
      label: "open-pr",
      adapter: "claude-code",
      model: "opus-4.8",
      authProfile: "example-profile",
      parentSessionId: "sess_super",
      source: "daemon",
      host: "build-box",
      cwd: "/work/wt",
      workspaceSlug: "ts",
      costUsd: 0.5,
      tokensIn: 100,
      tokensOut: 200,
    })
    expect(authMode).toBe("subscription")
  })

  it("prefers the profile label, falls back to its ref, never leaks a credential", () => {
    const { prov } = sessionFooterProvenance(
      { ...session, accessProfile: { profileRef: "prof_only" } },
      {},
    )
    expect(prov.authProfile).toBe("prof_only")
  })

  it("buildSessionPrFooter renders a full daemon footer end to end", () => {
    const footer = buildSessionPrFooter(session, { supervisor: { id: "sess_super" }, host: "build-box" })
    expect(footer).toContain("session `sess_exec` (`open-pr`)")
    expect(footer).toContain("claude-code / subscription")
    expect(footer).not.toContain("example-profile")
    expect(footer).toContain("supervisor `sess_super`")
    expect(footer).not.toContain("legacy fallback")
  })

  it("renders cost/tokens for a non-claude-code harness with adapter-sourced usage (opencode/openrouter)", () => {
    // The footer builder itself is adapter-agnostic — it only reads
    // `session.costUsd`/tokensIn/tokensOut, regardless of `usageSource`. This
    // pins that an opencode session with adapter-reported spend (not
    // claude-code, not "computed" from the pricing catalog) renders its cost
    // segment exactly like a claude-code session does.
    const opencodeSession: FooterSession = {
      id: "sess_33eb9dfc",
      kind: "agent-cli",
      status: "exited",
      startedAt: "2026-09-04T21:00:00.000Z",
      cwd: "/Users/dev/agentproto/e2b-template-baked",
      adapterSlug: "opencode",
      harness: "opencode",
      model: "openrouter/z-ai/glm-5.3-flash",
      costUsd: 0.0971799,
      tokensIn: 4200,
      tokensOut: 1800,
    }
    const footer = buildSessionPrFooter(opencodeSession, { host: "mac.home" })
    expect(footer).toContain("opencode")
    expect(footer).toContain("model `openrouter/z-ai/glm-5.3-flash`")
    expect(footer).toContain("$0.0972")
    expect(footer).toContain("4.2k in / 1.8k out")
  })
})

describe("parseGhPrCreate", () => {
  it("extracts url + number from a successful create", () => {
    expect(
      parseGhPrCreate("gh", ["pr", "create", "--title", "x"], "https://github.com/agentproto/ts/pull/601\n"),
    ).toEqual({ url: "https://github.com/agentproto/ts/pull/601", number: 601 })
  })

  it("takes the LAST pull URL so an advisory notice can't shadow the real one", () => {
    const stdout =
      "Warning: see https://github.com/agentproto/ts/pull/1 for context\nhttps://github.com/agentproto/ts/pull/602\n"
    expect(parseGhPrCreate("/usr/bin/gh", ["pr", "create"], stdout)).toEqual({
      url: "https://github.com/agentproto/ts/pull/602",
      number: 602,
    })
  })

  it("returns null for non-create gh commands and non-gh commands", () => {
    expect(parseGhPrCreate("gh", ["pr", "view", "1"], "https://x/pull/1")).toBeNull()
    expect(parseGhPrCreate("gh", ["issue", "create"], "https://x/pull/1")).toBeNull()
    expect(parseGhPrCreate("git", ["pr", "create"], "https://x/pull/1")).toBeNull()
  })

  it("returns null when a create printed no PR URL", () => {
    expect(parseGhPrCreate("gh", ["pr", "create"], "aborting: already exists\n")).toBeNull()
  })
})

describe("pickExecutorSession", () => {
  const mk = (over: Partial<FooterSession>): FooterSession => ({
    id: "s",
    kind: "agent-cli",
    status: "running",
    startedAt: "2026-07-21T10:00:00.000Z",
    cwd: "/work/wt",
    ...over,
  })

  it("prefers the newest LIVE agent-cli session whose cwd is related", () => {
    const sessions = [
      mk({ id: "old", startedAt: "2026-07-21T09:00:00.000Z" }),
      mk({ id: "new", startedAt: "2026-07-21T11:00:00.000Z" }),
      mk({ id: "cmd", kind: "command" }),
    ]
    expect(pickExecutorSession(sessions, "/work/wt/sub/dir")?.id).toBe("new")
  })

  it("falls back to the newest matching session when none are alive", () => {
    const sessions = [
      mk({ id: "a", status: "exited", startedAt: "2026-07-21T09:00:00.000Z" }),
      mk({ id: "b", status: "exited", startedAt: "2026-07-21T10:30:00.000Z" }),
    ]
    expect(pickExecutorSession(sessions, "/work/wt")?.id).toBe("b")
  })

  it("returns undefined when no agent-cli session matches the cwd", () => {
    expect(pickExecutorSession([mk({ cwd: "/elsewhere" })], "/work/wt")).toBeUndefined()
    expect(pickExecutorSession([mk({ kind: "command" })], "/work/wt")).toBeUndefined()
  })
})

describe("appendFooterOnce", () => {
  it("appends the footer once and is idempotent on the marker", () => {
    const footer = `\n\n---\n<sub>🤖 **${MARKER}** — PR</sub>`
    const once = appendFooterOnce("Body text.", footer)
    expect(once).toBe("Body text." + footer)
    expect(appendFooterOnce(once, footer)).toBe(once)
  })
})

describe("detectShellPrCreate", () => {
  it("detects a plain and a compound shell create, taking the LAST pull url", () => {
    expect(
      detectShellPrCreate("gh pr create --title t --body b", "https://github.com/o/r/pull/7"),
    ).toEqual({ url: "https://github.com/o/r/pull/7", number: 7 })
    expect(
      detectShellPrCreate(
        'git push -u origin fix/x && gh pr create --title "t" | tail -1 && git checkout main',
        "Warning: see https://github.com/o/r/pull/1\nhttps://github.com/o/r/pull/998\nSwitched to branch 'main'",
      ),
    ).toEqual({ url: "https://github.com/o/r/pull/998", number: 998 })
  })

  it("ignores commands that only QUOTE the phrase (grep/echo) or aren't a create", () => {
    expect(
      detectShellPrCreate('grep -rn "gh pr create" src/', "src/x.ts: https://github.com/o/r/pull/42"),
    ).toBeNull()
    expect(
      detectShellPrCreate("echo 'gh pr create'", "https://github.com/o/r/pull/42"),
    ).toBeNull()
    expect(
      detectShellPrCreate("gh pr view 42", "https://github.com/o/r/pull/42"),
    ).toBeNull()
    expect(detectShellPrCreate("gh pr createx", "https://github.com/o/r/pull/42")).toBeNull()
  })

  it("returns null without a command, a result, or a pull url in the result", () => {
    expect(detectShellPrCreate(undefined, "https://github.com/o/r/pull/1")).toBeNull()
    expect(detectShellPrCreate("gh pr create", undefined)).toBeNull()
    expect(detectShellPrCreate("gh pr create", "no url printed")).toBeNull()
  })
})

describe("hasProvenanceFooter", () => {
  it("detects only a RENDERED footer, not a prose mention of the marker", () => {
    const footer = buildFooter({ prov: { sessionId: "sess_x" }, kind: "PR" })
    expect(hasProvenanceFooter(`Body.${footer}`)).toBe(true)
    // A PR body DISCUSSING the provenance machinery (e.g. #999) quotes the
    // marker without carrying a footer — it must still be stampable.
    expect(hasProvenanceFooter("This PR fixes the `@agentproto-bot` footer stamper.")).toBe(false)
    expect(hasProvenanceFooter("Plain body.")).toBe(false)
  })

  it("appendFooterOnce appends to a body that only mentions the marker in prose", () => {
    const footer = buildFooter({ prov: { sessionId: "sess_x" }, kind: "PR" })
    const prose = "Explains the @agentproto-bot marker."
    expect(appendFooterOnce(prose, footer)).toBe(prose + footer)
    expect(appendFooterOnce(prose + footer, footer)).toBe(prose + footer)
  })
})

describe("footer cost refresh", () => {
  const render = (prov: Record<string, unknown>) =>
    buildFooterForRefresh({ prov, authMode: "subscription", sha: undefined, kind: "PR" })

  it("footerHasCost only sees a spend inside the footer line", () => {
    const body = `Costs $5 to run.\n\n---\n<sub>🤖 **${FOOTER_MARKER}** — PR · session \`s\`</sub>`
    expect(footerHasCost(body)).toBe(false)
    const withCost = `Body.\n\n---\n<sub>🤖 **${FOOTER_MARKER}** — PR · $0.4200 · host \`h\`</sub>`
    expect(footerHasCost(withCost)).toBe(true)
  })

  it("replaceProvenanceFooter swaps only the footer block and keeps the body", () => {
    const first = render({ sessionId: "sess_a", adapter: "claude-code", host: "mac", cwd: "/x" })
    const body = `# Title\n\nProse mentioning ${FOOTER_MARKER} in passing.${first}`
    const fresh = render({ sessionId: "sess_a", adapter: "claude-code", costUsd: 1.5, host: "mac", cwd: "/x" })
    const out = replaceProvenanceFooter(body, fresh)
    expect(out.startsWith(`# Title\n\nProse mentioning ${FOOTER_MARKER} in passing.`)).toBe(true)
    expect(out.endsWith(fresh)).toBe(true)
    expect(out.match(new RegExp(`<sub>[^\\n]*${FOOTER_MARKER}`, "g"))?.length).toBe(1)
    expect(footerHasCost(out)).toBe(true)
  })

  it("replaceProvenanceFooter appends when the body has no footer yet", () => {
    const fresh = render({ sessionId: "sess_a", adapter: "claude-code", costUsd: 1.5, host: "mac", cwd: "/x" })
    expect(replaceProvenanceFooter("Body.", fresh)).toBe(`Body.${fresh}`)
  })
})

describe("footerSessionId", () => {
  it("extracts the session id a rendered footer names", () => {
    const body = `Body.\n\n---\n<sub>🤖 **${FOOTER_MARKER}** — PR · session \`sess_33eb9dfc\` · opencode · host \`mac.home\`</sub>`
    expect(footerSessionId(body)).toBe("sess_33eb9dfc")
  })

  it("recognizes the gh PATH shim's own thin footer shape too — same 'session `<id>`' segment", () => {
    // gh-provenance-shim.ts's inlined buildFooter() renders this exact shape:
    // session + adapter + model + host + cwd, nothing else.
    const shimFooter = `Body.\n\n---\n<sub>🤖 **${FOOTER_MARKER}** — PR · session \`sess_exec\` · opencode · model \`openrouter/z-ai/glm-5.3-flash\` · host \`mac.home\` · cwd \`e2b-template-baked\`</sub>`
    expect(footerSessionId(shimFooter)).toBe("sess_exec")
  })

  it("returns undefined for a footer that names no session (legacy fallback) or no footer at all", () => {
    expect(footerSessionId(`Body.\n\n---\n<sub>🤖 **${FOOTER_MARKER}** — PR · legacy fallback (api-key)</sub>`)).toBeUndefined()
    expect(footerSessionId("Body with no footer at all.")).toBeUndefined()
  })
})

describe("footerIsRicherThan", () => {
  const render = (prov: Record<string, unknown>) =>
    buildFooterForRefresh({ prov, authMode: "subscription", sha: undefined, kind: "PR" })
  const thinShimFooter = (sessionId: string) =>
    `\n\n---\n<sub>🤖 **${FOOTER_MARKER}** — PR · session \`${sessionId}\` · opencode · model \`openrouter/z-ai/glm-5.3-flash\` · host \`mac.home\` · cwd \`e2b-template-baked\`</sub>`

  it("a full daemon render is richer than the shim's thin footer once cost is known", () => {
    const fresh = render({ sessionId: "sess_exec", adapter: "opencode", model: "openrouter/z-ai/glm-5.3-flash", costUsd: 0.0971799, host: "mac.home", cwd: "e2b-template-baked" })
    expect(footerIsRicherThan(fresh, thinShimFooter("sess_exec"))).toBe(true)
  })

  it("an auth-profile gain alone is not richer (the label is never rendered)", () => {
    const fresh = render({ sessionId: "sess_exec", adapter: "claude-code", authProfile: "example-profile", host: "h", cwd: "/x" })
    expect(footerIsRicherThan(fresh, thinShimFooter("sess_exec"))).toBe(false)
  })

  it("re-rendering the identical thin footer is NOT richer (no-op guard)", () => {
    const same = thinShimFooter("sess_exec")
    expect(footerIsRicherThan(same, same)).toBe(false)
  })

  it("a footer that only reformats without adding cost/tokens is not richer", () => {
    const fresh = render({ sessionId: "sess_exec", adapter: "opencode", model: "openrouter/z-ai/glm-5.3-flash", host: "different-host", cwd: "e2b-template-baked" })
    expect(footerIsRicherThan(fresh, thinShimFooter("sess_exec"))).toBe(false)
  })
})

describe("buildFooter — authorship (Authored by / Opened by)", () => {
  const authors = [
    {
      sessionId: "sess_box1",
      adapter: "codex",
      model: "free-model",
      authProfile: "openrouter-free",
      sandboxProvider: "e2b",
      costUsd: 0.0031,
    },
    {
      sessionId: "sess_box2",
      adapter: "opencode",
      sandboxProvider: "computer",
      costUsd: 0.0125,
    },
  ]

  it("renders 'Opened by' and hides the opener's ledger even with no authors", () => {
    const footer = buildFooter({
      prov: { sessionId: "sess_box1", costUsd: 469, tokensIn: 10, tokensOut: 20, openedBy: "sess_orchestrator" },
      kind: "PR",
    })
    expect(footer).toContain("Opened by `sess_orchestrator`")
    expect(footer).not.toContain("$469")
    expect(footer).not.toContain("10 in")
  })

  it("renders one 'Authored by' entry per author, with its own cost", () => {
    const footer = buildFooter({
      prov: {
        sessionId: "sess_orchestrator",
        model: "expensive-orchestrator",
        costUsd: 469,
        authors,
        openedBy: "sess_orchestrator",
      },
      kind: "PR",
    })
    expect(footer).toContain("Authored by `sess_box1` (codex · model `free-model` · e2b · $0.0031)")
    expect(footer).toContain("Authored by `sess_box2` (opencode · computer · $0.0125)")
    expect(footer).toContain("Opened by `sess_orchestrator`")
  })

  it("suppresses the opener's cumulative cost/tokens when authors are attributed", () => {
    const footer = buildFooter({
      prov: { sessionId: "sess_orchestrator", costUsd: 469, tokensIn: 99999, tokensOut: 888, authors },
      kind: "PR",
    })
    expect(footer).not.toContain("$469")
    expect(footer).not.toContain("99.9k in / 888 out")
  })

  it("keeps the cumulative cost when no authors are attributed (back-compat)", () => {
    const footer = buildFooter({
      prov: { sessionId: "sess_solo", costUsd: 0.5, source: "daemon" },
      kind: "PR",
    })
    expect(footer).toContain("$0.5000")
    expect(footer).not.toContain("Authored by")
    expect(footer).not.toContain("Opened by")
  })

  it("sessionFooterProvenance threads authors + openedBy into the footer", () => {
    const session: FooterSession = { id: "sess_opener", kind: "agent-cli" }
    const { prov } = sessionFooterProvenance(session, { authors, openedBy: "sess_opener" })
    expect(prov.authors?.map(a => a.sessionId)).toEqual(["sess_box1", "sess_box2"])
    expect(prov.openedBy).toBe("sess_opener")
  })
})

describe("Agentproto-Session commit trailer", () => {
  it("appends the trailer to a plain message once, idempotently", () => {
    const stamped = commitMessageWithSessionTrailer("agentproto checkpoint: work on wt/x", "sess_box1")
    expect(stamped.split("\n\n").at(-1)).toBe("Agentproto-Session: sess_box1")
    expect(commitMessageWithSessionTrailer(stamped, "sess_box2")).toBe(stamped)
  })

  it("parses trailer ids out of one or many commit bodies", () => {
    const body = "agentproto checkpoint: uncommitted work on wt/x turn 3\n\nAgentproto-Session: sess_box1"
    expect(sessionIdsFromTrailers(body)).toEqual(["sess_box1"])
    expect(
      sessionIdsFromTrailers(`${body}\n${body.replace("sess_box1", "sess_box2")}`),
    ).toEqual(["sess_box1", "sess_box2"])
    expect(sessionIdsFromTrailers("no trailer here")).toEqual([])
  })
})

describe("collectBranchAuthors", () => {
  const sess = (over: Partial<FooterSession> & { id: string }): FooterSession => ({
    kind: "agent-cli",
    ...over,
  })

  it("matches sessions by sandboxDeliveryTarget.branch and enriches from the registry", () => {
    const sessions: FooterSession[] = [
      sess({
        id: "sess_box1",
        startedAt: "2026-10-20T10:00:00Z",
        harness: "codex",
        model: "free-model",
        sandboxProvider: "e2b",
        costUsd: 0.0031,
        sandboxDeliveryTarget: { branch: "wt/feat" },
      }),
      sess({ id: "sess_other", sandboxDeliveryTarget: { branch: "wt/other" } }),
    ]
    const trailers = sessionIdsFromTrailers(
      "agentproto checkpoint: work\n\nAgentproto-Session: sess_box2",
    )
    const authors = collectBranchAuthors(sessions, "wt/feat", trailers)
    expect(authors.map(a => a.sessionId)).toEqual(["sess_box1", "sess_box2"])
    expect(authors[0]).toMatchObject({ adapter: "codex", model: "free-model", sandboxProvider: "e2b" })
    // Unknown trailer id survives as an id-only entry — the author is named
    // even when its descriptor is gone.
    expect(authors[1]).toEqual({ sessionId: "sess_box2" })
  })

  it("dedupes ids named by both sources and never matches a different branch", () => {
    const sessions: FooterSession[] = [
      sess({ id: "sess_box1", sandboxDeliveryTarget: { branch: "wt/feat" } }),
    ]
    const trailers = ["sess_box1"]
    expect(collectBranchAuthors(sessions, "wt/feat", trailers).map(a => a.sessionId)).toEqual(["sess_box1"])
    expect(collectBranchAuthors(sessions, "wt/main", trailers)).toEqual([{ sessionId: "sess_box1" }])
  })
})

describe("collectBranchAuthors : workspace scoping (branch names are repo-local)", () => {
  const sess = (over: Partial<FooterSession> & { id: string }): FooterSession => ({
    kind: "agent-cli",
    ...over,
  })

  it("credits only the PR's own workspace, even when another workspace used the same branch name", () => {
    const sessions: FooterSession[] = [
      sess({
        id: "sess_box_here",
        workspaceSlug: "ts",
        startedAt: "2026-10-20T10:00:00Z",
        harness: "codex",
        costUsd: 0.0031,
        sandboxDeliveryTarget: { branch: "wt/feat" },
      }),
      sess({
        id: "sess_box_elsewhere",
        workspaceSlug: "other",
        startedAt: "2026-10-20T11:00:00Z",
        harness: "claude-code",
        costUsd: 42,
        sandboxDeliveryTarget: { branch: "wt/feat" },
      }),
    ]
    const authors = collectBranchAuthors(sessions, "wt/feat", [], { workspaceSlug: "ts" })
    expect(authors.map(a => a.sessionId)).toEqual(["sess_box_here"])
    // Without a scope (no workspace known) the legacy behaviour stands.
    expect(collectBranchAuthors(sessions, "wt/feat").map(a => a.sessionId)).toEqual([
      "sess_box_here",
      "sess_box_elsewhere",
    ])
  })

  it("still resolves an explicit trailer id globally, whatever its workspace", () => {
    const sessions: FooterSession[] = [
      sess({ id: "sess_box_here", workspaceSlug: "ts", sandboxDeliveryTarget: { branch: "wt/feat" } }),
      sess({ id: "sess_rescued", workspaceSlug: "other" }),
    ]
    const authors = collectBranchAuthors(sessions, "wt/feat", ["sess_rescued"], { workspaceSlug: "ts" })
    expect(authors.map(a => a.sessionId)).toEqual(["sess_box_here", "sess_rescued"])
  })

  it("credits the session a PR is opened FOR, whatever its branch", () => {
    const sessions: FooterSession[] = [
      sess({ id: "sess_box_here", workspaceSlug: "ts", sandboxDeliveryTarget: { branch: "wt/feat" } }),
      sess({ id: "sess_target", workspaceSlug: "ts", sandboxDeliveryTarget: { branch: "wt/other" } }),
    ]
    const authors = collectBranchAuthors(sessions, "wt/feat", [], {
      workspaceSlug: "ts",
      extraSessionIds: ["sess_target"],
    })
    expect(authors.map(a => a.sessionId)).toEqual(["sess_box_here", "sess_target"])
  })
})

describe("footer authorship comparison", () => {
  const withAuthors = (body: string) => body

  it("reads the 'Authored by' entries, with their details", () => {
    const footer = buildFooter({
      prov: {
        sessionId: "sess_exec",
        authors: [
          { sessionId: "sess_box1", adapter: "codex", model: "free-model", costUsd: 0.0031 },
          { sessionId: "sess_gone" },
        ],
      },
      kind: "PR",
    })
    expect(footerAuthors(footer)).toEqual([
      { sessionId: "sess_box1", details: "codex · model `free-model` · $0.0031" },
      { sessionId: "sess_gone", details: "" },
    ])
    expect(withAuthors(footer)).toContain("Authored by")
  })

  it("reads the 'Opened by' entry", () => {
    const footer = buildFooter({ prov: { sessionId: "sess_exec", openedBy: "sess_orch" }, kind: "PR" })
    expect(footerOpenedBy(footer)).toBe("sess_orch")
    expect(footerOpenedBy(buildFooter({ prov: { sessionId: "sess_exec" }, kind: "PR" }))).toBeUndefined()
  })

  it("a new author, or a richer rendering of a known one, counts as richer", () => {
    const posted = buildFooter({
      prov: { sessionId: "sess_exec", authors: [{ sessionId: "sess_box1", adapter: "codex" }] },
      kind: "PR",
    })
    const rescued = buildFooter({
      prov: {
        sessionId: "sess_exec",
        authors: [
          { sessionId: "sess_box1", adapter: "codex" },
          { sessionId: "sess_rescue", adapter: "codex" },
        ],
      },
      kind: "PR",
    })
    expect(footerIsRicherThan(rescued, posted)).toBe(true)

    const idOnly = buildFooter({
      prov: { sessionId: "sess_exec", authors: [{ sessionId: "sess_box1" }] },
      kind: "PR",
    })
    const enriched = buildFooter({
      prov: {
        sessionId: "sess_exec",
        authors: [{ sessionId: "sess_box1", adapter: "codex", model: "free-model", costUsd: 0.0031 }],
      },
      kind: "PR",
    })
    expect(footerIsRicherThan(enriched, idOnly)).toBe(true)
    // …and the other way round never "upgrades".
    expect(footerIsRicherThan(idOnly, enriched)).toBe(false)
  })

  it("an unchanged authorship is not richer (no-op guard)", () => {
    const footer = buildFooter({
      prov: { sessionId: "sess_exec", authors: [{ sessionId: "sess_box1", adapter: "codex" }] },
      kind: "PR",
    })
    expect(footerIsRicherThan(footer, footer)).toBe(false)
  })
})

describe("detectShellWorkflowDispatch", () => {
  it("detects gh workflow run, with or without -R", () => {
    expect(detectShellWorkflowDispatch("gh workflow run conformance.yml")).toEqual({})
    expect(detectShellWorkflowDispatch("cd x && gh workflow run ci.yml -R acme/widgets -f a=b")).toEqual({ repo: "acme/widgets" })
    expect(detectShellWorkflowDispatch("gh workflow run ci.yml --repo=acme/widgets")).toEqual({ repo: "acme/widgets" })
  })
  it("ignores other commands and quoted mentions", () => {
    expect(detectShellWorkflowDispatch("gh workflow list")).toBeNull()
    expect(detectShellWorkflowDispatch("gh run list")).toBeNull()
    expect(detectShellWorkflowDispatch('echo "gh workflow run x"')).toBeNull()
    expect(detectShellWorkflowDispatch(undefined)).toBeNull()
  })
})
