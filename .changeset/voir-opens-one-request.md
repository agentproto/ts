---
"@agentproto/runtime": patch
"@agentproto/apps": patch
"@agentproto/reach-telegram": patch
"@agentproto/approval-ui": patch
---

A card's "Voir" opens the request it names, and a "later" that outlives it is not offered.

A link that carries `?approval=<id>` was appended to whatever base the owner configured, and no page read that parameter: the approvals panel listed the inbox and ignored it, so a person who followed the link saw the list — or nothing, when the list was empty or the base named another app. A request whose content was on the page could therefore be unreadable at the one moment it mattered.

- The approvals panel now reads the request a link names (`GET /approvals/<id>`) and says what became of it: waiting, approved, refused, expired, withdrawn, missing from this daemon, refused to this reader, or unreadable. It never decides, and never shows an empty list where it was asked for one request.
- The panel's own origin may read that one route, on an id-shaped single segment: narrower than the inbox list it already reads.
- A card no longer offers a "later" that lands after the request expires (a day, three days, a week on a request that dies in ten minutes): only the delays that still fit are shown, with "Drop it" always there.
- A request that has to be read in full and has no page that can show it (every MCP server start) reaches the chat as the
  whole request, in successive messages, with no decision button and a closing line saying where it is answered -- instead
  of a notice that named the request, carried none of it, and pointed at a page address to configure.
