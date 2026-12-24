---
"@agentproto/runtime": minor
---

An app tool the daemon launched can open its approval requests with its call token (`x-agentproto-app-call` on `POST /approvals`), and the daemon speaks for what it proved.

The app and the session come from the token; a body that contradicts it is refused. The request carries a verified app source, its category and `controls` read from the manifest, and a target limited to the app's own (and declared in its `approvals` block when it has one). `requestedBy` is the session only when the daemon proved that session at launch, and `wake` is accepted for that session alone; a session that was only declared leaves the request the operator's, `wake` unapplied, and the response says so. A request answers to the rules of its own target, not to the launching tool's: its responders and rule ids come from that target's rules, a `deny` on it refuses the request even when an approval lifted the launching tool's own `deny`, and a request with no target takes nothing from the call's rules. A `deny` on the call's own tool refuses unless a person lifted it for that call. A call opens at most 5 requests that are really created. Without the header nothing changes.

`POST /approvals/:id/consume` takes the same header: a request opened by a proved session is consumed with a token of the same session and app, in the same call or a later one. Nobody is woken unless the app asks, a content a person already refused is refused again for a proved session (`refused_content`), and the engine's own refusals keep their code and status.

A proved token consumes only the requests its own session opened (another session of the same operator is refused, and a relaunched session asks again). Only an exception that lifted a `deny` keeps a call's requests open when a `deny` appears; an ordinary yes does not. A token that ended while the rules were read gets its real error code. A session that was only declared is held to the same `wake` shape as a proved one.
