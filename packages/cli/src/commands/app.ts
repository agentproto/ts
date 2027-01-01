/**
 * `agentproto app pack <appDir> [--out <path.agentapp>] [--release] [--json]`
 * `agentproto app unpack <file.agentapp> [--dir <outDir>] [--json]`
 * `agentproto app install <dir|url|file.agentapp|appId> [--ref] [--subdir] [--sha] [--sha256] [--allow-build] [--data-dir] [--repoint] [--json]`
 * `agentproto app resync <appId>`
 * `agentproto app catalog [--refresh] [--json]`
 * `agentproto app license add <appId> [<source>]`
 * `agentproto app uninstall <appId> [--json]`
 * `agentproto app update [<appId>] [--dry-run] [--json]`
 * `agentproto app store [--print]`
 * `agentproto app tunnel <dir> [--session <id>] [--hostname <fqdn>] [--name <name>] [--json]`
 *
 * Package an agentproto app folder (one holding a valid `.agentproto/APP.md`)
 * into a single self-contained `.agentapp` tar.gz bundle — the "APK for
 * agentproto apps" — and unpack that bundle back into a folder, verifying
 * the aggregate SHA-256 before restoring. The pack/unpack core lives in
 * `@agentproto/app` (`packApp` / `unpackApp`); the verbs here are thin
 * wrappers over it. This file also dispatches `app serve` (`../app-serve.ts`),
 * `app build` (`../app-build.ts`), and `app dev` (`../app-dev.ts`).
 *
 * `install` of a git URL or `.agentapp` (URL or local file) is executed by the
 * running daemon (`app_install`), which owns the remote-install state; a plain
 * directory keeps the local id→dir registration. An `@scope/name` argument
 * that is not an existing path resolves through the daemon's `app_catalog`
 * and installs that entry's pinned source. The catalog-facing verbs
 * (`catalog`, `uninstall`, `update`, `store`) are thin wrappers over the
 * daemon's `app_*` tools.
 */

import { createHash } from "node:crypto"
import { describeApplied, describeApplyFailure, describeInstallPlan, isUnknownPlanTool, needsAgreement, parseInstallPlan } from "../app-install-plan.js"
import { copyFile, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { parseArgs } from "node:util"

import { readFrontMatter } from "@agentproto/manifest/front-matter"
import {
  AgentAppPackError,
  assertNoPackDenyViolations,
  findPackDenyViolations,
  formatInstallNotice,
  loadAppHandle,
  packApp,
  peekAppUi,
  readDenyRules,
  unpackApp,
  type PackDenyRules,
  isRelease,
  parseRequiredApps,
} from "@agentproto/app"
import { ensureAppUiBuilt } from "@agentproto/runtime/app-ui-build"
import { pathExists } from "./skill-install/shared.js"
import { expandHome } from "./skill-install/pack-resolve.js"
import {
  runAppServe,
  listInstalledApps,
  resolveDaemonMcpUrl,
  createDaemonMcpClientGetter,
} from "../app-serve.js"
import { runAppBuild } from "../app-build.js"
import { runAppDev } from "../app-dev.js"
import { runAppInit, runAppValidate } from "./app-init.js"
import { runAppSetupCommand } from "./app-setup.js"
import { hostRelease } from "../util/host-release.js"
import { buildCatalogEntry, bundleReleaseAssetUrl, catalogSlug } from "../app-catalog-entry.js"
import { catalogDependencies, normalizeCatalogUrl, parseReleaseDate, type AppCatalogDependency } from "@agentproto/runtime/app-catalog"
import { defaultMediaBaseUrl, readStoreListing, StoreListingError, type StoreListing } from "../app-store-listing.js"
import type { PaidAppCatalog } from "@agentproto/runtime/app-license"
import { plain } from "../util/plain-text.js"
import { findDaemonProcessForPort } from "../util/daemon-process.js"
import type { LicenseRequest } from "./app-license.js"
import { openInBrowser } from "../lib/open-browser.js"
import {
  checkDaemonIdentity,
  daemonTargetExplicit,
  daemonTargetOptionFromValue,
  fetchDaemonHealthInfo,
  withDaemonTargetOption,
  type DaemonHealthInfo,
  type DaemonTargetOption,
} from "../daemon-target.js"

const USAGE = `agentproto app — package, unpack, install, serve, build, or dev an agentproto app

Usage:
  agentproto app pack <appDir> [--out <path.agentapp>] [--release] [--json]
                 pack [--deny-file <rules.json>]
                 pack --release --entry [--asset-url <url>] [--publisher <p>]
                                        [--media-base-url <url>]
                                        [--purchase-url <https-url> --released-at <date>]
  agentproto app unpack <file.agentapp> [--dir <outDir>] [--json]
  agentproto app install <appDir|url|file.agentapp|appId> [--ref <ref>] [--subdir <path>] [--sha <commit>]
                         [--sha256 <digest>] [--allow-build] [--data-dir <path>] [--repoint] [--json]
                         [--license <file|https url|-> [--catalog <url>] [--trust-publisher <fingerprint>]]
                         [--yes] [--no-dependencies]
  agentproto app license add <appId> [<file|https url|->] [--catalog <url>] [--trust-publisher <fingerprint>]
  agentproto app resync <appId>
  agentproto app catalog [--refresh] [--json]
  agentproto app setup <appId> [--only <id>] [--force] [--dry-run] [--yes] [--answer <id>=<v>] [--decline <id>]
                       [--allow-setup-cmd]
  agentproto app secret set|rm|list <appId> [<NAME>] [--from-file <path>] [--replace] [--json]
  agentproto app uninstall <appId> [--json]
  agentproto app update [<appId>] [--dry-run] [--json]
  agentproto app store [--print]
  agentproto app list
  agentproto app tunnel <dir> [--session <id>] [--hostname <fqdn>] [--name <name>] [--public] [--json]
  agentproto app serve [appDir] [--port <n>] [--allow-origin <origin>] [--app <appId>] [--json]
  agentproto app build <appDir> [--json]
  agentproto app dev <appDir> [--port <n>] [--allow-origin <origin>] [--json] [-- <viteArgs...>]
  agentproto app init <template> [dir]
  agentproto app validate [dir] [--json]

Every daemon-using app verb accepts --daemon <url|port> (overrides
AGENTPROTO_DAEMON_URL / AGENTPROTO_DAEMON_PORT / config daemon.port).
  agentproto app data init-root <path>
  agentproto app data relocate <appId> [--to <path>] [--rollback] [--discard-new]
  agentproto app data purge <path> [--yes]

pack:
  Walk <appDir> (must contain .agentproto/APP.md), write manifest.json and a
  sha256 aggregate over every file, and emit a verified .agentapp tar.gz.
  Without --out, derives <id>-<version>.agentapp in the current directory.
  Skips any node_modules/ or .git/ directory at any depth, and honors the
  APP.md \`package\` block (\`include\` / \`exclude\` globs, \`stripBuild\`).
  --release builds the publishable bundle: runs \`ui.build\` first when the UI
  is missing or stale, drops dev-only files (ui/, docs/, data/, scripts/,
  dev/, test(s)/, tests anywhere, root README/CHANGELOG, tooling config,
  *.log, *.map, .env*), fails if the built ui.path is missing, and
  strips \`ui.build\` from the packed APP.md so installs never run it.
  Refusals: in --release mode a file named like internal working notes
  (*BRIEF*.md, HANDOFF*.md, WORKLOG*, SCRATCH*, CLAUDE.md, .claude/) fails
  the pack. --deny-file <rules.json> (or AGENTPROTO_PACK_DENY_FILE) adds
  your own rules, kept outside the app: {"paths": [globs], "content":
  [regular expressions]}; a path glob matching a file to ship, or a content
  pattern (case-insensitive) matching its name or text, fails the pack and
  lists every offending file. A text file over 8 MiB cannot be scanned and
  is refused too (fail closed); binary files are skipped. With --entry the catalog metadata is checked
  against the content patterns too.
  --entry (requires --release) also writes a catalog entry next to the
  bundle: <slug>-<version>.entry.json, a validated AppCatalogEntry with
  tier "bundle" whose source.url defaults to the GitHub Releases asset of
  the public agentproto/apps repo (tag <slug>@<version>, asset
  <slug>-<version>.agentapp; override with --asset-url) and whose
  sha256/size are the bundle's own manifest digest and file size. Feed the
  entries to \`agentproto catalog build\`.
  --purchase-url <https-url> --released-at <YYYY-MM-DD|YYYY-MM-DDTHH:MM:SS[.sss]Z>
  (experimental, both or neither, only with --entry) write a PAID entry:
  entitlement { required: true, purchaseUrl }, the release date of this
  version, and license kind "paid". Without them the entry is the free entry.
  With an APP.md \`store:\` block (tagline, categories, publisher,
  publisherUrl, homepage, repository, icon, listing markdown file,
  screenshots with alt text), the entry also carries the store listing;
  local icon/screenshot files are checked (format, size), copied to
  media/<appId>/<version>/ next to the entry and referenced as
  <media-base-url>/<file> (default: the agentproto/apps repo,
  raw.githubusercontent.com/agentproto/apps/main/media/<appId>/<version>).

unpack:
  Extract a .agentapp, verify format agentapp/v1 and the sha256 aggregate,
  and restore the app folder (without manifest.json). Without --dir,
  restores into <id>-<version> in the current directory.

data:
  Operator verbs around the apps' durable data roots (AIP-53 markers).
  init-root <path> marks <path> as a data root: it writes
  .agentproto-data-root.json (a fresh random root id) there, creating the
  directory when missing. Idempotent: an existing marker is kept, never
  overwritten. The daemon never creates the root marker itself - a data
  root without one is not a data root yet, and an app whose data resolves
  on an unmarked (or foreign-marked) root is refused with
  APP_DATA_UNAVAILABLE until the operator runs this on the root (or any
  parent of it - a shared folder or a whole volume works too). Point the
  daemon at the root with apps.dataRoot / apps.stateRoot /
  apps.dataDirs.<appId> in the config, then restart it. No daemon needed
  to run this command.
  relocate <appId> [--to <path>] copies the app's data dir to its new
  location (--to, else the configured location) and switches the record in
  one atomic write, then renames the source <source>.migrated-<date>,
  left intact - a copy, never a move. Refuses a busy app (running service,
  live run, agent session), takes a per-app lock (a second relocation, or
  a second daemon, is refused, not merged), verifies the copy byte for
  byte against the source manifest and re-checks the source, discarding
  the target and switching nothing on any mismatch. The target's data
  root must already be initialized. The state dir moves with it. The
  source stays readable until purge. --rollback switches the record back
  to the previous location - refused once the target has received a write
  since the switch (it names the added/changed files), unless
  --discard-new abandons them knowingly. Executed by the daemon, which
  owns the registry and the liveness: start it first.
  purge <path> deletes a RETIRED data dir (a <source>.migrated-<date>, or
  one an uninstall left behind) - the only verb here that deletes data.
  It refuses an active data/state dir, a busy app, and deletes only with
  --yes.

install:
  Install an app. <appDir> registers the app in ~/.agentproto/apps.json
  (idempotent): through the running daemon (app_install), or, with no daemon
  up, in-process with the same full record.
  A git URL (https://…, git@…, file://…; optional --ref branch/tag and
  --subdir path inside the repo) or a .agentapp (https URL, file:// URL, or
  local path) is installed BY THE RUNNING DAEMON under its state dir
  (~/.agentproto/apps/<slug>), pinned to the installed commit / bundle digest.
  Start the daemon first for those. Re-installing replaces the app dir and
  keeps its data dir.
  An \`@scope/name\` argument that is NOT an existing path resolves through
  the daemon's \`app_catalog\` and installs that entry's pinned source (a
  real path always wins). Unknown id: run \`agentproto app catalog\`.
  --data-dir <path> sets where the app's durable data (app_data_*) lives,
  distinct from its source dir. Absolute, ~-relative, or relative to
  <appDir>. Without it: the entry's existing data dir is kept, else the
  APP.md \`data.dir\` hint (relative to <appDir>), else <appDir>/data.
  --sha <commit> (git) / --sha256 <digest> (.agentapp) pin the expected
  source: a mismatch is refused before anything is installed.
  --allow-build (git only) lets the daemon run the app's APP.md \`ui.build\`
  shell command from the cloned repo. Without it a remote app must ship its
  UI prebuilt; a .agentapp never runs ui.build.
  --repoint (local dir only) lets an <appDir> inside a linked git worktree
  replace an install whose dir still exists. Without it that is refused:
  the worktree goes away with its branch and would break the app.
  --license <file|https url|-> (paid app, by its id; experimental) records the
  license, then installs. Prefer a file, or - for a hidden prompt or a pipe:
  what you type in the command stays in your shell history. Run
  \`agentproto app license --help\` for --catalog and --trust-publisher.
  It installs that app alone: the apps it requires are not installed, and
  --yes and --no-dependencies do not apply.
  --json prints the full install record instead of the short summary.
  An <appId> from a catalog whose app requires other apps first shows the
  list of everything it would install (the apps it requires, in order, where
  each comes from, what is already installed, what is optional) and asks
  before installing it, all or nothing: if a step fails, the apps that
  install added are removed again. --yes accepts the list without asking;
  --no-dependencies installs the app alone, as before. An app with nothing
  to add installs exactly as it always did.

license:
  Record the license of a paid app without installing it (experimental). It is
  kept in ~/.agentproto/entitlements and stays when the app is uninstalled. Run
  \`agentproto app license --help\` for the details.

resync:
  Ask the running daemon to re-check an app installed from git or a
  .agentapp against its source, and reinstall it when the remote moved.
  Prints { changed: false } or { changed: true, from, to }.

list:
  List every registered app (id → dir, data dir) from ~/.agentproto/apps.json.

catalog:
  List the daemon's \`app_catalog\` — appId, version, tier, installed or not,
  update available, origin — plus any catalog-source warnings. --refresh
  bypasses the daemon's 5-minute remote-source cache.

setup:
  Run an installed app's setup steps (AIP-53 setup[]) through the running daemon
  (\`app_setup_run\`). Answers are flags, nothing is prompted; run \`agentproto app setup
  --help\` for the options. Exit 0 when the app is ready, 1 when setup is still required.

secret:
  Store, remove or list the secrets an installed app declares (requires.secrets).
  The value comes from a hidden prompt, a pipe or --from-file, never from the
  command line. Run \`agentproto app secret --help\` for the details.

uninstall:
  Remove an installed app's record from the running daemon (\`app_uninstall\`).

update:
  Without <appId>: \`app_updates\` lists what's updatable. With <appId> (or
  --all): \`app_resync\` applies the update(s). --dry-run lists only.

store:
  Open the daemon's App Store panel (\`<daemon base url>/store\`) in the
  browser. --print just prints the URL.

tunnel:
  Load the app at <dir> (its APP.md \`ui.port\`) and create a public tunnel for
  it through the running daemon, printing the URL to share. Requires the
  daemon to be up and the app to declare \`ui.port\` (error otherwise).
  Private by default: the printed URL is a signed link with a TTL, not the
  bare host.
  --session <id> prints the miniapp deep link \`<url>/s/<sessionId>\`.
  --hostname <fqdn> creates a STABLE-hostname tunnel (cloudflare-named) using
  the named-tunnel creds already registered with the daemon
  (\`setup_tunnel_provider cloudflare-named\`); no secret is passed on the CLI.
  --name <name> sets a friendly tunnel name slug.
  --public opts out of the access guard: the URL is no longer a signed,
  expiring link (only for content that is genuinely public). Mirrors the
  \`app_tunnel\` MCP tool's \`public\` argument.
  --json prints { tunnelId, url, provider, targetPort, [name], [hostname],
  [sessionLink] }.

serve:
  Serve <appDir>'s .agentproto/ui/ as a standalone webapp with a window.McpApp
  bridge wired to the daemon's /mcp endpoint. Pass --app <appId> to serve an
  installed app by its registered id instead of giving a directory path.
  Port resolution: --port, then the APP.md "ui.port" hint, then an OS-assigned
  free port.

build:
  Build <appDir>/ui/ (a Vite UI source project) into .agentproto/ui/. No
  ui/ project, or one with no "scripts.build", is a no-op success — the app
  is a hand-written static UI with nothing to compile.

dev:
  Run <appDir>/ui/'s own dev server with a live window.McpApp bridge (a
  bridge-only HTTP server, CORS-enabled, separate from the Vite dev port).
  Requires ui/package.json with a "scripts.dev"; static UIs use app serve.`

// ── public entries ───────────────────────────────────────────────────────

/** Pull `--daemon <url|port>` / `--daemon=<url|port>` out of args before any verb parser sees it. */
function extractDaemonOption(args: readonly string[]): { args: string[]; option?: DaemonTargetOption } | { error: string } {
  const rest: string[] = []
  let raw: string | undefined
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string
    if (arg === "--") {
      rest.push(...args.slice(i))
      break
    }
    if (arg === "--daemon") {
      const next = args[i + 1]
      if (next === undefined || next.startsWith("-")) return { error: "--daemon needs a URL or port" }
      raw = next
      i++
      continue
    }
    if (arg.startsWith("--daemon=")) {
      const value = arg.slice("--daemon=".length)
      if (value.trim() === "" || value.startsWith("-")) return { error: "--daemon needs a URL or port" }
      raw = value
      continue
    }
    rest.push(arg)
  }
  if (raw === undefined) return { args: rest }
  try {
    return { args: rest, option: daemonTargetOptionFromValue(raw) }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  }
}

/** Dispatcher for `agentproto app` — first non-flag token is the subverb. */
export async function runApp(args: readonly string[]): Promise<number> {
  const extracted = extractDaemonOption(args)
  if ("error" in extracted) {
    process.stderr.write(`agentproto app: ${extracted.error}\n`)
    return 2
  }
  const cleanArgs = extracted.args
  const subVerb = cleanArgs.find((a) => !a.startsWith("-"))
  return withDaemonTargetOption(extracted.option, async () => {
    if (subVerb === "pack") {
      return runAppPack(cleanArgs.filter((a) => a !== subVerb))
    }
    if (subVerb === "unpack") {
      return runAppUnpack(cleanArgs.filter((a) => a !== subVerb))
    }
    if (subVerb === "serve") {
      return runAppServe(cleanArgs.filter((a) => a !== subVerb))
    }
    if (subVerb === "install") {
      return runAppInstall(cleanArgs.filter((a) => a !== subVerb))
    }
    if (subVerb === "resync") {
      return runAppResync(cleanArgs.filter((a) => a !== subVerb))
    }
    if (subVerb === "catalog") {
      return runAppCatalog(cleanArgs.filter((a) => a !== subVerb))
    }
    if (subVerb === "uninstall") {
      return runAppUninstall(cleanArgs.filter((a) => a !== subVerb))
    }
    if (subVerb === "setup") {
      return runAppSetupCommand(cleanArgs.filter((a) => a !== subVerb), callDaemonAppToolRaw)
    }
    if (subVerb === "secret") {
      const { runAppSecret } = await import("./app-secret.js")
      return runAppSecret(cleanArgs.filter((_, i) => i !== cleanArgs.indexOf(subVerb)))
    }
    if (subVerb === "license") {
      const { runAppLicense } = await import("./app-license.js")
      return runAppLicense(cleanArgs.filter((_, i) => i !== cleanArgs.indexOf(subVerb)))
    }
    if (subVerb === "update") {
      return runAppUpdate(cleanArgs.filter((a) => a !== subVerb))
    }
    if (subVerb === "store") {
      return runAppStore(cleanArgs.filter((a) => a !== subVerb))
    }
    if (subVerb === "tunnel") {
      return runAppTunnel(cleanArgs.filter((a) => a !== subVerb))
    }
    if (subVerb === "list") {
      return runAppList()
    }
    if (subVerb === "build") {
      return runAppBuild(cleanArgs.filter((a) => a !== subVerb))
    }
    if (subVerb === "dev") {
      return runAppDev(cleanArgs.filter((a) => a !== subVerb))
    }
    if (subVerb === "init") {
      return runAppInit(cleanArgs.filter((a) => a !== subVerb))
    }
    if (subVerb === "validate") {
      return runAppValidate(cleanArgs.filter((a) => a !== subVerb))
    }
    if (subVerb === "data") {
      return runAppData(cleanArgs.filter((a) => a !== subVerb))
    }
    process.stderr.write(
      `agentproto app: unknown sub-command${subVerb ? ` '${subVerb}'` : ""}.\n` +
        `${USAGE}\n`,
    )
    return 2
  })
}

/** Where an installed app's page is served: the origin of the daemon's MCP address, then `/apps/<id>/ui/`. Exported for tests. */
export function appAddress(mcpUrl: string, appId: string): string {
  return `${new URL(mcpUrl).origin}/apps/${encodeURIComponent(appId)}/ui/`
}

/** The `open:` line for the daemon's `app_install` answer; empty when the answer names no app. */
function installedAddressLine(mcpUrl: string, answer: string): string {
  try {
    const id = (JSON.parse(answer) as { appId?: unknown }).appId
    return typeof id === "string" ? `open: ${appAddress(mcpUrl, id)}\n` : ""
  } catch {
    return ""
  }
}

/** The problems an `app_install` answer carries, one plain line each. */
function installDiagnostics(record: Record<string, unknown>): string[] {
  const lines: string[] = []
  const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [])
  for (const w of strings(record.warnings)) lines.push(`warning: ${w}`)
  const binding = record.importBinding as { warnings?: unknown } | undefined
  for (const w of strings(binding?.warnings)) lines.push(`warning: ${w}`)
  if (Array.isArray(record.unmetRequires)) {
    for (const u of record.unmetRequires as { id?: unknown; reason?: unknown; optional?: unknown }[]) {
      if (u === null || typeof u !== "object") continue
      lines.push(`unmet requirement: ${String(u.id)} (${String(u.reason)})${u.optional === true ? " [optional]" : ""}`)
    }
  }
  const services = record.services as { errors?: unknown } | undefined
  if (Array.isArray(services?.errors)) {
    for (const e of services.errors as { name?: unknown; error?: unknown }[]) {
      if (e !== null && typeof e === "object") lines.push(`service ${String(e.name)} not started: ${String(e.error)}`)
    }
  }
  return lines
}

/** The short human summary of a daemon `app_install` answer. */
function installedSummary(mcpUrl: string, answer: string): string | undefined {
  try {
    const record = JSON.parse(answer) as Record<string, unknown>
    if (typeof record.appId !== "string") return undefined
    const version = typeof record.version === "string" && record.version !== "" ? ` ${record.version}` : ""
    const lines = [`agentproto: installed ${record.appId}${version}`]
    if (typeof record.dataDir === "string" && record.dataDir !== "") lines.push(`  data dir: ${record.dataDir}`)
    lines.push(`  open: ${appAddress(mcpUrl, record.appId)}`)
    const problems = installDiagnostics(record)
    for (const p of problems) lines.push(`  ${p}`)
    if (problems.length > 0) lines.push("  run with --json for the full install record")
    return `${lines.join("\n")}\n`
  } catch {
    return undefined
  }
}

/** `agentproto app install <appDir>` — register the app's id→dir mapping. */
export async function runAppInstall(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: false,
    options: {
      help: { type: "boolean", short: "h" },
      "data-dir": { type: "string" },
      ref: { type: "string" },
      subdir: { type: "string" },
      sha: { type: "string" },
      sha256: { type: "string" },
      "allow-build": { type: "boolean" },
      repoint: { type: "boolean" },
      license: { type: "string" },
      catalog: { type: "string" },
      "trust-publisher": { type: "string" },
      yes: { type: "boolean" },
      "no-dependencies": { type: "boolean" },
      json: { type: "boolean" },
    },
  })

  if (values.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }

  const json = values.json === true
  const appDirArg = positionals[0]
  if (!appDirArg) {
    process.stderr.write(
      `agentproto app install: <appDir> is required.\n${USAGE}\n`,
    )
    return 2
  }
  const dataDirArg = typeof values["data-dir"] === "string" ? values["data-dir"] : undefined
  if (dataDirArg !== undefined && dataDirArg.trim() === "") {
    process.stderr.write(`agentproto app install: --data-dir needs a path.\n`)
    return 2
  }

  const refArg = typeof values.ref === "string" ? values.ref : undefined
  const subdirArg = typeof values.subdir === "string" ? values.subdir : undefined
  const shaArg = typeof values.sha === "string" ? values.sha : undefined
  const sha256Arg = typeof values.sha256 === "string" ? values.sha256 : undefined
  const allowBuild = values["allow-build"] === true
  const repoint = values.repoint === true

  if (values.license !== undefined || values.catalog !== undefined || values["trust-publisher"] !== undefined) {
    const problem =
      values.license === undefined
        ? "--catalog and --trust-publisher go with --license."
        : [values.license, values.catalog, values["trust-publisher"]].some((v) => v !== undefined && (typeof v !== "string" || v.trim() === ""))
          ? "--license, --catalog and --trust-publisher need a value."
          : !looksLikeAppId(appDirArg)
            ? "--license goes with the id of a paid app, like @acme/reports."
            : [refArg, subdirArg, shaArg, sha256Arg].some((v) => v !== undefined) || allowBuild || repoint
              ? "--license only goes with --catalog, --trust-publisher and --data-dir."
              : values.yes === true || values["no-dependencies"] === true
                ? "--license installs the app alone: --yes and --no-dependencies do not apply."
                : undefined
    if (problem !== undefined) {
      process.stderr.write(`agentproto app install: ${problem}\n`)
      return 2
    }
    return installWithLicense(
      {
        appId: appDirArg,
        source: values.license as string,
        ...(values.catalog !== undefined ? { catalog: values.catalog as string } : {}),
        ...(values["trust-publisher"] !== undefined ? { trustPublisher: values["trust-publisher"] as string } : {}),
      },
      dataDirArg,
      json,
    )
  }

  if (isRemoteInstallUrl(appDirArg)) {
    if (repoint) {
      process.stderr.write(`agentproto app install: --repoint only applies to a local app dir.\n`)
      return 2
    }
    const kind = /\.agentapp(\?.*)?$/.test(appDirArg) ? "agentapp" : "git"
    if (kind === "agentapp" && (refArg !== undefined || subdirArg !== undefined || shaArg !== undefined)) {
      process.stderr.write(`agentproto app install: --ref/--subdir/--sha only apply to git URLs (use --sha256 for a .agentapp).\n`)
      return 2
    }
    if (kind === "agentapp" && allowBuild) {
      process.stderr.write(`agentproto app install: --allow-build only applies to git URLs; a .agentapp never runs ui.build.\n`)
      return 2
    }
    if (kind === "git" && sha256Arg !== undefined) {
      process.stderr.write(`agentproto app install: --sha256 only applies to a .agentapp; pin a git URL with --sha.\n`)
      return 2
    }
    process.stderr.write(`${formatInstallNotice({ kind: kind === "agentapp" ? "package" : "git", ref: appDirArg })}\n`)
    return callDaemonAppTool("install", "app_install", {
      url: appDirArg,
      ...(refArg !== undefined ? { ref: refArg } : {}),
      ...(subdirArg !== undefined ? { subdir: subdirArg } : {}),
      ...(shaArg !== undefined ? { sha: shaArg } : {}),
      ...(sha256Arg !== undefined ? { sha256: sha256Arg } : {}),
      ...(allowBuild ? { allowBuild: true } : {}),
      ...(dataDirArg !== undefined ? { dataDir: dataDirArg } : {}),
    }, { json })
  }
  // An @scope/name that isn't an existing path is an appId: resolve it
  // through the daemon's catalog (a real path always wins) — do this BEFORE
  // the git-only-flags guard, which only speaks to the local-dir flow.
  if (looksLikeAppId(appDirArg) && !(await pathExists(resolve(process.cwd(), expandHome(appDirArg))))) {
    if (refArg !== undefined || subdirArg !== undefined || shaArg !== undefined || sha256Arg !== undefined) {
      process.stderr.write(
        `agentproto app install: --ref/--subdir/--sha/--sha256 don't apply to a catalog appId ` +
          `(the entry's own pins are used; --allow-build is the only flag accepted, and only for a git entry).\n`,
      )
      return 2
    }
    return installFromCatalog(appDirArg, {
      allowBuild,
      dataDirArg,
      dependencies: values["no-dependencies"] === true ? "none" : values.yes === true ? "yes" : "ask",
      json,
    })
  }
  if (refArg !== undefined || subdirArg !== undefined || shaArg !== undefined || allowBuild) {
    process.stderr.write(`agentproto app install: --ref/--subdir/--sha/--allow-build only apply to git URLs.\n`)
    return 2
  }
  if (repoint && appDirArg.endsWith(".agentapp")) {
    process.stderr.write(`agentproto app install: --repoint only applies to a local app dir.\n`)
    return 2
  }
  if (appDirArg.endsWith(".agentapp")) {
    const file = resolve(process.cwd(), expandHome(appDirArg))
    if (!(await pathExists(file))) {
      process.stderr.write(`agentproto app install: bundle not found: ${file}\n`)
      return 2
    }
    process.stderr.write(`${formatInstallNotice({ kind: "package", ref: file })}\n`)
    return callDaemonAppTool("install", "app_install", {
      file,
      ...(sha256Arg !== undefined ? { sha256: sha256Arg } : {}),
      ...(dataDirArg !== undefined ? { dataDir: dataDirArg } : {}),
    }, { json })
  }
  if (sha256Arg !== undefined) {
    process.stderr.write(`agentproto app install: --sha256 only applies to a .agentapp.\n`)
    return 2
  }

  const appDir = resolve(process.cwd(), expandHome(appDirArg))
  const appMdPath = join(appDir, ".agentproto", "APP.md")

  if (!(await pathExists(appMdPath))) {
    process.stderr.write(
      `agentproto app install: ${appDir} is not an agentproto app ` +
        `(missing ${appMdPath}).\n`,
    )
    return 2
  }

  // Daemon up → it installs (and owns the registry it holds in memory).
  // Daemon down → run the same `performInstall` in-process against the same
  // apps.json. Both write the full record; only a failed CONNECT falls back.
  const daemonMcpUrl = await resolveDaemonMcpUrl()
  const probeGuard = await guardAppDaemon("install", daemonMcpUrl)
  process.stderr.write(probeGuard.targetLine)
  if (!probeGuard.ok) {
    process.stderr.write(probeGuard.message ?? "")
    return 1
  }
  const daemonUp = await createDaemonMcpClientGetter(daemonMcpUrl, "agentproto-app")().then(
    async (probe) => {
      await closeQuietly(probe)
      return true
    },
    () => false,
  )
  process.stderr.write(`${formatInstallNotice({ kind: "file", ref: appDir })}\n`)
  if (daemonUp) {
    // callDaemonAppTool checks /health's home identity before writing, so a
    // second home that reaches the default daemon is refused rather than
    // landing in that daemon's registry unless the target was explicit.
    return callDaemonAppTool("install", "app_install", {
      dir: appDir,
      ...(dataDirArg !== undefined ? { dataDir: dataDirArg } : {}),
      ...(repoint ? { repoint: true } : {}),
    }, { json, skipGuard: true })
  }

  const { installAppDirOffline } = await import("@agentproto/runtime/app-install-offline")
  const release = hostRelease()
  const result = await installAppDirOffline(appDir, {
    ...(release !== undefined ? { hostRelease: release } : {}),
    ...(dataDirArg !== undefined ? { dataDir: dataDirArg } : {}),
    ...(repoint ? { repoint: true } : {}),
  })
  if (!result.ok) {
    process.stderr.write(`agentproto app install: ${result.error}\n`)
    return 1
  }
  if (json) {
    const { record, linkRouteAdded } = result
    process.stdout.write(`${JSON.stringify(linkRouteAdded === undefined ? record : { ...record, linkRouteAdded })}\n`)
    return 0
  }
  const daemonPort = Number(new URL(daemonMcpUrl).port || 18790)
  const daemonStarting = (await findDaemonProcessForPort(daemonPort)).running
  process.stdout.write(
    daemonStarting
      ? `agentproto: registered app '${result.record.appId}' -> ${appDir} (daemon is starting, the app will be picked up when it answers)\n` +
          `  data dir: ${result.record.dataDir}\n` +
          `  open (once the daemon answers): ${appAddress(daemonMcpUrl, result.record.appId)}\n`
      : `agentproto: registered app '${result.record.appId}' -> ${appDir} (daemon not running; restart or start it to pick this up)\n` +
          `  data dir: ${result.record.dataDir}\n` +
          `  open (once the daemon runs): ${appAddress(daemonMcpUrl, result.record.appId)}\n`,
  )
  if (result.linkRouteAdded) process.stdout.write(`  link route added: ${result.linkRouteAdded}\n`)
  return 0
}

/** `agentproto app data init-root <path>`: the operator command that marks
 * a data root: write `.agentproto-data-root.json` (a fresh random id) at
 * `<path>`, creating the directory when missing. Idempotent: a root that
 * already carries a marker keeps it (never overwritten) and reports it.
 * This is the ONLY writer of the root marker (the daemon never creates
 * one by itself), so an app whose data root is not initialized refuses to
 * run (APP_DATA_UNAVAILABLE) until this command has marked it (or a parent
 * of it: the root of a data dir is the nearest marker-bearing ancestor).
 * No daemon needed: a pure local file operation. */
export async function runAppDataInitRoot(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: { help: { type: "boolean", short: "h" } },
  })
  if (values.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  const pathArg = positionals[0]
  if (pathArg === undefined || pathArg.trim() === "") {
    process.stderr.write(`agentproto app data init-root: <path> is required.\n${USAGE}\n`)
    return 2
  }
  const { initDataRoot } = await import("@agentproto/runtime/app-data-markers")
  const result = initDataRoot(resolve(process.cwd(), expandHome(pathArg)))
  if (!result.ok) {
    process.stderr.write(`agentproto app data init-root: ${result.error}\n`)
    return 1
  }
  const markerPath = join(result.rootDir, ".agentproto-data-root.json")
  if (result.created) {
    process.stdout.write(
      `agentproto: initialized data root ${result.rootDir}\n` +
        `  marker: ${markerPath}\n` +
        `  root id: ${result.marker.id}\n` +
        `Point the daemon at it with apps.dataRoot in the config (apps.dataDirs.<appId> for one app,\n` +
        `apps.stateRoot for the state root), then restart the daemon.\n`,
    )
  } else {
    process.stdout.write(
      `agentproto: ${result.rootDir} is already an initialized data root (marker kept, not overwritten)\n` +
        `  marker: ${markerPath}\n` +
        `  root id: ${result.marker.id}\n`,
    )
  }
  return 0
}

/** Dispatcher for `agentproto app data ...`: the operator verbs around the
 * apps' data roots. */
export async function runAppData(args: readonly string[]): Promise<number> {
  const subVerb = args.find((a) => !a.startsWith("-"))
  if (subVerb === "init-root") {
    return runAppDataInitRoot(args.filter((a) => a !== subVerb))
  }
  if (subVerb === "relocate") {
    return runAppDataRelocate(args.filter((a) => a !== subVerb))
  }
  if (subVerb === "purge") {
    return runAppDataPurge(args.filter((a) => a !== subVerb))
  }
  process.stderr.write(
    `agentproto app data: unknown sub-command${subVerb ? ` '${subVerb}'` : ""}.\n` +
      `Known: agentproto app data init-root <path> | relocate <appId> | purge <path>\n${USAGE}\n`,
  )
  return 2
}

/** `agentproto app data relocate <appId> [--to <path>] [--rollback] [--discard-new]`:
 *  copy the app's durable data dir to its new location and switch the record
 *  in one atomic write, or roll that back. Executed by the daemon
 *  (`app_data_relocate`), which owns the registry and the busy-app liveness. */
export async function runAppDataRelocate(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      to: { type: "string" },
      rollback: { type: "boolean" },
      "discard-new": { type: "boolean" },
    },
  })
  if (values.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  const appId = positionals[0]
  if (!appId) {
    process.stderr.write(`agentproto app data relocate: <appId> is required.\n${USAGE}\n`)
    return 2
  }
  // The daemon resolves a relative path against its OWN cwd, so resolve it
  // against the operator's here; `~` is left for the daemon to expand.
  const to =
    values.to === undefined
      ? undefined
      : values.to.startsWith("~") || resolve(values.to) === values.to
        ? values.to
        : resolve(process.cwd(), values.to)
  return callDaemonAppTool("data relocate", "app_data_relocate", {
    appId,
    ...(to !== undefined ? { to } : {}),
    ...(values.rollback === true ? { rollback: true } : {}),
    ...(values["discard-new"] === true ? { discardNew: true } : {}),
  })
}

/** `agentproto app data purge <path> [--yes]`: delete a retired data dir
 *  (the only verb here that deletes). Requires explicit confirmation. */
export async function runAppDataPurge(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: { help: { type: "boolean", short: "h" }, yes: { type: "boolean" } },
  })
  if (values.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  const pathArg = positionals[0]
  if (!pathArg) {
    process.stderr.write(`agentproto app data purge: <path> is required.\n${USAGE}\n`)
    return 2
  }
  return callDaemonAppTool("data purge", "app_data_purge", {
    path: pathArg,
    ...(values.yes === true ? { confirm: true } : {}),
  })
}

/** The target line shown before a daemon-using app verb acts. */
function appDaemonTargetLine(verb: string, mcpUrl: string, health: DaemonHealthInfo | undefined): string {
  let origin = mcpUrl
  let port: number | string = ""
  try {
    const u = new URL(mcpUrl)
    origin = u.origin
    port = u.port || (u.protocol === "https:" ? 443 : 80)
  } catch {
    // keep the URL as given
  }
  const details = [
    `${origin} (port ${port})`,
    ...(health?.home !== undefined ? [`home ${health.home}`] : []),
    ...(health?.workspace !== undefined && health.workspace !== "" ? [`workspace ${health.workspace}`] : []),
    ...(health?.instanceId !== undefined ? [`instance ${health.instanceId}`] : []),
  ]
  return `agentproto app ${verb}: targeting daemon ${details.join("  ")}\n`
}

interface AppDaemonGuardResult {
  ok: boolean
  message?: string
  targetLine: string
  health?: DaemonHealthInfo
}

/** Resolve the app daemon target, fetch its `/health` identity, refuse a foreign home before any MCP call, and build the display line. */
async function guardAppDaemon(
  verb: string,
  mcpUrl: string,
  opts: { action?: "use" | "write" } = {},
): Promise<AppDaemonGuardResult> {
  const explicit = daemonTargetExplicit()
  // An explicit target (--daemon / env) skips the /health probe, matching
  // checkDaemonIdentity's contract and avoiding a network round-trip that
  // cannot gate the run anyway.
  const health = explicit ? undefined : await fetchDaemonHealthInfo(mcpUrl)
  const targetLine = appDaemonTargetLine(verb, mcpUrl, health)
  const verdict = await checkDaemonIdentity(
    mcpUrl,
    { ...(health !== undefined ? { health } : {}), action: opts.action ?? "write", ...(explicit ? { explicit: true } : {}) },
    `app ${verb}`,
  )
  if (!verdict.ok) return { ok: false, message: verdict.message, targetLine, ...(health ? { health } : {}) }
  return { ok: true, targetLine, ...(health ? { health } : {}) }
}

/** `agentproto app list` — print every registered app id→dir mapping,
 *  with its data dir. */
export async function runAppList(): Promise<number> {
  const { loadConfig } = await import("@agentproto/runtime/config")
  const { setAppDataPlan } = await import("@agentproto/runtime/app-data-plan")
  await loadConfig()
    .then(config => setAppDataPlan(config.apps))
    .catch(() => setAppDataPlan(undefined))

  const mcpUrl = await resolveDaemonMcpUrl()
  const guard = await guardAppDaemon("list", mcpUrl, { action: "use" })
  process.stderr.write(guard.targetLine)
  if (!guard.ok) {
    process.stderr.write(guard.message ?? "")
    return 1
  }

  // The daemon owns the registry for daemon verbs; query its app_list so list
  // and mutations agree. Fall back to the local apps.json only when no daemon
  // answer is available (offline / older daemon without the tool).
  type ListedApp = NonNullable<ReturnType<typeof listInstalledApps>>[number]
  let daemonApps: ListedApp[] | undefined
  const updatesByApp = new Map<string, AppUpdateRow>()
  try {
    const client = await createDaemonMcpClientGetter(mcpUrl, "agentproto-app")()
    try {
      const listRes = (await client.callTool({ name: "app_list", arguments: {} })) as {
        isError?: boolean
        content?: { type: string; text?: string }[]
      }
      if (listRes?.isError !== true) {
        const text = listRes?.content?.find((c) => c.type === "text")?.text
        if (text) {
          const parsed = JSON.parse(text) as unknown
          const rows = Array.isArray(parsed)
            ? parsed
            : parsed !== null && typeof parsed === "object" && Array.isArray((parsed as { items?: unknown }).items)
              ? (parsed as { items: unknown[] }).items
              : undefined
          if (rows !== undefined) {
            daemonApps = rows
              .filter((r): r is Record<string, unknown> => r !== null && typeof r === "object" && typeof (r as { appId?: unknown }).appId === "string")
              .map((r) => {
                const src = r.source as { kind?: string; url?: string; catalogId?: { url?: string } } | undefined
                return {
                  appId: r.appId as string,
                  dir: typeof r.dir === "string" ? r.dir : "",
                  dataDir: typeof r.dataDir === "string" ? r.dataDir : "",
                  ...(typeof r.version === "string" ? { version: r.version } : {}),
                  ...(src !== undefined
                    ? {
                        source: {
                          ...(src.kind !== undefined ? { kind: src.kind } : {}),
                          ...(src.url !== undefined ? { url: src.url } : {}),
                          ...(src.catalogId?.url !== undefined ? { catalogUrl: src.catalogId.url } : {}),
                        },
                      }
                    : {}),
                } as ListedApp
              })
          }
        }
      }
      const res = (await client.callTool({ name: "app_updates", arguments: {} })) as {
        isError?: boolean
        content?: { type: string; text?: string }[]
      }
      if (res?.isError !== true) {
        const text = res?.content?.find((c) => c.type === "text")?.text
        if (text) {
          const parsed = JSON.parse(text) as { updates?: AppUpdateRow[] }
          for (const update of parsed.updates ?? []) updatesByApp.set(update.appId, update)
        }
      }
    } finally {
      await closeQuietly(client)
    }
  } catch {
    // daemon unreachable — fall back to the local records below
  }

  const apps = daemonApps ?? listInstalledApps()
  if (apps.length === 0) {
    process.stdout.write("No apps installed. Browse: agentproto app store  (or: agentproto app catalog)\n")
    return 0
  }
  for (const app of apps) {
    const update = updatesByApp.get(app.appId)
    const kind = app.source?.kind
    const source = kind === "agentapp" ? "bundle" : kind === "git" ? "git" : "local"
    const catalogUrl = app.source?.catalogUrl ?? update?.catalogUrl
    const version = app.version ?? update?.from?.version
    const bits = [
      app.appId,
      version !== undefined ? `v${version}` : undefined,
      source,
      catalogUrl,
      update !== undefined ? updateAvailability(update, version) : undefined,
    ].filter((b): b is string => b !== undefined)
    process.stdout.write(`${bits.join("  ")}\n  dir: ${app.dir}\n  data dir: ${app.dataDir}\n`)
  }
  return 0
}


/** True for anything `app install` hands to the daemon as `{url}` (git or
 *  `.agentapp`): a scheme URL or scp-style `git@host:path`. */
function isRemoteInstallUrl(arg: string): boolean {
  return /^(https?|file|ssh|git):\/\//.test(arg) || /^[\w.-]+@[\w.-]+:/.test(arg)
}

/** Call a daemon `app_*` tool over its /mcp endpoint and print the JSON result. */
// The open Streamable-HTTP session otherwise keeps the process alive after the verb prints.
async function closeQuietly(client: { close?: () => Promise<void> }): Promise<void> {
  try {
    await client.close?.()
  } catch {
    // best-effort
  }
}

async function callDaemonAppTool(
  verb: string,
  tool: string,
  args: Record<string, unknown>,
  opts: { json?: boolean; skipGuard?: boolean } = {},
): Promise<number> {
  let text: string | undefined
  let isError = false
  const mcpUrl = await resolveDaemonMcpUrl()
  if (opts.skipGuard !== true) {
    const guard = await guardAppDaemon(verb, mcpUrl)
    process.stderr.write(guard.targetLine)
    if (!guard.ok) {
      process.stderr.write(guard.message ?? "")
      return 1
    }
  }
  try {
    const client = await createDaemonMcpClientGetter(mcpUrl, "agentproto-app")()
    let res: { isError?: boolean; content?: { type: string; text?: string }[] }
    try {
      res = (await client.callTool({ name: tool, arguments: args })) as typeof res
    } finally {
      await closeQuietly(client)
    }
    isError = res.isError === true
    text = res.content?.find((c) => c.type === "text")?.text
  } catch (err) {
    process.stderr.write(
      `agentproto app ${verb}: could not reach the daemon (${err instanceof Error ? err.message : String(err)}). ` +
        `Start it first.\n`,
    )
    return 1
  }
  if (isError) {
    let message = text ?? "daemon returned an error"
    try {
      const parsed = JSON.parse(message) as { error?: unknown }
      if (typeof parsed.error === "string") message = parsed.error
    } catch {
      // not JSON — print as-is
    }
    process.stderr.write(`agentproto app ${verb}: ${message}\n`)
    return 1
  }
  const answer = text ?? "{}"
  if (verb === "install" && opts.json !== true) {
    const summary = installedSummary(mcpUrl, answer)
    process.stdout.write(summary ?? answer + "\n")
    if (summary === undefined && text !== undefined) process.stdout.write(installedAddressLine(mcpUrl, text))
  } else {
    process.stdout.write(answer + "\n")
  }
  return 0
}

/** `agentproto app resync <appId>` — re-check a remote-installed app's source. */
export async function runAppResync(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: false,
    options: { help: { type: "boolean", short: "h" } },
  })
  if (values.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  const appId = positionals[0]
  if (!appId) {
    process.stderr.write(`agentproto app resync: <appId> is required.\n${USAGE}\n`)
    return 2
  }
  return callDaemonAppTool("resync", "app_resync", { appId })
}

/** True for `@scope/name` — the appId shape a catalog entry is listed under. */
export function looksLikeAppId(arg: string): boolean {
  return /^@[\w.-]+\/[\w.-]+$/.test(arg)
}

/** One side of an `app_updates` row: the installed (or candidate) pin. */
interface AppUpdatePin {
  version?: string
  sha?: string
  sha256?: string
  url?: string
}

/** Structural view of a daemon `app_updates` row (the tool emits plain JSON;
 *  `from`/`to` are pin objects, not version strings). */
interface AppUpdateRow {
  appId: string
  from?: AppUpdatePin
  to?: AppUpdatePin
  replacedBy?: string
  catalogUrl?: string
  stale?: boolean
  /** Paid app: whether its license covers the new version. */
  covered?: boolean
  /** Not covered: an earlier version that is, newer than the installed one. */
  coveredVersion?: string
  reason?: string
  renewal?: { url?: string; licenseId?: string }
}

/** Display label for an update pin: its version, else a short digest. */
function pinLabel(pin: AppUpdatePin | undefined): string | undefined {
  if (pin?.version !== undefined && pin.version !== "") return pin.version
  const digest = pin?.sha256 ?? pin?.sha
  return digest !== undefined && digest !== "" ? digest.slice(0, 7) : undefined
}

/** Why the license does not cover an update. The words come from a catalog. */
function notCovered(update: AppUpdateRow): string {
  const id = update.renewal?.licenseId
  const instead = update.coveredVersion !== undefined ? ` Its license covers ${update.coveredVersion}, which can be installed.` : ""
  return plain(`Not covered by its license: ${update.reason ?? "no reason given"}.${id !== undefined ? ` License to renew: ${id}.` : ""}${instead}`)
}

/** `update available` plus whichever version/sha transition or replacement
 *  the daemon reported, never interpolating the raw pin objects. */
function updateAvailability(update: AppUpdateRow, fallbackVersion?: string): string {
  if (update.replacedBy !== undefined) return `update available (replaced by ${update.replacedBy})`
  const from = pinLabel(update.from) ?? fallbackVersion
  const to = pinLabel(update.to)
  if (from !== undefined && to !== undefined) return `update available (${from} -> ${to})`
  if (to !== undefined) return `update available (${to})`
  return "update available"
}

/** Structural view of a daemon `app_catalog` entry row (the tool emits
 *  plain JSON; the CLI keeps its own minimal shape). */
interface CatalogRow {
  appId: string
  name?: string
  version?: string
  tier?: string
  origin?: string
  catalogUrl?: string
  installed?: boolean
  builtin?: boolean
  fallback?: boolean
  updateAvailable?: boolean
  installedVersion?: string
  /** `false` on a showcase (a listing with no package): never installable. */
  installable?: boolean
  entitlement?: { required?: boolean; purchaseUrl?: string }
  publisherCatalogUrl?: string
  source?: {
    kind?: string
    url?: string
    sha?: string
    sha256?: string
    ref?: string
    subdir?: string
  }
}

/** An address worth printing: https, no whitespace or backslash. The daemon
 *  already validated it; this keeps a hand-edited or foreign reply from
 *  putting anything else in front of the user. */
function shownAddress(value: unknown): string | undefined {
  return typeof value === "string" && /^https:\/\/[^\s\\]+$/i.test(value) && !/^https:\/\/[^/]*@/i.test(value)
    ? value
    : undefined
}

/** Where to go for a showcase: its purchase and publisher catalog addresses. */
function showcaseAddresses(entry: CatalogRow): string[] {
  const buy = shownAddress(entry.entitlement?.purchaseUrl)
  const catalog = shownAddress(entry.publisherCatalogUrl)
  return [...(buy !== undefined ? [`buy it at ${buy}`] : []), ...(catalog !== undefined ? [`the publisher's catalog is ${catalog}`] : [])]
}

/** One daemon `app_*` tool call returning EVERY text content block —
 *  `app_catalog` appends its source warnings in a second block. Errors print
 *  the same way {@link callDaemonAppTool} does and come back as a non-zero
 *  code, so callers can just propagate. */
const MUTATING_APP_TOOLS = new Set([
  "app_install",
  "app_install_plan_apply",
  "app_uninstall",
  "app_resync",
  "app_setup_run",
  "app_data_relocate",
  "app_data_purge",
  "app_data_init_root",
  "app_data_migrate",
  "app_data_write",
  "app_tunnel",
  "app_apply",
  "app_unapply",
  "app_stop",
  "app_provision",
  "app_link_mint",
  "app_device_grant",
])

async function callDaemonAppToolRaw(
  verb: string,
  tool: string,
  args: Record<string, unknown>,
  /** `false`: print nothing; an error answer comes back as `{ code: 1, texts: [<the raw error text>] }`. */
  printErrors = true,
): Promise<{ code: number; texts: string[] }> {
  let content: { type: string; text?: string }[] = []
  let isError = false
  const mcpUrl = await resolveDaemonMcpUrl()
  const guard = await guardAppDaemon(verb, mcpUrl, { action: MUTATING_APP_TOOLS.has(tool) ? "write" : "use" })
  process.stderr.write(guard.targetLine)
  if (!guard.ok) {
    const message = guard.message ?? ""
    if (printErrors) process.stderr.write(message)
    return { code: 1, texts: printErrors ? [] : [message] }
  }
  try {
    const client = await createDaemonMcpClientGetter(mcpUrl, "agentproto-app")()
    let res: { isError?: boolean; content?: { type: string; text?: string }[] }
    try {
      res = (await client.callTool({ name: tool, arguments: args })) as typeof res
    } finally {
      await closeQuietly(client)
    }
    isError = res.isError === true
    content = res.content ?? []
  } catch (err) {
    if (printErrors) {
      process.stderr.write(
        `agentproto app ${verb}: could not reach the daemon (${err instanceof Error ? err.message : String(err)}). ` +
          `Start it first.\n`,
      )
    }
    return { code: 1, texts: printErrors ? [] : [err instanceof Error ? err.message : String(err)] }
  }
  const texts = content.filter(c => c.type === "text" && typeof c.text === "string").map(c => c.text as string)
  if (isError && !printErrors) return { code: 1, texts }
  if (isError) {
    let message = texts[0] ?? "daemon returned an error"
    try {
      const parsed = JSON.parse(message) as { error?: unknown }
      if (typeof parsed.error === "string") message = parsed.error
    } catch {
      // not JSON — print as-is
    }
    process.stderr.write(`agentproto app ${verb}: ${message}\n`)
    return { code: 1, texts: [] }
  }
  return { code: 0, texts }
}

/** Parse `app_catalog`'s content blocks: a JSON array of entries, then, each
 *  only when present, `{ sources: [...] }` (what each source announces: keys,
 *  `latestCoveredUrl`, ...) and `{ warnings: [...] }`. */
function parseCatalogBlocks(texts: string[]): { entries: CatalogRow[]; sources: Array<Record<string, unknown>>; warnings: string[] } {
  let entries: CatalogRow[] = []
  const sources: Array<Record<string, unknown>> = []
  const warnings: string[] = []
  for (const text of texts) {
    try {
      const parsed = JSON.parse(text) as unknown
      if (Array.isArray(parsed)) entries = parsed as CatalogRow[]
      else if (parsed && typeof parsed === "object") {
        const block = parsed as { sources?: unknown; warnings?: unknown }
        if (Array.isArray(block.sources)) {
          sources.push(...block.sources.filter((s): s is Record<string, unknown> => typeof s === "object" && s !== null))
        } else if (Array.isArray(block.warnings)) {
          warnings.push(...block.warnings.map(String))
        }
      }
    } catch {
      // not JSON — ignore
    }
  }
  return { entries, sources, warnings }
}

/** `app install @scope/name` with no matching path: resolve the catalog
 *  entry and hand its pinned source to the daemon's `app_install` —
 *  `{url, sha256}` for a bundle, `{url, ref?, subdir?, sha}` for git (never
 *  with `allowBuild` unless `--allow-build`), plus `catalogUrl` when the
 *  entry carries one (same as the store panel does). */
export async function installFromCatalog(
  appId: string,
  opts: {
    allowBuild: boolean
    dataDirArg?: string
    catalogUrl?: string
    /** `ask` (show the plan, ask before installing what it adds), `yes` (show it, go on), `none` (the install it always was; the default). */
    dependencies?: "ask" | "yes" | "none"
    json?: boolean
  },
): Promise<number> {
  const { code, texts } = await callDaemonAppToolRaw("install", "app_catalog", {})
  if (code !== 0) return code
  const { entries, warnings } = parseCatalogBlocks(texts)
  const entry = entries.find(e => e.appId === appId && (opts.catalogUrl === undefined || e.catalogUrl === opts.catalogUrl))
  if (!entry) {
    const source = opts.catalogUrl === undefined ? "" : ` in ${opts.catalogUrl}`
    process.stderr.write(
      `agentproto app install: no catalog entry named '${appId}'${source}.\n` +
        `Browse what's available: agentproto app catalog\n`,
    )
    return 1
  }
  if (entry.installable === false) {
    const where = showcaseAddresses(entry)
    process.stderr.write(
      `agentproto app install: '${appId}' is a listing with no package, not an installable entry` +
        (where.length > 0 ? `: ${where.join("; ")}.` : ".") +
        `\nInstall it from the publisher's catalog once you have its entitlement.\n`,
    )
    return 1
  }
  const source = entry.source
  if (!source || typeof source !== "object" || source.kind !== "git" && source.kind !== "agentapp") {
    process.stderr.write(
      `agentproto app install: catalog entry '${appId}' has no remote source to install from ` +
        `(kind: ${source?.kind ?? "none"}).\n`,
    )
    return 1
  }
  if (source.url === undefined) {
    process.stderr.write(`agentproto app install: catalog entry '${appId}' has no source URL.\n`)
    return 1
  }
  // Never install a catalog entry unpinned: the digest / commit is what makes
  // the catalog's integrity effective (the schema requires it; a malformed
  // source must not degrade into an unverified install).
  const pin = source.kind === "agentapp" ? source.sha256 : source.sha
  if (typeof pin !== "string" || pin.length === 0) {
    process.stderr.write(
      `agentproto app install: catalog entry '${appId}' has no ${source.kind === "agentapp" ? "sha256" : "sha"} pin; refusing an unverified install.\n`,
    )
    return 1
  }
  const payload: Record<string, unknown> = { url: source.url }
  if (source.kind === "agentapp") {
    payload.sha256 = source.sha256
  } else {
    if (source.ref !== undefined) payload.ref = source.ref
    if (source.subdir !== undefined) payload.subdir = source.subdir
    if (source.sha !== undefined) payload.sha = source.sha
    if (opts.allowBuild) payload.allowBuild = true
  }
  if (entry.catalogUrl !== undefined) payload.catalogUrl = entry.catalogUrl
  if (opts.dataDirArg !== undefined) payload.dataDir = opts.dataDirArg
  process.stderr.write(`${formatInstallNotice({ kind: source.kind === "agentapp" ? "package" : "git", ref: source.url, publisher: typeof (entry as any).publisher === "string" ? (entry as any).publisher : undefined })}\n`)
  if (opts.dependencies !== undefined && opts.dependencies !== "none") {
    const done = await installWithPlan(appId, entry.catalogUrl, { ...opts, dependencies: opts.dependencies })
    if (done !== undefined) return done
  }
  return callDaemonAppTool("install", "app_install", payload, { json: opts.json })
}

/** `app install @scope/name --license <source>`: record the license here, then
 *  have the daemon install the package its catalog lists. The daemon is given
 *  the package and the catalog, never the license. */
async function installWithLicense(request: LicenseRequest, dataDir: string | undefined, json: boolean): Promise<number> {
  const { recordLicense, licenseFailure } = await import("./app-license.js")
  let catalog: PaidAppCatalog
  try {
    catalog = await recordLicense(request)
  } catch (err) {
    process.stderr.write(`agentproto app install: ${licenseFailure(err)}\n`)
    return 1
  }
  if (catalog.package === undefined) {
    process.stderr.write(`agentproto app install: the catalog has no paid package for ${request.appId} now; its license is recorded.\n`)
    return 1
  }
  // The daemon may hold an older copy of the catalog.
  const { code } = await callDaemonAppToolRaw("install", "app_catalog", { refresh: true })
  if (code !== 0) return code
  process.stderr.write(`${formatInstallNotice({ kind: "package", ref: catalog.package.url })}\n`)
  return callDaemonAppTool("install", "app_install", {
    url: catalog.package.url,
    sha256: catalog.package.sha256,
    catalogUrl: catalog.url,
    ...(dataDir !== undefined ? { dataDir } : {}),
  }, { json })
}

function errorTextOf(text: string | undefined): string {
  if (text === undefined) return "no answer"
  try {
    const parsed = JSON.parse(text) as { error?: unknown }
    if (typeof parsed.error === "string") return parsed.error
  } catch {
    // not JSON
  }
  return text
}

/**
 * Ask the daemon what installing `appId` would install. Undefined when that is
 * nothing beyond the app itself, or when the daemon does not know the tool (an
 * older one): the caller then installs as it always did. Any other failure to
 * get the plan is reported and installs nothing. Otherwise show the plan and,
 * once it is accepted, install exactly it.
 */
async function installWithPlan(
  appId: string,
  catalogUrl: string | undefined,
  opts: { allowBuild: boolean; dataDirArg?: string; dependencies: "ask" | "yes"; json?: boolean },
): Promise<number | undefined> {
  const asked = await callDaemonAppToolRaw("install", "app_install_plan", { appId, ...(catalogUrl !== undefined ? { catalogUrl } : {}) }, false)
  if (asked.code !== 0 && asked.texts.some(isUnknownPlanTool)) return undefined // a daemon older than this CLI
  if (asked.code !== 0) {
    process.stderr.write(`agentproto app install: could not read the install plan: ${errorTextOf(asked.texts[0])}\nNothing was installed.\n`)
    return 1
  }
  const plan = parseInstallPlan(asked.texts[0])
  if (plan === undefined) {
    process.stderr.write(`agentproto app install: the daemon's answer to the install plan could not be read.\nNothing was installed.\n`)
    return 1
  }
  if (!needsAgreement(plan)) return undefined
  const out = (lines: string[]): void => void process.stderr.write(`${lines.join("\n")}\n`)
  out(describeInstallPlan(plan))
  if (!plan.installable || plan.planToken === undefined) return 1
  if (opts.dataDirArg !== undefined) {
    process.stderr.write(`agentproto app install: --data-dir cannot be combined with required apps; pass --no-dependencies to install this app alone.\n`)
    return 1
  }
  if (opts.dependencies === "ask") {
    if (process.stdin.isTTY !== true) {
      process.stderr.write(`Not installed: pass --yes to accept this plan, or --no-dependencies to install this app alone.\n`)
      return 1
    }
    const { createInterface } = await import("node:readline/promises")
    const rl = createInterface({ input: process.stdin, output: process.stderr })
    const answer = await rl.question("Install these apps? [y/N] ").finally(() => rl.close())
    if (!/^y(es)?$/i.test(answer.trim())) {
      process.stderr.write("Nothing was installed.\n")
      return 1
    }
  }
  const applied = await callDaemonAppToolRaw("install", "app_install_plan_apply", { planToken: plan.planToken, ...(opts.allowBuild ? { allowBuild: true } : {}) }, false)
  if (applied.code !== 0) {
    out(describeApplyFailure(applied.texts[0] ?? "the daemon returned an error"))
    return 1
  }
  if (opts.json === true) {
    process.stdout.write(`${applied.texts[0] ?? "{}"}\n`)
  } else {
    process.stdout.write(`${describeApplied(applied.texts[0] ?? "").join("\n")}\n`)
  }
  return 0
}

/** `agentproto app catalog [--refresh] [--json]` — list the daemon's
 *  `app_catalog`, warnings included. */
export async function runAppCatalog(args: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: false,
    options: {
      refresh: { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  })
  if (values.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  const { code, texts } = await callDaemonAppToolRaw("catalog", "app_catalog", {
    ...(values.refresh === true ? { refresh: true } : {}),
  })
  if (code !== 0) return code
  const { entries, sources, warnings } = parseCatalogBlocks(texts)
  if (values.json) {
    // `sources` only when a source announced something: otherwise the output is what it always was.
    process.stdout.write(JSON.stringify({ entries, ...(sources.length > 0 ? { sources } : {}), warnings }, null, 2) + "\n")
    return 0
  }
  for (const warning of warnings) {
    process.stderr.write(`agentproto app catalog: warning: ${warning}\n`)
  }
  if (entries.length === 0) {
    process.stdout.write("agentproto app catalog: no catalog entries.\n")
    return 0
  }
  const builtin = entries.filter((e) => e.builtin === true)
  const installed = entries.filter((e) => e.builtin !== true && e.installed === true)
  const showcases = entries.filter((e) => e.builtin !== true && e.installable === false)
  const available = entries.filter((e) => e.builtin !== true && e.installed !== true && e.installable !== false)
  const printGroup = (title: string, rows: CatalogRow[]): void => {
    if (rows.length === 0) return
    process.stdout.write(`${title}:\n`)
    for (const entry of rows) {
      const bits = entry.builtin === true
        ? [
            entry.appId,
            "builtin",
            entry.fallback === true ? "fallback" : undefined,
          ]
        : [
            entry.appId,
            entry.version !== undefined ? `v${entry.version}` : undefined,
            entry.tier,
            entry.installed ? "installed" : "not installed",
            entry.updateAvailable ? "update available" : undefined,
            entry.origin ?? "local",
          ]
      process.stdout.write(bits.filter((b): b is string => b !== undefined).join("  ") + "\n")
    }
  }
  printGroup("Installed", installed)
  printGroup("Available", available)
  if (showcases.length > 0) {
    process.stdout.write("Listings only (not installable from here):\n")
    for (const entry of showcases) {
      process.stdout.write([entry.appId, ...showcaseAddresses(entry)].join("  ") + "\n")
    }
  }
  printGroup("Builtin", builtin)
  return 0
}

/** `agentproto app uninstall <appId> [--json]` — remove an installed app. */
export async function runAppUninstall(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: false,
    options: {
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  })
  if (values.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  const appId = positionals[0]
  if (!appId) {
    process.stderr.write(`agentproto app uninstall: <appId> is required.\n${USAGE}\n`)
    return 2
  }
  const { code, texts } = await callDaemonAppToolRaw("uninstall", "app_uninstall", { appId })
  if (code !== 0) return code
  if (values.json) {
    process.stdout.write((texts[0] ?? "{}") + "\n")
  } else {
    process.stdout.write(`agentproto: uninstalled ${appId}\n`)
  }
  return 0
}

/** `agentproto app update [<appId>] [--dry-run] [--json]` — `app_updates`
 *  lists what's updatable; with <appId> or --all, `app_resync` applies. */
export async function runAppUpdate(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: false,
    options: {
      all: { type: "boolean" },
      "dry-run": { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  })
  if (values.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  const appId = positionals[0]
  const all = values.all === true
  const dryRun = values["dry-run"] === true
  const json = values.json === true

  const callUpdates = async (): Promise<{ code: number; updates: AppUpdateRow[]; raw: string }> => {
    const res = await callDaemonAppToolRaw(
      "update",
      "app_updates",
      appId !== undefined && !all ? { appId } : {},
    )
    if (res.code !== 0) return { code: res.code, updates: [], raw: "" }
    let parsed: { updates?: AppUpdateRow[] } = {}
    try {
      parsed = JSON.parse(res.texts[0] ?? "{}") as { updates?: AppUpdateRow[] }
    } catch {
      parsed = {}
    }
    return { code: 0, updates: parsed.updates ?? [], raw: res.texts[0] ?? "{}" }
  }

  const printRows = (updates: AppUpdateRow[], suffix = ""): void => {
    if (updates.length === 0) {
      process.stdout.write(`agentproto app update: no update available${appId !== undefined ? ` for ${appId}` : ""}.\n`)
      return
    }
    for (const u of updates) {
      const from = pinLabel(u.from) ?? "?"
      const to = u.replacedBy !== undefined ? `replaced by ${u.replacedBy}` : pinLabel(u.to) ?? "?"
      process.stdout.write(`${u.appId}  ${from} -> ${to}${suffix}\n`)
      if (u.covered === false) process.stdout.write(`  ${notCovered(u)}\n`)
    }
    if (!all && suffix === "") {
      process.stdout.write("Apply with: agentproto app update <appId>  (or: agentproto app update --all)\n")
    }
  }

  // --dry-run: list only, whatever the target was — never a resync call.
  if (dryRun) {
    const { code, updates, raw } = await callUpdates()
    if (code !== 0) return code
    const listed = all ? updates : updates.filter(u => u.appId === appId)
    if (json) {
      process.stdout.write(raw + "\n")
      return 0
    }
    printRows(listed, "  (dry run)")
    return 0
  }

  if (appId === undefined && !all) {
    const { code, updates, raw } = await callUpdates()
    if (code !== 0) return code
    if (json) {
      process.stdout.write(raw + "\n")
      return 0
    }
    if (updates.length === 0) {
      process.stdout.write("agentproto app update: everything is up to date.\n")
      return 0
    }
    printRows(updates)
    return 0
  }

  let targets: string[]
  if (all) {
    const listed = await callUpdates()
    if (listed.code !== 0) return listed.code
    // Not covered, and no covered version to install instead: asking again would
    // be refused each time. Said, and not a failure.
    const refused = (u: AppUpdateRow): boolean => u.covered === false && u.coveredVersion === undefined
    for (const u of listed.updates) if (refused(u)) process.stderr.write(`agentproto app update: ${u.appId} was left as it is. ${notCovered(u)}\n`)
    targets = listed.updates.filter(u => !refused(u)).map(u => u.appId)
  } else {
    targets = [appId as string]
  }

  let failed = 0
  for (const target of targets) {
    const { code, texts } = await callDaemonAppToolRaw("update", "app_resync", { appId: target })
    if (code !== 0) {
      failed++
      continue
    }
    if (json) {
      process.stdout.write((texts[0] ?? "{}") + "\n")
    } else {
      const line = texts[0] ?? "{}"
      process.stdout.write(`agentproto app update ${target}: ${line.replace(/\s+$/, "")}\n`)
    }
  }
  return failed > 0 ? 1 : 0
}

/** `agentproto app store [--print]` — open the daemon's App Store: `/store`,
 *  which lands on the installed `@agentproto/app-store` app when it can serve
 *  a page, else on the builtin panel. */
export async function runAppStore(args: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: false,
    options: {
      print: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  })
  if (values.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  const mcpUrl = await resolveDaemonMcpUrl()
  const guard = await guardAppDaemon("store", mcpUrl, { action: "use" })
  process.stderr.write(guard.targetLine)
  if (!guard.ok) {
    process.stderr.write(guard.message ?? "")
    return 1
  }
  const storeUrl = `${mcpUrl.replace(/\/mcp$/, "")}/store`
  if (values.print === true) {
    process.stdout.write(storeUrl + "\n")
    return 0
  }
  openInBrowser(storeUrl)
  process.stdout.write(`agentproto: opening ${storeUrl}\n`)
  return 0
}

/** `agentproto app tunnel <dir> [--session <id>] [--hostname <fqdn>]
 *  [--name <name>] [--public] [--json]` — create a public tunnel for the app's UI.
 *
 *  The app manifest is loaded here so a missing `ui.port` (or a `ui` block
 *  whose built file is absent) is reported before any daemon round-trip; the
 *  tunnel itself is created by the daemon's `app_tunnel` tool, which owns the
 *  provider creds and the tunnel registry. `--public` is forwarded verbatim as
 *  the tool's `public: true` (opt out of the access guard — genuinely public
 *  content only). */
export async function runAppTunnel(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: false,
    options: {
      session: { type: "string" },
      hostname: { type: "string" },
      name: { type: "string" },
      public: { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  })
  if (values.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }

  const dirArg = positionals[0]
  if (!dirArg) {
    process.stderr.write(`agentproto app tunnel: <dir> is required.\n${USAGE}\n`)
    return 2
  }
  const appDir = resolve(process.cwd(), expandHome(dirArg))

  let handle: Awaited<ReturnType<typeof loadAppHandle>>
  try {
    handle = await loadAppHandle(appDir)
  } catch (err) {
    process.stderr.write(
      `agentproto app tunnel: cannot load app at ${appDir} ` +
        `(${err instanceof Error ? err.message : String(err)}).\n`,
    )
    return 1
  }
  const port = handle.ui?.port
  if (port === undefined) {
    process.stderr.write(
      `agentproto app tunnel: ${appDir} declares no 'ui.port' in its APP.md — ` +
        `add one (the tunnel needs a port to expose).\n`,
    )
    return 2
  }

  const sessionArg = typeof values.session === "string" ? values.session : undefined
  if (sessionArg !== undefined && sessionArg.trim() === "") {
    process.stderr.write(`agentproto app tunnel: --session needs a session id.\n`)
    return 2
  }
  const hostnameArg = typeof values.hostname === "string" ? values.hostname : undefined
  if (hostnameArg !== undefined && hostnameArg.trim() === "") {
    process.stderr.write(`agentproto app tunnel: --hostname needs a hostname.\n`)
    return 2
  }
  const nameArg = typeof values.name === "string" ? values.name : undefined

  const { code, texts } = await callDaemonAppToolRaw("tunnel", "app_tunnel", {
    targetPort: port,
    ...(sessionArg !== undefined ? { session: sessionArg } : {}),
    ...(hostnameArg !== undefined ? { hostname: hostnameArg } : {}),
    ...(nameArg !== undefined ? { name: nameArg } : {}),
    ...(values.public ? { public: true } : {}),
  })
  if (code !== 0) return code

  let result: {
    tunnelId?: string
    url?: string
    provider?: string
    targetPort?: number
    name?: string
    hostname?: string
    sessionLink?: string
  } = {}
  try {
    result = JSON.parse(texts[0] ?? "{}") as typeof result
  } catch {
    // Keep the empty object; we fall back to the raw line below.
  }

  if (values.json) {
    process.stdout.write((texts[0] ?? "{}") + "\n")
    return 0
  }
  if (!result.url) {
    process.stdout.write((texts[0] ?? "{}") + "\n")
    return 0
  }
  process.stdout.write(
    `tunnel created  id=${result.tunnelId ?? "?"}${result.name ? `  name=${result.name}` : ""}\n` +
      `  url    ${result.url}\n` +
      (result.hostname ? `  host   ${result.hostname}\n` : "") +
      `  target 127.0.0.1:${result.targetPort ?? port}\n` +
      `  provider ${result.provider ?? "quick"}\n` +
      (result.sessionLink ? `  session link ${result.sessionLink}\n` : ""),
  )
  return 0
}

/** `agentproto app pack <appDir> [--out ...] [--json]`. */
export async function runAppPack(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: false,
    options: {
      out: { type: "string" },
      release: { type: "boolean" },
      entry: { type: "boolean" },
      "asset-url": { type: "string" },
      "media-base-url": { type: "string" },
      "purchase-url": { type: "string" },
      "released-at": { type: "string" },
      publisher: { type: "string" },
      "deny-file": { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  })

  if (values.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }

  const appDir = positionals[0]
  if (!appDir) {
    process.stderr.write(`agentproto app pack: <appDir> is required.\n${USAGE}\n`)
    return 2
  }
  const appDirAbs = resolve(process.cwd(), expandHome(appDir))
  const release = values.release === true
  const withEntry = values.entry === true
  let deny: PackDenyRules | undefined
  const denyFile =
    typeof values["deny-file"] === "string" && values["deny-file"] !== ""
      ? values["deny-file"]
      : process.env.AGENTPROTO_PACK_DENY_FILE
  if (denyFile !== undefined && denyFile !== "") {
    try {
      deny = readDenyRules(JSON.parse(await readFile(resolve(process.cwd(), expandHome(denyFile)), "utf8")))
    } catch (err) {
      process.stderr.write(
        `agentproto app pack: cannot use deny rules ${denyFile}: ${err instanceof Error ? err.message : String(err)}\n`,
      )
      return 2
    }
  }
  if (withEntry && !release) {
    process.stderr.write(
      `agentproto app pack: --entry requires --release (catalog entries describe published release bundles).\n`,
    )
    return 2
  }

  // EXPERIMENTAL paid entry: both options or neither, checked before anything
  // is packed or written.
  const purchaseUrlArg = values["purchase-url"]
  const releasedAtArg = values["released-at"]
  let paid: { purchaseUrl: string; releasedAt: string } | undefined
  if (purchaseUrlArg !== undefined || releasedAtArg !== undefined) {
    const problem =
      !withEntry
        ? "--purchase-url and --released-at only apply with --entry"
        : typeof purchaseUrlArg !== "string" || purchaseUrlArg === ""
          ? purchaseUrlArg === ""
            ? "--purchase-url is empty: give the https address where the app is bought"
            : "--released-at needs --purchase-url: a paid entry has both an address to buy it and a release date"
          : typeof releasedAtArg !== "string" || releasedAtArg === ""
            ? releasedAtArg === ""
              ? "--released-at is empty: give the release date of this version"
              : "--purchase-url needs --released-at: without the release date of this version, no entitlement covers it"
            : normalizeCatalogUrl(purchaseUrlArg) === undefined
              ? "--purchase-url must be an https address without credentials"
              : parseReleaseDate(releasedAtArg) === undefined
                ? "--released-at must be YYYY-MM-DD or YYYY-MM-DDTHH:MM:SS[.sss]Z (a real date)"
                : undefined
    if (problem !== undefined) {
      process.stderr.write(`agentproto app pack: ${problem}.\n`)
      return 2
    }
    paid = { purchaseUrl: purchaseUrlArg as string, releasedAt: releasedAtArg as string }
  }

  // Catalog-entry metadata comes straight from APP.md frontmatter.
  let entryMeta: {
    appId: string
    version?: string
    category?: string
    icon?: string
    placement?: string
    minAgentprotoVersion?: string
    dependencies?: AppCatalogDependency[]
  } | undefined
  let listing: StoreListing | undefined
  if (withEntry) {
    let front: Record<string, unknown>
    try {
      const raw = await readFile(join(appDirAbs, ".agentproto", "APP.md"), "utf8")
      front = readFrontMatter(raw).data as Record<string, unknown>
    } catch {
      process.stderr.write(`agentproto app pack: could not parse ${join(appDirAbs, ".agentproto", "APP.md")}.\n`)
      return 1
    }
    const appId =
      typeof front.id === "string" && front.id.trim() !== ""
        ? front.id.trim()
        : typeof front.slug === "string" && front.slug.trim() !== ""
          ? front.slug.trim()
          : ""
    if (appId === "") {
      process.stderr.write(
        `agentproto app pack: APP.md must declare a non-empty 'id' to write a catalog entry (--entry).\n`,
      )
      return 1
    }
    const minimum = (front.requires as { agentproto?: unknown } | null | undefined)?.agentproto
    if (minimum !== undefined && !(typeof minimum === "string" && isRelease(minimum))) {
      process.stderr.write(
        `agentproto app pack: 'requires.agentproto' in APP.md must be a quoted release such as "2.1.0", got ${JSON.stringify(minimum)}.\n`,
      )
      return 1
    }
    try {
      parseRequiredApps(front.requires) // the manifest loader's own rules
    } catch (err) {
      process.stderr.write(`agentproto app pack: invalid 'requires' in APP.md: ${err instanceof Error ? err.message : String(err)}\n`)
      return 1
    }
    const dependencies = catalogDependencies(front.requires, appId) // list form or `{ apps }`
    entryMeta = {
      appId,
      ...(typeof front.version === "string" && front.version.trim() !== "" ? { version: front.version.trim() } : {}),
      ...(typeof front.category === "string" && front.category.trim() !== "" ? { category: front.category.trim() } : {}),
      ...(typeof front.icon === "string" && front.icon.trim() !== "" ? { icon: front.icon.trim() } : {}),
      ...(typeof front.placement === "string" && front.placement.trim() !== "" ? { placement: front.placement.trim() } : {}),
      ...(typeof minimum === "string" ? { minAgentprotoVersion: minimum } : {}),
      ...(dependencies !== undefined ? { dependencies } : {}),
    }
    if (entryMeta.version === undefined) {
      process.stderr.write(
        `agentproto app pack: APP.md must declare a 'version' to write a catalog entry (--entry) — ` +
          `none found in ${appDirAbs}.\n`,
      )
      return 1
    }
    // Store listing (APP.md `store:`), validated BEFORE packing so a bad
    // listing never leaves a bundle without its entry.
    try {
      listing = await readStoreListing(appDirAbs, front, {
        mediaBaseUrl:
          typeof values["media-base-url"] === "string" && values["media-base-url"] !== ""
            ? values["media-base-url"]
            : defaultMediaBaseUrl(appId, entryMeta.version),
      })
    } catch (err) {
      if (err instanceof StoreListingError) {
        process.stderr.write(`agentproto app pack: invalid store listing: ${err.message}\n`)
        return 1
      }
      throw err
    }
  }
  const outArg = typeof values.out === "string" ? resolve(process.cwd(), expandHome(values.out)) : undefined

  try {
    // A release bundle ships the BUILT UI and no build step: build it here,
    // where the sources are, so the installer never has to.
    if (release) {
      const uiPeek = await peekAppUi(appDirAbs)
      if (uiPeek?.build) {
        const ensured = await ensureAppUiBuilt({ dir: appDirAbs, uiPath: uiPeek.path, build: uiPeek.build })
        // A deferred rebuild leaves the old bundle: never ship that as a release.
        const notBuilt = ensured.ok ? ensured.deferred : ensured.error
        if (notBuilt) {
          process.stderr.write(`agentproto app pack: ${notBuilt}\n`)
          return 1
        }
      }
    }
    const slug = withEntry && entryMeta?.appId !== undefined ? catalogSlug(entryMeta.appId) : undefined
    const bundleFile =
      withEntry && slug !== undefined && entryMeta?.version !== undefined
        ? outArg !== undefined && outArg.endsWith(".agentapp")
          ? outArg
          : join(outArg ?? process.cwd(), `${slug}-${entryMeta.version}.agentapp`)
        : outArg
    const { file, manifest } = await packApp({
      appDir: appDirAbs,
      ...(release ? { release: true } : {}),
      ...(bundleFile !== undefined ? { out: bundleFile } : {}),
      ...(deny !== undefined ? { deny } : {}),
    })
    if (withEntry) {
      const version = manifest.version
      const assetUrl =
        typeof values["asset-url"] === "string" && values["asset-url"] !== ""
          ? values["asset-url"]
          : bundleReleaseAssetUrl(catalogSlug(manifest.id), version)
      const size = (await stat(file)).size
      const archiveSha256 = createHash("sha256").update(await readFile(file)).digest("hex")
      const entry = buildCatalogEntry({
        appId: manifest.id,
        ...(manifest.name !== undefined ? { name: manifest.name } : {}),
        ...(manifest.description !== undefined ? { description: manifest.description } : {}),
        ...(entryMeta?.category !== undefined ? { category: entryMeta.category } : {}),
        // A top-level APP.md `icon` is usually an app-relative path, only
        // meaningful to a local daemon; a catalog entry needs a URL (set
        // `store.icon` to publish one).
        ...(entryMeta?.icon !== undefined && /^https:\/\//i.test(entryMeta.icon) ? { icon: entryMeta.icon } : {}),
        ...(entryMeta?.placement !== undefined && ["local", "box", "any", "split"].includes(entryMeta.placement)
          ? { placement: entryMeta.placement as "local" | "box" | "any" | "split" }
          : {}),
        version,
        ...(entryMeta?.minAgentprotoVersion !== undefined ? { minAgentprotoVersion: entryMeta.minAgentprotoVersion } : {}),
        ...(entryMeta?.dependencies !== undefined ? { dependencies: entryMeta.dependencies } : {}),
        ...(typeof values.publisher === "string" && values.publisher !== "" ? { publisher: values.publisher } : {}),
        url: assetUrl,
        sha256: manifest.sha256,
        size,
        archiveSha256,
        ...(listing !== undefined ? { listing: listing.fields } : {}),
        ...(paid !== undefined ? { paid } : {}),
      })
      // The entry (description, listing text) is public too: same content rules.
      if (deny?.content !== undefined && deny.content.length > 0) {
        try {
          assertNoPackDenyViolations(
            await findPackDenyViolations({
              root: dirname(file),
              files: [],
              release,
              deny: { content: deny.content },
              extraText: { "catalog entry": JSON.stringify(entry) },
            }),
          )
        } catch (err) {
          await rm(file, { force: true }) // never leave a refused bundle behind
          throw err
        }
      }
      const entryFile = join(dirname(file), `${catalogSlug(manifest.id)}-${version}.entry.json`)
      await writeFile(entryFile, JSON.stringify(entry, null, 2) + "\n", "utf8")
      // Listing media, laid out as the catalog repo expects them
      // (media/<appId>/<version>/<file>), ready to add to the entry PR.
      const mediaFiles: string[] = []
      if (listing !== undefined && listing.media.length > 0) {
        const mediaDir = join(dirname(file), "media", manifest.id, version)
        await mkdir(mediaDir, { recursive: true })
        for (const m of listing.media) {
          const dest = join(mediaDir, m.name)
          await copyFile(m.src, dest)
          mediaFiles.push(dest)
        }
      }
      if (values.json) {
        process.stdout.write(JSON.stringify({ bundle: file, entry, entryFile, media: mediaFiles }, null, 2) + "\n")
      } else {
        process.stdout.write(
          `agentproto: packed ${manifest.totalSize} bytes -> ${file}\n` +
            `  catalog entry: ${entryFile}\n  asset url: ${assetUrl}\n` +
            (mediaFiles.length > 0 ? `  listing media: ${mediaFiles.length} file(s) in ${dirname(mediaFiles[0]!)}\n` : ""),
        )
      }
      return 0
    }
    if (values.json) {
      process.stdout.write(JSON.stringify(manifest, null, 2) + "\n")
    } else {
      process.stdout.write(`agentproto: packed ${manifest.totalSize} bytes -> ${file}\n`)
    }
    return 0
  } catch (err) {
    if (err instanceof AgentAppPackError) {
      process.stderr.write(`agentproto app pack: ${err.message}\n`)
      return err.code === "not-an-app" ? 2 : 1
    }
    throw err
  }
}

/** `agentproto app unpack <file.agentapp> [--dir ...] [--json]`. */
export async function runAppUnpack(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: false,
    options: {
      dir: { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  })

  if (values.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }

  const fileArg = positionals[0]
  if (!fileArg) {
    process.stderr.write(`agentproto app unpack: <file.agentapp> is required.\n${USAGE}\n`)
    return 2
  }

  try {
    const { dir, manifest } = await unpackApp({
      file: resolve(process.cwd(), expandHome(fileArg)),
      ...(typeof values.dir === "string"
        ? { dest: resolve(process.cwd(), expandHome(values.dir)) }
        : {}),
    })
    if (values.json) {
      process.stdout.write(
        JSON.stringify(
          {
            id: manifest.id,
            name: manifest.name,
            version: manifest.version,
            fileCount: manifest.fileCount,
            outDir: dir,
            sha256: manifest.sha256,
            verified: true,
          },
          null,
          2,
        ) + "\n",
      )
    } else {
      const label = manifest.name !== undefined ? ` (${manifest.name})` : ""
      process.stdout.write(
        `agentproto: unpacked ${manifest.id}${label} v${manifest.version} -> ${dir}\n` +
          `  ${manifest.fileCount} file(s), sha256 verified (${manifest.sha256.slice(0, 12)}...)\n`,
      )
    }
    return 0
  } catch (err) {
    if (err instanceof AgentAppPackError) {
      process.stderr.write(`agentproto app unpack: ${err.message}\n`)
      return err.code === "bundle-not-found" ? 2 : 1
    }
    process.stderr.write(
      `agentproto app unpack: ${err instanceof Error ? err.message : String(err)}\n`,
    )
    return 1
  }
}
