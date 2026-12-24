/**
 * Command guard classifier: is this command line heavy?
 *
 * SELF-CONTAINED on purpose: {@link commandGuardClassifier} references nothing
 * outside its own body (node modules come in as arguments), because the guard
 * shim embeds its source (`commandGuardClassifier.toString()`) into a
 * standalone program. Unit tests call it directly; the shim tests run the
 * embedded copy.
 *
 * Rules (a command that is not heavy is never queued; a `targeted` one is only
 * journaled, a `none` one is ignored):
 *   - package managers (`pnpm`, `npm`, `yarn`): install / i / add / ci, gate,
 *     and build / test / check-types with no package filter (or with `-r`) are
 *     heavy. A glob-free `--filter`/`-F` scopes the command; a test with a file
 *     argument is targeted. `exec`, `dlx` and an implicit bin (`pnpm tsc`)
 *     defer to the tool rules below.
 *   - `npx <tool>` defers to the tool rules.
 *   - `turbo [run] <tasks>`: heavy when a task is build / check-types /
 *     typecheck / test and there is no glob-free `--filter`, unless turbo runs
 *     from a package directory below the repo root (it then infers the
 *     package itself).
 *   - `tsup`: a build, heavy (except help/version/watch).
 *   - `tsc`: a project compile (`-p`, `--build`, or bare) is heavy; explicit
 *     `.ts` file arguments are targeted; `--watch`/help/version are not judged.
 *   - `vitest`: a run with no file filter and no `--project` is heavy; file
 *     filters, `related`, `--project` are targeted; watch/dev/list are not,
 *     nor is a bare `vitest` in an interactive terminal (watch by default).
 *   - `typecheck` / `type-check` scripts count like `check-types`.
 *   - a dependency-graph filter (`--filter=<pkg>^...`, `<pkg>...`, `...<pkg>`)
 *     does not scope: it builds a set of packages, so it is heavy (one slot
 *     for the whole run), but not broad.
 *   - a type check (`check-types`, `typecheck`, `type-check`, `tsc`) scoped by
 *     an exact `--filter=<name>` to one of `opts.heavyPackages` is heavy, like
 *     the same command run from that package's directory. A filter written as a
 *     path is not matched and stays targeted.
 *   - `broad`: the heavy command spans the whole workspace (unscoped turbo,
 *     `-r`, or an unscoped build / test / check-types run from a workspace
 *     root, i.e. a directory holding `pnpm-workspace.yaml` or a root
 *     `turbo.json`, one without `extends`).
 *     That work belongs on CI; the shim refuses it at once in active mode.
 *
 * Watch modes are never heavy: a long-lived dev loop must not hold a slot.
 */

export interface CommandGuardClass {
  /** `none` and `targeted` pass; every other kind is heavy. */
  kind: "none" | "targeted" | "install" | "gate" | "build" | "test" | "check-types" | "typecheck" | "type-check" | "tsc" | "turbo"
  /** Short label for the journal and messages, e.g. `run build`, `turbo run build`. */
  verb: string
  /** Heavy AND workspace-wide (see the rules above); never set on `none` / `targeted`. */
  broad?: boolean
}

export interface CommandGuardClassifyOptions {
  watchDefault?: boolean
  heavyPackages?: readonly string[]
}

export interface CommandGuardClassifier {
  /** `opts.watchDefault`: the terminal is interactive and not CI, so a bare
   *  `vitest` starts in watch mode (vitest's own default) and is not judged.
   *  `opts.heavyPackages`: package names whose filtered type checks are heavy. */
  classify(name: string, argv: readonly string[], cwd: string, opts?: CommandGuardClassifyOptions): CommandGuardClass
  isHeavy(c: CommandGuardClass): boolean
  /** Values of `--filter` / `-F` (before `--`), for the journal. */
  filters(argv: readonly string[]): string[]
  /** Names the shim is installed under. */
  TOOLS: readonly string[]
}

export function commandGuardClassifier(
  fs: { statSync(p: string): unknown; readFileSync(p: string, enc: "utf8"): string },
  path: { join(...p: string[]): string; dirname(p: string): string; resolve(...p: string[]): string },
): CommandGuardClassifier {
  const TOOLS = ["turbo", "tsup", "tsc", "vitest"]
  const INSTALL = ["install", "i", "add", "ci"]
  const SCOPED_OK = ["build", "test", "check-types", "typecheck", "type-check"]
  const TYPE_CHECKS = ["check-types", "typecheck", "type-check"]
  const PM_VALUE_FLAGS = ["--filter", "-F", "-C", "--dir", "--prefix", "--cwd", "--registry"]
  const NPX_VALUE_FLAGS = ["-p", "--package", "-c", "--call", "--cache", "--registry", "--userconfig"]
  const TURBO_HEAVY_TASKS = ["build", "check-types", "typecheck", "type-check", "test"]
  const TURBO_VALUE_FLAGS = [
    "--filter", "-F", "--concurrency", "--cache-dir", "--output-logs", "--log-order", "--env-mode",
    "--cache", "--scm-base", "--scm-head", "--log-prefix", "--profile", "--heap", "--team", "--token",
    "--api", "--summarize", "--remote-cache-timeout", "--cwd",
  ]
  const TSC_VALUE_FLAGS = ["--target", "-t", "--module", "-m", "--outDir", "--outFile", "--rootDir", "--lib", "--jsx", "--moduleResolution", "--declarationDir", "--tsBuildInfoFile"]
  const VITEST_VALUE_FLAGS = [
    "-c", "--config", "-r", "--root", "--dir", "-t", "--testNamePattern", "--reporter", "--outputFile",
    "--pool", "--shard", "--environment", "--mode", "--maxWorkers", "--minWorkers", "--testTimeout",
    "--hookTimeout", "--retry", "--bail", "--exclude", "--coverage.provider", "--sequence.seed",
  ]
  const HELP = ["--help", "-h", "--version", "-v", "-V"]

  const none = (verb: string): CommandGuardClass => ({ kind: "none", verb })
  const hasAny = (argv: readonly string[], flags: readonly string[]): boolean =>
    argv.some(a => flags.indexOf(a) >= 0 || flags.some(f => f.startsWith("--") && a.startsWith(f + "=")))

  /** Split argv into positionals and filter values; `--x=y` never consumes. */
  function parse(argv: readonly string[], valueFlags: readonly string[]): { words: string[]; filters: string[]; afterDashes: string[] } {
    const words: string[] = []
    const filters: string[] = []
    const afterDashes: string[] = []
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i]!
      if (a === "--") {
        for (const r of argv.slice(i + 1)) if (!r.startsWith("-")) afterDashes.push(r)
        break
      }
      if (a.startsWith("-")) {
        if (a.startsWith("--filter=")) filters.push(a.slice("--filter=".length))
        else if (a === "--filter" || a === "-F") filters.push(argv[i + 1] ?? "")
        if (valueFlags.indexOf(a) >= 0) i++
        continue
      }
      words.push(a)
    }
    return { words, filters, afterDashes }
  }

  /** A dependency-graph selector (`x...`, `...x`, `x^...`) selects many packages. */
  const graphFilter = (filters: string[]): boolean => filters.some(f => f.indexOf("...") >= 0)
  /** A scope is at least one filter, and none is a glob or a graph selector. */
  const scopedBy = (filters: string[]): boolean =>
    filters.length > 0 && filters.every(f => f !== "" && f.indexOf("*") < 0 && f.indexOf("...") < 0)

  /**
   * `cwd` itself is a workspace root: it holds `pnpm-workspace.yaml`, or a
   * root `turbo.json` (a package-level one `extends` the root and does not count).
   */
  function workspaceRoot(cwd: string): boolean {
    const dir = path.resolve(cwd)
    try {
      fs.statSync(path.join(dir, "pnpm-workspace.yaml"))
      return true
    } catch {
      return rootTurboJson(dir) || packageJsonWorkspaces(dir)
    }
  }

  /** An npm / yarn workspaces root declares `workspaces` in its `package.json`. */
  function packageJsonWorkspaces(dir: string): boolean {
    try {
      const pkgJson = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as { workspaces?: unknown } | null
      return Boolean(pkgJson && typeof pkgJson === "object" && pkgJson.workspaces)
    } catch {
      return false
    }
  }

  /** `dir` holds the root `turbo.json`; a package-level one `extends` the root. */
  function rootTurboJson(dir: string): boolean {
    let text: string
    try {
      text = fs.readFileSync(path.join(dir, "turbo.json"), "utf8").replace(/^\uFEFF/, "")
    } catch {
      return false
    }
    try {
      const cfg = JSON.parse(text) as { extends?: unknown } | null
      return !(cfg && typeof cfg === "object" && "extends" in cfg)
    } catch {
      // turbo accepts JSONC (comments, trailing commas): the file exists, so
      // fall back to a text check for the `extends` key rather than miss the root.
      return !/"extends"\s*:/.test(text)
    }
  }

  /** Directory of the nearest root `turbo.json` at or above `cwd`, or null. */
  function turboRoot(cwd: string): string | null {
    let dir = path.resolve(cwd)
    for (let i = 0; i < 64; i++) {
      if (rootTurboJson(dir)) return dir
      const up = path.dirname(dir)
      if (up === dir) return null
      dir = up
    }
    return null
  }

  function classifyTurbo(argv: readonly string[], cwd: string): CommandGuardClass {
    if (hasAny(argv, HELP)) return none("turbo")
    const p = parse(argv, TURBO_VALUE_FLAGS)
    const tasks = p.words[0] === "run" ? p.words.slice(1) : p.words
    const label = "turbo " + p.words.join(" ")
    if (tasks.length === 0 || !tasks.some(t => TURBO_HEAVY_TASKS.indexOf(t) >= 0)) return none(label)
    if (argv.some(a => a === "--watch") || p.words[0] === "watch") return none(label)
    if (graphFilter(p.filters)) return { kind: "turbo", verb: label }
    if (scopedBy(p.filters)) return { kind: "targeted", verb: label }
    // Run from a package directory, turbo infers `--filter=<that package>`.
    const root = turboRoot(cwd)
    if (root !== null && path.resolve(cwd) !== root) return { kind: "targeted", verb: label }
    return { kind: "turbo", verb: label, broad: true }
  }

  function classifyTsc(argv: readonly string[]): CommandGuardClass {
    if (hasAny(argv, HELP.concat(["--watch", "-w", "--showConfig", "--init"]))) return none("tsc")
    const project = hasAny(argv, ["-p", "--project", "-b", "--build"])
    const p = parse(argv, TSC_VALUE_FLAGS.concat(["-p", "--project"]))
    const files = p.words.filter(w => /\.(c|m)?tsx?$/.test(w))
    if (!project && files.length > 0) return { kind: "targeted", verb: "tsc" }
    return { kind: "tsc", verb: "tsc" }
  }

  function classifyVitest(argv: readonly string[], watchDefault: boolean): CommandGuardClass {
    if (hasAny(argv, HELP.concat(["--watch", "-w"]))) return none("vitest")
    const p = parse(argv, VITEST_VALUE_FLAGS.concat(["--project"]))
    let words = p.words
    const sub = words[0]
    if (sub === "watch" || sub === "dev" || sub === "list" || sub === "init" || sub === "bench") return none("vitest " + sub)
    if (sub === "related") return { kind: "targeted", verb: "vitest related" }
    if (sub === "run") words = words.slice(1)
    // Bare `vitest` in an interactive terminal is watch mode: never held.
    else if (watchDefault) return none("vitest")
    if (words.length > 0 || p.afterDashes.length > 0 || hasAny(argv, ["--project"])) {
      return { kind: "targeted", verb: "vitest" }
    }
    return { kind: "test", verb: "vitest run" }
  }

  let watchDefault = false
  let heavyPackages: readonly string[] = []

  function classifyTool(tool: string, argv: readonly string[], cwd: string): CommandGuardClass {
    const bare = tool.replace(/@[^/]*$/, "")
    if (bare === "turbo") return classifyTurbo(argv, cwd)
    if (bare === "tsup") {
      if (hasAny(argv, HELP.concat(["--watch", "-w"]))) return none("tsup")
      return { kind: "build", verb: "tsup" }
    }
    if (bare === "tsc" || bare === "typescript") return classifyTsc(argv)
    if (bare === "vitest") return classifyVitest(argv, watchDefault)
    return none(tool)
  }

  /** Index in `argv` of the n-th positional word (flags and their values skipped). */
  function positionalIndex(argv: readonly string[], valueFlags: readonly string[], n: number): number {
    let seen = 0
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i]!
      if (a === "--") return -1
      if (a.startsWith("-")) {
        if (valueFlags.indexOf(a) >= 0) i++
        continue
      }
      if (seen === n) return i
      seen++
    }
    return -1
  }

  function classifyNpx(argv: readonly string[], cwd: string): CommandGuardClass {
    let idx = positionalIndex(argv, NPX_VALUE_FLAGS, 0)
    if (idx < 0) {
      const dashes = argv.indexOf("--")
      if (dashes >= 0 && dashes + 1 < argv.length) idx = dashes + 1
    }
    if (idx < 0) return none("npx")
    return classifyTool(argv[idx]!, argv.slice(idx + 1), cwd)
  }

  function classifyPm(name: string, argv: readonly string[], cwd: string): CommandGuardClass {
    let recursive = false
    for (const a of argv) {
      if (a === "-r" || a === "--recursive" || a === "--workspaces") recursive = true
    }
    const p = parse(argv, PM_VALUE_FLAGS)
    const scoped = scopedBy(p.filters) && !recursive
    const heavyScope = scoped && p.filters.some(f => heavyPackages.indexOf(f) >= 0)
    /** A tool run under a filter: targeted, unless it type-checks a heavy package. */
    const scopedTool = (tool: string, toolArgv: readonly string[], label: string): CommandGuardClass => {
      const c = heavyScope ? classifyTool(tool, toolArgv, cwd) : null
      return c && c.kind === "tsc" ? c : { kind: "targeted", verb: label }
    }
    const words = p.words
    let verb = words[0]
    if (verb === undefined) return name === "yarn" ? { kind: "install", verb: "install" } : none("(none)")

    // exec / dlx (and npm exec / yarn exec): judge the tool that runs.
    if (verb === "exec" || verb === "dlx" || verb === "x") {
      const vi = positionalIndex(argv, PM_VALUE_FLAGS, 0)
      let ti = positionalIndex(argv, PM_VALUE_FLAGS, 1)
      if (ti < 0) {
        const dashes = argv.indexOf("--", vi + 1)
        if (dashes >= 0 && dashes + 1 < argv.length) ti = dashes + 1
      }
      if (ti < 0) return none(verb)
      if (scoped) return scopedTool(argv[ti]!, argv.slice(ti + 1), verb + " " + argv[ti])
      return classifyTool(argv[ti]!, argv.slice(ti + 1), cwd)
    }

    let rest = words.slice(1)
    let toolArgsFrom = positionalIndex(argv, PM_VALUE_FLAGS, 0) + 1
    if (verb === "run" || verb === "run-script") {
      if (!words[1]) return none(verb)
      verb = words[1]
      rest = words.slice(2)
      toolArgsFrom = positionalIndex(argv, PM_VALUE_FLAGS, 1) + 1
    }
    if (verb === "t") verb = "test"
    if (INSTALL.indexOf(verb) >= 0) return { kind: "install", verb }
    if (verb === "gate") return { kind: "gate", verb }
    // An implicit bin (`pnpm tsc -p .`, `pnpm turbo run build`).
    if (TOOLS.indexOf(verb) >= 0) {
      if (scoped) return scopedTool(verb, argv.slice(toolArgsFrom), verb)
      return classifyTool(verb, argv.slice(toolArgsFrom), cwd)
    }
    if (SCOPED_OK.indexOf(verb) >= 0) {
      const fileArg = verb === "test" && (rest.length > 0 || p.afterDashes.length > 0)
      const heavyTypes = heavyScope && TYPE_CHECKS.indexOf(verb) >= 0 && !hasAny(argv, ["--watch", "-w"])
      if ((scoped && !heavyTypes) || fileArg) return { kind: "targeted", verb }
      const heavy: CommandGuardClass = { kind: verb as CommandGuardClass["kind"], verb }
      if (!heavyTypes && !graphFilter(p.filters) && (recursive || workspaceRoot(cwd))) heavy.broad = true
      return heavy
    }
    return none(verb)
  }

  /**
   * `-C` / `--dir` / `--prefix` / `--cwd` change the directory the command runs
   * in: judge it from there, whether that is `.`, `..`, a subdirectory or an
   * absolute path (the last flag wins).
   */
  function effectiveCwd(argv: readonly string[], cwd: string): string {
    let eff = path.resolve(cwd)
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i]!
      if (a === "--") break
      if (a === "-C" || a === "--dir" || a === "--prefix" || a === "--cwd") {
        if (argv[i + 1] !== undefined) eff = path.resolve(cwd, argv[i + 1]!)
        i++
        continue
      }
      const m = /^(--dir|--prefix|--cwd|-C)=(.*)$/.exec(a)
      if (m) eff = path.resolve(cwd, m[2]!)
    }
    return eff
  }

  function classify(name: string, argv: readonly string[], cwd0: string, opts?: CommandGuardClassifyOptions): CommandGuardClass {
    watchDefault = Boolean(opts && opts.watchDefault)
    heavyPackages = (opts && opts.heavyPackages) || []
    const cwd = effectiveCwd(argv, cwd0)
    if (name === "pnpm" || name === "npm" || name === "yarn") return classifyPm(name, argv, cwd)
    if (name === "npx") return classifyNpx(argv, cwd)
    return classifyTool(name, argv, cwd)
  }

  const isHeavy = (c: CommandGuardClass): boolean => c.kind !== "none" && c.kind !== "targeted"

  const filters = (argv: readonly string[]): string[] => parse(argv, []).filters

  return { classify, isHeavy, filters, TOOLS }
}
