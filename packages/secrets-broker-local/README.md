# @agentproto/secrets-broker-local

Implements the `Broker` contract of `@agentproto/secrets/broker` against a local
blind-secrets broker daemon, over its two unix sockets:

| Plane | Socket | Client | Can do |
|---|---|---|---|
| admin | `<state>/admin.sock` | `LocalBrokerAdmin` | everything (sessions, import, decide, lock…) |
| agent | `<state>/agent.sock` | `LocalBrokerAgent` | status, sanitized list, audit tail, request access / poll a request |

A `LocalBrokerAgent` is built from the agent socket path only and refuses an
`admin.sock` path (`BrokerError("plane_violation")`); the daemon additionally
exposes no admin route on the agent socket. `LocalBroker` bundles both for a
runtime adapter that holds the admin right.

No operation here ever returns or accepts a secret value in clear: values travel
only as `seal v1` envelopes (`@agentproto/secrets/seal`) into `importSealed`.

```ts
import { LocalBroker } from "@agentproto/secrets-broker-local"
const broker = new LocalBroker({ stateDir: "/path/to/state" })
const s = await broker.openSession({ label: "agent-run", ttlSec: 3600, secrets: ["OPENAI_API_KEY"] })
// s.env: VAR -> fake token (the only token an agent ever holds)
```

`openSession` takes an optional `secrets` name list: only those secrets get
fakes (omitted = every stored secret, an empty list = none), and an unknown name
is refused before any session opens. `allowHosts` sets the session's egress
allow list.

## Agent-lane sessions

`LocalBrokerAgent.openSession({ label, spaces?, secrets?, allowHosts?, refs?, ttlSec? })` opens a
closed session over `agent.sock` (`POST /v1/run/session`) limited to vault spaces
(`project/env`) and/or secret names, and returns the proxy URL, the path of a per-session
CA file (private temp dir, removed on revoke) and the fake-token environment. It never
receives or returns a real value. Environment names outside the broker CLI's allowlist
(loader, proxy and CA variables, for example) are dropped, and a non-loopback proxy
address is refused. `refs` (at most 256, `NAME` or `NAME.part`) are env-template references: the broker
widens the scope to their secrets, refuses one that is unknown or outside `spaces`/`secrets`,
and the result carries `tokens`, a map from each reference to its fake token (never a real
value; a token for an unrequested reference, or an unusable one, closes the session).
`revokeSession(id)` closes it. An empty scope is refused client-side.
