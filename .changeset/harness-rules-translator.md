---
"@agentproto/runtime": patch
---

A pure translator turns the rules written for one agent and one harness into the lines a harness applies by itself, and lists what it cannot apply (`approvals/harness-translate`). It only computes: nothing is written into any harness setting yet, and nothing in the daemon calls it.

It writes `ask` lines only, never a native `allow` or `deny`. An `ask` that is wider than its rule costs one question to the daemon, which decides; a native `allow` or `deny` that is wider than its rule would contradict the rules without the daemon seeing it. So every `ask` or `deny` rule of a layer that can apply to the agent or to a launcher keeps its own line, or an `ask` of its tool, or an `ask` of every tool when the name cannot be spelled; a written `"*"` that is not an `allow` asks every tool; a lone `allow` gives nothing. A `deny` thus reaches the daemon as a question, and the daemon refuses it with its reason and the exception it admits.

What no line can reach says so (`onlyIfAsked`): a category, a harness whose rule form is not verified, and every rule of a session that cannot hold a request (`withoutAsk`, where a `deny` is reported as not applied). The result also says whether the session must send its permission requests to the daemon. Merging into settings the operator already wrote only adds our lines: an operator's `deny` wins over our `ask`, our `ask` beats an operator's `allow`. Only Claude Code's rule form is verified (permissions page of its documentation, and a trial on the pinned version).
