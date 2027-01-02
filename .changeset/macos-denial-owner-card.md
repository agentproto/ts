---
"@agentproto/runtime": minor
---

macOS privacy denials that block an agent now open one owner approval card per (program, service), of the daemon-reserved kind `os-permission`. Only the owner can answer it. Approve opens the matching System Settings pane on the Mac and tells the blocked agents; Refuse tells them to find another way. Nothing is ever granted by the daemon.
