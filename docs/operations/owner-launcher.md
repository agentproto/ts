# Owner app launcher

The launcher is opt-in. The launcher service is trusted operator code on the
runtime machine, served on a dedicated HTTPS hostname. Reserve that hostname
for the launcher. Every ingress proxy must preserve the external Host or
provide one unambiguous effective host through the runtime-supported forwarding headers.
Do not forward `/owner-launcher/*` through a third-party relay. A relay that
rewrites Host and omits forwarding headers cannot be distinguished from a
direct loopback request. Runtime-managed relay markers are rejected.

Add the launcher to the existing owner-opening configuration and restart the
runtime. Configure the runtime's public app base using
`AGENTPROTO_PUBLIC_HTTP_ORIGIN` when app links must work from remote devices.
Without it, the returned links use the loopback address.

```json
{
  "apps": {
    "ownerOpening": {
      "enabled": true,
      "telegramIds": ["42"],
      "telegramBotIds": ["7000000001"],
      "launcher": {
        "appId": "@example/launcher",
        "origin": "https://launcher.example.com",
        "credentialFile": "/etc/agentproto/launcher.key",
        "allowedApps": ["@example/notes", "@example/calendar", "@example/ledger"]
      }
    }
  }
}
```

The launcher identity must be an installed app eligible for owner opening.
The launcher origin is one exact HTTPS origin, with no path or trailing slash.
At startup, a local hostname disables the launcher and leaves local routing
available. A conflict with the configured public app base or a starting or active
tunnel to the runtime port also disables the launcher. The runtime still reserves
that public hostname and answers requests addressed to it with 421 (403 for
WebSocket upgrades).
Keep the launcher hostname dedicated even when owner opening is disabled or its
configuration is invalid, and when adding a tunnel or pairing later.

Generate a random 32-byte token encoded as unpadded base64url and place it in a
regular file with mode `0600`, owned by the operator who runs these services,
in a directory protected against replacement by other users. Configure the
launcher service with this file, the exact launcher origin, and the runtime
loopback URL. Replace or remove the file to revoke the old credential.
The credential authorizes only the following operations. It cannot grant
runtime operator access, list sessions, send a prompt or call an app API.

## Service requests

Make both requests directly over loopback. Each requires these headers and
has a JSON body. There is no browser CORS access.

```http
Origin: https://launcher.example.com
Authorization: Launcher <file contents>
Content-Type: application/json
```

1. `POST /owner-launcher/exchange` with `{"proof":"<signed proof>"}` returns
   `{ "ok": true, "grant": "...", "expiresAtMs": 0 }`, with the actual
   expiration in epoch milliseconds. Store the grant server-side. The proof
   can start one grant and is then bound to launcher mode until its expiry.
   When the launcher was opened from the host's own button, also send the
   value its address carried: `{"proof":"...","button":"<value>"}`, made for
   the launcher's app (see [The host's own button](../reference/owner-opening-tools.md#the-hosts-own-button)).
   The apps started from this grant then count as opened from the button. A
   value that is not valid answers 403 `button_invalid` and leaves the proof
   unused: the service may send the same proof again without a value, and the
   apps then open without that right. Take the value out of the page's address
   at once, and keep it out of logs, cookies and storage.
2. On an authorized tap, `POST /owner-launcher/launch` with
   `{"grant":"<server-side grant>","appId":"@example/notes"}` returns
   `{ "ok": true, "url": "...", "expiresAtMs": 0, "appId": "..." }`.
   The URL contains the usual single-use, app-bound code in its fragment,
   valid for 60 seconds. Treat it as sensitive until consumed or expired.

The runtime checks the owner, bot, launcher and target eligibility on each
launch, and checks them again when the code is redeemed. Removing an app from
the configured allowed list also withdraws existing launcher-issued keys at
the next tool call. Ordinary app keys retain their usual authorization rules.
One grant allows ten launches, with an additional limit of twenty launches
per owner per minute across grants.

The runtime stores live proof bindings under its state directory. A restart
clears launcher grants, opening codes and session keys. The proof stays bound
to its original app and mode until expiry, so start a fresh launcher login
with a new proof after a restart. If the binding store is unavailable, the
runtime refuses new exchanges until it can record bindings again.

## Browser requirements

Keep the runtime credential and launcher grant on the server. Give the
browser only a launcher session cookie on the launcher origin. Use a
`__Host-` cookie with `Secure`, `HttpOnly`, `SameSite`, `Path=/` and no Domain, and expire the
session no later than its grant. Check the exact `Origin` on browser POSTs
and reject missing origins and sibling subdomains. Protect the tap endpoint
with the launcher session and a session-bound CSRF token. Show the selected
app in trusted launcher UI and submit the launch request from an explicit
tap. Deny framing on the launcher page and send
`Cross-Origin-Opener-Policy: same-origin`. Apply a per-client rate limit
to the public proof exchange before forwarding any request to the runtime.
The runtime applies separate authenticated request budgets to exchange and launch.
The runtime logs one refused direct-loopback or Origin check per kind per minute,
with just the route and a fixed reason.

When collecting a proof in the browser, strip it from the launch page's
fragment immediately and submit it only to the launcher service. Never put
it in a navigation target, query string, log, cookie, storage or
`window.name`. Serve the launcher with `Referrer-Policy: no-referrer`.
Navigate to the returned URL from a fresh context with `noopener noreferrer`
and no shared `window.name`. The app sees only its opening code.
