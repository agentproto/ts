# Events interop: FastMCP ↔ agentproto

Cross-checks the MCP Events extension (`io.modelcontextprotocol/events`, SEP-3415, AIP-76) between
two independent implementations, in both directions:

| Direction | Server | Client | Script |
|---|---|---|---|
| (i) | FastMCP (`fastmcp[events]`) | a raw MCP 2026-07-28 JSON-RPC client written for this repo | `server.py` + `probe.mjs` |
| (ii) | the agentproto daemon `/mcp` | FastMCP's own client (`fastmcp_events`) | `fm_client.py` |

Modes covered: `events/list`, `events/poll`, `events/stream` (push), cursor handed from poll to
stream and back, reopening a stream from its last cursor after a disconnect, and (direction (i)
only, see below) webhook delivery.

The Python side is experimental upstream, so this is **not** part of `pnpm test`: it needs a
Python 3.12+ virtualenv with the package installed, and the test skips itself without it.

## Setup

```sh
python3 -m venv .venv-interop
.venv-interop/bin/pip install --pre "fastmcp[events]"     # tested with fastmcp 4.2.7a3 / fastmcp-events 4.2.7a3
export FASTMCP_EVENTS_PYTHON=$PWD/.venv-interop/bin/python
```

## Run the integration test

```sh
pnpm --filter @agentproto/runtime exec vitest run src/__tests__/interop-fastmcp-events.test.ts
```

It is skipped when `FASTMCP_EVENTS_PYTHON` is unset or `fastmcp_events` cannot be imported.

## Run by hand

Direction (i): our client reads a FastMCP server.

```sh
$FASTMCP_EVENTS_PYTHON server.py --port 8765 &
node probe.mjs --url http://127.0.0.1:8765/mcp --name tick.demo \
  --trigger 'fire:{"group":"manual","n":"__N__"}'
```

Direction (ii): FastMCP's client reads a daemon. The daemon's only event source today is the
`gh` CLI, so a stand-in `gh` (`fake-gh.mjs`) turns edits of a JSON file into pull-request events.
Use a dedicated `HOME`, port and token; stop the test daemon by its process, never with a
daemon-wide stop command.

```sh
mkdir -p /tmp/interop/bin /tmp/interop/home
printf '#!/bin/sh\nexec node %s/fake-gh.mjs "$@"\n' "$PWD" > /tmp/interop/bin/gh && chmod +x /tmp/interop/bin/gh
echo '{"state":"open","sha":"base","reviews":[]}' > /tmp/interop/gh-state.json
HOME=/tmp/interop/home PATH=/tmp/interop/bin:$PATH FAKE_GH_STATE=/tmp/interop/gh-state.json \
  node packages/cli/dist/cli.mjs serve --port 18971 --workspace /tmp/interop/home --auth-token interop-secret &
$FASTMCP_EVENTS_PYTHON fm_client.py --url http://127.0.0.1:18971/mcp --token interop-secret \
  --name github.pull_request.synchronize --args '{"repo":"interop/demo","number":2}' \
  --trigger-cmd 'echo "{\"state\":\"open\",\"sha\":\"sha-$N\",\"reviews\":[]}" > /tmp/interop/gh-state.json' \
  --settle 22 --stream-wait 45
pkill -f "cli.mjs serve --port 18971"
```

The daemon reads the pull request every 15 s, hence the long `--settle`.

## Webhook

FastMCP delivers webhooks only to an `https` receiver, to an authenticated caller, and (for a
loopback receiver) with `WebhookDelivery(allow_private_addresses=True, ssl_context=...)`.
`server.py` enables that when `INTEROP_WEBHOOK_CA` points at a CA file; `webhook-receiver.mjs` is
a Standard Webhooks receiver (challenge echo, HMAC-SHA256 check). The agentproto host's egress gate
refuses loopback receivers, so direction (ii) webhook delivery needs a publicly reachable `https`
receiver and is not exercised here.
