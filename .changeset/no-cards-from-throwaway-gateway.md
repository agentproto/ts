---
"@agentproto/runtime": patch
---

Only a gateway whose approvals are kept on disk posts Telegram cards. A gateway that keeps nothing (`persist: false`) stores its approvals in a throwaway directory, so a card it sent had no owner left once the process ended: nothing could close it, and the request behind its link was not on the daemon the page asks. Such a gateway now starts neither the approval nor the permission card bridge. Cards stay with the process that can answer and retire them.
