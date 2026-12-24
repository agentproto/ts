---
"@agentproto/runtime": minor
---

A bundled app tool the daemon launches can now prove which call it belongs to, and ask for the proof of a written `allow` rule.

A CLI driver that lists `AGENTPROTO_APP_CALL_TOKEN` in `sandbox.env.pass` receives a random token minted for that one call, bound to the app, the tool and the calling session. It lives in the daemon's memory only and dies when the call ends (success, error or cancellation), when its session retires, at the tool's timeout (30 minutes at most) and on a daemon restart; it is scrubbed from the output and error text a tool returns. A driver that does not list the name gets no token and nothing changes for it.

`POST /apps/call-proof`, sent locally with the token in the `x-agentproto-app-call` header, answers once per call: `200 { proof: "rule", decidedBy: "rule", rules, session }` when the rules, read again at that moment, hold a written `allow` for this call; otherwise `403`. A tool whose own default is `auto` and that no rule names gets no proof, nor does a removed or changed rule. A token that is unknown, ended, expired or another app's is refused, never read as "no token". The answer is a rule's, never a person's, and names the session only when the daemon proved it at launch.

The token reaches the driver through its environment, so a process of the same user can read it while the call runs.
