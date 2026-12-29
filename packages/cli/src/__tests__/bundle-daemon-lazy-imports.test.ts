/**
 * With code splitting, an `import()` of bundled code reads a hashed chunk from
 * disk when the call runs. A daemon outlives an in-place upgrade or rebuild of
 * the CLI, which deletes the old chunks: a first read after that fails with
 * ERR_MODULE_NOT_FOUND. So every such import in code the daemon loads must
 * either run at boot or never run in the daemon.
 *
 * This bundles the real entries and lists, from esbuild's metafile, the
 * dynamic imports in every module statically reachable from the daemon. A new
 * one fails here until it is made static or added below with its reason.
 * (`@agentproto/runtime` is built without splitting: imports between its own
 * modules are already inlined in its dist and never become chunks.)
 */
import { spawnSync } from "node:child_process"
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

const CLI_DIR = join(import.meta.dirname, "..", "..")

/** Where daemon code starts: the serve command, and the loaders cli.ts registers for it. */
const DAEMON_ROOTS = ["src/commands/serve.ts", "src/first-party-modules.ts"]

const REAUTH_AT_BOOT = "Boot: runServe awaits registerBuiltinReauthAdapters before the gateway is up."

const WIZARD_ONLY =
  "Never run by the daemon: only `agentproto setup` calls it. The daemon loads setup.ts for one constant (install-driver.ts)."

/** `importer -> imported`, with why a running daemon never reads it late. */
const ALLOWED: Record<string, string> = {
  "../runtime/dist/index.mjs -> ../reach-chat-sdk/dist/index.mjs":
    "Boot: createGateway loads it once, before the gateway is up, when the owner route names a chat-sdk entry.",
  "src/util/subaccount-providers.ts -> ../../adapters/opencode/dist/index.mjs":
    "Boot: runServe awaits registerBuiltinSubaccountProviders before any spawn.",
  "src/reauth/register.ts -> ../../adapters/opencode/dist/index.mjs": REAUTH_AT_BOOT,
  "src/reauth/register.ts -> src/reauth/claude-code.ts": REAUTH_AT_BOOT,
  "src/reauth/register.ts -> src/reauth/codex.ts": REAUTH_AT_BOOT,
  "src/commands/setup.ts -> src/onboarding/setup-io.ts": WIZARD_ONLY,
  "src/commands/setup.ts -> src/onboarding/context.ts": WIZARD_ONLY,
  "src/commands/setup.ts -> src/onboarding/registry.ts": WIZARD_ONLY,
  "src/commands/setup.ts -> src/onboarding/wizard.ts": WIZARD_ONLY,
}

interface ImportRecord {
  path: string
  kind: string
  external?: boolean
}
interface Metafile {
  inputs: Record<string, { imports: ImportRecord[] }>
  outputs: Record<string, { imports: ImportRecord[]; inputs: Record<string, unknown>; entryPoint?: string }>
}

const isLazy = (i: ImportRecord): boolean => i.kind === "dynamic-import" && !i.external

describe("the real bundle", () => {
  let dir: string
  let dist: string
  let meta: Metafile

  beforeAll(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "cli-daemon-lazy-imports-")))
    dist = join(dir, "dist")
    const script = `
      const { build } = await import("tsup")
      await build({
        config: ${JSON.stringify(join(CLI_DIR, "tsup.config.ts"))},
        silent: true,
        metafile: true,
        outDir: ${JSON.stringify(dist)},
        dts: false,
        sourcemap: false,
        onSuccess: undefined,
      })
    `
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: CLI_DIR,
      encoding: "utf8",
    })
    expect(run.status, run.stderr.slice(0, 400)).toBe(0)
    meta = JSON.parse(readFileSync(join(dist, "metafile-esm.json"), "utf8")) as Metafile
  }, 120_000)

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it("has no unreviewed import() of a chunk in code the daemon loads", () => {
    // Modules an emitted chunk really import()s: esbuild also records the
    // import() calls it removed as dead code.
    const emitted = new Set(
      Object.values(meta.outputs).flatMap((o) =>
        o.imports.filter(isLazy).map((i) => meta.outputs[i.path]?.entryPoint),
      ),
    )
    const found = new Set<string>()
    const seen = new Set(DAEMON_ROOTS)
    for (const file of seen) {
      const input = meta.inputs[file]
      expect(input, `${file} is not in the bundle`).toBeDefined()
      for (const i of input?.imports ?? []) {
        if (i.external) continue
        if (isLazy(i)) {
          if (!emitted.has(i.path)) continue
          found.add(`${file} -> ${i.path}`)
          // What the daemon loads at boot can hold lazy imports of its own.
          if (!ALLOWED[`${file} -> ${i.path}`]?.startsWith("Boot:")) continue
        }
        seen.add(i.path)
      }
    }
    // Guards the walk itself: the daemon loads the whole runtime.
    expect(seen).toContain("../runtime/dist/index.mjs")
    expect(
      [...found].sort(),
      "Make the import static, or run it at daemon boot and add it to ALLOWED with the reason.",
    ).toEqual(Object.keys(ALLOWED).sort())
  })

  it.each([
    ["the discovery worker path", "src/registry/isolated-discovery.ts"],
    ["the stageboard.js path", "src/stageboard/serve.ts"],
    ["the tool docs and other runtime paths", "../runtime/dist/index.mjs"],
  ])("puts the code that resolves %s directly in dist/", (_what, module) => {
    const outputs = Object.entries(meta.outputs).filter(([, o]) => module in o.inputs)
    expect(outputs.length).toBeGreaterThan(0)
    // Metafile paths are relative to the build's cwd.
    for (const [path] of outputs) expect(basename(dirname(path)), path).toBe("dist")
  })

  it("reads the tool docs from ../docs when the split CLI runs", () => {
    symlinkSync(join(CLI_DIR, "node_modules"), join(dir, "node_modules"), "junction")
    const docs = join(CLI_DIR, "..", "runtime", "docs", "mcp-tools")
    cpSync(docs, join(dir, "docs", "mcp-tools"), { recursive: true })
    const run = spawnSync(process.execPath, [join(dist, "cli.mjs"), "help", "task_create"], {
      encoding: "utf8",
      env: { ...process.env, HOME: dir, AGENTPROTO_HOME: join(dir, "home") },
    })
    expect(run.status, run.stderr.slice(0, 400)).toBe(0)
    expect(run.stdout.trim()).toBe(readFileSync(join(docs, "task_create.md"), "utf8").trim())
  }, 30_000)
})
