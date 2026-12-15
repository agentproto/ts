# `agentproto sudo`

```text
agentproto sudo request --target <local|machine> winget <install|upgrade> --id <package> --version <version> [--source winget]
agentproto sudo status <request-id> [--target <local|machine>]
agentproto sudo authority --directory <private-directory>
```

Typed, machine-wide package requests: register an exact WinGet operation with a
daemon that enforces its own `sudo` policy, and read the status of a request you
registered. A pure HTTP client over the daemon's `/sudo/v1` routes (the same
service the `sudo_request` / `sudo_status` MCP tools call), so a reachable
daemon is required — [`serve.md`](./serve.md) or [`daemon.md`](./daemon.md).

Registration is not execution: `request` records a receipt, it does not run
WinGet. The daemon that receives it checks the operation against its policy and
answers with a request ID (or an error such as `package_not_allowed`).

When the daemon is configured with a `sudo.authority`, the request is turned
into a human approval card (Telegram) and a later `status` call returns a
short-lived (300 s) RSA-signed ticket once a human approved it. On a Windows
target configured with `sudo.broker`, that status call hands the ticket to the
SYSTEM broker, which verifies it before running WinGet and reports the
execution status back.

## `request`

```bash
agentproto sudo request --target local winget install --id Git.Git --version 2.51.0
agentproto sudo request --target pc winget upgrade --id Git.Git --version 2.52.0
```

| Flag | Purpose |
|------|---------|
| `--target <local\|machine>` | **Required.** `local` means the daemon this CLI talks to; any other value names a machine configured in that daemon's `sudo.peers`. |
| `winget <install\|upgrade>` | **Required.** The package manager and operation, as positionals. |
| `--id <package>` | **Required.** Exact WinGet package id, e.g. `Git.Git`. |
| `--version <version>` | **Required.** Exact pinned version. |
| `--source winget` | Package source. Defaults to `winget` (the only accepted value). |

The policy matches the whole operation: a different id, version, source or
operation than the one allowed is refused.

## `status`

```bash
agentproto sudo status 95415db1-82cd-4547-9560-00e945c74f99
agentproto sudo status 95415db1-82cd-4547-9560-00e945c74f99 --target pc
```

| Flag | Purpose |
|------|---------|
| `--target <local\|machine>` | Where the request was registered. Defaults to `local`; use the same target as the original `request`. |

Only the requester that registered a request gets its receipt back;
anyone else gets `request_not_found`. A receipt is kept for an hour.

With an authority configured, poll until the decision arrives. Statuses:
`pending`, `denied`, `expired`, `ticket_issued` (the signed ticket is in the
result's `ticket`), then, through a Windows broker, `queued`, `running`,
`succeeded`, `failed` or `indeterminate`.

## Policy

The daemon reads an operator-controlled `sudo` block from its config file
(not writable through `agentproto config`):

```json
{
  "sudo": {
    "machine": "pc",
    "packages": [
      { "operation": "install", "id": "Git.Git", "source": "winget", "version": "2.51.0" }
    ],
    "agents": ["my-agent"],
    "broker": "windows",
    "authority": { "url": "https://sudo.internal.example/", "tokenEnv": "SUDO_AUTHORITY_TOKEN" },
    "incomingPeers": ["0123456789abcdef0123456789abcdef"],
    "peers": [
      { "machine": "workstation", "fingerprint": "fedcba9876543210fedcba9876543210" }
    ]
  }
}
```

- `machine` is this daemon's name, never `local`; a peer request must target it.
- `packages` is the exact allowlist; `agents` names the agents allowed the sudo
  tool profile.
- `broker` (`windows`) hands approved tickets to the SYSTEM scheduled-task
  broker instead of returning them to the caller.
- `authority` is the isolated approval service this daemon submits requests to
  and polls for tickets; `tokenEnv` names the environment variable holding its
  bearer token. It must be an HTTPS origin with no path.
- `incomingPeers` are fingerprints allowed to send requests to this daemon.
- `peers` maps a target machine name to the paired host's fingerprint, so
  `--target workstation` forwards to that host.
- With no `sudo` block, every request answers `sudo_disabled`.

A forwarded request can fail with `peer_not_configured`, `peer_not_authorized`,
`unsupported_peer_capability` or `peer_unavailable` when the paired target is
missing, not allowed, too old to handle it, or unreachable.

## `authority`

Runs the isolated approval authority as a foreground service on a dedicated
Unix account (it refuses to run as root):

```bash
agentproto sudo authority --directory /var/lib/agentproto-sudo
```

The directory must be canonical, owned by that account and private (`0700`),
and hold `config.json`, `signing-key.pem` (RSA, 2048 bits or more),
`tls-key.pem` and `tls-cert.pem`. The configuration binds an address and port,
sets the request bearer token, the Telegram bot/chat/allowed users, and the
exact WinGet allowlist. It serves only signed POSTs to `/request` and
`/status`; it mints at most one ticket per approved request and persists it on
the approval record.

## Output and exit codes

Success prints the daemon's JSON result, for example:

```text
{
  "ok": true,
  "id": "95415db1-82cd-4547-9560-00e945c74f99",
  "machine": "pc",
  "status": "registered",
  "package": { "operation": "install", "id": "Git.Git", "source": "winget", "version": "2.51.0" }
}
```

Exit codes: `0` success, `1` the daemon refused the request (`ok: false`, with
its `error`), `2` no daemon reachable or invalid usage.

## See also

- [`approvals.md`](./approvals.md) — the approval ledger
- [`devices.md`](./devices.md) — pairing a host that can receive forwarded requests
