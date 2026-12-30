/**
 * Types for `@agentproto/app`.
 *
 * An "app" is the smallest shippable unit that couples one or more AIP-42
 * agents with the AIP-15 workflows they run — plus any other AIP artifacts
 * you want to ride along (an AIP-6 company, AIP-25 personas, AIP-47 roles,
 * policies…). The agents and workflows are authored with the existing
 * `defineAgent` / `defineWorkflow`; app bundles + cross-links them.
 *
 * On the system prompt: there is no `systemPrompt` field anywhere in AIP.
 * The prompt is the free-text BODY of an AGENT.md (AIP-42) — frontmatter is
 * `.strict()` and holds only metadata. So each agent carries an optional
 * `body`; when omitted the prompt composes from the agent's persona /
 * boundaries / traits (`composeInstructions` falls back to `description`),
 * the same way Acme assembles an operator's prompt from AIP-47 role
 * instructions + AIP-25 persona rather than a stored string.
 */

import type { AgentHandle } from "@agentproto/agent"
import type { WorkflowHandle } from "@agentproto/workflow"
import type { AppDataBind, AppDeclaredType } from "./data-bindings.js"
import type { AppDataEnforcement } from "./data-definition.js"
import type { WorkspaceHandle, WorkspaceDefinition } from "@agentproto/workspace"
import type { BuildMastraAgentResult, BuildMastraAgentOptions } from "@agentproto/bridge"
import type { ToolHandle } from "@agentproto/tool"
import type { DriverHandle } from "@agentproto/driver"

/**
 * An agent paired with the prose that becomes its system prompt. `body`
 * is the AGENT.md body (AIP-42) — the only place free-text instructions
 * live. Optional: omit it to let the prompt compose from the agent's
 * structured fields.
 */
export interface AgentEntry {
  readonly agent: AgentHandle
  /** The AGENT.md body / system prompt. Optional — composed if absent. */
  readonly body?: string
}

/**
 * Structural view of any AIP doctype handle (agent, company, persona,
 * role, policy…). Every `defineX` handle has a stable `id`; `schema`
 * carries the doctype literal when the doctype declares one. Kept
 * structural so an app can `attach` any AIP artifact without app
 * depending on each doctype package.
 */
export interface DoctypeHandle {
  readonly id: string
  readonly schema?: string
}

/**
 * Lightweight way to give an app a home workspace without hand-writing a
 * full AIP-34 `defineWorkspace(...)`. `owner` is the tenant identity
 * (guild / user / org — the tenant model AIP-34 already ships, not a folder
 * segment); `storage` is the AIP-35 STORAGE block and defaults to local
 * filesystem. `id` is the globally-addressable `@<owner-slug>/<workspace>`,
 * whose owner segment MUST equal `owner.slug`.
 */
export interface WorkspaceShorthand {
  readonly id: string
  readonly name: string
  readonly owner: WorkspaceDefinition["owner"]
  /** AIP-35 STORAGE block. Defaults to `{ inline: { provider: "local-fs", config: {} } }`. */
  readonly storage?: WorkspaceDefinition["storage"]
  readonly version?: string
  readonly description?: string
  /**
   * AIP-34 v2 node `type`. Defaults to `"app"` — app workspaces are
   * standalone roots (one app, one workspace), not nodes in anyone's
   * `TYPES.md`-governed tree, so this is a fixed, sensible default rather
   * than something a caller needs to pick from a registry.
   */
  readonly type?: string
}

/**
 * A home workspace for an app: either a full AIP-34 `WorkspaceHandle`
 * (from `defineWorkspace`) or the `WorkspaceShorthand` above. Discriminated
 * structurally — a built handle carries `schema: "workspace/v2"`.
 */
export type WorkspaceInput = WorkspaceHandle | WorkspaceShorthand

/**
 * How to (re)build an `AppUiDefinition`'s on-disk bundle when it's missing
 * or stale, so a repo can ship an APP.md that declares a build step instead
 * of committing the generated `.agentproto/ui/index.html`. Carried verbatim
 * in APP.md frontmatter (`ui.build`); app itself never runs `command` —
 * it stays host-agnostic (see load-app.ts's module doc) — the daemon/CLI
 * do, via `@agentproto/runtime`'s `ensureAppUiBuilt` (app-ui-build.ts).
 */
export interface AppUiBuildConfig {
  /** Shell command line to build the UI bundle, e.g. `"pnpm run build"`. */
  readonly command: string
  /** Working directory for `command` — absolute, or relative to the app
   *  dir. Defaults to the app dir. */
  readonly cwd?: string
  /**
   * Glob patterns (relative to `cwd`) whose newest mtime is compared
   * against the built file's to decide staleness; when the mtimes say
   * stale, the files' content hash is compared with the last successful
   * build's, so a rewrite with identical bytes doesn't rebuild. Defaults to
   * `["src/**"]`. Supports `**` (any number of path segments) and `*` (any
   * characters within one segment), plus `!pattern` entries that exclude
   * matches, and `..` to watch files outside `cwd` (a sibling workspace
   * package) — not full glob syntax (no brace expansion, no `?`). Test files
   * (`__tests__/` dirs, `*.test.*`, `*.spec.*`) are always excluded.
   */
  readonly sources?: readonly string[]
}

/** One entry of `ui.crossApp`: another app and the tools of it a screen may call. */
export interface AppCrossAppDeclaration {
  /** The other app's id (`@scope/name`, or a bare name), as in `requires.apps`. */
  readonly app: string
  /** Tool ids from the other app's `exposes.tools`. */
  readonly tools: readonly string[]
}

/**
 * What the owner may do with this app from a messaging client (AIP-53, "Owner opening from a messaging client"). Absent, the owner
 * reaches the reads of the app and nothing else. Closed block: no other key.
 */
export interface AppUiRemote {
  /** Writes this app opens to the owner. Each is in `ui.tools`, outside the host's closed set, with no approval, a trivial cost and a risk level of at most 1. */
  readonly open?: readonly string[]
  /** Reads this app closes to the owner. Wins over `open`. */
  readonly close?: readonly string[]
  /** The landing sub-path when the address names none: plain segments, no `..`, no query, no fragment. */
  readonly page?: string
}

/**
 * A single HTML surface an app ships alongside its agents — the artifact a
 * host renders (e.g. an embedded panel). `html` is the full document; `emit`
 * writes it to `.agentproto/ui/index.html` rather than inlining it into the
 * APP.md frontmatter.
 */
export interface AppUiDefinition {
  readonly html: string
  readonly title?: string
  readonly description?: string
  readonly tools?: readonly string[]
  /**
   * Bundled tools (the app's own TOOL.md) that this app's page may call and an
   * agent session may not. Kept apart from `tools`; an id is in no other list.
   */
  readonly pageTools?: readonly string[]
  /**
   * Subset of `tools` whose results the host displays in this UI: a server
   * publishing the app as an MCP App links each of these tools to the app's
   * `ui://` resource (`_meta.ui.resourceUri`), so calling it opens the panel.
   * Every id MUST also be in `tools`; no duplicates. Omitted = no binding
   * beyond what the publishing server decides by default.
   */
  readonly renders?: readonly string[]
  /** Whether the host may provide a Telegram owner link when its app link policy is enabled. Defaults to end-to-end only. */
  readonly linkRoute?: "telegram-allowed" | "end-to-end-only"
  /**
   * Argument-level refinement of `tools`: for each tool id (which MUST also
   * be in `tools`), a map of argument name → `"$link.<claim>"` reference
   * into the claims carried by a scoped app-link token (AIP-53 link-token
   * scoping; see `@agentproto/runtime`'s `app-link-token.ts`). When a UI
   * call to that tool arrives under a valid scoped link/session token, the
   * named argument is checked against the matching claim — absent is
   * injected from the claim, present-and-different is refused — so a link
   * minted for one session (or one authorized Telegram user) cannot be
   * used to read another's. A tool with no entry here is unaffected by
   * scoping either way; a tool id used as a key that isn't also in `tools`
   * is a definition error (the scope would constrain a call the allowlist
   * already refuses). Calls made WITHOUT a scoped token (the normal local/
   * MCP path) are not affected by this field at all — it only narrows the
   * link-token surface.
   */
  readonly toolScope?: Readonly<Record<string, Readonly<Record<string, string>>>>
  /**
   * Preferred local port when this app's UI is served standalone
   * (`agentproto app serve`). A declared port is a hint only — it falls
   * back to auto-assignment when taken or when no port is given.
   */
  readonly port?: number
  /**
   * Keep this app out of the panel launcher (the host's list of openable
   * app panels) without uninstalling it. A hidden app keeps its tools,
   * routines, data and its entry in the installed-apps list; only the
   * launcher surfaces skip it. Absent or `false` = listed as before.
   */
  readonly hidden?: boolean
  /**
   * Tools of OTHER installed apps this screen may call through
   * `window.McpApp`'s `callAppTool(appId, tool, args)`. Distinct from
   * `requires.apps`: it names tools, never workflows, and gives the app's
   * agent nothing. The target must also expose each tool in its own
   * `exposes.tools`, and a `write` tool must additionally be in the target's
   * own `ui.tools`; an `approve` tool is refused across apps in this
   * version. The daemon decides on the route's app id, which a page declares
   * but does not prove; this is not a sandbox between local pages. Absent =
   * a screen cannot target another app.
   */
  readonly crossApp?: readonly AppCrossAppDeclaration[]
  /** What the owner may do from a messaging client; see {@link AppUiRemote}. */
  readonly remote?: AppUiRemote
  readonly csp?: {
    readonly connectDomains?: readonly string[]
    readonly resourceDomains?: readonly string[]
    readonly frameDomains?: readonly string[]
  }
  /** How to (re)build this UI's bundle when it's missing or stale. Absent
   *  means today's behavior: the bundle must already exist on disk. */
  readonly build?: AppUiBuildConfig
  /**
   * How the UI installs as a web app (AIP-53 "Installable UI"). Refines the
   * web app manifest the host derives from APP.md; absent, the app is still
   * installable with host defaults.
   */
  readonly install?: AppUiInstall
  /**
   * Namespaced vendor metadata for this UI. Only `openai` exists today; an
   * app that omits the whole block emits, installs, serves, and renders
   * exactly as before (portable MCP Apps host).
   */
  readonly extensions?: {
    readonly openai?: OpenAIAppUiExtension
  }
}

/** `ui.install`: refinements of the derived web app manifest. */
export interface AppUiInstall {
  /** 1..12 characters, the label under an icon. Default: the name, cut. */
  readonly shortName?: string
  /** `#rgb` or `#rrggbb`. */
  readonly themeColor?: string
  /** `#rgb` or `#rrggbb`, the splash colour. */
  readonly backgroundColor?: string
  /** Default `standalone`. */
  readonly display?: "standalone" | "minimal-ui" | "browser"
  /** 1..8 icons, paths relative to the app dir. */
  readonly icons?: readonly AppUiInstallIcon[]
}

export interface AppUiInstallIcon {
  /** Relative to the app dir, no `..` segment, `.png` | `.svg` | `.webp`. */
  readonly path: string
  /** `any`, or space-separated `<w>x<h>` pairs. */
  readonly sizes?: string
  readonly purpose?: "any" | "maskable" | "monochrome"
}

/** One icon for the generated app UI tool (OpenAI extension surface). */
export interface OpenAIIcon {
  /** Non-empty HTTPS URL, or `data:image/…;base64,…` (inline SVG data allowed). */
  readonly src: string
  readonly mimeType?: string
  readonly sizes?: readonly string[]
  readonly theme?: "light" | "dark"
}

/**
 * How an OpenAI-class host may surface the app's single generated UI tool:
 * a global sidebar entry, a per-thread panel, or a file-extension viewer.
 * Entrypoints are metadata — never separate panels — so all of them render
 * the same `ui://` resource and share the app's tools allowlist.
 */
export type OpenAIEntrypoint =
  | { readonly type: "global" }
  | { readonly type: "thread" }
  | {
      readonly type: "file"
      /** 1..32 unique, lowercase dot-prefixed suffixes; e.g. `.md`, `.stl`. */
      readonly extensions: readonly `.${string}`[]
    }

/**
 * The `ui.extensions.openai` block. Every field is optional; validation
 * (shared by `defineApp` and `loadAppHandle` via `defineApp`) rejects cut /
 * unknown keys with the exact field path instead of silently advertising
 * something the runtime does not implement.
 */
export interface OpenAIAppUiExtension {
  /** 1..3 entries; no duplicate type; file extensions unique after lowercase. */
  readonly entrypoints?: readonly OpenAIEntrypoint[]
  /** Applied to the generated app UI tool. At least one when present. */
  readonly icons?: readonly OpenAIIcon[]
  readonly display?: {
    readonly availableModes?: readonly ("inline" | "fullscreen")[]
    readonly preferredMode?: "inline" | "fullscreen"
  }
  readonly mentions?: {
    /** Existing daemon tool id; MUST occur in this same UI's `tools`. */
    readonly searchTool: string
  }
}

/**
 * A persistent HTML dashboard (Cowork artifact) the app ships alongside its
 * agents. `path` is the absolute path to the HTML file; `emit` copies it to
 * `.agentproto/artifact/index.html`. The daemon exposes the content via
 * `app_artifact_get` — the host agent (Cowork) calls `create_artifact` with
 * it, never writes the host manifest directly.
 */
export interface AppArtifactSurface {
  readonly path: string
  readonly title?: string
  readonly description?: string
}

/** A kind of artifact the app's agents may produce, declared for discovery. */
export interface AppArtifactDecl {
  readonly type: string
  readonly description?: string
}

/**
 * A Cowork skill the app ships — a directory containing `SKILL.md` (AIP-3)
 * plus optional assets (scripts, templates). `path` is the absolute path to
 * the directory; `emit` copies it to `.agentproto/skill/`. The daemon exposes
 * the content via `app_skill_get` — the host agent (Cowork) calls `save_skill`
 * to register it, never writes the host manifest directly.
 */
export interface AppSkillSurface {
  readonly path: string
  readonly title?: string
  readonly description?: string
}

/** One way to launch the app for local development. */
export interface AppDevLaunchConfig {
  readonly name: string
  readonly runtimeExecutable: string
  readonly runtimeArgs?: readonly string[]
  readonly port?: number
  readonly url?: string
}

/** Dev-launch configuration for the app, carried verbatim in APP.md frontmatter. */
export interface AppDevDefinition {
  readonly launch: readonly AppDevLaunchConfig[]
}

/**
 * One supervised service the app hosts in production (AIP-53 `services[]`).
 *
 * This is NOT a dev launcher: `dev.launch` stays dev-only and is never
 * executed by app. A `services` entry names the production hosting
 * surface — the host (later work item) spawns ONE supervised process per
 * entry that runs `entry`/`command`. One process per entry, one port; there
 * is no dependency graph, no replica count and no scheduler behind this
 * field. By default the process is kept alive from install/boot; an entry
 * may opt into `activation: { mode: "on-demand" }` so the host owns the
 * listening side and runs the process only while it is being used (scale
 * to zero, see {@link AppServiceActivation}). app's loader/`defineApp` only
 * carries the declaration.
 */
export interface AppService {
  /** Service identifier — kebab-case, unique across the array. */
  readonly name: string
  /** Legacy shell command line that starts the service, e.g.
   *  `"pnpm --filter x start"` or `"node dist/server.js"`. Exactly one of
   *  `entry`/`command` must be present. Carried verbatim; app never
   *  runs it. */
  readonly entry?: string
  /** Structured command form (preferred): the binary (or script) to run.
   *  Never shell-interpreted — the runner passes it as `argv[0]`. */
  readonly command?: string
  /** Structured command form: argv after `command`, passed verbatim. */
  readonly args?: readonly string[]
  /** Structured + legacy: working directory the runner starts the service
   *  in. Relative paths are resolved against the app's installed dir by the
   *  host, not by app. */
  readonly cwd?: string
  /** Optional TCP port the service listens on (1..65535). Omitted = a
   *  service that does not listen (no port). Bookkeeping for a keep-alive
   *  service; for an `on-demand` one it is the port the HOST listens on,
   *  and the process is given another one in `PORT`. */
  readonly port?: number
  /** Ask the host for a public URL reaching `port` (AIP-53 Exposure).
   *  Requires `port`. The host picks the tunnel provider. */
  readonly expose?: AppServiceExpose
  /** When the host runs the process (AIP-53 Activation). Omitted =
   *  `{ mode: "always" }`: kept alive from install/boot. */
  readonly activation?: AppServiceActivation
}

/**
 * AIP-53 `services[].activation`: when the host runs the service process.
 *
 *   - `always` (default): the host starts the process at install/boot and
 *     keeps it running, restarting it on an unexpected exit.
 *   - `on-demand`: the host owns the declared `port` (and the `expose`
 *     tunnel target). It starts the process on the first inbound
 *     connection, proxies HTTP and WebSocket traffic to it, and stops it
 *     after `idleStopMs` without traffic. Requires `port`. The process gets
 *     the port it must bind in `PORT`.
 *
 * Only a service whose work is driven entirely by inbound requests may be
 * `on-demand`: one that polls, schedules or otherwise acts on its own would
 * be stopped while idle and must stay `always`.
 */
export interface AppServiceActivation {
  readonly mode: "always" | "on-demand"
  /** `on-demand` only. Milliseconds without an open request or connection
   *  before the process is stopped. Integer 1000..86400000, default
   *  300000 (`DEFAULT_SERVICE_IDLE_STOP_MS`). */
  readonly idleStopMs?: number
  /** `on-demand` only. Milliseconds a request waits for a cold start before
   *  the host answers 503. Integer 1000..300000, default
   *  30000 (`DEFAULT_SERVICE_START_TIMEOUT_MS`). */
  readonly startTimeoutMs?: number
}

/**
 * AIP-53 `services[].expose`: the service wants a public URL through a
 * tunnel keyed `app.<a>.<s>.<h>` (AIP-53 Tunnel key). The host passes the
 * public origin to the process as `AGENTPROTO_PUBLIC_URL`.
 */
export interface AppServiceExpose {
  /** `guard` (default): the host's access guard sits in front of the
   *  tunnel. `service`: no guard, the service authenticates every request. */
  readonly auth?: "guard" | "service"
  /** Hostname request (DNS label or FQDN, lowercase). The provider may
   *  assign another name. */
  readonly hostname?: string
}

/**
 * AIP-53 `setup[]` — one step's `when` condition: run only if the EARLIER
 * step named by `step` recorded the answer `equals`, or is / is not
 * complete (`done: true | false`). Exactly one of `equals` / `done`.
 */
export interface AppSetupWhen {
  /** Id of an EARLIER step. */
  readonly step: string
  /** Run only when that step's recorded answer equals this value. */
  readonly equals?: unknown
  /** Run only when that step is (true) / is not (false) complete. */
  readonly done?: boolean
}

/** AIP-29 `skip_if`, reused by AIP-53 `cmd`/`prompt` steps: when `cmd`
 *  exits with `exit_code` (default 0) the step is skipped and ledgered as
 *  `skippedViaSkipIf`. */
export interface AppSetupSkipIf {
  readonly cmd: string
  readonly exit_code?: number
}

/**
 * Where a captured setup value lands. EXACTLY one slot. `env`,
 * `secret_slug` and `cmd` are exactly AIP-29's; `answer` is AIP-53's
 * NON-SECRET dotted key under the setup record's `answers` map — it MUST
 * NOT be used with a `prompt` step of `type: secret` (a secret MUST land
 * in `secret_slug` or `env`).
 */
export interface AppSetupPersist {
  readonly env?: string
  readonly secret_slug?: string
  readonly cmd?: string
  readonly answer?: string
}

/** One option of a `choice` step / `select` prompt. */
export interface AppSetupOption {
  readonly value: string
  readonly label: string
  readonly description?: string
}

/** Fields every AIP-53 setup step shares (`$defs.setupStep` common keys). */
export interface AppSetupStepBase {
  /** Stable step identifier, kebab-case, unique across `setup[]`. Keys the
   *  ledger, audit records and `--only`. */
  readonly id: string
  /** What a surface shows above the step. */
  readonly title?: string
  readonly description?: string
  /** The user MAY decline the step, or leave it pending, without blocking
   *  `ready`. Default false. */
  readonly optional?: boolean
  /** Conditional on an earlier step (see {@link AppSetupWhen}). */
  readonly when?: AppSetupWhen
}

/** Run a shell command (AIP-29 semantics). */
export interface AppSetupCmdStep extends AppSetupStepBase {
  readonly kind: "cmd"
  readonly cmd: string
  readonly skip_if?: AppSetupSkipIf
  readonly persist?: AppSetupPersist
}

/** Ask for one value: `type: text | select | boolean | secret`. */
export interface AppSetupPromptStep extends AppSetupStepBase {
  readonly kind: "prompt"
  readonly type?: "text" | "select" | "boolean" | "secret"
  readonly prompt: string
  readonly default?: unknown
  /** Ordered short instructions for whoever fills the field. Plain text: a
   *  host shows each item as text, never as markup or a link. 1 to 12 items
   *  of at most 280 characters. */
  readonly guide?: readonly string[]
  readonly options?: readonly AppSetupOption[]
  readonly skip_if?: AppSetupSkipIf
  readonly persist?: AppSetupPersist
}

/**
 * Pick exactly one of a closed set of options, with a default. `default`
 * MUST equal one option's `value`; a non-interactive run (`--yes`) applies
 * it. Later steps branch on the answer with
 * `when: { step: <choice-id>, equals: <value> }`.
 */
export interface AppSetupChoiceStep extends AppSetupStepBase {
  readonly kind: "choice"
  readonly prompt: string
  /** At least two options. */
  readonly options: readonly AppSetupOption[]
  /** The `value` of one option. Pre-selected, and applied by `--yes`. */
  readonly default: string
  readonly persist?: AppSetupPersist
}

/** Ensure the host's auth-profile store holds enough usable model logins. */
export interface AppSetupAuthProfileStep extends AppSetupStepBase {
  readonly kind: "auth-profile"
  /** Complete when at least this many enabled auth profiles exist. Default 1. */
  readonly min?: number
  /** Only count profiles usable by these harness slugs. Absent = any. */
  readonly harnesses?: readonly string[]
}

/** Bind an external chat identity to this install (a QR, link or code the
 *  user acts on elsewhere). `channel` is an open set: `telegram` is defined
 *  by AIP-53; other values are host-defined. */
export interface AppSetupPairingStep extends AppSetupStepBase {
  readonly kind: "pairing"
  readonly channel: string
  readonly display?: "qr" | "link" | "code"
  /** Default 300. */
  readonly timeout_sec?: number
  readonly persist?: AppSetupPersist
}

/** Drive an AIP-19 OAuth flow; tokens land in the named secret slug. */
export interface AppSetupOauthStep extends AppSetupStepBase {
  readonly kind: "oauth"
  readonly secret_slug: string
}

/** Open an `https` URL and wait for the user (AIP-29 semantics). */
export interface AppSetupExternalStep extends AppSetupStepBase {
  readonly kind: "external"
  /** Non-empty `https://` URL. */
  readonly url: string
  readonly persist?: AppSetupPersist
}

/** The `check` probe body: exactly one of `cmd` or `tool`. */
export interface AppSetupCheck {
  readonly cmd?: {
    readonly run: string
    readonly exit_code?: number
  }
  readonly tool?: {
    readonly id: string
    readonly args?: Readonly<Record<string, unknown>>
    /** Subset the tool's result object MUST contain. */
    readonly expect?: Readonly<Record<string, unknown>>
  }
}

/** A read-only readiness probe. Never prompts, never mutates; re-evaluated
 *  on every run, so `ready` always reflects the live system. */
export interface AppSetupCheckStep extends AppSetupStepBase {
  readonly kind: "check"
  readonly check: AppSetupCheck
  /** `required` (default) fails the pipeline with `setup_failed`; `warn`
   *  reports and continues. */
  readonly severity?: "required" | "warn"
}

/**
 * Vendor extension step — the ONLY place in APP.md where unknown keys are
 * tolerated. A host that does not implement the kind MUST fail with
 * `setup_unsupported_step`, never skip it silently (unless `optional`).
 */
export interface AppSetupVendorStep {
  readonly id: string
  /** Vendor kind, matching `/^x-[a-z0-9-]+$/`. */
  readonly kind: `x-${string}`
  readonly title?: string
  readonly description?: string
  readonly optional?: boolean
  readonly when?: AppSetupWhen
  readonly [key: string]: unknown
}

/**
 * One AIP-53 `setup[]` step — a discriminated union on `kind` (`cmd`,
 * `prompt`, `oauth`, `external`, `choice`, `auth-profile`, `pairing`,
 * `check`, plus vendor `x-*`). Ordered, idempotent post-install
 * configuration the host runs after install and before the app is
 * `ready`. app validates and carries the field verbatim; it never
 * executes a step (the host's setup engine does).
 */
export type AppSetupStep =
  | AppSetupCmdStep
  | AppSetupPromptStep
  | AppSetupChoiceStep
  | AppSetupAuthProfileStep
  | AppSetupPairingStep
  | AppSetupOauthStep
  | AppSetupExternalStep
  | AppSetupCheckStep
  | AppSetupVendorStep

/**
 * Where the app's durable data lives (the `app_data_*` plane). `dir` is a
 * path RELATIVE to the app dir — `"data"` means `<appDir>/data`, which is
 * also what the daemon uses when the hint is absent. It is a hint: an
 * explicit `dataDir` passed to `app_install` / `agentproto app install
 * --data-dir` overrides it, and the resolved absolute path is persisted on
 * the `InstalledApp` record. Reserved for later: a `store.sqlite` inside
 * that dir, exposed through an `app_data_query` tool.
 */
export interface AppDataDefinition {
  readonly types?: readonly AppDeclaredType[]
  readonly binds?: readonly AppDataBind[]
  /** Legacy data location inside the code dir, relative to the app dir
   *  (typically `data`). Names where a pre-amendment install put its data and
   *  is the source a relocation copies from; it never places data. */
  readonly dir?: string
  /** Path of the data dictionary (DATA.md) in the code dir, relative to the
   *  app dir. Default `.agentproto/DATA.md`, kept in the code dir so it stays
   *  versioned with the app. */
  readonly dictionary?: string
  /**
   * The config file pair (canonical AIP-53 shape): `example` is the EXAMPLE
   * tracked in the app's code dir, `file` is the REAL config resolved in the
   * data dir, seeded from the example on first initialization and never
   * committed. Both are app-relative paths (no absolute path, no `..`).
   * Only the example belongs in code and in git.
   */
  readonly config?: AppConfigDefinition
  /** Folder in the code dir whose content is copied into the data dir at
   *  first initialization (a starting corpus the app could not regenerate).
   *  The copy is replayed without overwriting an existing path. */
  readonly seed?: string
  /** How strictly writes are checked against the dictionary: `warn` (the
   *  default) logs an undeclared top-level entry, `strict` refuses it.
   *  Chosen per app. */
  readonly enforce?: AppDataEnforcement
}

/** The `data.config` pair (see {@link AppDataDefinition.config}). */
export interface AppConfigDefinition {
  /** The config example file, tracked in the code dir (app-relative). */
  readonly example: string
  /** The real config file (app-relative), resolved in the data dir. */
  readonly file: string
}



/** Where an app may run. Semantics only — nothing schedules on it yet. */
export type AppPlacement = "local" | "box" | "any" | "split"

/**
 * One `requires.apps` entry in object form — the per-dependency declaration
 * the app→app call mechanism (`app_call`) reads. A bare id string means the
 * same thing with every field omitted: a dependency only, no version
 * constraint, no callable workflows.
 */
export interface AppRequirement {
  /** The depended-on app id (e.g. `"@acme/provider"`). */
  readonly id: string
  /**
   * Optional semver range the provider's installed version must satisfy
   * before the consumer may apply to a scope or call its workflows. Supports
   * an exact version (`"1.2.3"`), caret (`"^1"`, `"^1.2"`, `"^1.2.3"`), and
   * tilde (`"~1"`, `"~1.2"`, `"~1.2.3"`). Omitted = any version.
   */
  readonly version?: string
  /**
   * Provider workflows the consumer may call via `app_call` — ids from the
   * provider's `exposes.workflows`. Omitted or empty = the consumer may not
   * call anything (dependency only).
   */
  readonly workflows?: readonly string[]
  /**
   * Provider tools granted to the consumer's own agents: the MCP names the
   * provider's `exposes.tools` entries compute (`<prefix>_<n>`, e.g.
   * `bureau_navigate`), never their ids. A session the host runs from one of
   * the consumer's AGENT.md files sees them on the gateway at the provider's
   * declared access, as if its AGENT.md had opted in by name. No other caller
   * gains anything. Omitted or empty = nothing granted.
   */
  readonly tools?: readonly string[]
  /**
   * `true` = the dependency is optional. Absent provider: install and
   * `app_apply` succeed, nothing is reported in `unmetRequires`, and the
   * `tools` are not granted. Present provider: `tools` and `workflows` are
   * honored exactly as for a required entry, including a provider installed
   * after the consumer. Present but outside the `version` range: nothing is
   * granted and the entry is reported in `unmetRequires` with
   * `optional: true`; it never blocks install, apply or unapply. Omitted or
   * `false` = a required dependency (the default).
   */
  readonly optional?: boolean
}

/** One entry of `requires.apps` — a bare id (dependency only) or an
 *  {@link AppRequirement} object. */
export type AppRequirementEntry = string | AppRequirement

/**
 * What an app needs from its host. All keys optional on input; the resolved
 * form ({@link AppHandle.requirements}) carries every key but `agentproto`, which
 * has no default.
 */
export interface AppRequirements {
  /** The oldest agentproto release the app runs on (`"2.1.0"`): that one or
   *  any later one. Absent = no minimum. The host compares it with its own
   *  release at install, at update and before it runs the app. */
  readonly agentproto?: string
  /** Needs the user's real browser (Bureau / local-browser). Default false. */
  readonly browser: boolean
  /** Needs the user's local filesystem beyond app data. Default false. */
  readonly fs: boolean
  /** Needs a GPU. Default false. */
  readonly gpu: boolean
  /** Env/secret names the app needs. Default `[]`. */
  readonly secrets: readonly string[]
  /** Other app ids this app depends on. Default `[]`. Flat id list — the
   *  per-dependency form ({@link AppRequirement}) lives on
   *  {@link AppHandle.appRequirements}. Lists optional dependencies too. */
  readonly apps: readonly string[]
}

/** How much an exposed tool can change the world; drives MCP annotations and
 *  which callers may see it. */
export type AppExposedToolAccess = "read" | "write" | "approve"

/** One `exposes.tools` entry: a tool the app offers to MCP clients. */
export interface AppExposedTool {
  /** Id of a bundled TOOL.md, or `imported:<alias>/<tool>` (needs `mcpName`). */
  readonly id: string
  readonly access: AppExposedToolAccess
  /** Written for a model, at most 300 characters. */
  readonly description: string
  /** JSON Schema for the input. Default: the TOOL.md `inputs`. */
  readonly inputSchema?: Readonly<Record<string, unknown>>
  /** Replaces the derived name part (the prefix stays imposed). */
  readonly mcpName?: string
  /** `access: approve` only: the argument carrying the approval nonce. */
  readonly approvalArg?: string
  /** `imported:` ids only: per-call timeout (without progress), 1000 to 3600000 ms.
   *  Wins over the import's `callTimeoutMs`. */
  readonly timeoutMs?: number
}

/** A2A-visible surfaces. Ids must exist in the app's agents / workflows. */
export interface AppExposes {
  readonly agents: readonly string[]
  readonly workflows: readonly string[]
  /** MCP name prefix (`^[a-z][a-z0-9]{1,15}$`); required when `tools` is non-empty. */
  readonly prefix?: string
  /** Tools offered to MCP clients. Absent = the app exposes nothing new. */
  readonly tools?: readonly AppExposedTool[]
  /** `ui://` resources of the app's imported MCP servers that the /mcp gateway
   *  may relay on `resources/read`. Any other URI is answered as unknown. */
  readonly resources?: readonly string[]
}

/**
 * One role a host slot asks its filler to answer (AIP-53 `moduleSlots[].roles`).
 * Read the resolved values with {@link moduleRoleAccess} and {@link moduleRoleRequired}, not the raw fields.
 */
export interface AppModuleSlotRole {
  readonly kind: "tool" | "workflow"
  /** Tool roles only, `read` or `write`, never `approve`. Omitted means `read`. */
  readonly access?: "read" | "write"
  /** Whether a module must fill the role to be bound. Omitted means `false`. */
  readonly required?: boolean
}

/** One place a host opens for a module to fill (AIP-53 `moduleSlots`). */
export interface AppModuleSlot {
  /** Kebab-case, unique within the app's `moduleSlots`. */
  readonly id: string
  /** The slot's own contract version, `major.minor.patch` with no suffix. */
  readonly version: string
  /** Relative path in the bundle to the JSON Schema a module's descriptor must satisfy. */
  readonly schema: string
  readonly roles: Readonly<Record<string, AppModuleSlotRole>>
}

/** One slot this app fills, the reverse of {@link AppModuleSlot} (AIP-53 `moduleOf`). */
export interface AppModuleBinding {
  /** The host app id; also a `requires.apps` entry. */
  readonly app: string
  /** A slot id the host declares. */
  readonly slot: string
  /** Range over the host's slot version (exact, caret or tilde). Omitted accepts any. */
  readonly version?: string
  /** Relative path in this bundle to the descriptor file. */
  readonly descriptor: string
  /** Slot role name to the id of one of this app's own `exposes` entries. */
  readonly roles: Readonly<Record<string, string>>
}

/** Whether a role is required: an omitted `required` is `false`. */
export function moduleRoleRequired(role: AppModuleSlotRole): boolean {
  return role.required ?? false
}

/** The access a tool role resolves to: an omitted `access` is `read`. */
export function moduleRoleAccess(role: AppModuleSlotRole): "read" | "write" {
  return role.access ?? "read"
}

/** What the app accepts from other agents over A2A. */
export interface AppAccepts {
  /** Accept A2A tasks. Default false. */
  readonly tasks: boolean
}

/**
 * Boundary policy for sessions the app spawns. The daemon confines them to
 * the app's fs zones (app source read-only; run workspace + data dir
 * writable; everything else denied).
 *
 * - `"best-effort"` (default): a harness that cannot enforce the zones still
 *   spawns, with an explicit `session:harness-warning`.
 * - `"required"`: the spawn is refused (`app_boundary_unenforceable`) when the
 *   zones cannot be enforced on the chosen harness / platform.
 */
export interface AppBoundariesDefinition {
  readonly enforce?: "required" | "best-effort"
  /**
   * Paths in the app's own host repo (the git repo whose working tree holds
   * the app dir) that its sessions may READ: a sibling package's built CLI,
   * a shared folder. Relative to the host repo root, no `..` segment. The
   * daemon resolves symlinks and refuses any entry that lands outside the
   * host repo; secret files inside an entry (`.env`, keys) stay masked.
   * Never writable. Ignored when the app is not installed inside a git repo.
   */
  readonly hostReads?: readonly string[]
}

/** The categories of an approval request an app may declare (AIP-7 `category`). */
export const APP_APPROVAL_CATEGORIES = [
  "tool",
  "outbound",
  "money",
  "secret",
  "browser",
  "code",
  "install",
  "authority",
  "data",
  "workflow",
  "review",
  "other",
] as const
export type AppApprovalCategory = (typeof APP_APPROVAL_CATEGORIES)[number]

/**
 * The approval requests an app opens or is asked about, declared in APP.md
 * `approvals:`. A key is a request `kind` or a target id of the app
 * (`app:<appId>/<tool>`); the host checks the targets at install.
 */
export interface AppApprovalsDecl {
  /** The category of the request, by `kind` or by target. */
  readonly categories?: Readonly<Record<string, AppApprovalCategory>>
  /** The kinds or targets whose request is a control the app opens itself, not a call the host gates. */
  readonly controls?: readonly string[]
}

/** One routine an app brings: an AIP-41 ROUTINE.md the host registers, disabled, under the app (declared by AIP-53 `routines[]` in APP.md). */
export interface AppRoutineDecl {
  /** `^[a-z][a-z0-9-]*$`, unique within the app; the file's own `id` must equal it. */
  readonly id: string
  /** Relative to the app dir, no `..` segment, ends in `ROUTINE.md`. */
  readonly path: string
}

/**
 * One event an app declares (AIP-53 `events[]`). The app's imported MCP server
 * may emit it; the daemon publishes it on its event bus as `app:<appId>/<name>`.
 */
/** How urgently a declared event reaches a subscriber. */
export type AppEventUrgency = "fyi" | "next-turn" | "steer" | "interrupt"

export interface AppEventDecl {
  /** Lowercase slug, unique within the app, no `/`. */
  readonly name: string
  readonly description: string
  /** Optional JSON Schema of the event `payload`. Informational for hosts. */
  readonly payloadSchema?: { readonly [key: string]: unknown }
  /** Delivery urgency for subscribers. Absent = `next-turn`. */
  readonly urgency?: AppEventUrgency
}

/**
 * Input to `defineApp`. Each `agents[]` entry is an already-validated
 * `AgentHandle` (bare, no body) or an `AgentEntry` (handle + body).
 *
 * `agents` may be empty or omitted for a UI-only app — one that ships a
 * `ui` block and no agent behavior. In that case `ui` is required; an app
 * with neither agents nor a `ui` block has nothing to do and `defineApp`
 * rejects it.
 */
export interface AppDefinition {
  readonly agents?: readonly (AgentEntry | AgentHandle)[]
  readonly workflows?: readonly WorkflowHandle[]
  /**
   * AIP-14 TOOL.md contracts the app bundles. Normally populated by
   * `loadAppHandle` from `.agentproto/tools/<id>/TOOL.md` (see
   * `loadAppBundledTools`) rather than set directly by a TS author.
   */
  readonly tools?: readonly ToolHandle[]
  /**
   * AIP-30 DRIVER.md implementations the app bundles. Normally populated by
   * `loadAppHandle` from `.agentproto/drivers/<id>/DRIVER.md`.
   */
  readonly drivers?: readonly DriverHandle[]
  /** Any other AIP handles to carry with the app (AIP-6/25/47/…). */
  readonly attach?: readonly DoctypeHandle[]
  /**
   * Optional home workspace (AIP-34). When set, the app is content
   * *inside* a workspace whose `owner` names the tenant and whose
   * `storage` names the backing store — `emit` writes a root `WORKSPACE.md`
   * alongside the agents. Omit for a workspace-less bundle.
   */
  readonly workspace?: WorkspaceInput
  /**
   * Machine identifier for the app itself (distinct from its agents' ids).
   * Must be non-empty when present. Setting it is what makes the app
   * discoverable — `emit` writes it into the root `APP.md` identity block.
   */
  readonly id?: string
  /** Human-readable app name. */
  readonly name?: string
  /** App version. Defaults to `"0.1.0"` when `id` is set. */
  readonly version?: string
  /** App description. Becomes the `APP.md` body. */
  readonly description?: string
  /**
   * What the app needs from its host. Either the legacy array of APP ids this
   * app depends on (`["@acme/shared"]`, same as `requires: { apps: [...] }`)
   * or the object form `{ agentproto?, browser?, fs?, gpu?, secrets?, apps? }` — where each
   * `apps` entry may be a bare id (dependency only) or an
   * {@link AppRequirement} object (`{ id, version?, workflows?, tools? }`) declaring
   * the version range the provider must satisfy and which of its exposed
   * workflows this consumer may call via `app_call`.
   */
  readonly requires?:
    | readonly string[]
    | (Partial<Omit<AppRequirements, "apps">> & { readonly apps?: readonly AppRequirementEntry[] })
  /** Where the app may run. Default `"any"`. Semantics only. */
  readonly placement?: AppPlacement
  /** A2A-visible agents/workflows. Default: nothing exposed. Every id must
   *  name one of the app's own agents/workflows. */
  readonly exposes?: Partial<AppExposes>
  /** What the app accepts over A2A. Default: `{ tasks: false }`. */
  readonly accepts?: Partial<AppAccepts>
  /** An HTML surface the app ships alongside its agents. */
  readonly ui?: AppUiDefinition
  /** A persistent HTML dashboard (Cowork artifact) the app ships. `path`
   *  must be an absolute path to an HTML file on disk — `emit` copies it into
   *  the bundle. */
  readonly artifact?: AppArtifactSurface
  /** A Cowork skill directory the app ships. `path` must be an absolute path
   *  to a directory containing `SKILL.md` — `emit` copies it into the bundle. */
  readonly skill?: AppSkillSurface
  /** Artifact types this app's agents may produce, declared for discovery. */
  readonly artifacts?: readonly AppArtifactDecl[]
  /** Dev-launch configuration for running the app locally. */
  readonly dev?: AppDevDefinition
  /**
   * Production hosting surface (AIP-53 `services`): one supervised service
   * process per entry. The host spawns ONE keep-alive service-owner session
   * per entry at install time (later work item) that runs the entry's
   * `entry` command; app only carries the field. NOT a launcher —
   * `dev.launch` remains dev-only and is never executed here. Array must be
   * non-empty with unique kebab-case names when present.
   */
  readonly services?: readonly AppService[]
  /** AIP-41 routines the app brings, declared by the AIP-53 `routines[]` field (see {@link AppRoutineDecl}). */
  readonly routines?: readonly AppRoutineDecl[]
  /** Events the app's imported MCP server may emit (see {@link AppEventDecl}). */
  readonly events?: readonly AppEventDecl[]
  /** The approval requests the app declares (see {@link AppApprovalsDecl}). */
  readonly approvals?: AppApprovalsDecl
  /** Places this app opens for other apps to fill (see {@link AppModuleSlot}). */
  readonly moduleSlots?: readonly AppModuleSlot[]
  /** Slots of other apps this app fills (see {@link AppModuleBinding}). */
  readonly moduleOf?: readonly AppModuleBinding[]
  /**
   * Ordered, idempotent post-install configuration pipeline (AIP-53
   * `setup[]`): the values only the user can supply and the one-time
   * bindings that outlive the install. Non-empty when present; step ids
   * unique; `when.step` references an EARLIER step (conformance rule 10 —
   * see `defineApp`). app validates and carries the field verbatim;
   * it never runs a step — the host's setup engine does, after the
   * install record is written and before the app is `ready`.
   */
  readonly setup?: readonly AppSetupStep[]
  /** Default data directory hint for the `app_data_*` plane (relative to
   *  the app dir; see {@link AppDataDefinition}). */
  readonly data?: AppDataDefinition
  /**
   * Absolute or `~`-relative host directories the app is granted READ-ONLY
   * access to outside its own sandboxed `dir` (e.g. a user's real
   * `~/Downloads/applications` folder). Each entry is normalized (`~`
   * expanded, resolved absolute) and validated to exist as a real directory
   * at install time — `app_install`/`app_apply` fail fast on a missing or
   * invalid root rather than storing it. Backs the `app_external_list` /
   * `app_external_read` MCP tools (app-external.ts) and the
   * `GET /apps/:appId/external-blob` HTTP route; there is no write/delete
   * path for these roots anywhere in the daemon.
   */
  readonly externalReadRoots?: readonly string[]
  /**
   * Filesystem boundary policy for sessions this app spawns (`app_run`, app
   * workflow agent steps). See {@link AppBoundariesDefinition}.
   */
  readonly boundaries?: AppBoundariesDefinition
  /**
   * Coarse grouping surfaced in catalogs/trees — e.g. `"book"` groups the
   * VS Code Apps tree's "Books" section. Freeform: app does not
   * validate against a fixed enum, since new categories may appear without
   * an app release.
   */
  readonly category?: string
  /** Who may open this app from another device (see {@link AppAccess}). Absent = the host's default. */
  readonly access?: AppAccess
}

/**
 * The app's own statement about remote access. `remote: false` keeps it off
 * paired devices (phone apps): they never list it and any tool call from one is
 * refused. Absent or `true` leaves the decision to the device's grant.
 */
export interface AppAccess {
  readonly remote?: boolean
}

/** Options for `toMastraAgent(s)`. Same resolvers as `buildMastraAgent`. */
export type ToMastraAgentOptions = BuildMastraAgentOptions

/** Paths written by `AppHandle.emit`. */
export interface EmittedApp {
  /** Absolute paths to the written `AGENT.md` files, keyed by agent id. */
  readonly agentPaths: Readonly<Record<string, string>>
  /** Absolute paths to the written `WORKFLOW.md` files, in input order. */
  readonly workflowPaths: readonly string[]
  /** Absolute path to the root `WORKSPACE.md`, when the app has a workspace. */
  readonly workspacePath?: string
  /** Absolute path to the root `APP.md` index, always written. */
  readonly appPath: string
  /** Absolute path to the written `.agentproto/ui/index.html`, when the app has a `ui`. */
  readonly uiPath?: string
  /** Absolute path to the written `.agentproto/artifact/index.html`, when the app has an `artifact`. */
  readonly artifactPath?: string
  /** Absolute path to the written `.agentproto/skill/` directory, when the app has a `skill`. */
  readonly skillPath?: string
}

/**
 * The frozen result of `defineApp`. Carries the cross-linked agents +
 * workflows + attachments and the two consumption paths.
 */
export interface AppHandle {
  readonly agents: readonly AgentEntry[]
  readonly workflows: readonly WorkflowHandle[]
  /** AIP-14 TOOL.md contracts the app bundles (see {@link AppDefinition.tools}). */
  readonly tools: readonly ToolHandle[]
  /** AIP-30 DRIVER.md implementations the app bundles (see {@link AppDefinition.drivers}). */
  readonly drivers: readonly DriverHandle[]
  readonly attachments: readonly DoctypeHandle[]
  /** The app's home workspace (AIP-34), normalized to a handle. Absent if none. */
  readonly workspace?: WorkspaceHandle
  /** Machine identifier for the app itself. Absent for an anonymous bundle. */
  readonly id?: string
  /** Human-readable app name. */
  readonly name?: string
  /** App version. Defaulted to `"0.1.0"` when `id` is set. */
  readonly version?: string
  /** App description. */
  readonly description?: string
  /** APP ids this app depends on (the `apps` of {@link requirements}); absent
   *  when none were declared. Kept as a flat id list — the runtime's
   *  dependency checks read it. */
  readonly requires?: readonly string[]
  /** What the app needs from its host, every key resolved to its default
   *  (`agentproto` has none: absent = no minimum). */
  readonly requirements: AppRequirements
  /** Every `requires.apps` entry in normalized object form — bare ids become
   *  `{ id }`. Empty when no app dependency was declared. The runtime's
   *  `app_call` allowlist check reads the per-entry `workflows`; `app_apply`'s
   *  version check reads the per-entry `version`. */
  readonly appRequirements: readonly AppRequirement[]
  /** Where the app may run. Defaults to `"any"`. Semantics only. */
  readonly placement: AppPlacement
  /** A2A-visible agents/workflows. Empty lists when nothing is exposed. */
  readonly exposes: AppExposes
  /** What the app accepts over A2A. Defaults to `{ tasks: false }`. */
  readonly accepts: AppAccepts
  /** An HTML surface the app ships alongside its agents. */
  readonly ui?: AppUiDefinition
  /** A persistent HTML dashboard (Cowork artifact) the app ships. */
  readonly artifact?: AppArtifactSurface
  /** A Cowork skill directory the app ships. */
  readonly skill?: AppSkillSurface
  /** Artifact types this app's agents may produce, declared for discovery. */
  readonly artifacts?: readonly AppArtifactDecl[]
  /** Dev-launch configuration for running the app locally. */
  readonly dev?: AppDevDefinition
  /** Production hosting surface (see {@link AppDefinition.services}): one
   *  supervised service process per entry, carried verbatim. NOT executed by
   *  app — the host runs each `entry` at install time (later work item). */
  readonly services?: readonly AppService[]
  /** Declared app routines (see {@link AppDefinition.routines}). */
  readonly routines?: readonly AppRoutineDecl[]
  /** Declared app events (see {@link AppDefinition.events}). */
  readonly events?: readonly AppEventDecl[]
  /** Declared approval requests (see {@link AppDefinition.approvals}). */
  readonly approvals?: AppApprovalsDecl
  /** Declared module slots (see {@link AppDefinition.moduleSlots}). */
  readonly moduleSlots?: readonly AppModuleSlot[]
  /** Declared module bindings (see {@link AppDefinition.moduleOf}). */
  readonly moduleOf?: readonly AppModuleBinding[]
  /** AIP-53 `setup[]` (see {@link AppDefinition.setup}): validated,
   *  frozen, carried verbatim. Absent when the app declares no setup. */
  readonly setup?: readonly AppSetupStep[]
  /** Default data directory hint (see {@link AppDataDefinition}). Resolved
   *  against the app dir at install time in `performInstall`. */
  readonly data?: AppDataDefinition
  /** Read-only external filesystem roots this app declares (see
   *  {@link AppDefinition.externalReadRoots}). Not yet normalized/validated —
   *  that happens at install time in `performInstall`. */
  readonly externalReadRoots?: readonly string[]
  /** Boundary policy (see {@link AppDefinition.boundaries}). */
  readonly boundaries?: AppBoundariesDefinition
  /** Coarse grouping surfaced in catalogs/trees (see {@link AppDefinition.category}). */
  readonly category?: string
  /** Remote-access statement (see {@link AppAccess}). */
  readonly access?: AppAccess

  /**
   * Build agents into runnable Mastra agents whose `instructions` field is
   * the real system prompt (body → `composeInstructions`), keyed by agent id.
   *
   * Pass `only` to build just those agent ids instead of the whole app — the
   * "use n of a team" path, so a host doesn't pay to build agents it won't
   * run. Every id in `only` must belong to the app (unknown ids throw).
   */
  toMastraAgents(
    opts: ToMastraAgentOptions,
    only?: readonly string[],
  ): Promise<Record<string, BuildMastraAgentResult>>

  /**
   * Select a subset of the app's agents by id, as a fresh readonly list —
   * without building them. Throws `AppDefinitionError` on an unknown id.
   * Handy to inspect or hand-pick before `toMastraAgents`.
   */
  pick(ids: readonly string[]): readonly AgentEntry[]

  /**
   * Single-agent convenience. Throws if the app has zero or more than
   * one agent — use `toMastraAgents` for multi-agent apps.
   */
  toMastraAgent(opts: ToMastraAgentOptions): Promise<BuildMastraAgentResult>

  /**
   * Write one `AGENT.md` per agent + one shared `WORKFLOW.md` per workflow
   * under `<dir>/.agentproto/`, plus a root `<dir>/WORKSPACE.md` when the
   * app has a `workspace`. Returns the written paths.
   */
  emit(dir: string): Promise<EmittedApp>
}
