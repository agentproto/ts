# Cloudflare Access health probe

SSH aliases served through `cloudflared access` stop working when the Access
login expires — silently. Every `ssh <alias>` then times out and any monitoring
that rides those aliases goes blind. `agentproto tunnel access-health` is a
single probe a periodic job can run to catch that and renew the login.

## What it does

```
agentproto tunnel access-health --host <ssh-alias> \
  [--relogin "<command that renews the login>"] [--timeout <sec>] [--json]
```

1. Runs `ssh -o BatchMode=yes -o ConnectTimeout=<sec> <alias> true`
   (non-interactive: it fails instead of hanging on a password prompt).
2. Classifies the result (`classifyAccessProbe`):
   - `ok` — the login is valid and the host answers;
   - `auth_expired` — the failure looks like an expired/denied Access token;
   - `unreachable` — timeout, refused, DNS, …; a relogin would not help.
3. On `auth_expired`, when `--relogin` is given, runs that command (for
   example the `cloudflared access login <url>` flow for the alias), then
   probes once more.

Exit codes: `0` ok, `1` still failing, `2` usage error. `--json` prints the
verdict, whether a relogin ran, and the last stderr lines.

## Wiring it as monitoring

- **Schedule:** a cron `command` job (or a system timer) runs it every few
  minutes against each Access-backed alias.
- **Alert:** a failing job is the signal. Point the job's `notify` at the
  channel that reaches the operator (an orchestrator session, or the reach
  target), so a repeated `auth_expired`/`unreachable` wakes someone instead of
  failing quietly — the exact failure that made the aliases go blind before.
- **Relogin is a browser gesture.** The `--relogin` command may need a human
  (a Cloudflare login URL opened in a browser). Run the probe everywhere; only
  run `--relogin` where that gesture can complete, or leave it off and let the
  alert tell the operator to renew it.
