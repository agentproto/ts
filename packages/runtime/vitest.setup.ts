import { afterEach, beforeEach } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setDataLocationTempRoots } from "./src/apps/data-temp-roots.js"
import { initDataRoot } from "./src/apps/data-markers.js"
import { agentprotoHome } from "./src/agentproto-home.js"

// The home this run really started from, captured before any test overrides `$HOME`: it is the one directory a test
// must never resolve to, and the guard below fails the test that does.
const REAL_HOME = process.env.HOME

// The agent env filter decides from the (hermetic, hence fresh) home: tests that need the ambient
// environment to reach a child must not depend on that. A test of the filter itself sets its own mode.
process.env.AGENTPROTO_AGENT_ENV_FILTER ??= "off"

// Package-wide hermetic gate: every `~/.agentproto/*` store in this package
// (harness-preset-store, llm-endpoint-links-store, workspace-buckets,
// routes-config, tunnel-registry, …) resolves its path under `os.homedir()`,
// which reads `$HOME` on POSIX. Left pointed at the real developer machine,
// a spawn test can silently pick up whatever the developer has ACTUALLY
// persisted there (e.g. a real default harness preset) and fail in a way
// that looks like a product bug but is really the test reading live local
// state — the exact failure mode this global override closes off. Individual
// suites that need a specific fixture layout still set up their own temp
// `$HOME` (this just supplies the default so no suite has to opt in).
// `$AGENTPROTO_HOME` wins over `$HOME` in agentprotoHome(): left set by the
// shell that launched the run, it would send every store of this package back
// to the real directory despite the temp `$HOME` below. Dropped once, when the
// setup file loads (before each test file); a suite that needs it sets it
// itself, and its own value is left alone.
delete process.env.AGENTPROTO_HOME

let prevHome: string | undefined
let prevCommandGuard: string | undefined
let home: string

// The AIP-53 forbidden-locations control (src/app-data-location.ts) refuses
// data dirs under the platform's temp tree — exactly where every hermetic
// fixture in this package lives, the `$HOME` above included, so the data
// plan's default root would be refused in every install test. Narrow the
// control to no temp root for this package; a test that exercises the
// temporary-directory rule points the control at the roots it wants refused
// (setDataLocationTempRoots([...])) and restores with
// setDataLocationTempRoots(undefined).
setDataLocationTempRoots([])

beforeEach(async () => {
  prevHome = process.env.HOME
  // The command guard PATH shims are written under the agentproto home on the
  // first spawn, which is real fs work inside fake-timer suites. Spawn tests
  // run without the shim; command-guard-shim.test.ts drives it explicitly.
  prevCommandGuard = process.env.AGENTPROTO_COMMAND_GUARD
  process.env.AGENTPROTO_COMMAND_GUARD = "off"
  home = await mkdtemp(join(tmpdir(), "agp-runtime-test-home-"))
  process.env.HOME = home
  // `$AGENTPROTO_HOME` is left unset (dropped once, when this file loaded): the home then follows `$HOME`, which a
  // suite may change to its own fixture. What must never happen is a test landing back in the directory this run
  // started from: that is the developer's own state, and reading it makes a suite pass or fail on local leftovers.
  const resolved = agentprotoHome()
  if (REAL_HOME !== undefined && REAL_HOME !== "" && resolved === join(REAL_HOME, ".agentproto")) {
    throw new Error(
      `a test resolved the agentproto home of the machine this run started on (${resolved}): ` +
        "point the suite at a temporary HOME, or set AGENTPROTO_HOME to one",
    )
  }
  // AIP-53 markers: the default data root (`~/.agentproto/app-data`) and
  // state root (`~/.agentproto/app-state`) resolve under this per-test HOME,
  // and the availability guard refuses every data/state op of an app whose
  // root carries no marker. The daemon never writes the root marker itself:
  // a fresh host's operator runs `agentproto app data init-root` once, and
  // this per-test fake host plays that operator so suites that exercise
  // apps without caring about the marker scheme keep working. Suites that
  // test unavailability point the plan at their own unmarked fixture roots
  // (see app-data-markers.test.ts); suites that stub their own HOME mark it
  // themselves.
  initDataRoot(join(home, ".agentproto"))
})

afterEach(async () => {
  if (prevHome === undefined) delete process.env.HOME
  else process.env.HOME = prevHome
  if (prevCommandGuard === undefined) delete process.env.AGENTPROTO_COMMAND_GUARD
  else process.env.AGENTPROTO_COMMAND_GUARD = prevCommandGuard
  // maxRetries/retryDelay: a just-finished test can leave an async write
  // (session persistence, a background adapter) still landing a file under
  // `home` — a bare recursive rm can lose that race with ENOTEMPTY. Node's
  // built-in retry absorbs it without a bespoke loop.
  await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})
