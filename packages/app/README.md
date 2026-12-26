# @agentproto/app

Declare one or more **agents** (with their system prompts) and the **workflows**
they run in one TypeScript module, then import them anywhere.

A thin umbrella over AIP-42 [`defineAgent`](../agent) + AIP-15
[`defineWorkflow`](../workflow). It doesn't re-validate their fields — those ran
when you built the handles — it validates the *coupling* and gives you two ways
to consume the bundle: runnable Mastra agents, or emitted `.md` manifests.

```ts
import { defineApp } from "@agentproto/app"
import { defineAgent } from "@agentproto/agent"
import { defineWorkflow } from "@agentproto/workflow"

export const reviewApp = defineApp({
  agents: [
    {
      agent: defineAgent({
        schema: "agent/v1",
        id: "@agentik/reviewer",
        description: "Reviews a PR diff and reports findings.",
        model: "claude-sonnet-5",
        boundaries: ["Never run gh pr merge"],
        workflows: [{ ref: "review-and-fix" }], // ← must match a bundled workflow
      }),
      body: `You are a rigorous PR reviewer. Report findings; change nothing.`,
    },
    // body optional — omit it and the prompt composes from the agent's
    // persona / boundaries / traits.
    { agent: defineAgent({ schema: "agent/v1", id: "fixer", description: "Applies fixes.", model: "claude-sonnet-5", workflows: [{ ref: "review-and-fix" }] }) },
  ],
  workflows: [
    defineWorkflow({
      id: "review-and-fix",
      name: "Review and fix",
      description: "Read the diff, report findings.",
      version: "0.1.0",
      inputs: {},
      outputs: {},
      steps: [{ id: "review", kind: "tool", tool: "read_diff" }],
    }),
  ],
  attach: [ /* any AIP handle: AIP-6 company, AIP-25 persona, AIP-47 role, policy… */ ],
  workspace: {                          // ← optional home workspace (AIP-34)
    id: "@acme/reviewers",
    name: "Acme Reviewers",
    owner: { type: "guild", id: "guild_123", slug: "acme" }, // = the tenant
    // storage defaults to { inline: { provider: "local-fs", config: {} } }
  },
})
```

## The tenant + local storage — it's the workspace, not a folder

An app can declare a home **`workspace`** (AIP-34 `WORKSPACE.md`). Reuse it
instead of inventing tenant folders, because AIP-34/35 already model both axes:

- **Tenant** = the workspace's `owner` — `{ type: "guild" | "user" | "org", id, slug }`.
  Not a `tenants/<t>/` path segment; an identity on the manifest.
- **Local storage** = the AIP-35 `storage` block — `provider: "local-fs"` (also
  `dev-local`, `local-ide`, `github`, `mastra-s3`, …). Defaults to `local-fs`.

Pass either a `{ id, name, owner, storage? }` **shorthand** (completed with a
local-fs default + validated by `defineWorkspace`) or a pre-built
[`defineWorkspace`](../workspace) handle. This is the same workspace model Acme
already uses — a guild's `system` workspace mounted at `/.acme` holding its
operator / role / skill definitions.

## Where is the system prompt? — it's the `body`

There is **no `systemPrompt` field anywhere in AIP**. An AGENT.md is
*frontmatter (metadata) + body (the prompt)*, and the frontmatter schema is
`.strict()` — so `defineAgent` structurally cannot hold prose. The prompt is the
**body**, and it's optional: omit it and the prompt composes from the agent's
`persona` (AIP-25), `boundaries`, and `traits` — the same way Acme assembles an
operator's prompt from AIP-47 role instructions + persona rather than a stored
string. `composeInstructions` (in [`@agentproto/bridge`](../mastra)) is the
assembler.

## The attachment invariant

`defineApp` enforces the coupling: agent ids are unique; every `agent.workflows[]`
ref must resolve to a bundled workflow; every bundled workflow must be referenced
by at least one agent. A dangling ref or an orphan workflow throws
`AppDefinitionError`. `attach` carries any other AIP handle verbatim (structural
`{ id }`), so a company, persona, or role rides along without app depending
on each doctype package.

An app may also declare what it needs from its host in `requires`. `agentproto`
is the oldest agentproto release it runs on; `apps` lists other apps that must
be applied to the same scope before this one can run. Each `apps` entry is a
bare app id or an object `{ id, version?, workflows?, tools?, optional? }`:
`version` is a semver range the provider's installed version must satisfy,
`workflows` are provider workflows the app may call via `app_call`, `tools` are
provider tool MCP names granted to the app's own agents, and `optional: true`
never blocks install or apply. The runtime validates the graph when mounting
apps via `app_apply`.

### Placement, requirements, and A2A exposure

Four optional `APP.md` keys describe where an app can run and what it exposes.
They are **semantics only** — nothing schedules or serves on them yet. All are
validated by `defineApp` (`AppDefinitionError`) and `loadAppHandle`
(`AppLoadError`), surfaced on `AppHandle`, and written by `emit` only when they
differ from the default.

```yaml
placement: any            # "local" | "box" | "any" | "split"   (default "any")
requires:
  agentproto: "2.1.0"     # oldest agentproto release the app runs on
  browser: false          # needs the user's real browser (Bureau / local-browser)
  fs: false               # needs the user's local filesystem beyond app data
  gpu: false
  secrets: []             # env/secret names the app needs
  apps: []                # app ids, or { id, version?, workflows?, tools?, optional? } objects
exposes:                  # A2A-visible surfaces (default: none exposed)
  agents: []              # ids from `agents:`
  workflows: []           # ids from `workflows:`
accepts:
  tasks: false            # accept A2A tasks (default false)
```

- An unknown `placement`, or an `exposes.*` id that isn't one of the app's own
  agents/workflows, is a validation error.
- `requires` also still accepts the legacy flat array (`requires: ["@acme/shared"]`,
  equivalent to `requires: { apps: [...] }`).
- `requires.agentproto` is a minimum release (`"2.1.0"` and every later one),
  compared by the host at install, update and before the app or its workflows
  run. Absent means no minimum.
- On the handle: `placement`, `exposes`, `accepts` and `requirements` (every key
  resolved to its default) are always present. `handle.requires` stays the flat
  list of app ids (absent when none) so existing dependency checks keep working;
  `handle.appRequirements` carries the per-dependency objects.

## UI surfaces, artifacts, dev-launch, and the artifact surface

Beyond agents and workflows, an app can declare four optional surfaces that
round-trip through `emit` and `loadAppHandle` and are integrated into the
runtime app registry:

- **`ui`** — an HTML dashboard/panel. `html` is written to
  `.agentproto/ui/index.html`; `APP.md` frontmatter carries the relative path
  plus optional `title`, `description`, `tools`, `csp`, and `build`.
- **`ui.build`** — how to (re)build `ui.path` when it's missing or stale,
  so the bundle doesn't have to be committed. `{ command, cwd?, sources? }`:
  `command` is a shell command line run with cwd `cwd` (default: the app
  dir); `sources` is a list of globs (relative to `cwd`, default
  `["src/**"]`) whose newest mtime is compared against `ui.path`'s to decide
  staleness. The daemon/CLI run it — `app_install`, the first `GET
  /apps/:appId/ui`, the MCP panel cache, and `agentproto app serve` all call
  the same `ensureAppUiBuilt` (`@agentproto/runtime/app-ui-build`) before
  serving, single-flight per bundle path so concurrent first requests only
  build once. Output is captured to `~/.agentproto/logs/app-ui-build/<app>-<hash>.log`; a
  failing build surfaces that log's tail as the tool/route error instead of
  a bare 404. No `ui.build` declared ⇒ today's behavior: the bundle must
  already exist on disk.
- **`artifact`** — a persistent HTML dashboard (Cowork artifact). The app
  provides a path to an HTML file on disk; `emit` copies it to
  `.agentproto/artifact/index.html`. The daemon never writes the host manifest
  — it exposes the content via `app_artifact_get`, and the host agent (Cowork)
  calls its own `create_artifact` to register it.
- **`skill`** — a Cowork skill directory. The app provides a path to a
  directory containing `SKILL.md` (AIP-42); `emit` copies the entire directory
  to `.agentproto/skill/`. The daemon exposes the content via `app_skill_get`,
  and the host agent (Cowork) calls `save_skill` to register it. Install-time
- **`artifacts`** — a list of artifact types the app's agents may produce,
  declared for discovery.
- **`dev`** — one or more local launch recipes (`name`, `runtimeExecutable`,
  `runtimeArgs`, `port`, `url`) for running the app in development.
- **`data`** — `{ dir }`, the app's default **data dir** hint, relative to the
  app dir (`"data"` ⇒ `<appDir>/data`, which is also the daemon's default when
  the hint is absent). This is where the `app_data_*` plane reads and writes —
  kept distinct from the source dir so generated output can live elsewhere. It
  is only a hint: `app_install { dataDir }` / `agentproto app install
  --data-dir` override it, and the resolved absolute path is persisted on the
  installed-app record. Reserved for later: a `store.sqlite` inside that dir
  behind an `app_data_query` tool.
- **`services`** — the AIP-53 production-hosting surface: `[{ name, entry,
  port? }]` entries (`name` unique kebab-case, non-empty `entry`, optional
  `port` 1..65535, no extra keys), carried verbatim and frozen like the other
  optional surfaces. app never executes a service `entry`; the host (the
  daemon) spawns one keep-alive service-owner session per entry at install
  time, and `app_uninstall` tears those owners down. An entry may carry
  `activation: { mode: "on-demand", idleStopMs?, startTimeoutMs? }` (needs a
  `port`): the daemon then owns that port, starts the process on the first
  request and stops it when idle, handing it a free port in `PORT`. See
  `docs/cli/guides/app-services.md`.

An app can also be **UI-only**: omit `agents` (or pass `agents: []`) when the
app is a pure UI panel with no agent behavior of its own. In that case `ui`
becomes required — `defineApp` throws if both `agents` and `ui` are absent,
since an app with neither has nothing to do. A UI-only app still emits a
normal `APP.md` (with `agents: []`) and round-trips through `loadAppHandle`
the same way; `toMastraAgent`/`toMastraAgents` simply have nothing to build.

The three surfaces form the app's public contract:

| Surface   | Type            | Emitted path                    | Daemon tool                     | Host side                     |
|-----------|-----------------|---------------------------------|---------------------------------|-------------------------------|
| `ui`      | MCP App panel   | `.agentproto/ui/index.html`     | `app_ui_<slug>` (MCP tool)      | Renders the panel in-app      |
| `artifact`| Cowork artifact | `.agentproto/artifact/index.html`| `app_artifact_get`              | `create_artifact` (Cowork)    |
| `skill`   | AIP-42 skill     | (future)                        | (future)                        | (future)                      |

### Artifact surface flow

1. The app declares `artifact: { path: "/abs/path/to/dashboard.html", title?, description? }`
   in `defineApp`. `emit` copies the file to `.agentproto/artifact/index.html`.
2. `app_install` reads the `artifact` block from `APP.md` frontmatter, resolves
   the path, and persists it in the app registry.
3. The host agent (Cowork) calls **`app_artifact_get`** with the `appId` — the
   daemon reads the HTML file from disk at call time and returns `{ appId,
   title?, description?, html }`.
4. The host agent then calls its own **`create_artifact`** (host API) with the
   returned HTML, registering the artifact in Claude/Cowork. The daemon never
The four surfaces form the app's public contract:

| Surface    | Type            | Emitted path                        | Daemon tool                     | Host side                     |
|------------|-----------------|-------------------------------------|---------------------------------|-------------------------------|
| `ui`       | MCP App panel   | `.agentproto/ui/index.html`         | `app_ui_<slug>` (MCP tool)      | Renders the panel in-app      |
| `skill`    | Cowork skill    | `.agentproto/skill/` (dir)          | `app_skill_get`                 | `save_skill` (Cowork)         |
| `artifact` | Cowork artifact | `.agentproto/artifact/index.html`   | `app_artifact_get`              | `create_artifact` (Cowork)    |
| `artifacts`| Decl types      | inline in APP.md frontmatter        | —                               | Discovery                     |

### UI bridge API

A `ui` panel runs inside an MCP Apps host (or standalone via `agentproto app
serve`) and receives a `window.McpApp` bridge:

- `callTool(name, args)` — invoke an MCP tool exposed by the host.
- `sendMessage(content)` — push a user message up to the chat host.
- `updateModelContext({ content?, structuredContent? })` — replace the model
  context the host sees for this panel.
- `openLink(url)` — ask the host to open a URL.
- `onTeardown(cb)` — register a cleanup callback fired when the host tears down
  the panel.
- `getHostContext()` / `onHostContext(cb)` — the host context (display mode,
  theme, safe-area insets, …), merged on every `host-context-changed`.
- `displayMode` — the fullscreen toggle, also on `window.McpApp.displayMode`.

In a standalone browser tab, `callTool` proxies to the daemon's `/mcp` endpoint,
while `sendMessage` and `updateModelContext` reject (there is no chat host).

#### Display mode (⤢ Agrandir)

Every `ui` panel gets a floating fullscreen toggle for free, placed clear of
the host's own chrome (`hostContext.safeAreaInsets`) and themed from
`hostContext.theme`. It appears **only** for modes the host advertises in
`hostContext.availableDisplayModes` — a host with its own native control
(Claude Desktop) advertises none and gets no second button.

To place it yourself, opt the floating one out and mount it where you want:

```html
<meta name="agentproto-display-toggle" content="none">
<script>
  const app = await window.McpApp.connect()
  app.displayMode.mountToggle(document.querySelector("header"))
  app.displayMode.onChange(mode => console.log("now", mode))
</script>
```

`content="optimistic"` instead shows the button against a host that
advertises nothing but may still honour `ui/request-display-mode`; the first
refusal hides it permanently. `connect({ displayToggle: … })` is the
programmatic equivalent and wins over the meta tag. Full API and the
`--agentproto-dm-*` CSS variables: `@agentproto/app-client/display-mode`.

### Skill surface flow

1. The app declares `skill: { path: "/abs/path/to/skill-dir", title?, description? }`
   in `defineApp`. `emit` copies the entire directory to `.agentproto/skill/`.
2. `app_install` reads the `skill` block from `APP.md` frontmatter, resolves
   the path, validates the `SKILL.md` frontmatter (must have `name` and
   `description`), and persists the record.
3. The host agent (Cowork) calls **`app_skill_get`** with the `appId` — the
   daemon reads the skill directory from disk at call time and returns
   `{ appId, name, description, files: [{ path, content }] }`. Binary files
   are skipped with a warning in the response.
4. The host agent then calls its own **`save_skill`** (host API) with the
   writes the host manifest directly.

```ts
export const dashboardApp = defineApp({
  id: "@acme/dashboard",
  name: "Operations Dashboard",
  agents: [/* … */],
  workflows: [/* … */],
  ui: {
    html: "<!doctype html><html>…</html>",
    title: "Ops Dashboard",
    tools: ["terminal_start", "agent_start"],
    // Optional: the subset of `tools` whose results this UI displays. A server
    // publishing the app as an MCP App links only these to the `ui://`
    // resource. Every id must also be in `tools`; no duplicates.
    renders: ["terminal_start"],
    // Only needed when `ui.path`'s bundle isn't committed to the repo —
    // the daemon/CLI build it on demand before serving. See the APP.md
    // frontmatter equivalent below.
    build: {
      command: "pnpm run build",
      cwd: "ui",
      sources: ["ui/src/**", "ui/index.html", "ui/vite.config.ts"],
    },
  },
  artifact: {
    path: "/path/to/dashboard.html",
    title: "Ops Dashboard",
    description: "Live operations dashboard.",
  skill: {
    path: "/path/to/skill-dir",
    title: "Dashboard Skill",
  },
  artifacts: [
    { type: "image/png", description: "Generated cover illustration" },
  ],
  dev: {
    launch: [
      { name: "web", runtimeExecutable: "npm", runtimeArgs: ["run", "dev"], port: 3000 },
    ],
  },
})
```

## Consuming a bundle

### `handle.toMastraAgents(resolvers)` — run them

Builds every agent, keyed by id, turning each `body` into a **real Mastra
`instructions` field** via [`@agentproto/bridge`](../mastra). You supply the
resolvers (model, tools, memory…).

```ts
const built = await reviewApp.toMastraAgents({ resolveModel: (ref) => registry.resolve(ref) })
built["@agentik/reviewer"].agent   // a runnable Mastra Agent
```

**Use just some of a team.** Pass `only` to build a subset instead of the whole
app — so a host doesn't pay to build agents it won't run. Unknown ids throw.

```ts
const built = await reviewApp.toMastraAgents({ resolveModel }, ["@agentik/reviewer"])
const [reviewer] = reviewApp.pick(["@agentik/reviewer"]) // select without building
```

`handle.toMastraAgent(resolvers)` is a convenience for single-agent apps (throws
if the app has more than one). `@mastra/core` is a **peer dependency** — install
it in the host if you call either. `emit` has no Mastra dependency.

### `handle.emit(dir)` — ship them

Writes the manifests under an **agentproto-owned base** — it doesn't squat the
shared root `.agents/` convention:

```
<dir>/WORKSPACE.md                                      (AIP-34 root manifest — only when the app has a workspace)
<dir>/.agentproto/APP.md                                (root index — always written)
<dir>/.agentproto/agents/reviewer/AGENT.md
<dir>/.agentproto/agents/fixer/AGENT.md
<dir>/.agentproto/workflows/review-and-fix/WORKFLOW.md   (shared — a workflow may be run by several agents)
<dir>/.agentproto/ui/index.html                         (only when the app declares a `ui` surface)
<dir>/.agentproto/artifact/index.html                     (only when the app declares an `artifact` surface)
```

The daemon's state root is migrating toward a `tenants/<t>/…` segment
(AIP-46 / DESIGN.md §9); app will add that segment once the daemon's tenant
layer lands, rather than inventing the shape ahead of it.

All manifests are plain markdown: frontmatter = the validated handle, body = the
agent's `body` (AGENT.md) / the workflow description (WORKFLOW.md) / the app
description (APP.md). Because a `defineWorkflow` handle is pure data, the
`WORKFLOW.md` needs no `entry:` module — the manifest *is* the workflow, so
`loadWorkflowHandle` returns it directly.

### `APP.md` — the root index, and `loadAppHandle(dir)`

`emit` always writes `<dir>/.agentproto/APP.md`: a `schema: "app/v1"` manifest
whose frontmatter lists every agent + workflow the app bundles as `{ id, path }`
refs (relative to `dir`), plus the app's own optional `id` / `name` / `version`
(defaults to `"0.1.0"` when `id` is set) / `description`, an optional `requires`
array of app ids it depends on, and, when the app has a home workspace, that
workspace's `id`. When declared, `ui` metadata, `artifacts`, `dev` launch
configs, the `data: { dir }` data-dir hint, and `services` are also carried
in the frontmatter (the `ui.html` document is written next to `APP.md` and
referenced by path). Nothing reads `AGENT.md`/`WORKFLOW.md`
files on their own today — `APP.md` is the thing a future daemon `app_install`
discovers and consumes.

`loadAppHandle(dir)` is the inverse: it reads `APP.md`, loads each referenced
`AGENT.md` / `WORKFLOW.md` (and `WORKSPACE.md`, if declared) with their own
package's loader, and re-runs `defineApp` on the result — so the attachment
invariant re-validates exactly as it did at authoring time.

```ts
import { loadAppHandle } from "@agentproto/app"

const app = await loadAppHandle("/path/to/emitted/app")
app.agents.map((e) => e.agent.id) // ["@agentik/reviewer", "fixer"]
```

### `ui.build` — don't commit the generated bundle

Add a `build` block under `ui` in `APP.md`'s frontmatter and gitignore
`.agentproto/ui/index.html` — the daemon builds it on demand instead:

```yaml
ui:
  path: .agentproto/ui/index.html
  build:
    command: pnpm run build
    cwd: ui
    sources:
      - ui/src/**
      - ui/index.html
      - ui/vite.config.ts
```

`app_install`, the first `GET /apps/:appId/ui`, the MCP panel, and
`agentproto app serve` all resolve this the same way (`peekAppUi` +
`ensureAppUiBuilt` from `@agentproto/runtime/app-ui-build`): missing or
older than the newest matching source → run `command` once (single-flight
per bundle path, output captured to `~/.agentproto/logs/app-ui-build/`) → serve.
Omit `build` to keep committing the bundle, unchanged from before this
existed.

## Boundaries — fs zones for app-spawned sessions

Set `boundaries: { enforce: "required" | "best-effort" }` on `defineApp` (or
`boundaries:` in `APP.md`'s frontmatter) to declare how strictly the daemon
must confine sessions the app spawns — `app_run`, and workflow agent steps
whose workflow carries this app's `appId`:

```ts
defineApp({
  id: "@acme/transcriber",
  boundaries: { enforce: "required" },
  // ...
})
```

For every such session the daemon builds one **boundary** with three zones:

| Zone | Contents | Access |
| --- | --- | --- |
| read-only | the installed app dir (source, `.agentproto/`, `scripts/`) | read |
| writable | the app's `data/` dir, and the workflow run's `$run.workspace` (`app_run` has no run workspace: writable is `data/` only) | read + write |
| host repo config | when the app dir sits inside a git repo: that repo's root `.git`, `.gitignore`, `.claude/`, `.codex/`, `.mcp.json`, `CLAUDE.md`, `AGENTS.md` (so git, rg and the harness's own project settings and hooks work from the app dir) | read |
| declared host reads | `boundaries.hostReads` (below) | read |
| everything else | including the daemon's own workspace and the rest of the working tree of any host monorepo the app happens to be installed inside (committed content stays reachable through the readable `.git`, see below) | denied |

Where an app puts its harness settings: Claude Code reads
`.claude/settings.json` from the session's working directory only, so an
app's own settings (hooks, permission rules) belong in
`<app dir>/.claude/settings.json`; a step whose cwd is the app dir loads
them. `.claude/settings.local.json` is read from the cwd and from the git
root, so the host repo's local file applies too (read-only). A step whose cwd
is `$run.workspace` sits outside any repo and loads no project settings.

Secret files inside a readable host path (`.env`, `.env.local`, keys,
`credentials.json`) stay masked from reads and writes.

An app that calls code elsewhere in its own repo (a sibling package's built
CLI, a shared folder) declares those paths, relative to the host repo root:

```yaml
# /repo/apps/my-app/APP.md
boundaries:
  enforce: best-effort
  hostReads:
    - packages/other-tool/packages/cli/dist
    - apps/_shared
```

Each entry is read-only. The daemon resolves symlinks and refuses (with a
logged warning) any entry that lands outside the host repo, that names the
whole repo, or that does not exist; an absolute, `..`, `.` or
whitespace-padded entry fails the manifest load. `hostReads` only ever opens
paths in the repo that already contains the app, and is ignored when the app
is not inside a git repo.

**What stays hidden, precisely.** The `hidden` zone and `hostReads` gate the
host repo's *working tree*. Because `.git` is readable (git and rg need it),
a session can read everything **committed** to the host repo through git
(`git show HEAD:<path>`, `git cat-file`), including paths no `hostReads`
names. Uncommitted and git-ignored files stay hidden. Do not rely on the
boundary to keep committed content of the host repo confidential from an
app installed inside it. The host repo's `.git/config` is masked when it
embeds credentials (an http(s) remote URL with userinfo, or an
`extraheader`); git then cannot run in that repo from the session, and the
daemon logs a warning. Keep credentials in a credential helper, not in the
repo config.

The boundary is enforced on two independent surfaces:

1. **Daemon file/command tools** (`file_read`, `file_write`, `directory_*`,
   `command_execute`, …) — always enforced, identity-based: the daemon
   recovers the caller's boundary from its own session record, resolves
   relative paths against the app dir, and rejects reads/writes outside the
   zones (including through symlinks). This does not depend on the harness.
2. **The harness's own native tools** (a claude-code session's Bash, Write,
   Edit, …) — enforced by wrapping the harness in an OS sandbox
   (`@agentproto/command-sandbox`: macOS Seatbelt or Linux bubblewrap) built
   from the same zones, plus, on adapters that support it, excluding the host
   repository's `CLAUDE.md`/`AGENTS.md` from context so an app session never
   inherits instructions from the monorepo it's installed inside.

Surface 2 needs an adapter that supports fs zones and an available OS sandbox
backend. When it can't be enforced:

- `boundaries.enforce: "best-effort"` (the default) still spawns the session
  — daemon tools remain confined — and emits a `session:harness-warning`
  naming the reason (no sandbox backend on this platform, the adapter doesn't
  support `fsZones`, or `commandSandbox: "off"` was requested explicitly).
- `boundaries.enforce: "required"` refuses the spawn instead of downgrading
  silently (`app_boundary_unenforceable`).

**Deferred:** the `AGENT.md` `tools:` allowlist becoming an *enforced*
allowlist on adapters that support it (today it's advisory — an agent can
still reach native Bash next to an allowlisted `command_execute`). Also out
of scope for this phase: a network-capable sandboxed process reaching the
daemon's HTTP API directly (bypasses the identity-based check the MCP path
uses), and boundary enforcement on daemon-wide MCP tools other than
file/command/terminal.

## Runtime note

`toMastraAgents` is the path where a `body` becomes a **true** model
`instructions` field, because that wiring lives in the mastra adapter. For the
generic daemon session-spawn, an adapter whose manifest declares `systemPrompt`
(claude-code via ACP `_meta`, opencode and codex via their inline config, pi via
`--append-system-prompt`, hermes via its agentproto plugin while installed and
enabled) receives the projected
AGENT.md text through that channel as a real system prompt, with no warning. Every
other CLI adapter still gets the instructions as prepended first-prompt text plus a
`session:harness-warning`, and so does a sandbox spawn (the box owns its own adapter
configuration).

### Published data types and storage bindings

Use `data.types` to name and version published records and point to their
bundled JSON Schema files. Use `data.binds` to declare the storage the app
requires. A SQLite or Postgres bind declares whether app-owned migrations
shape its schema. The app runs those migrations and opens its own clients.

The host operator configures `apps.dataBinds.<appId>`. Each `bindings` entry
maps a declared name to a kind and a path relative to the installed app's data
directory, or to a Postgres credential name in the app's host secret store.
Each optional `tools` entry names a bundled tool and lists the binds it may use.

```json
{
  "bindings": {
    "receipts": { "kind": "files", "path": "receipts" },
    "journal": { "kind": "sqlite", "path": "journal.sqlite" },
    "remote": { "kind": "postgres", "secret": "JOURNAL_DATABASE" }
  },
  "tools": {
    "read-journal": ["journal"]
  }
}
```

Bundled schemas may use JSON Schema draft-07 (the default), 2019-09 or
2020-12; any other `$schema` is refused at pack and install. A bind's `scope`
is advisory metadata for operators: the host does not enforce it.

Local bind targets must already exist. Install refuses incompatible or missing
placements, and a changed mapping of an installed app until it is uninstalled
and installed again. To move the whole data directory, use the app data relocation
workflow and keep the relative placements. Services receive
`AGENTPROTO_APP_DATA_BINDINGS` as JSON keyed by bind name, with `kind` and
`path` for local binds or `kind` and `dsn` for Postgres. The host skips child
stdout and stderr capture when it delivers a DSN. Trusted tool handlers read
the granted subset from `driverCtx.appDataBindings`. CLI drivers can opt into
the same subset via `sandbox.env.pass`. Tool contexts carry the Postgres secret
name, while credential resolution happens in the service startup path.
