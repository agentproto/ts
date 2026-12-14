/**
 * Env vars, header and descriptor `meta` keys the sessions registry stamps
 * on the processes it spawns on a session's behalf.
 * Moved verbatim out of `sessions.ts`, which re-exports them.
 */

/**
 * Env vars the registry injects into every process it spawns on a session's
 * behalf (agent-cli adapters, PTY/terminal, and generic `spawn()` — see
 * `spawn()`/`spawnPty()` below; `spawnAgent()` doesn't own the child process,
 * so `session-spawn.ts` injects these itself before calling the adapter
 * resolver's `startSession()`). Two vars, deliberately: `SESSION_ID_ENV` is
 * the opaque identity a hook/script needs to report back or nest a child
 * session under (`parentSessionId`); `WORKSPACE_SLUG_ENV` costs nothing to
 * add (always resolved before spawn) and turns "which session" into "which
 * session in which workspace" without a round-trip. `label`/`name` are
 * deliberately NOT carried — they're optional, mutable (renameable) and
 * absent on most sessions, so a hook could not depend on them; a caller that
 * needs one can look it up via `SESSION_ID_ENV` + `session_list`.
 *
 * THE RULE (identity forgery + inheritance, see spawn()/spawnPty()): these
 * are assigned into the child's env LAST — after both `process.env` and any
 * caller-supplied `input.env` have been merged — so a caller can never
 * override or forge them, and a freshly minted id always wins over whatever
 * (if anything) happened to be ambient. The daemon process itself is never a
 * session, so `process.env` never carries a stale value to begin with; the
 * assign-last rule is what makes that true by construction rather than by
 * accident, and is what guarantees a child spawned from inside a session
 * gets its OWN id rather than inheriting its parent's.
 *
 * `PARENT_SESSION_ID_ENV` is the third var, injected by `session-spawn.ts`
 * only (agent spawns, and only when the spawn resolved a parent): the
 * recorded `parentSessionId` lineage, so a child agent can know WHO spawned
 * it without a registry round-trip — the discovery half of the child→parent
 * report-back channel (`message_parent` is the delivery half). Same
 * assign-last/no-forgery rule as the other two: it mirrors the descriptor's
 * own `parentSessionId` field, never anything caller- or env-inherited.
 */
export const SESSION_ID_ENV = "AGENTPROTO_SESSION_ID"
export const WORKSPACE_SLUG_ENV = "AGENTPROTO_WORKSPACE_SLUG"
export const PARENT_SESSION_ID_ENV = "AGENTPROTO_PARENT_SESSION_ID"
/** The HTTP header the daemon's own `/mcp` gateway reads the CALLER's session
 *  id from, as a fallback for the `?callerSessionId=` query.
 *
 *  Why both: the identity of a daemon-spawned session travels in the URL of
 *  the mount it was given (`?callerSessionId=<own id>`; see
 *  `buildDaemonSelfMountEntry`, session-spawn.ts). A URL query is the
 *  FRAGILE carrier: any client (or intermediary) that rebuilds, normalizes or
 *  re-roots the mount URL drops it, and the session silently becomes
 *  anonymous to the gateway: `message_parent` then answers "cannot identify
 *  the calling session" and every spawn it makes lands as a depth-0 orphan
 *  (no auto-parent to derive; see `spawn-attach.ts`). A header is the
 *  carrier the ACP/MCP http transports carry verbatim, so the identity now
 *  travels BOTH ways: the query stays (back-compat, and the form the
 *  `?callerSessionId=` trust checks read), the header is the fallback.
 *
 *  Trust: identical to the query claim; honoured only for a loopback
 *  socket or a valid daemon bearer (see `externalClaimTrusted`,
 *  http-server.ts), and only when the query carries no id.
 */
export const CALLER_SESSION_ID_HEADER = "x-agentproto-caller-session-id"
/** Set only for a spawn made on behalf of an installed `@agentproto/app`
 *  app (`app_run` → `spawnAgentSession({appId})`) — the id a daemon-tool
 *  proxy (mastra-agent's `daemon-mcp-tools.ts`, P7) auto-injects into an
 *  `app_*` tool call that omits one, since the model driving the session has
 *  no way to know its own appId unless told. Absent on any other spawn. */
export const APP_ID_ENV = "AGENTPROTO_APP_ID"
/** The installed app's RESOLVED data dir (`appDataDir(app)`, app-data.ts):
 *  the same absolute path the `app_data_*` plane resolves against, set on
 *  every child the daemon starts for the app - a service process
 *  (app-service-process.ts), an `app_run` session (session-spawn.ts) and an
 *  app-workflow's agent-step sessions (sessions-registry-agent-host.ts) - and
 *  handed to a workflow tool step's driver as `runTool`'s `hostEnv`
 *  (workflow-runtime). A child that reads it never falls back to a
 *  hard-coded `<appDir>/data`, which a fresh install no longer uses
 *  (AIP-53 data-plan amendment). Absent on any child started outside an
 *  installed app. */
export const APP_DATA_DIR_ENV = "AGENTPROTO_APP_DATA_DIR"
/** The session a bundled app TOOL.md runs for (`app_tool_call` / an
 *  exposed tool called by a session), handed to the tool's driver as
 *  `runTool`'s `hostEnv`. A CLI driver receives it only when its
 *  `sandbox.env.pass` declares the name, like `AGENTPROTO_APP_DATA_DIR`.
 *  The env twin of the `x-agentproto-caller-session` header an app's
 *  loopback MCP server already gets; an app copies it into
 *  `POST /approvals`'s `originSessionId`. Absent when no session called. */
export const APP_CALLER_SESSION_ENV = "AGENTPROTO_CALLER_SESSION_ID"
/** Descriptor `meta` key carrying the app data dir an `app_run` spawn was
 *  handed, so a restart or a continue-fresh can re-assert
 *  `AGENTPROTO_APP_DATA_DIR` on the respawned child. Stamped from the
 *  spawn's own `appDataDir` input (never from a request, never inherited by
 *  a child) - the meta twin of `APP_DATA_DIR_ENV`. */
export const APP_DATA_DIR_META_KEY = "appDataDir"
/** Descriptor `meta` key naming the installed app whose own AGENT.md the
 *  session runs. Stamped by the spawn core from an `app_run` spawn's `appId`
 *  (never from a request), carried across a restart or a continue-fresh, and
 *  never inherited by a child. The gateway reads it to apply the app's
 *  `requires.apps[].tools` grants (exposed-tools-policy.ts). */
export const APP_AGENT_META_KEY = "appAgent"
/** Set for a spawn whose composed prompt carries an AGENTS.md POINTER to a
 *  file outside the session cwd (the daemon resolves AGENTS.md up to the git
 *  toplevel, but a session's own workspace tools are confined to its cwd).
 *  Value: a JSON array of absolute paths the adapter's workspace toolset may
 *  READ (never write) — the exact contract files the prompt points at. This
 *  is how the pointer contract stays actionable instead of erroring with
 *  `path … escapes the workspace`. Daemon-authored only: mirrors the prompt's
 *  own pointer block, never anything caller- or env-inherited. */
export const ADDITIONAL_READ_PATHS_ENV = "AGENTPROTO_ADDITIONAL_READ_PATHS"
