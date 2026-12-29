/**
 * `agentproto install <slug>`
 *
 * Reads the adapter manifest's `install` block and shells out to the
 * declared package manager. Idempotent: if `version_check` passes, we
 * skip and report "already installed" (override with --force).
 *
 * The adapter package itself must already be in node_modules (we resolve
 * it before reading its manifest). Bootstrapping the adapter package is
 * a separate concern — `npm i -g @agentproto/adapter-<slug>` first.
 *
 * Method support matrix:
 *   - `npm`            ✓
 *   - `brew`           ✓ (macOS / Linux Homebrew)
 *   - `curl`           ✓ (with optional verify_sha256)
 *   - `download`       ✓ (tarball/zip + extract_bin + optional verify_sha256)
 *   - `pip`            ✓ (with optional `user: true`)
 *   - `cargo`          ✓
 *   - `go`             ✓
 *   - `apt/dnf/pacman` ✗ (privilege escalation needs explicit sudo policy)
 *   - `choco/scoop`    ✗ (Windows-only; not yet platform-detected)
 *   - `vendored`       ✓ for generic ACP agents (acp-generic.ts) whose
 *                        `metadata.acpGeneric.install_hint` names a known
 *                        package manager (npm/uv/pip/pipx/brew/cargo/go) —
 *                        the SAME hint the daemon's `adapter_install` path
 *                        already runs (see install-driver.ts). A step with
 *                        no runnable hint and no binary already on PATH
 *                        still reports "install it manually".
 *
 * After install, runs the optional `setup[]` pipeline (AIP-29 § Setup).
 */

import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { access, mkdir, mkdtemp, rm, writeFile, chmod } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { parseArgs } from "node:util"
import { findPinnedPackage, type AgentCliHandle, type AgentCliInstallMethod } from "@agentproto/harness"
import { resolveAdapter } from "../registry/resolve.js"
import { CATALOG } from "../registry/catalog.js"
import {
  bootstrapAdapterPackage,
  isMissingAdapterPackageError,
  spawnNpmInherit,
} from "../registry/adapter-bootstrap.js"
import { CLAUDE_CODE_OAUTH_SOURCE, claudeCodeReauth } from "../reauth/claude-code.js"
import { runConfig } from "./config.js"
import { runSetup } from "./setup.js"
import { runInstallProfile } from "./install-profile.js"
import { runInstallSkill } from "./install-skill.js"
import { binOnPath } from "../registry/acp-generic.js"
import { npmGlobalPrefixForCli } from "../util/npm-prefix.js"
import {
  exitStatus,
  killedChildMessage,
  spawnInheritOutcome,
} from "../util/spawn-outcome.js"
import { COMPANION_CLIS } from "../onboarding/steps/companion-clis.js"
import {
  addAdapterToConfig,
  setAdapterAuthMode,
} from "../util/agentproto-config.js"
import { getProviderKey } from "@agentproto/runtime/providers-store"
import {
  parseNpmPackageFromHint,
  parseShellHint,
  commandOnPath,
  KNOWN_INSTALL_COMMANDS,
} from "../registry/install-hint.js"

const INSTALL_USAGE = `agentproto install <slug> — install an adapter's underlying CLI (AIP-29)

One verb, three flag surfaces — the slug form decides which applies:

  agentproto install <adapter-slug>           install an adapter's underlying CLI
  agentproto install runtime-profile/<name>   copy a runtime profile into a directory
  agentproto install skill/<name>             install an AIP-3 skill from a skill pack
  agentproto install skill/agentproto-pack --list   list a pack's skills and exit

adapter surface flags:
  --force, -f            reinstall even when version_check already passes
  --dry-run              print what would run, run nothing
  --skip-setup           skip the post-install AIP-29 setup[] pipeline
  --allow-unverified     run a curl/download installer that declares no
                           verify_sha256 (refused by default in non-interactive
                           contexts — agents, daemon, CI)

runtime-profile/<name> surface flags:
  --force, -f            re-apply even when the ledger says the profile is current
  --dry-run              print what would be written, write nothing
  --skip-setup           skip the profile's declared setup steps
  --cwd <dir>            target directory (default: the current directory)
  --package <name>       npm package providing the profile (default:
                           @agentproto/runtime-profile-<name>, or the
                           profile's declared alias)

skill/<name> surface flags:
  --target <t>…          install into the named target(s) only (repeatable;
                           e.g. hermes, claude-code, claude-desktop) instead of
                           fanning out to every adapter with a skills block
  --pack <pack>          pack source: a path, name[@version], npm:<pkg>[@ver],
                           or github:<owner>/<repo>[@ver]. Default: the legacy
                           .skills/ directory → node_modules → npm latest
  --refresh              bypass the pack cache and re-fetch
  --list                 list the pack's skills (name + description) and exit
  --status               per target, show the installed pack version next to
                           the available one and exit (reads the install
                           record the installer leaves; fetches nothing)
  --out <dir>            output directory for the built plugin bundle
                           (default: ./agentproto-skill-plugin)
  --force                overwrite existing skill files
  --dry-run              show what would be installed, install nothing

After the adapter surface installs, the manifest's setup[] pipeline runs
(idempotent — skip_if short-circuits satisfied steps) unless --skip-setup
is passed.

Examples:
  agentproto install claude-code
  agentproto install runtime-profile/standard  # drops .claude/ swarm scaffolding into the cwd
`

/** `agentproto install <slug>` for a slug that is neither installed nor in
 *  the bundled catalog. Exported for tests. */
export function unknownAdapterSlugMessage(slug: string): string {
  const known = CATALOG.filter((e) => e.type === "agent-cli" && e.packageName).map((e) => e.slug)
  return (
    `agentproto install: unknown adapter '${slug}'.\n` +
    `  Known adapters: ${known.join(", ")}\n` +
    `  Also accepted: runtime-profile/<name>, skill/<name>. See: agentproto install --help\n`
  )
}

const HARNESS_LOGIN_COMMANDS: Readonly<Record<string, string>> = {
  "claude-code": "claude auth login",
  opencode: "opencode auth login",
  codex: "codex login",
}

/** Print the follow-up commands for this harness. `installedIn`: `missing` was
 *  just installed there, but this shell does not see that directory. */
export function installNextSteps(slug: string, missing?: { bin: string; install: string }, installedIn?: string): string {
  const cmd = process.platform === "win32" ? "agentproto.cmd" : "agentproto"
  const login = HARNESS_LOGIN_COMMANDS[slug]
  const loginHint = login
    ? `  ${process.platform === "win32" ? `cmd /c ${login}` : login}   sign in to a provider\n` +
      (slug === "claude-code" ? `  ${cmd} config set defaults.harnesses.claude-code.auth.source ${CLAUDE_CODE_OAUTH_SOURCE}   use the Claude subscription\n` : "")
    : ""
  const warn = missing && installedIn
    ? `agentproto: ⚠ \`${missing.bin}\` was installed in ${installedIn}, which is not on PATH in this terminal. Open a new one, or add that directory to PATH.\n`
    : missing
    ? `agentproto: ⚠ \`${missing.bin}\` is not on PATH. The '${slug}' adapter needs it. Install it: ${missing.install}\n`
    : ""
  return warn + "Next:\n" + loginHint +
    `  ${cmd} setup         configure the daemon and agent harnesses\n` +
    `  ${cmd} auth --help   give the agent a credential (API key or subscription)\n` +
    `  ${cmd} doctor        check what works and what is missing\n`
}

async function runHarnessLogin(command: string): Promise<number> {
  const [shell, args]: [string, string[]] = process.platform === "win32"
    ? installShellArgv(command)
    : [process.env.SHELL?.trim() || "/bin/sh", ["-lc", command]]
  return spawnInherit(shell, args).catch(() => 127)
}

/** Reuse a valid login, or open Claude's sign-in and verify the stored credential. */
export async function loginClaudeSubscription(): Promise<number> {
  async function hasLogin(): Promise<boolean> {
    const login = await claudeCodeReauth.inspect({ source: CLAUDE_CODE_OAUTH_SOURCE })
    return login.loggedIn && (login.expiresAtMs === undefined || login.expiresAtMs > Date.now())
  }
  if (!await hasLogin()) {
    const code = await runHarnessLogin(HARNESS_LOGIN_COMMANDS["claude-code"]!)
    if (code !== 0 || !await hasLogin()) return 1
  }
  return runConfig(["set", "defaults.harnesses.claude-code.auth.source", CLAUDE_CODE_OAUTH_SOURCE])
}

/** True when `dir` holds a command named `bin` (`bin`, or `bin.cmd` / `bin.exe` on Windows). */
async function commandFileExists(dir: string, bin: string): Promise<boolean> {
  const names = process.platform === "win32" ? [`${bin}.cmd`, `${bin}.exe`, bin] : [bin]
  for (const name of names) {
    try {
      await access(join(dir, name))
      return true
    } catch {
      // try the next spelling
    }
  }
  return false
}

async function finishHarnessInstall(
  slug: string,
  dryRun: boolean,
  showNext: boolean,
  offerLogin: boolean,
): Promise<number> {
  const companion = COMPANION_CLIS[slug]
  let missing = companion && !await binOnPath(companion.bin) ? companion : undefined
  let installedIn: string | undefined
  if (missing) {
    process.stdout.write(`agentproto install: ${dryRun ? "would run" : "running"} npm ${missing.npmArgs.join(" ")}\n`)
    if (dryRun) return 0
    const outcome = await spawnNpmInherit(missing.npmArgs)
    const code = exitStatus(outcome)
    if (code !== 0) {
      const killed = killedChildMessage({
        label: "npm",
        outcome,
        command: missing.install,
      })
      if (killed) process.stderr.write(killed)
      process.stderr.write(`agentproto install: npm failed (exit ${code}). Run it yourself: ${missing.install}\n`)
      return code
    }
    const prefix = npmGlobalPrefixForCli()
    if (await binOnPath(missing.bin)) missing = undefined
    else if (!prefix) installedIn = "npm's global directory (see `npm prefix -g`)" // CLI run from npx or a checkout
    else {
      installedIn = process.platform === "win32" ? prefix : join(prefix, "bin")
      // npm can end with success and still leave no command behind. Say so
      // instead of announcing an install that did not happen.
      if (!await commandFileExists(installedIn, missing.bin)) {
        process.stderr.write(
          `agentproto install: npm finished, but \`${missing.bin}\` is not in ${installedIn}, so nothing was installed. ` +
            `Run it yourself and read what npm prints: ${missing.install}\n`,
        )
        return 1
      }
    }
  }

  if (showNext && !dryRun) {
    process.stdout.write(installNextSteps(slug, missing, installedIn))
    const login = HARNESS_LOGIN_COMMANDS[slug]
    if (offerLogin && login && !missing && process.stdin.isTTY && process.stdout.isTTY) {
      const { confirm } = await import("@clack/prompts")
      if (await confirm({ message: `Sign in to ${slug} now?`, initialValue: false }) === true) {
        const code = slug === "claude-code" ? await loginClaudeSubscription() : await runHarnessLogin(login)
        if (code !== 0) process.stderr.write(`agentproto install: sign-in failed for ${slug}; the CLI is installed. Retry using the commands above.\n`)
      }
    }
  }
  return 0
}

export async function runInstall(
  args: readonly string[],
  /** `nextSteps: false` drops the closing "Next:" lines (the setup wizard
   *  prints its own next steps). */
  opts: { nextSteps?: boolean } = {},
): Promise<number> {
  const showNext = opts.nextSteps !== false
  // Print a combined usage for all three flag surfaces — the slug decides
  // which parser (and which flag set) actually applies below, so `--help`
  // must show all of them, labelled by surface.
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(INSTALL_USAGE)
    return 0
  }
  // Peek at the slug before parseArgs — it influences which option set is
  // valid. Adapter slugs, runtime-profile/* slugs, and skill/* slugs share
  // the verb but route through separate handlers with different flags.
  const slugPeek = args.find((a) => !a.startsWith("-"))
  if (slugPeek?.startsWith("runtime-profile/")) {
    return runInstallProfile(
      slugPeek,
      args.filter((a) => a !== slugPeek)
    )
  }
  if (slugPeek?.startsWith("skill/")) {
    return runInstallSkill(
      slugPeek,
      args.filter((a) => a !== slugPeek)
    )
  }

  let values: {
    force?: boolean
    "dry-run"?: boolean
    "skip-setup"?: boolean
    "allow-unverified"?: boolean
  }
  let positionals: string[]
  try {
    ;({ values, positionals } = parseArgs({
      args: [...args],
      allowPositionals: true,
      strict: true,
      options: {
        force: { type: "boolean", short: "f" },
        "dry-run": { type: "boolean" },
        "skip-setup": { type: "boolean" },
        // Opt-in to running a `curl | bash` / `download` installer that
        // declares no `verify_sha256`. Off by default: in a non-interactive
        // context (agent, daemon, CI) an unverified installer is refused (see
        // `shouldRefuseUnverifiedInstaller`), because a silent MITM there
        // compromises the machine. A human at a TTY still gets warn-and-proceed.
        "allow-unverified": { type: "boolean" },
      },
    }))
  } catch (err) {
    // A friendly message on an unknown flag/arg instead of a raw parseArgs
    // stack — point at the help so callers can discover the supported set.
    process.stderr.write(
      `agentproto install: ${err instanceof Error ? err.message : String(err)}\n` +
        "  See: agentproto install --help\n"
    )
    return 2
  }

  const slug = positionals[0]
  if (!slug) {
    process.stderr.write(
      "agentproto install: missing adapter slug. Try: agentproto install claude-code\n"
    )
    return 2
  }

  // Probe the harness CLI once, before a misleading "misplaced package"
  // warning can fire: when it is missing, `finishHarnessInstall` installs it
  // right after, and the check failing is expected until then.
  const companion = COMPANION_CLIS[slug]
  const companionMissing = companion !== undefined && !(await binOnPath(companion.bin))

  // Bootstrap the adapter package itself. `resolveAdapter` requires the
  // `@agentproto/adapter-<slug>` package to be importable from this
  // process's module graph; on a fresh machine it isn't, so the verb used
  // to die with "could not load adapter … Install it with: npm i -g …" —
  // pushing the user out of the verb's purpose. When the slug maps to a
  // known catalog entry (so we're confident the npm package exists), run
  // `npm i -g` ourselves first, then re-resolve. A --dry-run only prints
  // what would run; an npm failure surfaces the manual path. The shared
  // implementation lives in registry/adapter-bootstrap.ts (extracted so
  // `agentproto setup <slug>` gets the same recap-point-5 auto-install).
  let adapter: Awaited<ReturnType<typeof resolveAdapter>>
  try {
    adapter = await resolveAdapter(slug)
  } catch (err) {
    if (!isMissingAdapterPackageError(err, slug)) throw err
    const catalogEntry = CATALOG.find((e) => e.slug === slug)
    if (!catalogEntry?.packageName) {
      // Not installed AND not in the bundled catalog: almost always a typo.
      // A short message with the known slugs, not a stack trace telling the
      // user to `npm i -g` a package that does not exist.
      process.stderr.write(unknownAdapterSlugMessage(slug))
      return 2
    }

    if (values["dry-run"]) {
      process.stdout.write(
        `agentproto install: [bootstrap] would run: npm i -g ${catalogEntry.packageName}\n` +
          `  (then read ${catalogEntry.packageName}'s manifest and run its install[] steps)\n`
      )
      return finishHarnessInstall(slug, true, false, false)
    }
    const code = await bootstrapAdapterPackage(slug)
    if (code !== 0) return code
    // Re-resolve in the same process. Node ≥23 can retain a negative
    // package.json lookup after the first miss, so `resolveAdapter` has a
    // narrow filesystem fallback for that poisoned-cache signature. Keeping
    // the retry here still centralizes the proprietary-adapter path rewrite
    // and every other resolution nicety in `resolveAdapter`.
    try {
      adapter = await resolveAdapter(slug)
    } catch (retryErr) {
      const cause =
        retryErr instanceof Error ? retryErr.message : String(retryErr)
      process.stderr.write(
        `agentproto install: ${catalogEntry.packageName} installed but could not be loaded: ${cause}\n` +
          `Verify ${catalogEntry.packageName} has a valid package.json export under \`npm root -g\`, then retry.\n`
      )
      return 1
    }
  }
  const installSteps: AgentCliInstallMethod[] = adapter.handle.install ?? []
  if (installSteps.length === 0) {
    await enableAdapter(adapter, slug, values["dry-run"] === true)
    process.stderr.write(
      `agentproto install: adapter '${slug}' declares no install steps.\n`
    )
    return finishHarnessInstall(slug, values["dry-run"] === true, showNext, !values["skip-setup"])
  }

  // "Installed" means what an app's session looks for: the exact npm package the
  // adapter runs, not any command of that name (another version, another
  // installer). npm's Windows layout is not read, so the version check decides there.
  const pinnedPackage = () =>
    process.platform === "win32" ? undefined : findPinnedPackage(adapter.handle.bin ?? "", adapter.handle.bin_args ?? [])
  // The exact package answers, but the adapter's own check does not see it: it looks
  // in another npm prefix, or on a PATH without this one. Installing again changes nothing.
  // When the harness CLI is still missing, the failure may just be that: the
  // warning waits until `finishHarnessInstall` has installed it, and the check
  // is run again then (see `deferredMisplaced`), so a real misplacement is
  // still reported.
  let deferredMisplaced: { name: string; version: string } | undefined
  const warnMisplaced = (checked: { ok: boolean; message: string }, pin: { name: string; version: string }, defer = true) => {
    if (checked.ok || !adapter.handle.version_check) return
    if (defer && companionMissing) {
      deferredMisplaced = pin
      return
    }
    process.stderr.write(
      `agentproto: ${pin.name}@${pin.version} is installed and starts, but the version check of '${slug}' does not find it (${checked.message}). ` +
        `Its directory is probably not on your PATH, or npm uses another prefix.\n`
    )
  }
  let alreadyInstalled = false
  // Set when the steps ran but the agent still cannot start: the command then fails.
  let incomplete = false
  if (!values.force) {
    const checked = await runVersionCheck(adapter.handle.version_check)
    const pin = pinnedPackage()
    const program = pin?.installed ? await startsAlone(pin.installed.bin) : undefined
    if (checked.ok && pin && !pin.installed) {
      process.stdout.write(
        `agentproto: '${slug}' is there, but not the npm package it runs, ${pin.name}@${pin.version}. Installing that one.\n`
      )
    } else if (pin && program && !program.ok) {
      process.stdout.write(
        `agentproto: ${pin.name}@${pin.version} is installed, but does not start (${program.message}). Installing it again.\n`
      )
    } else if (checked.ok || pin?.installed) {
      process.stdout.write(
        `agentproto: '${slug}' already installed (${pin?.installed ? `version ${pin.version}` : checked.message}). Pass --force to reinstall.\n`
      )
      if (pin?.installed) warnMisplaced(checked, pin)
      alreadyInstalled = true
    }
  }

  const installHint = installHintOf(adapter.handle)

  if (!alreadyInstalled) {
    let lastFailure: { step: AgentCliInstallMethod; code: number } | null = null
    let succeeded = false
    for (const [i, step] of installSteps.entries()) {
      // Spec: hosts try install methods *in order until one succeeds*.
      // Pre-this-fix the runner aborted on the first failure, which made
      // the curl-fallback pattern in opencode/openclaw unreachable
      // whenever npm wasn't viable. Now we collect failures and only
      // surface the last one if every method falls through.
      if (step.experimental) {
        process.stdout.write(
          `agentproto install [${i + 1}/${installSteps.length}] ${describeStep(step, installHint)} (experimental — skipping)\n`
        )
        continue
      }
      process.stdout.write(
        `agentproto install [${i + 1}/${installSteps.length}] ${describeStep(step, installHint)}\n`
      )
      if (values["dry-run"]) {
        succeeded = true
        continue
      }
      const code = await runStep(step, values["allow-unverified"] === true, installHint)
      if (code === 0) {
        succeeded = true
        break
      }
      lastFailure = { step, code }
      process.stdout.write(
        `agentproto install: method '${step.method}' returned ${code}; trying next.\n`
      )
    }
    if (!succeeded && lastFailure) {
      process.stderr.write(
        `agentproto install: all ${installSteps.length} install methods failed. Last failure: ${lastFailure.step.method} → exit ${lastFailure.code}.\n`
      )
      return lastFailure.code
    }
    if (!succeeded && !lastFailure) {
      // Every method was experimental/skipped.
      process.stderr.write(
        `agentproto install: no usable install method found for '${slug}'.\n`
      )
      return 1
    }
    const pin = values["dry-run"] ? undefined : pinnedPackage()
    const program = pin?.installed ? await startsAlone(pin.installed.bin) : undefined
    incomplete = pin !== undefined && !program?.ok
    if (!incomplete) process.stdout.write(`agentproto: '${slug}' installed.\n`)
    if (pin && program) {
      if (program.ok) warnMisplaced(await runVersionCheck(adapter.handle.version_check), pin)
      else process.stderr.write(`agentproto install: ${pin.name}@${pin.version} is installed but does not start (${program.message}).\n`)
    }
    if (pin && !pin.installed) {
      process.stderr.write(
        `agentproto: ${pin.name}@${pin.version} is not in an npm directory on your PATH, so apps cannot start '${slug}'. ` +
          `Add the "bin" directory of \`npm prefix -g\` to your PATH, or run \`npm i -g ${pin.name}@${pin.version}\` if npm failed above.\n`
      )
    }
  }

  // `install` and `adapters install` must leave the SAME state: both add the
  // adapter to `config.json#adapters[]`. Before this, `install <slug>` could
  // print "installed" while `agentproto adapters list` still said "no
  // adapters enabled" — the cold-start confusion reported in field testing.
  await enableAdapter(adapter, slug, values["dry-run"] === true)

  // Run the AIP-29 § Setup pipeline (post-install configuration). Skipped
  // when --skip-setup is passed or the manifest declares no setup. The
  // setup engine is idempotent — already-satisfied steps short-circuit
  // via skip_if; previously-completed steps short-circuit via the ledger.
  if (!values["skip-setup"] && (adapter.handle.setup?.length ?? 0) > 0) {
    process.stdout.write(`agentproto: running setup for '${slug}'…\n`)
    const setupCode = await runSetup({
      slug,
      handle: adapter.handle,
      force: values.force ?? false,
      dryRun: values["dry-run"] ?? false,
    })
    if (setupCode !== 0) return setupCode
  }

  const finished = await finishHarnessInstall(slug, values["dry-run"] === true, showNext, !values["skip-setup"])
  if (finished === 0 && deferredMisplaced && values["dry-run"] !== true) {
    // The harness CLI is installed now: a check that still fails is a real misplacement.
    warnMisplaced(await runVersionCheck(adapter.handle.version_check), deferredMisplaced, false)
  }
  return finished === 0 && incomplete ? 1 : finished
}

/**
 * Persist the adapter in `config.json#adapters[]` (the same list
 * `agentproto adapters install` maintains) and, when a matching provider key
 * is already stored, opt the adapter into api-key billing. This makes both
 * install orders work:
 *
 *   install <slug>  ->  auth provider set <provider>   (auth writes the block)
 *   auth provider set <provider>  ->  install <slug>   (install writes it here)
 *
 * Only a MISSING auth block is filled in — an explicit subscription choice
 * is never overwritten.
 */
async function enableAdapter(
  adapter: Awaited<ReturnType<typeof resolveAdapter>>,
  slug: string,
  dryRun: boolean,
): Promise<void> {
  // Generic ACP agents (`acp-config` / `acp-catalog`) have no importable
  // adapter package: `config.adapters[]` entries are fed to `import(id)`, so
  // persisting a guessed `@agentproto/adapter-<slug>` would register a phantom
  // module. They are resolved from config/catalog by slug and need no entry.
  const enrollable =
    adapter.source === "npm" ||
    adapter.source === "file" ||
    adapter.source === "bundled"
  const pkg = enrollable
    ? (adapter.packageName ?? `@agentproto/adapter-${slug}`)
    : undefined
  if (dryRun) {
    if (pkg) process.stdout.write(`agentproto: would enable '${pkg}'.\n`)
    return
  }
  if (pkg) await addAdapterToConfig(pkg)
  const provider = adapter.handle.provider
  if (provider) {
    const stored = await getProviderKey(provider)
    if (stored) {
      const changed = await setAdapterAuthMode(slug, "api-key", {
        onlyIfMissing: true,
      })
      if (changed) {
        process.stdout.write(
          `agentproto: enabled api-key auth for '${slug}' ` +
            `(stored ${provider} key found).\n`
        )
      }
    }
  }
  if (pkg) process.stdout.write(`agentproto: enabled '${pkg}'.\n`)
}

/**
 * Pull a generic ACP handle's human "how to install" line out of its
 * manifest (`acp-generic.ts`'s `acpHandleFromSpec` stashes it at
 * `metadata.acpGeneric.install_hint` — there's no first-class AIP-45 field
 * for it, since a native adapter's `install[]` steps are already
 * self-describing). Returns `undefined` for a native adapter or a generic
 * agent declared with no hint (a true bring-your-own-binary CLI).
 */
function installHintOf(handle: AgentCliHandle): string | undefined {
  const acpGeneric = handle.metadata?.["acpGeneric"]
  if (!acpGeneric || typeof acpGeneric !== "object") return undefined
  const hint = (acpGeneric as Record<string, unknown>)["install_hint"]
  return typeof hint === "string" ? hint : undefined
}

function describeStep(step: AgentCliInstallMethod, hint?: string): string {
  switch (step.method) {
    case "npm":
      return `npm install ${step.global ? "-g " : ""}${step.package ?? "(?)"}`
    case "brew":
      return `brew install ${step.package ?? "(?)"}`
    case "pip":
      return `pip install ${step.user ? "--user " : ""}${step.package ?? "(?)"}`
    case "cargo":
      return `cargo install ${step.package ?? "(?)"}`
    case "go":
      return `go install ${step.package ?? "(?)"}`
    case "curl":
      return `curl ${step.url ?? "(?)"} | bash`
    case "download":
      return `download ${step.url ?? "(?)"} → ${step.extract_bin ?? "(?)"}`
    case "vendored":
      return hint ? `${hint} (vendored: ${step.path ?? "(?)"})` : `vendored ${step.path ?? "(?)"}`
    default:
      return `${step.method} ${step.package ?? step.url ?? step.path ?? "(?)"}`
  }
}

async function runStep(
  step: AgentCliInstallMethod,
  allowUnverified: boolean,
  installHint?: string,
): Promise<number> {
  switch (step.method) {
    case "npm": {
      if (!step.package) {
        process.stderr.write("agentproto install: npm step missing package.\n")
        return 2
      }
      const argv = ["install"]
      if (step.global) argv.push("-g")
      const scripted = /^(opencode-ai|@opencode\/cli)(?:@|$)/.exec(step.package)?.[1]
      if (scripted) argv.push(`--allow-scripts=${scripted}`)
      argv.push(step.package)
      // npm is a `.cmd` shim on Windows — spawn through cmd.exe there (see
      // adapter-bootstrap.ts's spawnNpmInherit; a shell-less npm spawn is
      // ENOENT under libuv and a literal `.cmd` spawn is EINVAL).
      const outcome = await spawnNpmInherit(argv)
      const code = exitStatus(outcome)
      if (code !== 0) {
        const killed = killedChildMessage({
          label: "npm",
          outcome,
          command: `npm ${argv.join(" ")}`,
        })
        if (killed) process.stderr.write(killed)
      }
      return code
    }
    case "brew": {
      if (!step.package) {
        process.stderr.write("agentproto install: brew step missing package.\n")
        return 2
      }
      // Namespaced packages (e.g. `stripe/stripe-cli/stripe`) need an
      // implicit `brew tap`; `brew install` accepts the fully-qualified
      // form, so we pass it through verbatim. Bare names work too.
      return spawnInherit("brew", ["install", step.package])
    }
    case "pip": {
      if (!step.package) {
        process.stderr.write("agentproto install: pip step missing package.\n")
        return 2
      }
      const argv = ["install"]
      if (step.user) argv.push("--user")
      argv.push(step.package)
      // Prefer pip3 when it exists; fall back to pip. We just call `pip`
      // here because the user's PATH ordering is the right authority.
      return spawnInherit("pip", argv)
    }
    case "cargo": {
      if (!step.package) {
        process.stderr.write(
          "agentproto install: cargo step missing package.\n"
        )
        return 2
      }
      return spawnInherit("cargo", ["install", step.package])
    }
    case "go": {
      if (!step.package) {
        process.stderr.write("agentproto install: go step missing package.\n")
        return 2
      }
      return spawnInherit("go", ["install", step.package])
    }
    case "curl": {
      if (!step.url) {
        process.stderr.write("agentproto install: curl step missing url.\n")
        return 2
      }
      return runCurlInstaller(step.url, step.verify_sha256, allowUnverified)
    }
    case "download": {
      if (!step.url || !step.extract_bin) {
        process.stderr.write(
          "agentproto install: download step missing url or extract_bin.\n"
        )
        return 2
      }
      return runDownloadInstaller({
        url: step.url,
        extractBin: step.extract_bin,
        verifySha256: step.verify_sha256,
        allowUnverified,
      })
    }
    case "vendored": {
      // BYO binary (generic ACP agents — acp-generic.ts). Already present ⇒
      // nothing to do. Otherwise run its `install_hint` through the SAME
      // parser the daemon's `adapter_install` path uses (install-hint.ts),
      // so `agentproto install mistral-vibe` actually runs
      // `uv tool install mistral-vibe` instead of silently doing nothing —
      // the bug this case fixes (issue: adapter installed via the daemon
      // path showed as installed, but the CLI-direct path always failed
      // with "not yet implemented", which some install flows fall back to).
      if (step.path && (await binOnPath(step.path))) {
        process.stdout.write(
          `agentproto install: '${step.path}' already on PATH — nothing to do.\n`
        )
        return 0
      }
      const npmPkg = parseNpmPackageFromHint(installHint)
      if (npmPkg) {
        const argv = ["install", "-g", npmPkg]
        const outcome = await spawnNpmInherit(argv)
        const code = exitStatus(outcome)
        if (code !== 0) {
          const killed = killedChildMessage({
            label: "npm",
            outcome,
            command: `npm ${argv.join(" ")}`,
          })
          if (killed) process.stderr.write(killed)
        }
        return code
      }
      const shell = parseShellHint(installHint)
      if (shell) {
        if (!commandOnPath(shell.command)) {
          const howTo = KNOWN_INSTALL_COMMANDS[shell.command]
          process.stderr.write(
            `agentproto install: '${shell.command}' is not installed — required to install ` +
              `'${step.path ?? "this agent"}'. Install ${shell.command} first: ${howTo}\n`
          )
          return 1
        }
        return spawnInherit(shell.command, shell.args)
      }
      process.stderr.write(
        `agentproto install: '${step.path ?? "this binary"}' is bring-your-own — ` +
          `${installHint ? `unrecognized install hint "${installHint}"` : "no install hint declared"}. ` +
          `Install it manually (see the adapter's docs).\n`
      )
      return 1
    }
    default:
      process.stderr.write(
        `agentproto install: method '${step.method}' not yet implemented in this CLI version. ` +
          `Run it manually for now (see the adapter's docs).\n`
      )
      return 1
  }
}

/**
 * Decide whether to REFUSE an installer step that declares no
 * `verify_sha256`. AIP-29 (§ Install methods → §curl) says hosts SHOULD
 * refuse curl-style installers without one in production; the risk is a
 * silent MITM/supply-chain compromise of a `curl | bash` (or an unverified
 * downloaded binary dropped on PATH). We split the difference by context:
 *
 *   - verified (`verifySha256` present) → never refuse.
 *   - `--allow-unverified` opt-in → never refuse.
 *   - otherwise → refuse iff NON-interactive. Agents, the daemon, and CI
 *     run without a TTY, so an unverified installer there is refused by
 *     default; a human at a TTY keeps the warn-and-proceed dev behavior.
 *
 * Pure + exported so the policy is unit-testable without spawning an install.
 */
export function shouldRefuseUnverifiedInstaller(opts: {
  verifySha256?: string
  allowUnverified: boolean
  interactive: boolean
}): boolean {
  if (opts.verifySha256) return false
  if (opts.allowUnverified) return false
  return !opts.interactive
}

/**
 * `curl <url> | bash` with optional SHA-256 verification of the
 * installer script *before* executing it. When no `verify_sha256` is
 * declared, `shouldRefuseUnverifiedInstaller` gates execution: refused in
 * non-interactive contexts unless `--allow-unverified` was passed; a human
 * at a TTY gets a warning and proceeds.
 */
async function runCurlInstaller(
  url: string,
  verifySha256: string | undefined,
  allowUnverified: boolean
): Promise<number> {
  if (
    shouldRefuseUnverifiedInstaller({
      verifySha256,
      allowUnverified,
      interactive: process.stdout.isTTY === true,
    })
  ) {
    process.stderr.write(
      `agentproto install: refusing to run an unverified curl installer (${url}) ` +
        `in a non-interactive context. Declare verify_sha256 in the adapter ` +
        `manifest, or pass --allow-unverified to override.\n`
    )
    return 6
  }
  if (!verifySha256) {
    process.stdout.write(
      `agentproto install: curl ${url} (⚠ no verify_sha256 declared — installer integrity not verified)\n`
    )
  }
  const dir = await mkdtemp(join(tmpdir(), "agentproto-curl-"))
  const scriptPath = join(dir, "install.sh")
  try {
    const res = await fetch(url, { redirect: "follow" })
    if (!res.ok) {
      process.stderr.write(
        `agentproto install: curl fetch failed: ${res.status} ${res.statusText}\n`
      )
      return res.status
    }
    const buf = Buffer.from(await res.arrayBuffer())
    if (verifySha256) {
      const got = createHash("sha256").update(buf).digest("hex")
      if (got !== verifySha256.toLowerCase()) {
        process.stderr.write(
          `agentproto install: SHA-256 mismatch for ${url}\n  expected: ${verifySha256}\n  got:      ${got}\n`
        )
        return 4
      }
      process.stdout.write(
        `agentproto install: SHA-256 verified (${got.slice(0, 16)}…)\n`
      )
    }
    await writeFile(scriptPath, buf)
    await chmod(scriptPath, 0o755)
    return spawnInherit("bash", [scriptPath])
  } catch (err) {
    process.stderr.write(
      `agentproto install: curl install failed: ${err instanceof Error ? err.message : String(err)}\n`
    )
    return 1
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * Download an archive, optionally verify SHA-256, extract the binary
 * named in `extract_bin`, drop it into `~/.local/bin/<id>` (or the
 * AGENTPROTO_BIN_DIR override), and chmod +x. Supports tar.gz, tgz,
 * zip via the host's `tar` and `unzip`. The CLI doesn't decide the
 * binary's final name — `extract_bin`'s basename becomes the symlink
 * name on PATH.
 */
async function runDownloadInstaller(opts: {
  url: string
  extractBin: string
  verifySha256?: string
  allowUnverified: boolean
}): Promise<number> {
  if (
    shouldRefuseUnverifiedInstaller({
      verifySha256: opts.verifySha256,
      allowUnverified: opts.allowUnverified,
      interactive: process.stdout.isTTY === true,
    })
  ) {
    process.stderr.write(
      `agentproto install: refusing to install an unverified download (${opts.url}) ` +
        `in a non-interactive context. Declare verify_sha256 in the adapter ` +
        `manifest, or pass --allow-unverified to override.\n`
    )
    return 6
  }
  const dir = await mkdtemp(join(tmpdir(), "agentproto-dl-"))
  try {
    const filename = opts.url.split("/").pop() || "archive.bin"
    const archivePath = join(dir, filename)
    const res = await fetch(opts.url, { redirect: "follow" })
    if (!res.ok) {
      process.stderr.write(
        `agentproto install: download fetch failed: ${res.status} ${res.statusText}\n`
      )
      return res.status
    }
    const buf = Buffer.from(await res.arrayBuffer())
    if (opts.verifySha256) {
      const got = createHash("sha256").update(buf).digest("hex")
      if (got !== opts.verifySha256.toLowerCase()) {
        process.stderr.write(
          `agentproto install: SHA-256 mismatch\n  expected: ${opts.verifySha256}\n  got:      ${got}\n`
        )
        return 4
      }
    }
    await writeFile(archivePath, buf)

    const extractDir = join(dir, "extract")
    await mkdir(extractDir, { recursive: true })
    let extractCode: number
    if (
      filename.endsWith(".tar.gz") ||
      filename.endsWith(".tgz") ||
      filename.endsWith(".tar")
    ) {
      extractCode = await spawnInherit("tar", [
        "-xf",
        archivePath,
        "-C",
        extractDir,
      ])
    } else if (filename.endsWith(".zip")) {
      extractCode = await spawnInherit("unzip", [
        "-q",
        archivePath,
        "-d",
        extractDir,
      ])
    } else {
      process.stderr.write(
        `agentproto install: unsupported archive format for ${filename}. ` +
          `Supported: .tar, .tar.gz, .tgz, .zip.\n`
      )
      return 5
    }
    if (extractCode !== 0) return extractCode

    const srcBin = join(extractDir, opts.extractBin)
    const binDir =
      process.env["AGENTPROTO_BIN_DIR"] ?? join(homedir(), ".local", "bin")
    await mkdir(binDir, { recursive: true })
    const destBin = join(binDir, opts.extractBin.split("/").pop()!)
    // Use cp -p to preserve mode bits then chmod +x to be safe.
    const cpCode = await spawnInherit("cp", ["-p", srcBin, destBin])
    if (cpCode !== 0) return cpCode
    await chmod(destBin, 0o755)
    process.stdout.write(`agentproto install: ${destBin}\n`)
    if (!process.env["PATH"]?.includes(binDir)) {
      process.stdout.write(
        `agentproto install: ⚠  ${binDir} is not on PATH — add it to your shell profile so the binary is reachable.\n`
      )
    }
    return 0
  } catch (err) {
    process.stderr.write(
      `agentproto install: download failed: ${err instanceof Error ? err.message : String(err)}\n`
    )
    return 1
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

function homedir(): string {
  return process.env["HOME"] ?? process.env["USERPROFILE"] ?? "/"
}

async function spawnInherit(cmd: string, argv: string[]): Promise<number> {
  const outcome = await spawnInheritOutcome(cmd, argv, { stdio: "inherit" })
  const code = exitStatus(outcome)
  if (code !== 0) {
    const killed = killedChildMessage({
      label: cmd,
      outcome,
      command: `${cmd} ${argv.join(" ")}`,
    })
    if (killed) process.stderr.write(killed)
  }
  return code
}

function installShellArgv(command: string): [string, string[]] {
  return process.platform === "win32"
    ? [process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", command]]
    : ["bash", ["-lc", command]]
}

async function runVersionCheck(
  check: Awaited<
    ReturnType<typeof resolveAdapter>
  >["handle"]["version_check"]
): Promise<{ ok: boolean; message: string }> {
  if (!check) return { ok: false, message: "no version_check declared" }
  return new Promise((resolve) => {
    const [shell, args] = installShellArgv(check.cmd)
    const child = spawn(shell, args, {
      stdio: ["ignore", "pipe", "ignore"],
    })
    let buf = ""
    child.stdout.on("data", (c: Buffer) => {
      buf += c.toString("utf8")
    })
    child.once("error", () => resolve({ ok: false, message: "check failed" }))
    child.once("exit", (code) => {
      resolve(interpretVersionCheck(check, code, buf))
    })
  })
}

/** Does an installed program run at all? Asked to the file itself, so neither
 *  PATH nor npm's prefix decides. One that is still running at the end started.
 *  Assumes that an adapter's program exits 0 on `--version`, as every pinned one
 *  does: one that fails on it would be reported as not starting, and one that
 *  ignores it is only known to have started after the whole timeout. */
async function startsAlone(bin: string): Promise<{ ok: boolean; message: string }> {
  return new Promise(resolve => {
    const child = spawn(bin, ["--version"], {
      stdio: "ignore",
      // Its first line names `node`: this one serves when PATH has none.
      env: { ...process.env, PATH: [process.env.PATH, dirname(process.execPath)].filter(Boolean).join(delimiter) },
    })
    const timer = setTimeout(() => {
      child.kill()
      resolve({ ok: true, message: "still running" })
    }, 15_000)
    child.once("error", err => {
      clearTimeout(timer)
      resolve({ ok: false, message: err.message })
    })
    child.once("exit", code => {
      clearTimeout(timer)
      resolve({ ok: code === 0, message: `exit ${code}` })
    })
  })
}

/** Verdict for one `version_check` run: exit code + captured stdout →
 *  presence. Shared with the read-only `agentproto doctor` probe, which
 *  runs the same command through its own injectable exec. */
export function interpretVersionCheck(
  check: Pick<AgentCliHandle["version_check"], "parse">,
  code: number | null,
  stdout: string
): { ok: boolean; message: string } {
  if (code !== 0) return { ok: false, message: `check exited ${code}` }
  const m = stdout.match(new RegExp(check.parse))
  if (!m || !m[1]) return { ok: false, message: "could not parse version" }
  // semver-range matching is left to a future helper; we report
  // the captured version and trust it. --force remains the
  // escape hatch when range gating actually matters.
  return { ok: true, message: `version ${m[1]}` }
}
