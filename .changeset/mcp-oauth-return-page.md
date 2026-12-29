---
"@agentproto/auth": minor
"@agentproto/runtime": patch
---

OAuth return page shared in `@agentproto/auth`: `renderAuthReturnPage` is a pure function that renders a success or error page, HTML-escapes every provider-supplied string, and sends `Cache-Control: no-store`, `Referrer-Policy: no-referrer` and a `default-src 'none'; frame-ancestors 'none'` CSP. The MCP login listener uses it for every answer (success, denial, invalid response, failed code exchange); a failed exchange never shows a success page.
