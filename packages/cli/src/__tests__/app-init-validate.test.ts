/**
 * Tests for `agentproto app init` / `agentproto app validate`
 * (`commands/app-init.ts`).
 *
 * init must wrap `create-agentproto-app`'s scaffoldApp (including the
 * `trame` template that emits the minimal AIP app trame) and refuse
 * non-empty targets; validate must pass a freshly scaffolded `trame` app
 * and fail — with the right finding — on a broken workflow, an unknown
 * ui.tools entry, or a failing verify command.
 *
 * Every case is hermetic: it scaffolds into a temp dir and cleans up. The
 * verify check spawns real `node` (the same thing CI runs).
 */

import { describe, it, expect, afterEach, vi } from "vitest"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { execFileSync } from "node:child_process"
import { join } from "node:path"
import { tmpdir } from "node:os"

import { runAppInit, runAppValidate } from "../commands/app-init.js"

const tmpRoots: string[] = []

afterEach(async () => {
  for (const p of tmpRoots) await rm(p, { recursive: true, force: true })
  tmpRoots.length = 0
})

/** Allocate a temp dir tracked for cleanup. */
async function mktmp(prefix = "app-init-validate-test-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tmpRoots.push(dir)
  return dir
}

/** Read validate's --json stdout by capturing process.stdout.write. */
async function captureJson(
  run: () => Promise<number>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = ""
  let stderr = ""
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout += String(chunk)
    return true
  })
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr += String(chunk)
    return true
  })
  try {
    const code = await run()
    return { code, stdout, stderr }
  } finally {
    vi.restoreAllMocks()
  }
}

interface ValidateReport {
  ok: boolean
  findings: { scope: string; level: string; message: string }[]
}

function parseReport(stdout: string): ValidateReport {
  // The verify command's own stdout (compact JSON) precedes the report —
  // the report is the LAST pretty-printed object (opens with a lone "{").
  const lines = stdout.split("\n")
  let start = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i] === "{") {
      start = i
      break
    }
  }
  if (start === -1) throw new Error(`not a validate report: ${stdout}`)
  const parsed: unknown = JSON.parse(lines.slice(start).join("\n"))
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("ok" in parsed) ||
    !("findings" in parsed)
  ) {
    throw new Error(`not a validate report: ${stdout}`)
  }
  const ok: unknown = parsed.ok
  const rawFindings: unknown = parsed.findings
  if (typeof ok !== "boolean" || !Array.isArray(rawFindings)) {
    throw new Error(`not a validate report: ${stdout}`)
  }
  const findings = rawFindings.map((f) => {
    if (
      typeof f !== "object" ||
      f === null ||
      !("scope" in f) ||
      !("level" in f) ||
      !("message" in f)
    ) {
      throw new Error(`not a validate finding: ${JSON.stringify(f)}`)
    }
    return {
      scope: String(f.scope),
      level: String(f.level),
      message: String(f.message),
    }
  })
  return { ok, findings }
}

// ── init ─────────────────────────────────────────────────────────────────

describe("agentproto app init", () => {
  it("scaffolds the trame template into an empty dir", async () => {
    const root = await mktmp()
    const target = join(root, "my-trame-app")

    const { code, stdout } = await captureJson(() =>
      runAppInit(["trame", target]),
    )

    expect(code).toBe(0)
    expect(stdout).toContain("scaffolded 'my-trame-app' (trame)")
    // The trame shape: APP.md, one agent, one workflow (+prompt), gate,
    // verify, data dictionary, UI, tests.
    await expect(
      readFile(join(target, ".agentproto", "APP.md"), "utf8"),
    ).resolves.toContain("schema: app/v1")
    await expect(
      readFile(join(target, "gates", "example.mjs"), "utf8"),
    ).resolves.toBeTruthy()
    await expect(
      readFile(join(target, "scripts", "verify.mjs"), "utf8"),
    ).resolves.toBeTruthy()
    await expect(
      readFile(join(target, ".agentproto", "DATA.md"), "utf8"),
    ).resolves.toBeTruthy()
    await expect(
      readFile(join(target, "tests", "gate.test.mjs"), "utf8"),
    ).resolves.toBeTruthy()
    // The template ships the config EXAMPLE and ignores the real config +
    // the data dir (DATA.md stays tracked).
    const exampleConfig = await readFile(join(target, "config.example.json"), "utf8")
    expect(exampleConfig).toContain("appName")
    expect(exampleConfig).not.toContain("__APP_NAME__")
    const gitignore = await readFile(join(target, ".gitignore"), "utf8")
    expect(gitignore).toContain("config.json")
    expect(gitignore).toContain("data/*")
    expect(gitignore).toContain("!data/DATA.md")
    await expect(
      readFile(
        join(
          target,
          ".agentproto",
          "agents",
          "my-trame-app-agent",
          "AGENT.md",
        ),
        "utf8",
      ),
    ).resolves.toContain("my-trame-app-agent")
  })

  it("scaffolds trame with no explicit dir into the cwd", async () => {
    const root = await mktmp()
    const origCwd = process.cwd()
    process.chdir(root)
    try {
      const { code } = await captureJson(() => runAppInit(["trame"]))
      expect(code).toBe(0)
      await expect(
        readFile(join(root, ".agentproto", "APP.md"), "utf8"),
      ).resolves.toBeTruthy()
    } finally {
      process.chdir(origCwd)
    }
  })

  it("refuses an unknown template", async () => {
    const { code, stderr } = await captureJson(async () =>
      runAppInit(["nope", join(await mktmp(), "x")]),
    )
    expect(code).toBe(2)
    expect(stderr).toContain("unknown template 'nope'")
  })

  it("refuses a non-empty target dir", async () => {
    const root = await mktmp()
    await writeFile(join(root, "occupied.txt"), "here first\n", "utf8")
    const { code, stderr } = await captureJson(() =>
      runAppInit(["trame", root]),
    )
    expect(code).toBe(2)
    expect(stderr).toContain("not empty")
  })
})

// ── validate ─────────────────────────────────────────────────────────────

describe("agentproto app validate", () => {
  /** Scaffold a fresh trame app and return its dir. */
  async function scaffoldTrame(name = "valid-app"): Promise<string> {
    const root = await mktmp()
    const target = join(root, name)
    const init = await captureJson(() => runAppInit(["trame", target]))
    expect(init.code).toBe(0)
    return target
  }

  it("passes a freshly scaffolded trame app (verify command runs, exit 0)", async () => {
    const appDir = await scaffoldTrame()
    const { code, stdout } = await captureJson(() =>
      runAppValidate([appDir, "--json"]),
    )
    expect(code).toBe(0)
    const report = parseReport(stdout)
    expect(report.ok).toBe(true)
    expect(report.findings).toEqual([])
  })

  it("fails when a data block's DATA.md has no readable entries header", async () => {
    const appDir = await scaffoldTrame("bad-dictionary-app")
    await writeFile(
      join(appDir, ".agentproto", "DATA.md"),
      "# no frontmatter entries here\n",
      "utf8",
    )
    const { code, stdout } = await captureJson(() =>
      runAppValidate([appDir, "--json"]),
    )
    expect(code).toBe(1)
    const report = parseReport(stdout)
    expect(
      report.findings.some(
        (f) => f.level === "error" && f.scope === "data" && f.message.includes("not readable"),
      ),
    ).toBe(true)
  })

  it("fails with the loader message when a workflow has an unknown step kind", async () => {
    const appDir = await scaffoldTrame("broken-workflow")
    const wfPath = join(
      appDir,
      ".agentproto",
      "workflows",
      "broken-workflow-flow",
      "WORKFLOW.md",
    )
    const wf = await readFile(wfPath, "utf8")
    await writeFile(
      wfPath,
      wf.replace("kind: agent", "kind: teleport"),
      "utf8",
    )

    const { code, stdout } = await captureJson(() =>
      runAppValidate([appDir, "--json"]),
    )
    expect(code).toBe(1)
    const report = parseReport(stdout)
    expect(report.ok).toBe(false)
    expect(
      report.findings.some(
        (f) => f.level === "error" && f.scope === "workflow:broken-workflow-flow",
      ),
    ).toBe(true)
  })

  it("rejects a manifest that mixes the legacy form with manifest-level secrets", async () => {
    const appDir = await scaffoldTrame("mixed-forms")
    const wfPath = join(appDir, ".agentproto", "workflows", "mixed-forms-flow", "WORKFLOW.md")
    const wf = await readFile(wfPath, "utf8")
    await writeFile(
      wfPath,
      wf.replace(/^id: .*$/m, (m) => `${m}\nentry: ./entry.mjs\nsecrets:\n  - API_TOKEN`),
      "utf8",
    )

    const { code, stdout } = await captureJson(() => runAppValidate([appDir, "--json"]))
    expect(code).toBe(1)
    expect(
      parseReport(stdout).findings.some(
        (f) =>
          f.level === "error" &&
          f.scope === "workflow:mixed-forms-flow" &&
          f.message.includes("mixes the legacy form (entry) with manifest-level secrets"),
      ),
    ).toBe(true)
  })

  it("warns, without failing, on a deprecated runtime block", async () => {
    const appDir = await scaffoldTrame("deprecated-runtime-app")
    const wfPath = join(
      appDir,
      ".agentproto",
      "workflows",
      "deprecated-runtime-app-flow",
      "WORKFLOW.md",
    )
    const wf = await readFile(wfPath, "utf8")
    await writeFile(
      wfPath,
      wf.replace(/^id: .*$/m, (m) => `${m}\nruntime:\n  engine: subprocess`),
      "utf8",
    )

    const { code, stdout } = await captureJson(() => runAppValidate([appDir, "--json"]))
    expect(code).toBe(0)
    expect(
      parseReport(stdout).findings.some(
        (f) => f.level === "warning" && f.message.includes("'runtime' is deprecated"),
      ),
    ).toBe(true)
  })

  it("rejects a runtime-internal kind (transform) in a manifest-only workflow", async () => {
    const appDir = await scaffoldTrame("manifest-transform")
    const wfPath = join(appDir, ".agentproto", "workflows", "manifest-transform-flow", "WORKFLOW.md")
    const wf = await readFile(wfPath, "utf8")
    await writeFile(wfPath, wf.replace("kind: agent", "kind: transform"), "utf8")

    const { code, stdout } = await captureJson(() => runAppValidate([appDir, "--json"]))
    expect(code).toBe(1)
    expect(
      parseReport(stdout).findings.some(
        (f) => f.level === "error" && f.message.includes("unknown step kind 'transform'"),
      ),
    ).toBe(true)
  })

  it("accepts transform steps in an entry-based workflow the loader reconciles", async () => {
    const appDir = await scaffoldTrame("entry-transform")
    const wfDir = join(appDir, ".agentproto", "workflows", "entry-transform-flow")
    const wfPath = join(wfDir, "WORKFLOW.md")
    const id = /^id:\s*(\S+)/m.exec(await readFile(wfPath, "utf8"))?.[1]
    expect(id).toBeDefined()
    // AIP-15 legacy `entry:` shape: the code graph is the source of truth and
    // the manifest mirrors it kind for kind (reconcileEntry), transform included.
    await writeFile(
      wfPath,
      [
        "---",
        "name: Entry transform",
        `id: ${id}`,
        "description: Entry-backed workflow with a pure computation step.",
        "version: 0.1.0",
        "entry: ./entry.mjs",
        "inputs: {}",
        "outputs: {}",
        "steps:",
        "  - id: settings",
        "    kind: transform",
        "    name: Resolve settings",
        "---",
        "",
      ].join("\n"),
      "utf8",
    )
    await writeFile(
      join(wfDir, "entry.mjs"),
      `export default { id: ${JSON.stringify(id)}, name: "Entry transform", version: "0.1.0", ` +
        `inputs: {}, outputs: {}, steps: [{ id: "settings", kind: "transform", fn: (x) => x }] }\n`,
      "utf8",
    )

    const { code, stdout } = await captureJson(() => runAppValidate([appDir, "--json"]))
    const report = parseReport(stdout)
    expect(report.findings.filter((f) => f.level === "error")).toEqual([])
    expect(code).toBe(0)
  })

  it("accepts the stage-board approval tools in ui.tools", async () => {
    const appDir = await scaffoldTrame("stageboard-tools")
    const appMdPath = join(appDir, ".agentproto", "APP.md")
    const appMd = await readFile(appMdPath, "utf8")
    await writeFile(
      appMdPath,
      appMd.replace(
        "    - app_state_list\n",
        "    - app_state_list\n    - workflow_escalation_resolve\n    - workflow_status\n",
      ),
      "utf8",
    )

    const { stdout } = await captureJson(() =>
      runAppValidate([appDir, "--json"]),
    )
    const report = parseReport(stdout)
    expect(report.findings.some((f) => f.scope === "ui.tools")).toBe(false)
  })

  it("accepts a bundled app tool id declared in ui.tools", async () => {
    const appDir = await scaffoldTrame("bundled-tool-ui")
    await mkdir(join(appDir, ".agentproto", "tools", "sample-echo"), { recursive: true })
    await writeFile(
      join(appDir, ".agentproto", "tools", "sample-echo", "TOOL.md"),
      [
        "---",
        "schema: agentproto/tool/v1",
        "id: sample-echo",
        "name: Sample Echo",
        "description: Echoes input for validation testing.",
        "version: 1.0.0",
        "inputs:",
        "  type: object",
        "  properties:",
        "    value:",
        "      type: string",
        "outputs:",
        "  type: object",
        "  properties:",
        "    value:",
        "      type: string",
        "---",
        "",
      ].join("\n"),
      "utf8",
    )

    const appMdPath = join(appDir, ".agentproto", "APP.md")
    const appMd = await readFile(appMdPath, "utf8")
    await writeFile(
      appMdPath,
      appMd.replace(
        "    - app_state_list\n",
        "    - app_state_list\n    - sample-echo\n",
      ),
      "utf8",
    )

    const { code, stdout } = await captureJson(() =>
      runAppValidate([appDir, "--json"]),
    )
    const report = parseReport(stdout)
    expect(report.findings.filter((f) => f.scope === "ui.tools")).toEqual([])
    expect(code).toBe(0)
    expect(report.ok).toBe(true)
  })

  it("accepts a well-formed imported:<alias>/<tool> in ui.tools", async () => {
    const appDir = await scaffoldTrame("imported-ok")
    await addUiTool(appDir, "imported:acme/lookup")
    const { stdout } = await captureJson(() => runAppValidate([appDir, "--json"]))
    expect(parseReport(stdout).findings.filter((f) => f.scope === "ui.tools")).toEqual([])
  })

  it.each(["imported:", "imported:x", "imported:/y", "imported:x/"])(
    "rejects malformed %s in ui.tools",
    async (bad) => {
      const appDir = await scaffoldTrame("imported-bad")
      await addUiTool(appDir, bad)
      const { code, stdout } = await captureJson(() => runAppValidate([appDir, "--json"]))
      expect(code).toBe(1)
      const f = parseReport(stdout).findings.filter((x) => x.scope === "ui.tools")
      expect(f).toHaveLength(1)
      expect(f[0]!.message).toContain("imported:<alias>/<tool>")
    },
  )

  async function addUiTool(appDir: string, tool: string): Promise<void> {
    const appMdPath = join(appDir, ".agentproto", "APP.md")
    const appMd = await readFile(appMdPath, "utf8")
    await writeFile(
      appMdPath,
      appMd.replace("    - app_state_list\n", `    - app_state_list\n    - "${tool}"\n`),
      "utf8",
    )
  }

  it("fails when ui.tools declares an unknown tool", async () => {
    const appDir = await scaffoldTrame("unknown-tool")
    const appMdPath = join(appDir, ".agentproto", "APP.md")
    const appMd = await readFile(appMdPath, "utf8")
    await writeFile(
      appMdPath,
      appMd.replace(
        "    - app_state_list\n",
        "    - app_state_list\n    - banana_teleport\n",
      ),
      "utf8",
    )

    const { code, stdout } = await captureJson(() =>
      runAppValidate([appDir, "--json"]),
    )
    expect(code).toBe(1)
    const report = parseReport(stdout)
    expect(report.ok).toBe(false)
    expect(
      report.findings.some(
        (f) =>
          f.scope === "ui.tools" && f.message.includes("banana_teleport"),
      ),
    ).toBe(true)
  })

  it("accepts any tool the daemon registers in ui.tools (session-chat's surface)", async () => {
    const appDir = await scaffoldTrame("daemon-tools")
    const appMdPath = join(appDir, ".agentproto", "APP.md")
    const appMd = await readFile(appMdPath, "utf8")
    const tools = [
      "adapter_list",
      "catalog_models",
      "auth_profile_list",
      "agent_interrupt",
      "session_queue_list",
      "session_rename",
      "conversation_read",
      "message_send",
      "session_capabilities",
      "agent_set_model",
      "session_compact",
      "session_artifact_list",
      "session_bg_task_tail",
      "activities_list",
      "cron_list",
      "device_list",
      "user_preset_list",
      "mcp_app_ui_index",
    ]
    await writeFile(
      appMdPath,
      appMd.replace(
        "    - app_state_list\n",
        "    - app_state_list\n" + tools.map((t) => `    - ${t}\n`).join(""),
      ),
      "utf8",
    )

    const { stdout } = await captureJson(() => runAppValidate([appDir, "--json"]))
    const report = parseReport(stdout)
    expect(report.findings.filter((f) => f.scope === "ui.tools")).toEqual([])
  })

  it("fails — and propagates the exit code shape — when verify.command exits 1", async () => {
    const appDir = await scaffoldTrame("failing-verify")
    await writeFile(
      join(appDir, "scripts", "verify.mjs"),
      "process.exit(1)\n",
      "utf8",
    )

    const { code, stdout } = await captureJson(() =>
      runAppValidate([appDir, "--json"]),
    )
    expect(code).toBe(1)
    const report = parseReport(stdout)
    expect(report.ok).toBe(false)
    expect(
      report.findings.some(
        (f) => f.scope === "verify" && f.message.includes("exit"),
      ),
    ).toBe(true)
  })

  it("fails when a data block's DATA.md dictionary is missing", async () => {
    const appDir = await scaffoldTrame("no-data-md")
    await rm(join(appDir, ".agentproto", "DATA.md"))

    const { code, stdout } = await captureJson(() =>
      runAppValidate([appDir, "--json"]),
    )
    expect(code).toBe(1)
    const report = parseReport(stdout)
    expect(
      report.findings.some(
        (f) =>
          f.level === "error" &&
          f.scope === "data" &&
          f.message.includes(".agentproto/DATA.md"),
      ),
    ).toBe(true)
  })

  it("fails on a directory with no APP.md", async () => {
    const root = await mktmp()
    await mkdir(join(root, "empty"), { recursive: true })
    const { code, stdout } = await captureJson(() =>
      runAppValidate([join(root, "empty"), "--json"]),
    )
    expect(code).toBe(1)
    const report = parseReport(stdout)
    expect(report.ok).toBe(false)
    expect(report.findings[0]?.scope).toBe("app")
  })
})

// ── validate: data.config ("example followed, real config ignored") ──────

describe("agentproto app validate: data.config", () => {
  async function scaffoldTrame(name: string): Promise<string> {
    const root = await mktmp()
    const target = join(root, name)
    const init = await captureJson(() => runAppInit(["trame", target]))
    expect(init.code).toBe(0)
    return target
  }

  it("accepts the example alone (the template's default)", async () => {
    const appDir = await scaffoldTrame("config-example-only")
    const { code, stdout } = await captureJson(() =>
      runAppValidate([appDir, "--json"]),
    )
    expect(code).toBe(0)
    expect(parseReport(stdout).findings.some((f) => f.scope === "data.config")).toBe(false)
  })

  it("fails when the real config sits in the code dir and is not git-ignored", async () => {
    const appDir = await scaffoldTrame("config-in-code")
    await writeFile(join(appDir, "config.json"), '{"token":"secret"}\n', "utf8")

    const { code, stdout } = await captureJson(() =>
      runAppValidate([appDir, "--json"]),
    )
    expect(code).toBe(1)
    const report = parseReport(stdout)
    expect(report.ok).toBe(false)
    expect(
      report.findings.some(
        (f) => f.scope === "data.config" && f.level === "error",
      ),
    ).toBe(true)
  })

  it("accepts the real config in the code dir when git ignores it", async () => {
    const appDir = await scaffoldTrame("config-ignored")
    await writeFile(join(appDir, "config.json"), '{"token":"local"}\n', "utf8")
    await writeFile(join(appDir, ".gitignore"), "config.json\n", "utf8")
    execFileSync("git", ["init", "-q"], { cwd: appDir })

    const { code, stdout } = await captureJson(() =>
      runAppValidate([appDir, "--json"]),
    )
    expect(code).toBe(0)
    expect(parseReport(stdout).findings.some((f) => f.scope === "data.config")).toBe(false)
  })

  it("fails when the declared config has no example in code", async () => {
    const appDir = await scaffoldTrame("config-no-example")
    await rm(join(appDir, "config.example.json"))

    const { code, stdout } = await captureJson(() =>
      runAppValidate([appDir, "--json"]),
    )
    expect(code).toBe(1)
    expect(
      parseReport(stdout).findings.some(
        (f) => f.scope === "data.config" && f.message.includes("config.example.json"),
      ),
    ).toBe(true)
  })
})
