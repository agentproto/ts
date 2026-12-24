---
"@agentproto/cli": minor
"@agentproto/skill-pack-agentproto": patch
---

`agentproto approvals panel` opens the approvals panel in the browser with its "Rules" tab able to read the rules. It asks the daemon for a one-time code (valid 60 seconds, used once) with this machine's operator proof and puts it in the address's fragment, so a browser never sends it to a server; the page exchanges it for a token that reads the rules for 15 minutes, kept in the page's memory only. The address is shown only when the browser could not be opened, or with `--print`. The command is the operator's: it is refused inside an agent session.
