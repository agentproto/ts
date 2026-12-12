# App links: permanent device route vs tunnel

One rule decides the link a person gets to an installed app's UI. The same
rule must hold wherever a link is produced — the daemon's `app_link_mint`
tool, and any app's share controller (an emulator handing out its screen and
pad, for example). It lives in code in
`packages/runtime/src/tunnels/app-links.ts` (`resolveAppShareLink`) so the two do not
drift apart.

## The rule

| Situation | What you get |
| --- | --- |
| A device is paired with the daemon **and** the daemon knows its public base (`AGENTPROTO_PUBLIC_HTTP_ORIGIN`) | **The permanent device route**: `https://<daemon>/d/<routeId>/apps/<appId>/ui/<path>` — served through the pairing's end-to-end rendezvous tunnel. It survives daemon restarts, browser reloads and reopens, and never expires. |
| No device is paired | **A tunnel link** — the fallback. Prefer a stable named hostname (see below); an ephemeral one only when explicitly chosen. |
| Neither | **No link**, with a reason the caller can surface (e.g. "a device route needs the daemon's public base"). |

The device route always wins. A share controller that mints an hour-long
named-tunnel link while the phone is already paired is the bug this rule
removes.

## Which tunnel provider, when a tunnel is needed

A link handed to a person, or a live view, must survive a restart. So:

- **Named hostname is the default.** `app_tunnel` with a `hostname` uses the
  daemon's registered `cloudflare-named` credentials and serves a stable
  hostname.
- **No silent ephemeral tunnels.** `app_tunnel` with neither a `hostname` nor
  an explicit `provider` is refused. `provider: "cloudflare-quick"` still
  works, but only as an explicit choice, and the result says
  `stable: false` with a warning — never hand that to a person.
- The same preference (a stable provider over the quick fallback) already
  governs AIP-53 `services[].expose` (`defaults.apps.exposeProvider`).

## Chat buttons

A chat surface can carry the same link as a button instead of a bare URL. The
generic marker is:

```
[[app: Pad | @scope/retro-emulator | i/default/pad?x=y]]
```

`parseAppMarkers` in `app-links.ts` turns each marker into a button descriptor
(`{ label, url, webApp }`) and strips it from the text; the surface adapter
renders it (Telegram `web_app` inline buttons when it can). The URL comes from
the same `resolveAppShareLink`, so a marker never bypasses the rule above.
