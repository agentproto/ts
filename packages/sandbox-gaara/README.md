# @agentproto/sandbox-gaara

Gaara `SandboxProvider` for `@agentproto/sandbox` ([gaara.sh](https://gaara.sh),
[API docs](https://docs.gaara.sh/api)). It boots a Gaara VM, starts the
agentproto daemon inside it, opens the daemon port as a public `*.gaara.run`
address and returns its MCP endpoint, so `createSandboxAgentSessionHost` can
run any `AgentStep` inside the sandbox.

## Usage

```ts
import { createSandboxAgentSessionHost } from "@agentproto/sandbox"
import { gaaraSandboxProvider } from "@agentproto/sandbox-gaara"

const host = await createSandboxAgentSessionHost({
  provider: gaaraSandboxProvider,
  spec: { provider: "gaara", config: {} },
  secrets: { slugs: ["OPENROUTER_API_KEY"] },
})
```

Needs `GAARA_API_KEY` in the host process (or `spec.config.apiKey`). The key
needs **Write** on sandboxes.

## Start-up time: a new VM's address can be slow

The public address of a new VM usually answers as soon as the daemon listens.
It has also answered `404` for 5 minutes and more while the daemon was already
ready inside the VM. The provider therefore waits up to 15 minutes
(`daemonReadyTimeoutMs`), logs that the address is not reachable yet every 30 s,
then gives up and deletes the VM. A sandbox session shows those lines while it
is `starting`. Pause and wake keep the address.

## Settings (`spec.config`)

| Field | Default | Meaning |
| --- | --- | --- |
| `size` | `small` | `small` (2 vCPU / 4 GB), `default` (4 / 8) or `large` (8 / 16) |
| `snapshot` | none | Boot from a Gaara snapshot |
| `timeoutSeconds` | `3600` | Auto-stop, re-armed by `extendTimeout` (60..604800) |
| `onTimeout` | `kill` | `kill` deletes the VM, `pause` stops it and keeps its files |
| `pauseRetentionSeconds` | `604800` | Auto-stop applied by `pause()` |
| `port`, `workspace` | `18790`, `/workspace` | Daemon port and workspace |
| `cliVersion`, `updateCliOnBoot` | `latest`, `true` | CLI installed at boot |
| `installPackages`, `setupCommands` | none | Extra npm packages and shell commands |
| `daemonReadyTimeoutMs` | `900000` | Wait for the daemon's public address |
| `internet`, `network` | open | No internet, or an allow-list of `domains` / `cidrs` |
| `secrets`, `labels` | none | Saved Gaara secrets to give the VM, extra labels |

AIP-36 `network.egress` entries are added to `network`. An allow-list must
include the npm registry (unless `updateCliOnBoot` is off) and your model API.

## Lifecycle

- VMs are created `always-on`. In Gaara's default `standby` mode a daemon that
  only waits counts as idle and is paused, and a visit to a public address does
  not wake it.
- The VM has no `systemd`: the daemon runs under a restart loop.
- `pause()` lengthens auto-stop, then freezes the VM (memory and processes are
  kept). `connect()` wakes a paused VM, starts a stopped one, restarts a failed
  one when Gaara allows it, and keeps the daemon token.
- Auto-stop keeps counting while a VM runs or is paused. It is the only bound on
  a forgotten VM.
- Whatever its settings, Gaara pauses a VM that has run without a break for the
  longest run of your plan.

## Security

- The port address is public, with no Gaara-side authentication: the daemon's
  bearer token is the only gate on `/mcp` (`/health` answers without it).
- VMs are created signed out of your Gaara workspace (`gaara_sign_in: false`)
  and receive no saved secret unless listed in `secrets`.

## Testing

`pnpm --filter @agentproto/sandbox-gaara test` runs against an in-memory API.
With `GAARA_API_KEY` set, `test:integration` boots a real VM (it costs running
time) and always deletes it.
