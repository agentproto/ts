---
"@agentproto/runtime": patch
"@agentproto/app-client": patch
"@agentproto/cli": patch
"@agentproto/apps": patch
---

The injected UI bridge only lands after a real structural tag again: the tag
name has to be followed by a space, `/` or `>`, so `<header>` is no longer
taken for `<head>`. On a page without a `<head>`, the old pattern matched a
`<header>` element — or a `<header>` string inside an inline script — and
inserted the bridge there, breaking the script and spilling its source into
the page as text. The fallback now reaches `<body>` (then `<html>`, then a
prepend) as documented. A self-closing `<head/>` still counts as a head,
which HTML agrees with: the closing slash is ignored on a non-void element.

Same anchor in the four other copies of the pattern: the app-client
runner-select script, the CLI's standalone `app serve` bridge, the install
manifest/link tags (`injectIntoHead`), and the session-chat blob pass-through
that adds `<base>` to the fetched widget html.
