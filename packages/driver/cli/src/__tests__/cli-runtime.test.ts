import { afterEach, describe, it, expect, vi } from "vitest"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import { defineTool } from "@agentproto/tool"
import { runTool } from "@agentproto/driver"
import { defineCliDriver, expandArgv } from "../index.js"

function cwdTool() {
  return defineTool({
    id: "cwd-tool",
    description: "returns process.cwd() as JSON",
    inputSchema: z.object({}),
    outputSchema: z.object({ cwd: z.string() }),
  })
}

function cwdDriver(cwd?: string) {
  return defineCliDriver({
    id: "cwd-cli",
    name: "cwd",
    description: "x",
    kind: "cli",
    bin: process.execPath,
    output: { defaultFormat: "json", exitCodes: { 0: "ok" } },
    cwd,
    implements: [
      {
        tool: "./tools/cwd-tool/TOOL.md",
        version: "^1",
        metadata: {
          cli: { argv: ["-e", "process.stdout.write(JSON.stringify({cwd: process.cwd()}))"] },
        },
      },
    ],
  })
}

describe("expandArgv", () => {
  it("substitutes ${input.X}", () => {
    expect(
      expandArgv(["pr", "create", "--title", "${input.title}"], {
        input: { title: "Fix bug" },
        secrets: {},
      })
    ).toEqual(["pr", "create", "--title", "Fix bug"])
  })

  it("supports default filter", () => {
    expect(
      expandArgv(["${input.base | default('main')}"], {
        input: {},
        secrets: {},
      })
    ).toEqual(["main"])
  })

  it("supports flag filter (truthy → append, falsy → skip)", () => {
    expect(
      expandArgv(["create", "${input.draft | flag('--draft')}"], {
        input: { draft: true },
        secrets: {},
      })
    ).toEqual(["create", "--draft"])
    expect(
      expandArgv(["create", "${input.draft | flag('--draft')}"], {
        input: { draft: false },
        secrets: {},
      })
    ).toEqual(["create"])
  })

  it("supports optional filter (set → flag+value, unset → skip)", () => {
    expect(
      expandArgv(["${input.head | optional('--head', input.head)}"], {
        input: { head: "feature/x" },
        secrets: {},
      })
    ).toEqual(["--head", "feature/x"])
    expect(
      expandArgv(["${input.head | optional('--head', input.head)}"], {
        input: {},
        secrets: {},
      })
    ).toEqual([])
  })

  it("drops the value of an absent ${input.X} and keeps a sibling flag literal", () => {
    // Pinned, not endorsed: a template that spells a flag as its own argument
    // cannot drop it along with the missing value, so the binary is left with
    // a bare `--limit`. This stays the behaviour (a token expanded to the
    // string "undefined" would be worse, and a trailing positional has
    // nothing to drop with it); `optional()` is the shape that drops the
    // pair. Documented in the package README under "Absent inputs".
    expect(expandArgv(["--limit", "${input.limit}"], { input: {}, secrets: {} })).toEqual([
      "--limit",
    ])
  })

  it("optional filter drops the flag and the value together for null or absent", () => {
    for (const input of [{}, { head: null }]) {
      expect(
        expandArgv(["${input.head | optional('--head', input.head)}"], { input, secrets: {} })
      ).toEqual([])
    }
  })

  it("only flag() treats every falsy value as skip — pins the README table", () => {
    const vars = (input: Record<string, unknown>) => ({ input, secrets: {} })
    // optional() / default() fall back on undefined and null alone.
    expect(expandArgv(["${input.n | optional('--n', input.n)}"], vars({ n: 0 }))).toEqual([
      "--n",
      "0",
    ])
    expect(expandArgv(["${input.n | default('10')}"], vars({ n: 0 }))).toEqual(["0"])
    expect(expandArgv(["${input.n | default('10')}"], vars({}))).toEqual(["10"])
    // flag() skips on any falsy value, including "" and 0.
    for (const n of ["", 0, false, null]) {
      expect(expandArgv(["${input.n | flag('--draft')}"], vars({ n }))).toEqual([])
    }
  })

  it("expands an absent field to an empty string inside a mixed literal", () => {
    // Whole-token substitution drops the element; a literal mix keeps it and
    // leaves an empty value behind — the README states exactly this.
    expect(expandArgv(["--limit=${input.limit}"], { input: {}, secrets: {} })).toEqual([
      "--limit=",
    ])
  })

  it("supports multi-substitution literals", () => {
    expect(
      expandArgv(["release-${input.version}"], {
        input: { version: "1.2.3" },
        secrets: {},
      })
    ).toEqual(["release-1.2.3"])
  })
})

describe("defineCliDriver — end-to-end via runTool", () => {
  it("dispatches to a real subprocess (echo) and returns stdout", async () => {
    const tool = defineTool({
      id: "echo-tool",
      description: "echoes input",
      inputSchema: z.object({ msg: z.string() }),
      outputSchema: z.string(),
    })

    const provider = defineCliDriver({
      id: "echo-cli",
      name: "echo",
      description: "x",
      kind: "cli",
      bin: "echo",
      output: { defaultFormat: "text", exitCodes: { 0: "ok" } },
      implements: [
        {
          tool: "./tools/echo-tool/TOOL.md",
          version: "^1",
          metadata: { cli: { argv: ["${input.msg}"] } },
        },
      ],
    })

    const out = await runTool({
      tool,
      candidates: [provider],
      input: { msg: "hello" },
    })
    expect(typeof out).toBe("string")
    expect((out as string).trim()).toBe("hello")
  })

  it("maps non-zero exit codes to provider error semantics", async () => {
    const tool = defineTool({
      id: "false-tool",
      description: "always fails",
      inputSchema: z.object({}),
      outputSchema: z.unknown(),
    })

    const provider = defineCliDriver({
      id: "false-cli",
      name: "false",
      description: "x",
      kind: "cli",
      bin: "false",
      output: { exitCodes: { 0: "ok", 1: "auth_required" } },
      implements: [
        {
          tool: "./tools/false-tool/TOOL.md",
          version: "^1",
          metadata: { cli: { argv: [] } },
        },
      ],
    })

    await expect(
      runTool({ tool, candidates: [provider], input: {} })
    ).rejects.toMatchObject({ code: "auth_required" })
  })
})

describe("defineCliDriver — a failing call explains itself", () => {
  /** Run `script` as a one-shot node subprocess through the driver, and
   *  return the error it raised (or null if it unexpectedly resolved). */
  async function failureOf(script: string): Promise<Error | null> {
    const tool = defineTool({
      id: "fail-tool",
      description: "always fails",
      inputSchema: z.object({}),
      outputSchema: z.unknown(),
    })
    const provider = defineCliDriver({
      id: "fail-cli",
      name: "node -e",
      description: "x",
      kind: "cli",
      bin: process.execPath,
      output: { exitCodes: { 0: "ok" } },
      implements: [
        {
          tool: "./tools/fail-tool/TOOL.md",
          version: "^1",
          metadata: { cli: { argv: ["-e", script] } },
        },
      ],
    })
    return runTool({ tool, candidates: [provider], input: {} }).then(
      () => null,
      (err: Error) => err
    )
  }

  it("joins a stdout excerpt when the subprocess leaves stderr empty", async () => {
    // The reported shape: a binary that writes its diagnosis on stdout and
    // exits non-zero, so the call used to surface `exit code 3` alone.
    const err = await failureOf(
      'process.stdout.write("usage: create --title required"); process.exit(3)'
    )
    expect(err?.message).toBe("usage: create --title required")
  })

  it("bounds that excerpt", async () => {
    const err = await failureOf('process.stdout.write("x".repeat(5000)); process.exit(1)')
    expect(err?.message.length).toBeLessThan(700)
    expect(err?.message).toContain("[truncated, 5000 chars]")
  })

  it("still prefers stderr when the subprocess writes to both", async () => {
    const err = await failureOf(
      'process.stderr.write("fatal: bad ref"); process.stdout.write("noise"); process.exit(1)'
    )
    expect(err?.message).toBe("fatal: bad ref")
  })

  it("keeps the bare exit code when the subprocess says nothing at all", async () => {
    const err = await failureOf("process.exit(2)")
    expect(err?.message).toBe("exit code 2")
  })
})

describe("defineCliDriver — completes on the child's own exit, not on stdio close (F45)", () => {
  it("resolves quickly with the parsed output even when the subprocess leaves a detached grandchild holding stdout/stderr open", async () => {
    const tool = defineTool({
      id: "orphan-tool",
      description: "prints its JSON result, then leaves an orphaned grandchild inheriting stdio",
      inputSchema: z.object({}),
      outputSchema: z.object({ ok: z.boolean(), path: z.string() }),
    })

    // Mirrors the real F45 repro: the script prints its result and exits —
    // its own work is done — but a grandchild it spawned (stdio: 'inherit',
    // detached: true, simulating a headless-Chrome renderer helper
    // reparented off this process) keeps the write end of stdout/stderr
    // open for 5s after. The old `close`-based completion would hang for
    // that whole window (6+ minutes in the live incident); the fix
    // completes as soon as THIS script's own process exits.
    const script = [
      "const { spawn } = require('node:child_process');",
      "process.stdout.write(JSON.stringify({ ok: true, path: '/tmp/out.pdf' }));",
      "const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], " +
        "{ stdio: ['ignore', 'inherit', 'inherit'], detached: true });",
      "gc.unref();",
      "process.exit(0);",
    ].join(" ")

    const provider = defineCliDriver({
      id: "orphan-cli",
      name: "orphan",
      description: "x",
      kind: "cli",
      bin: process.execPath,
      output: { defaultFormat: "json", exitCodes: { 0: "ok" } },
      implements: [
        {
          tool: "./tools/orphan-tool/TOOL.md",
          version: "^1",
          metadata: { cli: { argv: ["-e", script] } },
        },
      ],
    })

    const start = Date.now()
    const out = await runTool({ tool, candidates: [provider], input: {} })
    expect(Date.now() - start).toBeLessThan(4000)
    expect(out).toEqual({ ok: true, path: "/tmp/out.pdf" })
  }, 8000)
})

describe("defineCliDriver — cwd", () => {
  it("without cwd, the subprocess inherits the host process's cwd (unchanged behaviour)", async () => {
    const out = await runTool({ tool: cwdTool(), candidates: [cwdDriver()], input: {} })
    expect(out).toEqual({ cwd: realpathSync(process.cwd()) })
  })

  it("with cwd set, the subprocess spawns in that directory", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "cli-driver-cwd-")))
    try {
      const out = await runTool({ tool: cwdTool(), candidates: [cwdDriver(dir)], input: {} })
      expect(out).toEqual({ cwd: dir })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

function envEchoTool() {
  return defineTool({
    id: "env-echo-tool",
    description: "returns the data dir variable the subprocess sees",
    inputSchema: z.object({}),
    outputSchema: z.object({ value: z.string().nullable() }),
  })
}

function envEchoDriver(pass: readonly string[], argv?: readonly string[]) {
  return defineCliDriver({
    id: "env-echo-cli",
    name: "env echo",
    description: "x",
    kind: "cli",
    bin: process.execPath,
    output: { defaultFormat: "json", exitCodes: { 0: "ok" } },
    sandbox: { env: { pass } },
    implements: [
      {
        tool: "./tools/env-echo-tool/TOOL.md",
        version: "^1",
        metadata: {
          cli: {
            argv: argv ?? [
              "-e",
              "process.stdout.write(JSON.stringify({value: process.env.AGENTPROTO_APP_DATA_DIR ?? null}))",
            ],
          },
        },
      },
    ],
  })
}

describe("defineCliDriver hostEnv (docs/design/app-bundled-tool-data-dir.md)", () => {
  const NAME = "AGENTPROTO_APP_DATA_DIR"
  const saved = process.env[NAME]
  const restore = () => {
    if (saved === undefined) delete process.env[NAME]
    else process.env[NAME] = saved
  }

  it("fills a declared pass name from hostEnv", async () => {
    delete process.env[NAME]
    try {
      const out = await runTool({
        tool: envEchoTool(),
        candidates: [envEchoDriver([NAME])],
        input: {},
        hostEnv: { [NAME]: "/registered/data" },
      })
      expect(out).toEqual({ value: "/registered/data" })
    } finally {
      restore()
    }
  })

  it("hostEnv wins over the same name in the daemon environment", async () => {
    process.env[NAME] = "/ambient/data"
    try {
      const out = await runTool({
        tool: envEchoTool(),
        candidates: [envEchoDriver([NAME])],
        input: {},
        hostEnv: { [NAME]: "/registered/data" },
      })
      expect(out).toEqual({ value: "/registered/data" })
    } finally {
      restore()
    }
  })

  it("does not deliver a name the driver did not declare in pass", async () => {
    delete process.env[NAME]
    try {
      const out = await runTool({
        tool: envEchoTool(),
        candidates: [envEchoDriver(["PATH"])],
        input: {},
        hostEnv: { [NAME]: "/registered/data" },
      })
      expect(out).toEqual({ value: null })
    } finally {
      restore()
    }
  })

  it("without hostEnv the daemon environment still passes through (unchanged behaviour)", async () => {
    process.env[NAME] = "/ambient/data"
    try {
      const out = await runTool({ tool: envEchoTool(), candidates: [envEchoDriver([NAME])], input: {} })
      expect(out).toEqual({ value: "/ambient/data" })
    } finally {
      restore()
    }
  })

  it("hostEnv is not a secret: a ${secrets.X} argv template does not see it", async () => {
    const out = await runTool({
      tool: envEchoTool(),
      candidates: [
        envEchoDriver([NAME], [
          "-e",
          "process.stdout.write(JSON.stringify({value: process.argv[1] ?? null}))",
          "${secrets.AGENTPROTO_APP_DATA_DIR | default('none')}",
        ]),
      ],
      input: {},
      hostEnv: { [NAME]: "/registered/data" },
    })
    expect(out).toEqual({ value: "none" })
  })
})

describe("defineCliDriver — a variable only the host sets for a call never comes from the host's own environment, a secret or sandbox.env.set", () => {
  const NAMES = ["AGENTPROTO_APP_CALL_TOKEN", "AGENTPROTO_CALLER_SESSION_ID", "AGENTPROTO_APP_APPROVAL_ID", "AGENTPROTO_CALLER_APP_ID", "AGENTPROTO_CALLER_APP_PROVED"]
  afterEach(() => vi.unstubAllEnvs())
  const VALUES = { env: "invented-in-the-hosts-environment", secret: "invented-in-a-secret", set: "invented-in-sandbox-set", host: "from-host-for-this-call" } as const
  // The tool reports, per name, where its value came from (by comparing with the invented values), never the value.
  const run = async (opts: { hostEnv?: Record<string, string>; secrets?: Record<string, string>; set?: Record<string, string>; names?: string[] }) => {
    const names = opts.names ?? [...NAMES, "AGENTPROTO_OTHER"]
    const tool = defineTool({ id: "env-tool", description: "reports where each name came from", inputSchema: z.object({}), outputSchema: z.record(z.string(), z.string()) })
    const script = `var by = ${JSON.stringify(Object.fromEntries(Object.entries(VALUES).map(([k, v]) => [v, k])))}; var out = {}; ${JSON.stringify(names)}.forEach(function (n) { var v = process.env[n]; out[n] = v === undefined ? "absent" : (by[v] || "other") }); console.log(JSON.stringify(out))`
    const driver = defineCliDriver({
      id: "env-cli", name: "env", description: "x", kind: "cli", bin: process.execPath,
      output: { defaultFormat: "json", exitCodes: { 0: "ok" } },
      sandbox: { env: { pass: names, ...(opts.set ? { set: opts.set } : {}) } },
      implements: [{ tool: "./tools/env-tool/TOOL.md", version: "^1", metadata: { cli: { argv: ["-e", script] } } }],
    })
    return (await runTool({ tool, candidates: [driver], input: {}, ...(opts.hostEnv ? { hostEnv: opts.hostEnv } : {}), ...(opts.secrets ? { secrets: opts.secrets } : {}) })) as Record<string, string>
  }
  const all = (v: string): Record<string, string> => Object.fromEntries(NAMES.map(n => [n, v]))

  it("inheritance: absent when the host sets none for the call, the host's value when it sets one; other names still pass", async () => {
    for (const n of [...NAMES, "AGENTPROTO_OTHER"]) vi.stubEnv(n, VALUES.env)
    expect(await run({})).toEqual({ ...all("absent"), AGENTPROTO_OTHER: "env" })
    expect(await run({ hostEnv: { AGENTPROTO_CALLER_SESSION_ID: VALUES.host } })).toMatchObject({ AGENTPROTO_CALLER_SESSION_ID: "host", AGENTPROTO_APP_CALL_TOKEN: "absent", AGENTPROTO_CALLER_APP_ID: "absent" })
  })

  it("secrets: a secret named like one never fills it, with or without a value from the host", async () => {
    const secrets = Object.fromEntries(NAMES.map(n => [n, VALUES.secret]))
    expect(await run({ secrets })).toMatchObject(all("absent"))
    expect(await run({ secrets, hostEnv: all(VALUES.host) })).toMatchObject(all("host"))
  })

  it("sandbox.env.set: a reserved name in it is ignored, and never overrides the host's value; another name is still set", async () => {
    const set = { ...Object.fromEntries(NAMES.map(n => [n, VALUES.set])), AGENTPROTO_OTHER: VALUES.set }
    expect(await run({ set })).toEqual({ ...all("absent"), AGENTPROTO_OTHER: "set" })
    expect(await run({ set, hostEnv: all(VALUES.host) })).toMatchObject(all("host"))
  })
})

describe("defineCliDriver: metadata.cli.input", () => {
  // Echoes what the child got: its argv after the script, and its whole stdin.
  const ECHO_STDIN =
    "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>process.stdout.write(JSON.stringify({argv:process.argv.slice(1),stdin:d})))"

  function reportTool() {
    return defineTool({
      id: "report-tool",
      description: "takes a report",
      inputSchema: z.object({ run_id: z.string(), report: z.object({ body: z.string() }) }),
      outputSchema: z.unknown(),
    })
  }

  function reportDriver(cli: Record<string, unknown>) {
    return defineCliDriver({
      id: "report-cli",
      name: "report",
      description: "x",
      kind: "cli",
      bin: process.execPath,
      output: { defaultFormat: "json", exitCodes: { 0: "ok" } },
      implements: [{ tool: "./tools/report-tool/TOOL.md", version: "^1", metadata: { cli } }],
    })
  }

  it("input: stdin writes the whole input as JSON on stdin, past the size one argument can carry", async () => {
    // 256 KiB: twice the Linux cap on one argument (MAX_ARG_STRLEN, 128 KiB).
    const input = { run_id: "r1", report: { body: "x".repeat(256 * 1024) } }
    const out = (await runTool({
      tool: reportTool(),
      candidates: [reportDriver({ argv: ["-e", ECHO_STDIN, "${input.run_id}"], input: "stdin" })],
      input,
    })) as { argv: string[]; stdin: string }
    expect(out.argv).toEqual(["r1"])
    expect(JSON.parse(out.stdin)).toEqual(input)
  })

  it("input: stdin does not fail when the child exits without reading its stdin", async () => {
    const out = await runTool({
      tool: reportTool(),
      candidates: [reportDriver({ argv: ["-e", "process.stdout.write('{\"ok\":true}')"], input: "stdin" })],
      input: { run_id: "r1", report: { body: "x".repeat(1024 * 1024) } },
    })
    expect(out).toEqual({ ok: true })
  })

  it("argv mode (the default, or input: argv) passes the input only as arguments and gives the child an empty stdin", async () => {
    const input = { run_id: "r1", report: { body: "small" } }
    for (const cli of [
      { argv: ["-e", ECHO_STDIN, "${input.run_id}", "${input.report | json()}"] },
      { argv: ["-e", ECHO_STDIN, "${input.run_id}", "${input.report | json()}"], input: "argv" },
    ]) {
      const out = (await runTool({ tool: reportTool(), candidates: [reportDriver(cli)], input })) as {
        argv: string[]
        stdin: string
      }
      expect(out).toEqual({ argv: ["r1", JSON.stringify(input.report)], stdin: "" })
    }
  })

  it("refuses an unknown input mode when the driver is defined", () => {
    expect(() => reportDriver({ argv: ["-e", "0"], input: "file" })).toThrow(/metadata\.cli\.input/)
  })
})
