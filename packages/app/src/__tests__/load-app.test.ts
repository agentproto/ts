import { describe, it, expect, beforeAll, afterAll, vi } from "vitest"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import matter from "gray-matter"
import { defineAgent } from "@agentproto/agent"
import { defineWorkflow } from "@agentproto/workflow"
import { defineApp, AppDefinitionError } from "../define-app.js"
import { loadAppHandle, AppLoadError } from "../load-app.js"

const reviewerBody =
  "You are a rigorous reviewer.\nReport findings. Change nothing.\nNever run gh pr merge."

function buildApp(opts: { id?: string; workspace?: boolean } = {}) {
  return defineApp({
    agents: [
      {
        agent: defineAgent({
          schema: "agent/v1",
          id: "@agentik/reviewer",
          description: "A PR reviewer bundled with its review workflow.",
          model: "claude-sonnet-5",
          boundaries: ["Never run gh pr merge"],
          workflows: [{ ref: "review-and-fix" }],
        }),
        body: reviewerBody,
      },
      {
        agent: defineAgent({
          schema: "agent/v1",
          id: "fixer",
          description: "Applies a fix (no body — prompt composes).",
          model: "claude-sonnet-5",
          workflows: [{ ref: "review-and-fix" }],
        }),
      },
    ],
    workflows: [
      defineWorkflow({
        id: "review-and-fix",
        name: "Review and fix",
        description: "Read the diff, report findings.",
        version: "0.1.0",
        inputs: {},
        outputs: {},
        steps: [
          { id: "review", kind: "tool", tool: "read_diff" },
          { id: "report", kind: "tool", tool: "post_review" },
        ],
      }),
    ],
    ...(opts.workspace
      ? {
          workspace: {
            id: "@acme/reviewers",
            name: "Acme Reviewers",
            owner: { type: "guild" as const, id: "guild_123", slug: "acme" },
          },
        }
      : {}),
    ...(opts.id ? { id: opts.id, name: "Reviewer App", description: "Reviews PRs." } : {}),
  })
}

describe("loadAppHandle — the inverse of emit", () => {
  let dir: string
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "app-kit-load-"))
  })
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it("round-trips defineApp → emit → loadAppHandle (ids, bodies, workflow ids)", async () => {
    const original = buildApp()
    await original.emit(dir)

    const loaded = await loadAppHandle(dir)

    expect(loaded.agents.map((e) => e.agent.id).sort()).toEqual(
      original.agents.map((e) => e.agent.id).sort(),
    )
    const reviewer = loaded.agents.find((e) => e.agent.id === "@agentik/reviewer")
    expect(reviewer?.body).toBe(reviewerBody)
    const fixer = loaded.agents.find((e) => e.agent.id === "fixer")
    expect(fixer?.body).toBeUndefined()

    expect(loaded.workflows.map((w) => w.id)).toEqual(original.workflows.map((w) => w.id))
    expect(loaded.workflows[0]!.steps.map((s) => s.id)).toEqual(
      original.workflows[0]!.steps.map((s) => s.id),
    )
    expect(loaded.workspace).toBeUndefined()
  })

  it("round-trips a declarative agent-step workflow (WP-B4): agent.ref + prompt survive emit → loadAppHandle", async () => {
    const original = defineApp({
      id: "@acme/agent-step-app",
      agents: [
        {
          agent: defineAgent({
            schema: "agent/v1",
            id: "worker",
            description: "Does the thing.",
            model: "claude-sonnet-5",
            workflows: [{ ref: "do-thing" }],
          }),
          body: "You do the thing.",
        },
      ],
      workflows: [
        defineWorkflow({
          id: "do-thing",
          name: "Do thing",
          description: "One agent step.",
          version: "0.1.0",
          inputs: {},
          outputs: {},
          steps: [
            {
              id: "step1",
              kind: "agent",
              agent: { ref: "worker" },
              prompt: "Do the thing.",
            },
          ],
        }),
      ],
    })
    await original.emit(dir)

    const loaded = await loadAppHandle(dir)
    const step = loaded.workflows[0]!.steps[0] as unknown as {
      id: string
      kind: string
      agent?: { ref: string }
      prompt?: string
    }
    expect(step.kind).toBe("agent")
    expect(step.agent).toEqual({ ref: "worker" })
    expect(step.prompt).toBe("Do the thing.")
  })

  it("round-trips app identity (id/name/version/description) when set", async () => {
    const original = buildApp({ id: "@acme/reviewer-app" })
    await original.emit(dir)

    const loaded = await loadAppHandle(dir)
    expect(loaded.id).toBe(original.id)
    expect(loaded.name).toBe(original.name)
    expect(loaded.version).toBe(original.version)
    expect(loaded.description).toBe(original.description)
  })

  it("round-trips the home workspace", async () => {
    const original = buildApp({ workspace: true })
    await original.emit(dir)

    const loaded = await loadAppHandle(dir)
    expect(loaded.workspace?.id).toBe("@acme/reviewers")
    expect(loaded.workspace?.owner.type).toBe("guild")
  })

  it("re-validates the attachment invariant on load", async () => {
    const original = buildApp()
    const { agentPaths } = await original.emit(dir)

    // Corrupt both emitted AGENT.md files so neither lists the bundled
    // workflow anymore — APP.md still references it. The attachment
    // invariant (an orphaned bundled workflow) must catch this on load
    // exactly as a fresh defineApp() call would.
    for (const path of [agentPaths["@agentik/reviewer"]!, agentPaths["fixer"]!]) {
      const parsed = matter(await readFile(path, "utf8"))
      delete parsed.data.workflows
      await writeFile(path, matter.stringify(parsed.content, parsed.data), "utf8")
    }

    await expect(loadAppHandle(dir)).rejects.toThrow(AppDefinitionError)
    await expect(loadAppHandle(dir)).rejects.toThrow(/no agent lists it/i)
  })

  it("throws AppLoadError naming the path when APP.md is missing", async () => {
    const emptyDir = await mkdtemp(join(tmpdir(), "app-kit-load-empty-"))
    try {
      await expect(loadAppHandle(emptyDir)).rejects.toThrow(AppLoadError)
      await expect(loadAppHandle(emptyDir)).rejects.toThrow(/APP\.md/)
    } finally {
      await rm(emptyDir, { recursive: true, force: true })
    }
  })

  it("throws AppLoadError naming the path when a referenced AGENT.md is missing", async () => {
    const missingDir = await mkdtemp(join(tmpdir(), "app-kit-load-missing-agent-"))
    try {
      await mkdir(join(missingDir, ".agentproto"), { recursive: true })
      await writeFile(
        join(missingDir, ".agentproto", "APP.md"),
        [
          "---",
          "schema: app/v1",
          "version: 0.1.0",
          "agents:",
          "  - id: ghost",
          "    path: .agentproto/agents/ghost/AGENT.md",
          "workflows: []",
          "---",
          "",
        ].join("\n"),
      )
      await expect(loadAppHandle(missingDir)).rejects.toThrow(AppLoadError)
      await expect(loadAppHandle(missingDir)).rejects.toThrow(/ghost/)
    } finally {
      await rm(missingDir, { recursive: true, force: true })
    }
  })

  it("throws AppLoadError on a schema mismatch in APP.md's frontmatter", async () => {
    const badDir = await mkdtemp(join(tmpdir(), "app-kit-load-bad-schema-"))
    try {
      await mkdir(join(badDir, ".agentproto"), { recursive: true })
      await writeFile(
        join(badDir, ".agentproto", "APP.md"),
        ["---", "schema: not-app/v1", "agents: []", "workflows: []", "---", ""].join("\n"),
      )
      await expect(loadAppHandle(badDir)).rejects.toThrow(AppLoadError)
      await expect(loadAppHandle(badDir)).rejects.toThrow(/app\/v1/)
    } finally {
      await rm(badDir, { recursive: true, force: true })
    }
  })

  it("round-trips requires field when present", async () => {
    const app = defineApp({
      id: "@test/dependent-app",
      name: "Dependent App",
      requires: ["@test/base-app", "@test/util-app"],
      agents: [
        {
          agent: defineAgent({
            schema: "agent/v1",
            id: "worker",
            description: "Worker agent.",
            model: "claude-sonnet-5",
            workflows: [{ ref: "do-thing" }],
          }),
          body: "Do the thing.",
        },
      ],
      workflows: [
        defineWorkflow({
          id: "do-thing",
          name: "Do thing",
          description: "Does a thing.",
          version: "0.1.0",
          inputs: {},
          outputs: {},
          steps: [{ id: "step1", kind: "tool", tool: "noop" }],
        }),
      ],
    })
    await app.emit(dir)

    const loaded = await loadAppHandle(dir)
    expect(loaded.requires).toEqual(["@test/base-app", "@test/util-app"])

    const appPath = join(dir, ".agentproto", "APP.md")
    const parsed = matter(await readFile(appPath, "utf8"))
    expect(parsed.data.requires).toEqual(["@test/base-app", "@test/util-app"])
  })

  it("round-trips ui: html byte-equal, tools/csp preserved", async () => {
    const html = "<html><body><h1>Panel</h1></body></html>"
    const original = defineApp({
      agents: [
        {
          agent: defineAgent({
            schema: "agent/v1",
            id: "solo",
            description: "Solo agent with a ui.",
            model: "claude-sonnet-5",
          }),
          body: "Solo.",
        },
      ],
      ui: {
        html,
        title: "Solo Panel",
        description: "A panel.",
        tools: ["read_file"],
        renders: ["read_file"],
        linkRoute: "telegram-allowed",
        toolScope: { read_file: { sessionId: "$link.sessionId" } },
        port: 8123,
        csp: { connectDomains: ["api.example.com"], resourceDomains: ["cdn.example.com"] },
      },
    })
    await original.emit(dir)

    const loaded = await loadAppHandle(dir)
    expect(loaded.ui?.html).toBe(html)
    expect(loaded.ui?.title).toBe("Solo Panel")
    expect(loaded.ui?.description).toBe("A panel.")
    expect(loaded.ui?.tools).toEqual(["read_file"])
    expect(loaded.ui?.renders).toEqual(["read_file"])
    expect(loaded.ui?.linkRoute).toBe("telegram-allowed")
    expect(loaded.ui?.toolScope).toEqual({ read_file: { sessionId: "$link.sessionId" } })
    expect(loaded.ui?.port).toBe(8123)
    expect(loaded.ui?.csp).toEqual({
      connectDomains: ["api.example.com"],
      resourceDomains: ["cdn.example.com"],
    })

    const manifest = join(dir, ".agentproto", "APP.md")
    await writeFile(manifest, (await readFile(manifest, "utf8")).replace("telegram-allowed", "unknown-route"))
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    try {
      expect((await loadAppHandle(dir)).ui?.linkRoute).toBe("end-to-end-only")
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Unrecognized ui.linkRoute"))
    } finally {
      warn.mockRestore()
    }
  })

  it("round-trips artifacts and dev", async () => {
    const original = defineApp({
      agents: [
        {
          agent: defineAgent({
            schema: "agent/v1",
            id: "solo",
            description: "Solo agent.",
            model: "claude-sonnet-5",
          }),
          body: "Solo.",
        },
      ],
      artifacts: [{ type: "report", description: "A generated report." }],
      dev: {
        launch: [{ name: "dev", runtimeExecutable: "node", runtimeArgs: ["server.js"], port: 3000 }],
      },
    })
    await original.emit(dir)

    const loaded = await loadAppHandle(dir)
    expect(loaded.artifacts).toEqual([{ type: "report", description: "A generated report." }])
    expect(loaded.dev?.launch).toEqual([
      { name: "dev", runtimeExecutable: "node", runtimeArgs: ["server.js"], port: 3000 },
    ])
  })

  it("throws AppLoadError when ui.path is set but the file is missing", async () => {
    const missingUiDir = await mkdtemp(join(tmpdir(), "app-kit-load-missing-ui-"))
    try {
      const app = defineApp({
        agents: [
          {
            agent: defineAgent({
              schema: "agent/v1",
              id: "solo",
              description: "Solo agent with a ui.",
              model: "claude-sonnet-5",
            }),
            body: "Solo.",
          },
        ],
        ui: { html: "<html></html>" },
      })
      const { uiPath } = await app.emit(missingUiDir)
      await rm(uiPath!, { force: true })

      await expect(loadAppHandle(missingUiDir)).rejects.toThrow(AppLoadError)
      await expect(loadAppHandle(missingUiDir)).rejects.toThrow(/ui/)
    } finally {
      await rm(missingUiDir, { recursive: true, force: true })
    }
  })

  it("throws AppLoadError when requires is not an array of strings", async () => {
    const badDir = await mkdtemp(join(tmpdir(), "app-kit-load-bad-requires-"))
    try {
      await mkdir(join(badDir, ".agentproto"), { recursive: true })
      await writeFile(
        join(badDir, ".agentproto", "APP.md"),
        ["---", "schema: app/v1", "agents: []", "workflows: []", "requires: 123", "---", ""].join("\n"),
      )
      await expect(loadAppHandle(badDir)).rejects.toThrow(AppLoadError)
      await expect(loadAppHandle(badDir)).rejects.toThrow(/requires.*array of strings/)
    } finally {
      await rm(badDir, { recursive: true, force: true })
    }
  })
})

describe("loadAppHandle — UI-only apps (zero agents)", () => {
  it("round-trips a zero-agent app: agents: [], ui.html/title preserved", async () => {
    const html = "<html><body><h1>UI-only</h1></body></html>"
    const d = await mkdtemp(join(tmpdir(), "app-kit-load-ui-only-"))
    try {
      const original = defineApp({ ui: { html, title: "Panel" } })
      await original.emit(d)

      const loaded = await loadAppHandle(d)
      expect(loaded.agents).toEqual([])
      expect(loaded.ui?.html).toBe(html)
      expect(loaded.ui?.title).toBe("Panel")
    } finally {
      await rm(d, { recursive: true, force: true })
    }
  })
})

describe("loadAppHandle — data dir hint", () => {
  const solo = () =>
    defineAgent({ schema: "agent/v1", id: "solo", description: "Solo agent.", model: "claude-sonnet-5" })

  it("round-trips `data.dir`", async () => {
    const d = await mkdtemp(join(tmpdir(), "app-kit-load-data-"))
    try {
      await defineApp({ agents: [{ agent: solo(), body: "Solo." }], data: { dir: "store" } }).emit(d)
      const loaded = await loadAppHandle(d)
      expect(loaded.data).toEqual({ dir: "store" })
    } finally {
      await rm(d, { recursive: true, force: true })
    }
  })

  it("throws AppLoadError on a malformed `data` block", async () => {
    const d = await mkdtemp(join(tmpdir(), "app-kit-load-baddata-"))
    try {
      const { appPath } = await defineApp({ agents: [{ agent: solo(), body: "Solo." }] }).emit(d)
      const parsed = matter(await readFile(appPath, "utf8"))
      await writeFile(appPath, matter.stringify(parsed.content, { ...parsed.data, data: { dir: "" } }), "utf8")
      await expect(loadAppHandle(d)).rejects.toThrow(AppLoadError)
      await writeFile(appPath, matter.stringify(parsed.content, { ...parsed.data, data: "data" }), "utf8")
      await expect(loadAppHandle(d)).rejects.toThrow(/frontmatter 'data'/)
    } finally {
      await rm(d, { recursive: true, force: true })
    }
  })
})

describe("loadAppHandle — category", () => {
  const soloAgent = () =>
    defineAgent({ schema: "agent/v1", id: "solo", description: "Solo agent.", model: "claude-sonnet-5" })

  it("round-trips category", async () => {
    const d = await mkdtemp(join(tmpdir(), "app-kit-load-category-"))
    try {
      await defineApp({
        agents: [{ agent: soloAgent(), body: "Solo." }],
        category: "widget",
      }).emit(d)

      const loaded = await loadAppHandle(d)
      expect(loaded.category).toBe("widget")
    } finally {
      await rm(d, { recursive: true, force: true })
    }
  })

  it("throws AppLoadError on an empty `category`", async () => {
    const d = await mkdtemp(join(tmpdir(), "app-kit-load-badcategory-"))
    try {
      const { appPath } = await defineApp({ agents: [{ agent: soloAgent(), body: "Solo." }] }).emit(d)
      const parsed = matter(await readFile(appPath, "utf8"))
      await writeFile(appPath, matter.stringify(parsed.content, { ...parsed.data, category: "" }), "utf8")
      await expect(loadAppHandle(d)).rejects.toThrow(AppLoadError)
      await expect(loadAppHandle(d)).rejects.toThrow(/frontmatter 'category'/)
    } finally {
      await rm(d, { recursive: true, force: true })
    }
  })
})

describe("loadAppHandle — boundaries", () => {
  const soloAgent = () =>
    defineAgent({ schema: "agent/v1", id: "solo", description: "Solo agent.", model: "claude-sonnet-5" })

  it("round-trips boundaries.enforce", async () => {
    const d = await mkdtemp(join(tmpdir(), "app-kit-load-boundaries-"))
    try {
      await defineApp({
        agents: [{ agent: soloAgent(), body: "Solo." }],
        boundaries: { enforce: "required" },
      }).emit(d)
      const loaded = await loadAppHandle(d)
      expect(loaded.boundaries).toEqual({ enforce: "required" })
    } finally {
      await rm(d, { recursive: true, force: true })
    }
  })

  it("throws AppLoadError on an unknown boundaries.enforce value", async () => {
    const d = await mkdtemp(join(tmpdir(), "app-kit-load-badboundaries-"))
    try {
      const { appPath } = await defineApp({ agents: [{ agent: soloAgent(), body: "Solo." }] }).emit(d)
      const parsed = matter(await readFile(appPath, "utf8"))
      await writeFile(
        appPath,
        matter.stringify(parsed.content, { ...parsed.data, boundaries: { enforce: "sometimes" } }),
        "utf8",
      )
      await expect(loadAppHandle(d)).rejects.toThrow(AppLoadError)
      await expect(loadAppHandle(d)).rejects.toThrow(/frontmatter 'boundaries\.enforce'/)
    } finally {
      await rm(d, { recursive: true, force: true })
    }
  })

  it("round-trips boundaries.hostReads", async () => {
    const d = await mkdtemp(join(tmpdir(), "app-kit-load-hostreads-"))
    try {
      const hostReads = ["packages/other-tool/packages/cli/dist", "apps/_shared"]
      await defineApp({
        agents: [{ agent: soloAgent(), body: "Solo." }],
        boundaries: { enforce: "best-effort", hostReads },
      }).emit(d)
      const loaded = await loadAppHandle(d)
      expect(loaded.boundaries).toEqual({ enforce: "best-effort", hostReads })
    } finally {
      await rm(d, { recursive: true, force: true })
    }
  })

  it.each([
    ["an absolute path", ["/etc"]],
    ["a '..' segment", ["../outside"]],
    ["a nested '..' segment", ["apps/../../outside"]],
    ["an empty entry", [""]],
    ["a non-string entry", [42]],
    ["the repo root itself", ["."]],
    ["the repo root as './'", ["./"]],
    ["surrounding whitespace", [" apps/_shared"]],
  ])("throws AppLoadError on boundaries.hostReads with %s", async (_label, hostReads) => {
    const d = await mkdtemp(join(tmpdir(), "app-kit-load-badhostreads-"))
    try {
      const { appPath } = await defineApp({ agents: [{ agent: soloAgent(), body: "Solo." }] }).emit(d)
      const parsed = matter(await readFile(appPath, "utf8"))
      await writeFile(appPath, matter.stringify(parsed.content, { ...parsed.data, boundaries: { hostReads } }), "utf8")
      await expect(loadAppHandle(d)).rejects.toThrow(/frontmatter 'boundaries\.hostReads\[0\]'/)
    } finally {
      await rm(d, { recursive: true, force: true })
    }
  })

  it("throws AppLoadError on an unknown boundaries field", async () => {
    const d = await mkdtemp(join(tmpdir(), "app-kit-load-badboundaryfield-"))
    try {
      const { appPath } = await defineApp({ agents: [{ agent: soloAgent(), body: "Solo." }] }).emit(d)
      const parsed = matter(await readFile(appPath, "utf8"))
      await writeFile(appPath, matter.stringify(parsed.content, { ...parsed.data, boundaries: { writes: ["x"] } }), "utf8")
      await expect(loadAppHandle(d)).rejects.toThrow(/'boundaries\.writes' is not a supported field/)
    } finally {
      await rm(d, { recursive: true, force: true })
    }
  })

  it("defineApp rejects an escaping boundaries.hostReads entry", () => {
    expect(() =>
      defineApp({ agents: [{ agent: soloAgent(), body: "Solo." }], boundaries: { hostReads: ["../outside"] } }),
    ).toThrow(AppDefinitionError)
  })
})

describe("loadAppHandle — services (production hosting surface)", () => {
  const soloAgent = () =>
    defineAgent({ schema: "agent/v1", id: "solo", description: "Solo agent.", model: "claude-sonnet-5" })

  it("round-trips services through emit → loadAppHandle", async () => {
    const d = await mkdtemp(join(tmpdir(), "app-kit-load-services-"))
    try {
      await defineApp({
        agents: [{ agent: soloAgent(), body: "Solo." }],
        services: [
          { name: "api", entry: "node dist/server.js", port: 8080 },
          { name: "worker", entry: "node dist/worker.js" },
        ],
      }).emit(d)
      const loaded = await loadAppHandle(d)
      expect(loaded.services).toEqual([
        { name: "api", entry: "node dist/server.js", port: 8080 },
        { name: "worker", entry: "node dist/worker.js" },
      ])
    } finally {
      await rm(d, { recursive: true, force: true })
    }
  })

  it("round-trips services[].expose through emit -> loadAppHandle, and rejects a bad one at load", async () => {
    const d = await mkdtemp(join(tmpdir(), "app-kit-load-expose-"))
    try {
      const { appPath } = await defineApp({
        agents: [{ agent: soloAgent(), body: "Solo." }],
        services: [
          { name: "miniapp", command: "node", args: ["dist/miniapp.js"], port: 8788, expose: { auth: "service", hostname: "session-chat" } },
          { name: "web", entry: "node web.js", port: 4321, expose: {} },
        ],
      }).emit(d)
      const loaded = await loadAppHandle(d)
      expect(loaded.services).toEqual([
        { name: "miniapp", command: "node", args: ["dist/miniapp.js"], port: 8788, expose: { auth: "service", hostname: "session-chat" } },
        { name: "web", entry: "node web.js", port: 4321, expose: {} },
      ])
      const parsed = matter(await readFile(appPath, "utf8"))
      await writeFile(
        appPath,
        matter.stringify(parsed.content, { ...parsed.data, services: [{ name: "web", entry: "x", expose: { auth: "guard" } }] }),
        "utf8",
      )
      await expect(loadAppHandle(d)).rejects.toThrow(/invalid services declaration . services\[0\]\.expose requires a port/)
    } finally {
      await rm(d, { recursive: true, force: true })
    }
  })

  it("round-trips services[].activation through emit -> loadAppHandle, and rejects a bad one at load", async () => {
    const d = await mkdtemp(join(tmpdir(), "app-kit-load-activation-"))
    try {
      const { appPath } = await defineApp({
        agents: [{ agent: soloAgent(), body: "Solo." }],
        services: [
          { name: "miniapp", command: "node", port: 8788, activation: { mode: "on-demand", idleStopMs: 60_000 } },
          { name: "poller", entry: "node poll.js", activation: { mode: "always" } },
        ],
      }).emit(d)
      const loaded = await loadAppHandle(d)
      expect(loaded.services).toEqual([
        { name: "miniapp", command: "node", port: 8788, activation: { mode: "on-demand", idleStopMs: 60_000 } },
        { name: "poller", entry: "node poll.js", activation: { mode: "always" } },
      ])
      const parsed = matter(await readFile(appPath, "utf8"))
      await writeFile(
        appPath,
        matter.stringify(parsed.content, {
          ...parsed.data,
          services: [{ name: "web", entry: "x", activation: { mode: "on-demand" } }],
        }),
        "utf8",
      )
      await expect(loadAppHandle(d)).rejects.toThrow(
        /invalid services declaration . services\[0\]\.activation\.mode 'on-demand' requires a port/,
      )
    } finally {
      await rm(d, { recursive: true, force: true })
    }
  })

  it("rejects two services with the same name as a load error", async () => {
    const d = await mkdtemp(join(tmpdir(), "app-kit-load-dupservices-"))
    try {
      const { appPath } = await defineApp({ agents: [{ agent: soloAgent(), body: "Solo." }] }).emit(d)
      const parsed = matter(await readFile(appPath, "utf8"))
      await writeFile(
        appPath,
        matter.stringify(parsed.content, {
          ...parsed.data,
          services: [
            { name: "api", entry: "a" },
            { name: "api", entry: "b" },
          ],
        }),
        "utf8",
      )
      await expect(loadAppHandle(d)).rejects.toThrow(AppLoadError)
      await expect(loadAppHandle(d)).rejects.toThrow(/two services named 'api'/)
      // Pin the EXACT composed message: the shared phrase is composed once,
      // by the loader's `fail` factory — never double-prefixed.
      const err = await loadAppHandle(d).catch((e: unknown) => e)
      expect((err as Error).message).toBe(
        `loadAppHandle: '${appPath}': frontmatter invalid services declaration — two services named 'api' — service names must be unique.`,
      )
    } finally {
      await rm(d, { recursive: true, force: true })
    }
  })

  it("rejects a wrong `port` and a malformed service shape as load errors", async () => {
    const d = await mkdtemp(join(tmpdir(), "app-kit-load-badservices-"))
    try {
      const { appPath } = await defineApp({ agents: [{ agent: soloAgent(), body: "Solo." }] }).emit(d)
      const parsed = matter(await readFile(appPath, "utf8"))
      await writeFile(
        appPath,
        matter.stringify(parsed.content, {
          ...parsed.data,
          services: [{ name: "api", entry: "a", port: 70000 }],
        }),
        "utf8",
      )
      await expect(loadAppHandle(d)).rejects.toThrow(AppLoadError)
      await expect(loadAppHandle(d)).rejects.toThrow(/services\[0\]\.port/)

      await writeFile(
        appPath,
        matter.stringify(parsed.content, { ...parsed.data, services: "api" }),
        "utf8",
      )
      await expect(loadAppHandle(d)).rejects.toThrow(/frontmatter invalid services declaration/)
    } finally {
      await rm(d, { recursive: true, force: true })
    }
  })
})

describe("loadAppHandle — frontmatter strictness posture (AIP-53)", () => {
  const solo = () =>
    defineAgent({ schema: "agent/v1", id: "solo", description: "Solo agent.", model: "claude-sonnet-5" })

  it("still loads an APP.md carrying a future/unknown frontmatter key", async () => {
    const d = await mkdtemp(join(tmpdir(), "app-kit-load-future-key-"))
    try {
      await defineApp({ agents: [{ agent: solo(), body: "Solo." }] }).emit(d)
      const appPath = join(d, ".agentproto", "APP.md")
      const parsed = matter(await readFile(appPath, "utf8"))
      await writeFile(
        appPath,
        matter.stringify(parsed.content, { ...parsed.data, futureKey: { tools: ["read"] } }),
        "utf8",
      )
      const loaded = await loadAppHandle(d)
      expect(loaded.agents.map((e) => e.agent.id)).toEqual(["solo"])
    } finally {
      await rm(d, { recursive: true, force: true })
    }
  })
})

describe("loadAppHandle — placement / requires / exposes / accepts", () => {
  const soloAgent = () =>
    defineAgent({
      schema: "agent/v1",
      id: "solo",
      description: "Solo agent.",
      model: "claude-sonnet-5",
      workflows: [{ ref: "do-it" }],
    })
  const doIt = () =>
    defineWorkflow({
      id: "do-it",
      name: "Do it",
      description: "Does it.",
      version: "0.1.0",
      inputs: {},
      outputs: {},
      steps: [{ id: "s", kind: "tool", tool: "noop" }],
    })

  async function withDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
    const d = await mkdtemp(join(tmpdir(), "app-kit-load-manifest-fields-"))
    try {
      return await fn(d)
    } finally {
      await rm(d, { recursive: true, force: true })
    }
  }

  /** Emit a valid app, then splice extra frontmatter lines into its APP.md. */
  async function emitWithFrontmatter(dir: string, extra: string[]): Promise<void> {
    const { appPath } = await defineApp({
      id: "@test/fields",
      agents: [{ agent: soloAgent(), body: "Solo." }],
      workflows: [doIt()],
    }).emit(dir)
    const src = await readFile(appPath, "utf8")
    await writeFile(appPath, src.replace(/^---\n/, `---\n${extra.join("\n")}\n`))
  }

  it("applies defaults when the keys are absent", async () => {
    await withDir(async (dir) => {
      await defineApp({ agents: [{ agent: soloAgent(), body: "Solo." }], workflows: [doIt()] }).emit(dir)
      const loaded = await loadAppHandle(dir)
      expect(loaded.placement).toBe("any")
      expect(loaded.requirements).toEqual({ browser: false, fs: false, gpu: false, secrets: [], apps: [] })
      expect(loaded.requires).toBeUndefined()
      expect(loaded.exposes).toEqual({ agents: [], workflows: [] })
      expect(loaded.accepts).toEqual({ tasks: false })
    })
  })

  it("round-trips all four fields (emit → load → equal)", async () => {
    await withDir(async (dir) => {
      const app = defineApp({
        id: "@test/fields",
        agents: [{ agent: soloAgent(), body: "Solo." }],
        workflows: [doIt()],
        placement: "box",
        requires: { browser: true, gpu: true, secrets: ["OPENAI_API_KEY"], apps: ["@test/base"] },
        exposes: { agents: ["solo"], workflows: ["do-it"] },
        accepts: { tasks: true },
      })
      await app.emit(dir)
      const loaded = await loadAppHandle(dir)
      expect(loaded.placement).toBe("box")
      expect(loaded.requirements).toEqual(app.requirements)
      expect(loaded.requirements).toEqual({
        browser: true,
        fs: false,
        gpu: true,
        secrets: ["OPENAI_API_KEY"],
        apps: ["@test/base"],
      })
      expect(loaded.requires).toEqual(["@test/base"])
      expect(loaded.exposes).toEqual({ agents: ["solo"], workflows: ["do-it"] })
      expect(loaded.accepts).toEqual({ tasks: true })
    })
  })

  it("accepts the object form of requires from hand-written frontmatter", async () => {
    await withDir(async (dir) => {
      await emitWithFrontmatter(dir, ["placement: split", "requires:", "  fs: true", "  apps: ['@test/x']"])
      const loaded = await loadAppHandle(dir)
      expect(loaded.placement).toBe("split")
      expect(loaded.requirements.fs).toBe(true)
      expect(loaded.requires).toEqual(["@test/x"])
    })
  })

  it("rejects an unknown placement", async () => {
    await withDir(async (dir) => {
      await emitWithFrontmatter(dir, ["placement: cloud"])
      await expect(loadAppHandle(dir)).rejects.toThrow(AppLoadError)
      await expect(loadAppHandle(dir)).rejects.toThrow(/placement.*"local", "box", "any", "split".*"cloud"/)
    })
  })

  it("rejects exposes.agents naming an undeclared agent", async () => {
    await withDir(async (dir) => {
      await emitWithFrontmatter(dir, ["exposes:", "  agents: [ghost]"])
      await expect(loadAppHandle(dir)).rejects.toThrow(AppLoadError)
      await expect(loadAppHandle(dir)).rejects.toThrow(/exposes\.agents.*'ghost'/)
    })
  })

  it("rejects exposes.workflows naming an undeclared workflow", async () => {
    await withDir(async (dir) => {
      await emitWithFrontmatter(dir, ["exposes:", "  workflows: [ghost-wf]"])
      await expect(loadAppHandle(dir)).rejects.toThrow(/exposes\.workflows.*'ghost-wf'/)
    })
  })

  it("rejects malformed requires / accepts values", async () => {
    await withDir(async (dir) => {
      await emitWithFrontmatter(dir, ["requires:", "  browser: yes-please"])
      await expect(loadAppHandle(dir)).rejects.toThrow(/requires\.browser.*boolean/)
    })
    await withDir(async (dir) => {
      await emitWithFrontmatter(dir, ["requires:", "  secrets: [1, 2]"])
      await expect(loadAppHandle(dir)).rejects.toThrow(/requires\.secrets/)
    })
    await withDir(async (dir) => {
      await emitWithFrontmatter(dir, ["accepts:", "  tasks: sometimes"])
      await expect(loadAppHandle(dir)).rejects.toThrow(/accepts\.tasks.*boolean/)
    })
  })
})

describe("loadAppHandle — ui.extensions.openai v1 contract", () => {
  const solo = () =>
    defineAgent({
      schema: "agent/v1" as const,
      id: "solo",
      description: "Solo agent.",
      model: "claude-sonnet-5",
      workflows: [],
    })
  const ext = {
    entrypoints: [{ type: "global" }, { type: "file", extensions: [".md", ".pdf"] }],
    icons: [{ src: "https://cdn.example.com/32.png", mimeType: "image/png" }],
    display: { availableModes: ["inline", "fullscreen"], preferredMode: "fullscreen" },
    mentions: { searchTool: "dossier_mentions" },
  }
  type AppDef = NonNullable<Parameters<typeof defineApp>[0]>

  const withDir = async <T>(fn: (dir: string) => Promise<T>): Promise<T> => {
    const d = await mkdtemp(join(tmpdir(), "app-kit-load-openai-"))
    try {
      return await fn(d)
    } finally {
      await rm(d, { recursive: true, force: true })
    }
  }

  it("openai-ui-extension-round-trips-through-emit-load", async () => {
    const html = "<html><body>Dossier desk</body></html>"
    const mkApp = () =>
      defineApp({
        agents: [{ agent: solo(), body: "Solo." }],
        ui: { html, title: "Dossier desk", tools: ["dossier_list", "dossier_mentions"], extensions: { openai: ext } as never },
      } as unknown as AppDef)
    await withDir(async (dir) => {
      const app = mkApp()
      await app.emit(dir)
      const loaded = await loadAppHandle(dir)
      expect(loaded.ui?.extensions).toEqual({ openai: ext })
      expect(loaded.ui?.extensions).toEqual(app.ui?.extensions)
    })
  })

  it("app-without-openai-extension-is-unchanged through load", async () => {
    await withDir(async (dir) => {
      const app = defineApp({
        agents: [{ agent: solo(), body: "Solo." }],
        ui: { html: "<html><body>Panel</body></html>", title: "Panel", tools: ["dossier_list"] },
      })
      await app.emit(dir)
      const loaded = await loadAppHandle(dir)
      expect(!("extensions" in (loaded.ui as unknown as Readonly<Record<string, unknown>>))).toBe(true)
      expect(loaded.ui?.title).toBe("Panel")
      expect(loaded.ui?.tools).toEqual(["dossier_list"])
    })
  })

  it("converges TS-authored and hand-authored APP.md on the same normalized ui", async () => {
    await withDir(async (tsDir) => {
      const app = defineApp({
        agents: [{ agent: solo(), body: "Solo." }],
        ui: {
          html: "<html><body>Dossier desk</body></html>",
          title: "Dossier desk",
          tools: ["dossier_list", "dossier_mentions"],
          extensions: { openai: ext } as never,
        },
      } as unknown as AppDef)
      await app.emit(tsDir)
      const fromTs = await loadAppHandle(tsDir)

      // Hand-authored APP.md — strip the emitted ui block and re-inject it hand-written.
      await withDir(async (handDir) => {
        const { appPath } = await defineApp({ agents: [{ agent: solo(), body: "Solo." }] }).emit(handDir)
        await mkdir(join(handDir, ".agentproto", "ui"), { recursive: true })
        await writeFile(join(handDir, ".agentproto", "ui", "index.html"), "<html><body>Dossier desk</body></html>", "utf8")
        const src = await readFile(appPath, "utf8")
        const uiYaml = [
          "ui:",
          "  path: .agentproto/ui/index.html",
          "  title: Dossier desk",
          "  tools: [dossier_list, dossier_mentions]",
          "  extensions:",
          "    openai:",
          "      entrypoints:",
          "        - { type: global }",
          "        - { type: file, extensions: [.md, .pdf] }",
          "      icons:",
          "        - { src: 'https://cdn.example.com/32.png', mimeType: image/png }",
          "      display:",
          "        availableModes: [inline, fullscreen]",
          "        preferredMode: fullscreen",
          "      mentions:",
          "        searchTool: dossier_mentions",
        ]
        await writeFile(appPath, src.replace(/^---\n/, `---\n${uiYaml.join("\n")}\n`))
        const fromHand = await loadAppHandle(handDir)
        expect(fromHand.ui).toEqual(fromTs.ui)
      })
    })
  })

  it("load rejects unknown extension keys with the exact field path", async () => {
    await withDir(async (dir) => {
      await defineApp({
        agents: [{ agent: solo(), body: "Solo." }],
        ui: { html: "<html>true</html>", title: "Panel", tools: ["dossier_list"] },
      }).emit(dir)
      const { appPath } = await defineApp({ agents: [{ agent: solo(), body: "Solo." }] }).emit(dir)
      const src = await readFile(appPath, "utf8")
      const injected = src.replace(
        /^---\n/,
        `---\nui:\n  path: .agentproto/ui/index.html\n  tools: [dossier_list]\n  extensions:\n    openai:\n      settings: {}\n`,
      )
      await writeFile(appPath, injected)
      expect(injected).toContain("settings: {}")
      await expect(loadAppHandle(dir)).rejects.toThrow(/ui\.extensions\.openai\.settings/)
    })
  })
})

describe("loadAppHandle - events (declared app events)", () => {
  const soloAgent = () =>
    defineAgent({ schema: "agent/v1", id: "solo", description: "Solo agent.", model: "claude-sonnet-5" })

  it("round-trips events through emit -> loadAppHandle and rejects bad declarations at load", async () => {
    const d = await mkdtemp(join(tmpdir(), "app-kit-load-events-"))
    try {
      const { appPath } = await defineApp({
        agents: [{ agent: soloAgent(), body: "Solo." }],
        events: [
          { name: "run-ended", description: "A run finished.", payloadSchema: { type: "object" } },
          { name: "needs-attention", description: "Wants a human." },
        ],
      }).emit(d)
      const loaded = await loadAppHandle(d)
      expect(loaded.events).toEqual([
        { name: "run-ended", description: "A run finished.", payloadSchema: { type: "object" } },
        { name: "needs-attention", description: "Wants a human." },
      ])
      const parsed = matter(await readFile(appPath, "utf8"))
      const rewrite = async (events: unknown): Promise<void> =>
        writeFile(appPath, matter.stringify(parsed.content, { ...parsed.data, events }), "utf8")
      await rewrite([{ name: "ok", description: "x", urgency: "steer" }])
      expect((await loadAppHandle(d)).events).toEqual([{ name: "ok", description: "x", urgency: "steer" }])
      await rewrite([{ name: "ok", description: "x", urgency: "asap" }])
      await expect(loadAppHandle(d)).rejects.toThrow(/events\[0\]\.urgency/)
      await rewrite([{ name: "a", description: "x" }, { name: "a", description: "y" }])
      await expect(loadAppHandle(d)).rejects.toThrow(/two events named 'a'/)
      await rewrite([{ name: "Bad/Name", description: "x" }])
      await expect(loadAppHandle(d)).rejects.toThrow(/events\[0\]\.name/)
      await rewrite([{ name: "ok" }])
      await expect(loadAppHandle(d)).rejects.toThrow(/events\[0\]\.description/)
    } finally {
      await rm(d, { recursive: true, force: true })
    }
  })
})

describe("loadAppHandle - approvals (declared approval categories and controls)", () => {
  const soloAgent = () =>
    defineAgent({ schema: "agent/v1", id: "solo", description: "Solo agent.", model: "claude-sonnet-5" })

  it("round-trips approvals through emit -> loadAppHandle and rejects bad declarations at load", async () => {
    const d = await mkdtemp(join(tmpdir(), "app-kit-load-approvals-"))
    try {
      const approvals = { categories: { "app:solo/keys:create": "secret", mail_send: "outbound" }, controls: ["app:solo/keys:create"] }
      const { appPath } = await defineApp({ agents: [{ agent: soloAgent(), body: "Solo." }], approvals: approvals as never }).emit(d)
      expect((await loadAppHandle(d)).approvals).toEqual(approvals)
      const parsed = matter(await readFile(appPath, "utf8"))
      const rewrite = async (value: unknown): Promise<void> =>
        writeFile(appPath, matter.stringify(parsed.content, { ...parsed.data, approvals: value }), "utf8")
      await rewrite({ categories: { x: "nonsense" } })
      await expect(loadAppHandle(d)).rejects.toThrow(/approvals/)
      await rewrite({ other: 1 })
      await expect(loadAppHandle(d)).rejects.toThrow(/approvals/)
      await rewrite({ controls: "x" })
      await expect(loadAppHandle(d)).rejects.toThrow(/approvals/)
    } finally {
      await rm(d, { recursive: true, force: true })
    }
  })
})

describe("loadAppHandle - routines (app-owned ROUTINE.md files)", () => {
  const soloAgent = () =>
    defineAgent({ schema: "agent/v1", id: "solo", description: "Solo agent.", model: "claude-sonnet-5" })

  it("round-trips routines through emit -> loadAppHandle and rejects bad declarations at load", async () => {
    const d = await mkdtemp(join(tmpdir(), "app-kit-load-routines-"))
    try {
      const { appPath } = await defineApp({
        agents: [{ agent: soloAgent(), body: "Solo." }],
        routines: [{ id: "nightly", path: ".agentproto/routines/nightly/ROUTINE.md" }],
      }).emit(d)
      expect((await loadAppHandle(d)).routines).toEqual([
        { id: "nightly", path: ".agentproto/routines/nightly/ROUTINE.md" },
      ])
      const parsed = matter(await readFile(appPath, "utf8"))
      const rewrite = (routines: unknown): Promise<void> =>
        writeFile(appPath, matter.stringify(parsed.content, { ...parsed.data, routines }), "utf8")
      await rewrite([])
      await expect(loadAppHandle(d)).rejects.toThrow(/non-empty array/)
      await rewrite([{ id: "a", path: "../ROUTINE.md" }])
      await expect(loadAppHandle(d)).rejects.toThrow(/routines\[0\]\.path/)
      await rewrite([{ id: "a", path: "a/routine.md" }])
      await expect(loadAppHandle(d)).rejects.toThrow(/routines\[0\]\.path/)
      await rewrite([{ id: "a", path: "a/ROUTINE.md" }, { id: "a", path: "b/ROUTINE.md" }])
      await expect(loadAppHandle(d)).rejects.toThrow(/two routines with id 'a'/)
      await rewrite([{ id: "a", path: "a/ROUTINE.md", enabled: true }])
      await expect(loadAppHandle(d)).rejects.toThrow(/routines\[0\]\.enabled/)
    } finally {
      await rm(d, { recursive: true, force: true })
    }
  })
})
