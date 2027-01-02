import { execSync } from "node:child_process"
import { copyFile, cp } from "node:fs/promises"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { createTsupConfig } from "@agentproto/tooling/tsup/base"
import { pendingRelease } from "./scripts/pending-release.mjs"

const { name, version } = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf8")
)

// Build identity, embedded so a running daemon can say WHICH build it is
// (version alone can't: a workspace dist and the published tarball of the
// same release both report e.g. "0.13.0"). Best-effort: a tarball rebuild
// outside git gets empty strings, and consumers render that as "unknown".
const gitSha = (() => {
  try {
    return execSync("git rev-parse --short HEAD", {
      cwd: new URL(".", import.meta.url).pathname,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim()
  } catch {
    return ""
  }
})()
const builtAt = new Date().toISOString()
// Read by the check of an app's `requires.agentproto`, and shown next to the version.
const release = pendingRelease({ dir: fileURLToPath(new URL("../../.changeset", import.meta.url)), name, version }) ?? ""

export default createTsupConfig({
  define: {
    __CLI_VERSION__: JSON.stringify(version),
    __CLI_BUILD_SHA__: JSON.stringify(gitSha),
    __CLI_BUILT_AT__: JSON.stringify(builtAt),
    __CLI_RELEASE__: JSON.stringify(release),
  },
  banner: `/**
 * @agentproto/cli v${version}
 * The \`agentproto\` binary — install / run / serve AIP-45 agent CLIs.
 */
// Provide a real \`require\` in the ESM bundle. Some bundled deps (e.g.
// gray-matter, node-pty) are CJS and call \`require("assert")\` or similar;
// without this esbuild's interop shim throws "Dynamic require is not supported".
import { createRequire as __agentprotoCreateRequire } from "node:module";
const require = __agentprotoCreateRequire(import.meta.url);`,
  entry: {
    index: "src/index.ts",
    cli: "src/cli.ts",
    "adapter-discovery-worker": "src/registry/adapter-discovery-worker.ts",
    "registry/runtime": "src/registry/runtime.ts",
    "registry/builtins": "src/registry/builtins.ts",
    "registry/adapters": "src/registry/adapters.ts",
    "registry/manifest": "src/registry/manifest.ts",
    "util/credentials": "src/util/credentials.ts",
  },
  format: ["esm"],
  // Entries share the bundled code through chunks. Without splitting, cli,
  // index and the discovery worker each inline their own copy of the runtime.
  // Chunks must stay flat in dist/ (tsup's default chunk names): bundled modules
  // locate the worker, stageboard.js and `../docs` from `import.meta.url`, as if
  // they were in dist/cli.mjs.
  // An `import()` of bundled code becomes a file read when the call runs, and an
  // upgrade or a rebuild removes the old hashed chunk from under a running
  // daemon. Code the daemon loads must do it at boot or not at all, enforced by
  // src/__tests__/bundle-daemon-lazy-imports.test.ts.
  splitting: true,
  // esbuild already tree-shakes. tsup's `treeshake` re-parses every output with
  // Rollup on top, all at once: with the bundled runtime that pass took the
  // build past Node's default heap limit on CI, to save under 1%.
  treeshake: false,
  dts: {
    entry: {
      index: "src/index.ts",
      "registry/runtime": "src/registry/runtime.ts",
      "registry/builtins": "src/registry/builtins.ts",
      "registry/adapters": "src/registry/adapters.ts",
      "registry/manifest": "src/registry/manifest.ts",
      "util/credentials": "src/util/credentials.ts",
    },
  },
  external: [
    "@agentproto/acp",
    "@agentproto/driver",
    "@agentproto/harness",
    // Independently-published workspace packages consumed both directly by the
    // pairing CLI (`pair`, `rendezvous`) and transitively by the bundled runtime
    // dist. Externalised (like @agentproto/acp) so the published cli installs
    // them via npm; declared under `dependencies` in package.json.
    "@agentproto/secrets",
    "@agentproto/secrets/*",
    "@agentproto/usage-presets",
    "@agentproto/rendezvous",
    "@agentproto/rendezvous/*",
    // Loaded via a runtime dynamic import by the bundled runtime's sandbox
    // registry (`import("@agentproto/sandbox-e2b")` / `import("@agentproto/
    // sandbox-box")` / `import("@agentproto/sandbox-computer")` resolves from the CLI package's own node_modules
    // because the runtime is bundled into dist/): MUST stay external AND
    // declared under `dependencies`, or `agent_start sandbox:"e2b"`/
    // `agentproto sandbox attach box ...` fails with "provider not found".
    "@agentproto/sandbox-e2b",
    "@agentproto/sandbox-box",
    "@agentproto/sandbox-computer",
    "@agentproto/sandbox-daytona",
    "@agentproto/sandbox-instabox",
    "@agentproto/sandbox-gaara",
    // Third-party deps — externalised so the published cli installs
    // them via npm at runtime. `gray-matter` is CJS + does dynamic
    // require("fs"), which esbuild can't safely inline into an ESM
    // bundle, so it MUST stay external. Same for the MCP SDK, which
    // transitively pulls in `cross-spawn` (CJS + dynamic require) —
    // bundling it produces an ESM file that crashes on first import.
    "@agentproto/runtime-profile-standard",
    "@modelcontextprotocol/sdk",
    "@modelcontextprotocol/sdk/*",
    "gray-matter",
    // create-agentproto-app resolves its templates/ tree relative to its OWN
    // module (`new URL("../templates", import.meta.url)` in scaffold.ts) —
    // bundling it would bake a cli/dist/templates path that doesn't exist.
    // Externalised so it (and its published templates/) resolves from
    // node_modules; declared under `dependencies` in package.json.
    "create-agentproto-app",
    "create-agentproto-app/*",
    // pi-tui is externalised — it's pure ESM with no monorepo react conflict.
    // Chalk is also externalised (it's widely available and ESM-safe).
    "@earendil-works/pi-tui",
    // ajv is CJS with a dynamic require of its runtime codegen — externalise
    // it (like the other CJS deps) so the published cli resolves it from
    // node_modules instead of an unsafe inlined bundle.
    "ajv",
    "chalk",
    "cli-highlight",
    "zod",
    "ws",
    "node:child_process",
    "node:fs",
    "node:fs/promises",
    "node:os",
    "node:path",
    "node:process",
    "node:url",
    "node:util",
    // node-pty is an optional dep with a native binary (.node). Bundling
    // it breaks the relative-path native-binding resolution at runtime.
    "node-pty",
    // @ast-grep/napi ships per-platform native .node bindings selected by
    // a switch in its own JS shim, and is pulled in transitively (@mastra/
    // core -> its bundled workspace/code-search tooling does a dynamic
    // `import("@ast-grep/napi")`, reachable once @agentproto/runtime ->
    // @agentproto/app -> @agentproto/bridge is bundled into cli.mjs).
    // Bundling it makes esbuild statically resolve every platform branch
    // in that shim, which fails for every platform's binary except
    // whichever one happens to be installed locally. Externalise it like
    // node-pty so it resolves from node_modules at runtime instead.
    "@ast-grep/napi",
    // canvas is an optional peer of linkedom (bundled via runtime -> defuddle),
    // which loads it as `try { require("canvas") } catch { shim }`. It is not a
    // dependency of this package, so it must never be bundled: in a pnpm
    // workspace where another package installs it with its build script
    // disabled (the demo-app monorepo), esbuild would follow the require
    // into canvas/lib/bindings.js and fail on the missing canvas.node. Left
    // external, the guarded require runs at load time and falls back to the shim.
    "canvas",
  ],
  // Workspace @agentproto/* packages NOT yet on npm — bundle them
  // into cli.mjs. Once each lands on npm independently, move it to
  // `external` and declare it under `dependencies` in package.json.
  noExternal: [
    "@agentproto/agent-runtime",
    "@agentproto/agent-runtime/adapters/substrate-file",
    "@agentproto/agent-runtime/adapters/dispatcher-mention",
    "@agentproto/agent-runtime/adapters/state-fs",
    "@agentproto/agent-runtime/adapters/participant-agent-cli",
    "@agentproto/agent-runtime/adapters/telemetry",
    "@agentproto/runtime",
    "@agentproto/model-catalog",
    "@agentproto/model-catalog/llm",
    "@agentproto/agent",
    "@agentproto/manifest",
    "@agentproto/manifest/front-matter",
    "@agentproto/mcp-server",
    "@agentproto/extension",
    "@agentproto/doctype",
  ],
  // The stage board module is a plain-JS asset served verbatim by
  // `app serve` / `app dev` (see src/stageboard/serve.ts) — esbuild only
  // bundles TS entries, so copy it into dist next to cli.mjs where the
  // runtime URL lookup lands.
  onSuccess: async () => {
    await copyFile(
      new URL("./src/stageboard/stageboard.js", import.meta.url),
      new URL("./dist/stageboard.js", import.meta.url),
    )
    // The runtime is bundled into dist/, so tool-help.ts resolves its docs
    // relative to THIS package's root (`<root>/docs/mcp-tools`, one level above
    // the bundle in dist/). Copy them from the runtime package so the published
    // tarball ships them and `tool_help` / `agentproto help <tool>` find them.
    await cp(
      new URL("../runtime/docs/mcp-tools", import.meta.url),
      new URL("./docs/mcp-tools", import.meta.url),
      { recursive: true },
    )
  },
})
