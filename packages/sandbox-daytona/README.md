# @agentproto/sandbox-daytona

Daytona `SandboxProvider` for `@agentproto/sandbox`. Boots a persistent Daytona
sandbox, starts the agentproto daemon inside it and exposes its MCP endpoint as
a preview URL — so `createSandboxAgentSessionHost` can hand it straight to
`connectDaemonAgentSessionHost` (`@agentproto/worktree`) and run any
`AgentStep` inside the sandbox, unchanged.

## Usage

```ts
import { createSandboxAgentSessionHost } from "@agentproto/sandbox"
import { daytonaSandboxProvider } from "@agentproto/sandbox-daytona"

const host = await createSandboxAgentSessionHost({
  provider: daytonaSandboxProvider,
  spec: { provider: "daytona", config: { image: "node:22" } },
  secrets: { slugs: ["OPENROUTER_API_KEY"] },
})
try {
  // drive host.spawn(...) / host.sendPromptAndWait(...)
} finally {
  await host.stop()
}
```

Requires `DAYTONA_API_KEY` in the host process's environment (a project API
key from the Daytona dashboard). Node.js >= 22.15 (the SDK's floor).

## Which SDK

This package uses `@daytona/sdk` 2.x and its `v2` client (Daytona Cloud). The
older `@daytonaio/sdk` (0.x line, still published) and the SDK's `v0`
namespace are not used. SDK 2.x ignores `DAYTONA_API_URL`; a self-hosted
Daytona is therefore not supported here. `DAYTONA_V2_API_URL` (read by the SDK)
selects another v2 endpoint.

## Behaviour

- **Create.** `persistent: true`, `env` from the resolved secrets, label
  `agentproto=1`, optional `image` / `region` / `cpu` / `memoryMib` /
  `diskMib`. Without `image`, the platform default image is used; it must have
  Node.js and npm (the CLI is installed with `npm i -g`).
- **Daemon.** `agentproto serve` runs as a detached `sandbox.process.start`
  handle and is reached through `ports.expose(port, { public: true })`. There
  is no init system behind it, so `connect()` re-probes `/health` and restarts
  the daemon when needed. A failed boot deletes the sandbox it created; a
  failed `connect` never deletes a sandbox it did not create.
- **Pause / resume.** `pause()` keeps memory and processes (the daemon
  survives); `connect()` calls `resume()` on a paused sandbox, `start()` on a
  stopped one (disk kept, processes fresh).
- **Lifetime.** A persistent Daytona sandbox pauses after 300 s by default. The
  provider sets `lifetimeSeconds` (default 14400, action `pause`) and re-arms
  it from `extendTimeout()` and `keepAlive` connects.
- **Attach (`expose: "private"`, at `boot` or `connect`).** Flips the port to
  private (`ports.expose(port, { public: false })`; `previewLink` alone leaves
  a public port public and returns no token), then uses `previewLink`: the token
  is sent in `X-Daytona-Preview-Token` (returned as `authHeaders`). An empty
  token is refused. Attaching therefore ends the public URL of that sandbox.
- **Boot hooks.** `opts.signal` is checked between phases (a cancelled boot
  throws `SandboxBootCancelledError` and deletes the sandbox it created);
  `opts.log` gets one line per phase.
- **Seams.** `exec` (`sandbox_exec`), `readFile`, `writeFile`, `expose(port)`,
  `extraPorts`, `probe`, `pause(id)`, `remove(id)`, `connectForExec`. A command
  timeout is a server-side kill (`executionTimeoutSeconds`), not just a wait
  budget. `connectForExec` starts the sandbox if needed but exposes no port,
  leaves the daemon and lifetime alone, and its handle does not own the
  sandbox (`stop()` only releases the SDK client; `mcpUrl` is empty).

## Limits (declared honestly)

- No `autoResume` (Daytona's `wakeOnRequest` is not enabled), no
  `retain` / `protectFromExpiry`, no snapshots, volumes, network policy or
  shared sessions.
- `resources` are forwarded as given; the account's limits decide.
- The SDK's `v2` API is recent: the unit tests use a fake client, and the real
  account test (`integration.daytona.test.ts`) skips without a valid
  `DAYTONA_API_KEY`.
- `DAYTONA_API_KEY` is the only credential read.

## Tests

```sh
pnpm --filter @agentproto/sandbox-daytona test                       # unit, no network
DAYTONA_API_KEY=... OPENROUTER_API_KEY=... \
  pnpm --filter @agentproto/sandbox-daytona test integration.daytona # real account
```

## License

Apache-2.0 — see [LICENSE](./LICENSE).
