---
"@agentproto/runtime": patch
"@agentproto/app-client": patch
"@agentproto/cli": patch
---

The injected UI bridge only lands after a real structural tag again: the tag
name has to be followed by a space or `>`, so `<header>` is no longer taken
for `<head>`. On a page without a `<head>`, the old pattern matched a
`<header>` element — or a `<header>` string inside an inline script — and
inserted the bridge there, breaking the script and spilling its source into
the page as text. The fallback now reaches `<body>` (then `<html>`, then a
prepend) as documented. Same fix in the app-client runner-select script and
in the CLI's standalone `app serve` bridge.
