---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

One rule for app share links: a paired device's permanent `/d/<route>/apps/<app>/ui/…` route wins, a tunnel is only the fallback (`app_link_mint`, `resolveAppShareLink`); `app_tunnel` refuses a silent ephemeral `*.trycloudflare.com` URL and flags an explicitly chosen quick tunnel as unstable; `[[app: Label | appId | path]]` markers parse into chat buttons; new `agentproto tunnel access-health` probe with a relogin hook for an expired Cloudflare Access login; the pair page attempts QR-less recovery before ever declaring a phone unpaired.
