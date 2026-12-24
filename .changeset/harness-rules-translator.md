---
"@agentproto/runtime": patch
---

A pure translator turns the rules computed for one agent and one harness into the lines a harness applies by itself, and lists what it cannot apply (`approvals/harness-translate`). It only computes: nothing is written into any harness setting yet, and nothing in the daemon calls it. A line is written only when the harness applying it alone gives what the daemon would answer (a native `allow` never accepts more than the rule, a native `deny` never covers a call the rules let through); an `ask` goes to the daemon. It also says whether a session must send its permission requests to the daemon, from what the daemon would ask or refuse rather than from the lines. Only Claude Code's rule form is verified.
