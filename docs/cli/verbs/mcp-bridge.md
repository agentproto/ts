# `agentproto mcp-bridge`

```text
agentproto mcp-bridge [--import <alias|importId>] [--ensure-daemon]
```

A stdio MCP server that proxies to the daemon's HTTP `/mcp` orchestration
endpoint. Stdio-only MCP clients (Codex, Cursor, Claude Desktop, Hermes)
can use AgentProto's orchestration tools through this bridge — no
third-party bridge needed.

## `--ensure-daemon`: start the daemon when it is down

The bridge already answers `initialize` before the daemon is up and retries
in the background. With `--ensure-daemon` it also checks `GET /health` on the
daemon's origin at startup and, if that fails, launches `agentproto daemon
start` once: detached (`detached`, `stdio: ignore`, `unref`, so it outlives the
MCP host), behind a machine-wide lock file (`~/.agentproto/ensure-daemon.lock`,
so several clients start one daemon). A healthy daemon on the port means no
launch. The retry loop carries on either way.

## `--import <alias|importId>`: one imported MCP server

By default the bridge proxies `/mcp` — every orchestration tool.
`--import <alias|importId>` dials `/mcp/imported/<alias|importId>` instead:
the stdio client sees ONE imported MCP server (for example `bureau`) under
its own native tool names, not the daemon's orchestration tools. The daemon
accepts the alias or the import id; same auth and caller identity as
`/mcp`. `--import` cannot be combined with `--surface` (exit `2`), and its
value must be letters, digits, `.` `_` `:` `-`.

```json
{
  "mcpServers": {
    "bureau": {
      "command": "agentproto",
      "args": ["mcp-bridge", "--import", "bureau"]
    }
  }
}
```

[`install-mcp --import`](./install-mcp.md#--import-alias-scoped-registration-for-one-imported-mcp-server)
writes such an entry for you.

The bridge answers the host's stdio `initialize` at once, then connects to
the daemon over HTTP (Streamable HTTP transport) in the background, and passes
`listTools`, `callTool`, `resources/list`, `resources/read`, and
`resources/templates/list` requests through. A request that arrives before the
daemon is connected waits for it, up to `AGENTPROTO_MCP_READY_TIMEOUT_MS`
(default 120000), then fails with an MCP error. The host's own connect timeout
(about 30 s) therefore never depends on how long the daemon takes to answer. Tool JSON schemas are forwarded intact so
clients see the real parameter names and types.

## Last known tool list

A host that gets no answer to `tools/list` in time drops the whole server
(Claude Desktop waits 60 s), and a daemon that just restarted on a loaded
machine can be slower than that. The bridge keeps the last list each daemon URL
gave it in `~/.agentproto/mcp-bridge-tools/` (or `$AGENTPROTO_HOME`), with the
URL hashed in the file name. When the daemon has not answered within 3 s, the
bridge serves that list, refreshes it in the background, and sends
`notifications/tools/list_changed` if the fresh list differs.

Tool calls are never cached: they always reach the daemon, which applies its
own permissions. A mount bound to one session (`CLAUDE_CODE_SESSION_ID` set, or
a `callerSessionId` starting with `sess_`, `cc:` or `codex:`) does not use the
cache. Delete the directory to
clear it.

## Codex Desktop conversation identity

When a tool call carries Codex thread metadata, the bridge connects that call
as `/mcp?callerSessionId=codex:<thread-id>&host=codex`. The daemon registers an
external session for that chat, so `session_follow` can default its follower
without the model choosing a session id. The bridge reads the metadata on
every call and uses a separate request-local connection; concurrent chats do
not share a last-seen identity. Existing `callerSessionId` URLs take precedence.

Recognized metadata includes `_meta["x-codex-turn-metadata"]` (an object or JSON
string containing `thread_id`), `openai/threadId`, `openai/thread_id`,
`codexThreadId`, `codex_thread_id`, `threadId`, `thread_id`, and `thread.id`.
These are host-supplied MCP metadata, outside the tool's arguments. A host
must identify itself as Codex to use the generic thread aliases; namespaced
Codex/OpenAI metadata also works with a generic handshake name. A host
that does not attach them must be updated to do so. The bridge never derives
conversation identity from `clientInfo.name`, a process-wide `CODEX_THREAD_ID`,
or an old agentproto session id.

Identity alone provides inbox delivery. By default `session_follow` reports
`delivery: { mode: "external-inbox", wakesFollower: false, ... }`.
For allowlisted local chats, the daemon can use
[experimental Codex Desktop wake](../guides/session-follow.md#experimental-local-codex-desktop-wake)
to request a notification turn from Desktop.

## Configuration

| Env var | Default | Description |
|---------|---------|-------------|
| `AGENTPROTO_MCP_URL` | `http://127.0.0.1:<port>/mcp` | Daemon `/mcp` endpoint. Without it the port follows `AGENTPROTO_DAEMON_PORT` > `daemon.port` > `18790`. Setting it (or `AGENTPROTO_DAEMON_PORT` / `AGENTPROTO_DAEMON_URL`) names the target explicitly; otherwise tool calls are refused when the answering daemon serves another agentproto home. |

The default port is read from `~/.agentproto/config.json` →
`daemon.port` (default `18790`). Set `AGENTPROTO_MCP_URL` explicitly if
the daemon runs on a non-standard port.

## Registering in a stdio MCP client

```json
{
  "mcpServers": {
    "agentproto": {
      "command": "agentproto",
      "args": ["mcp-bridge"],
      "env": {
        "AGENTPROTO_MCP_URL": "http://127.0.0.1:18790/mcp"
      }
    }
  }
}
```

For Claude Desktop this goes in `~/Library/Application
Support/Claude/claude_desktop_config.json` (macOS) or the equivalent
config path on other platforms.

For Codex, Cursor, and Hermes, configure the MCP server entry in their
respective settings using the same shape.

## Startup

```text
agentproto mcp-bridge: AGENTPROTO_MCP_URL not set, using http://127.0.0.1:18790/mcp
agentproto mcp-bridge: stdio bridge up, connecting to http://127.0.0.1:18790/mcp in the background
agentproto mcp-bridge: connected to http://127.0.0.1:18790/mcp, proxying 12 tool(s) over stdio
```

The process lives until stdin closes or the process is killed. When the daemon
connection drops (for example a daemon restart), the bridge reconnects on its
own with backoff (0.5 s doubling to 10 s); the host does not need a restart.

## Errors

If the daemon is not running, the bridge stays up and keeps retrying:

```text
agentproto mcp-bridge: daemon at http://127.0.0.1:18790/mcp not ready, fetch failed; retrying in 500ms (Is the daemon running? Start it: agentproto serve)
```

A request made meanwhile fails, once `AGENTPROTO_MCP_READY_TIMEOUT_MS` has
passed, with `the agentproto daemon is not connected yet (waited ...ms for
<url>). Is the daemon running? Start it: agentproto serve`.

## Examples

```bash
# Default: reads daemon.port from config, connects to localhost
agentproto mcp-bridge

# Explicit URL for a non-standard port
AGENTPROTO_MCP_URL=http://127.0.0.1:18791/mcp agentproto mcp-bridge
```

## See also

- [`serve.md`](./serve.md) — the daemon that serves `/mcp`
- [`daemon.md`](./daemon.md) — managed background daemon
- [MCP in coding CLIs guide](../guides/mcp-in-coding-cli.md) — end-to-end setup
