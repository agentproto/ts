# @agentproto/reach-signal

A REACH webhook receiver that relays a `tell` to [Signal](https://signal.org) through a
[signal-cli REST API](https://github.com/bbernhard/signal-cli-rest-api). It shows that a new channel is
added by configuration alone: the daemon has no Signal code.

```ts
import { createSignalReachReceiver } from "@agentproto/reach-signal"

const handler = createSignalReachReceiver({
  secret: process.env.REACH_SECRET!, // the whsec_ secret of the route entry
  apiUrl: "http://127.0.0.1:8080",
  account: "+33600000001",
  recipient: "+33600000002",
})
// mount `handler` (Request => Response) on any HTTP server
```

Then one line in the daemon's `reach.routes`:

```json
{ "id": "signal", "kind": "webhook", "url": "http://127.0.0.1:9000/reach", "secret": "whsec_..." }
```

Outbound only: an `ask` is answered `undelivered` (`signal-tell-only`), so the route moves on to the next
adapter. A tell gets a `delivered` receipt; a repeat of the same `dedupeKey` gets `deduped`.
