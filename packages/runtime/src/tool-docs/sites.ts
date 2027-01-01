import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `sites/tools.ts` (the three verbs), `sites/adapters.ts`
 * (`list_site_adapters`, `setup_site_provider`), `sites/archive.ts` (what a
 * package is), `approvals/requestable-targets.ts` (the cards),
 * `docs/cli/verbs/site.md` (CLI).
 */
export const sitesToolDoc = defineToolFamilyDoc({
  family: "sites",
  title: "Sites: publish a package to a hosting service",
  summary:
    "Publish a directory as a small site on the hosting service this machine is configured against, read one site's state and address, and stop one — each write behind the approval that pins it.",
  whenToUse: [
    "Put a small app or a static page online without touching a container, a proxy or DNS.",
    "Reply to \"is it up yet?\" with the site's real state, version and address.",
    "Take a site down when it is no longer wanted, keeping its data.",
  ],
  workflow: [
    "`setup_site_provider` once, with the service's `baseUrl` and either an `apiKey` or an OIDC login; `list_site_adapters` shows which mode is configured.",
    "Ask a person to approve an `action:site:publish` request whose payload is `{ action, slug, expectedVersion, digest, entry, port }` — the daemon writes that card from the payload, so what is approved is exactly what is pinned. A site decision lives two hours.",
    "Call `site_publish` with that `approvalId`: the source must sit under the session's working directory, and the approval is consumed before any network call, so a refusal publishes nothing.",
    "Read the returned `site.siteId` and `site.url`; a `pending` answer means the host has not placed the package yet — `site_status` says what became of it.",
    "`site_stop` needs its own `action:site:stop` approval: it takes the name down, the data and the files stay, and a stopped site still counts against the account's limit.",
  ],
  cliCommands: [
    {
      verb: "call",
      command:
        "agentproto call site_publish --approvalId apr_1 --action create --slug demo --expectedVersion 0 --sourceDir ./app --entry server.mjs --port 8080",
      note: "The verbs are daemon tools: `agentproto call` reaches them with the calling session's identity. `site_status` takes `--siteId`; `site_stop` takes `--approvalId` and `--siteId`; the adapter tools are `list_site_adapters` and `setup_site_provider`.",
    },
  ],
  seeAlso: ["tunnels", "approvals"],
  tools: {
    list_site_adapters: {
      effect: "read",
      examples: [
        {
          label: "What is configured",
          args: {},
          outcome:
            "One entry per provider with its status and `authMode` (apiKey, oidc or none); no credential and no base URL is returned.",
        },
      ],
      returns: "`adapters` — each with `slug`, `status`, `version` and `info.authMode`.",
      pitfalls: [
        "`none` means no credential: publishing fails with `unauthenticated` until `setup_site_provider` sets one.",
      ],
    },
    setup_site_provider: {
      effect: "write",
      examples: [
        {
          label: "A service with a key",
          args: { slug: "sites-http", baseUrl: "https://host.example.com", apiKey: "sk-example" },
          outcome: "Stores the fields owner-only (0600) and marks the provider ready; the result never echoes a value.",
        },
        {
          label: "Reuse an existing sign-in",
          args: {
            slug: "sites-http",
            baseUrl: "https://host.example.com",
            sessionFrom: "tunnel:cloudflare-provisioned",
            oidcIssuer: "https://auth.example.com",
            oidcClientId: "public-client-id",
          },
          outcome:
            "Reuses the OIDC session a tunnel provider's device login already wrote, refreshing it here; `oidcIssuer` and `oidcClientId` are what that session must be, and a session minted for anything else is refused before it is spent.",
        },
      ],
      returns: "`{ ok, hint }`; the hint never contains a field value.",
      pitfalls: [
        "`baseUrl` and `oidcIssuer` must be https (or a loopback address): a bearer travels on them, and the endpoint is re-checked on every call.",
        "Set one credential: `sessionFrom` (with `oidcIssuer` and `oidcClientId`), `apiKey`, or both `oidcIssuer` and `oidcClientId`.",
        "A `401` from the service names the mode in play, so the fix is visible without guessing.",
      ],
    },
    site_publish: {
      effect: "external",
      examples: [
        {
          label: "First publish",
          args: {
            approvalId: "apr_1",
            action: "create",
            slug: "demo",
            expectedVersion: 0,
            sourceDir: "/srv/app",
            entry: "server.mjs",
            port: 8080,
          },
          outcome:
            "Builds a reproducible package, consumes the approval on its fingerprint, posts it: `status` is `live` and `site` carries the id, hostname and url the service chose.",
        },
        {
          label: "Replace a known version",
          args: {
            approvalId: "apr_2",
            action: "replace",
            slug: "demo",
            expectedVersion: 2,
            sourceDir: "/srv/app",
            entry: "server.mjs",
            port: 8080,
          },
          outcome:
            "Same site, `version` incremented; if its current version is not 2 the answer is `version_conflict` and nothing is republished.",
        },
      ],
      returns:
        "`status` (`live`, `pending` or `failed`) and `site` (id, slug, version, state, hostname, url, digest, database).",
      pitfalls: [
        "The approval is consumed before any network call: a refusal means nothing was published, and the approval is spent either way.",
        "A `pending` answer is not a success — read `site_status` before handing the address out.",
        "The package refuses rather than skips: a symlink, a hard link, `.git`, `.ssh`, `.env*`, `.npmrc`, `.netrc`, `id_*`, `.aws`, `.config`, `*.pem` or `*.key` anywhere in the tree stops the publish, matched case-insensitively, as do 20 MiB or 2000 entries.",
        "The source directory must sit under the working directory of the session the publish acts for, and its real path is what counts — a working directory that is the home directory, or contains it, is refused.",
        "A session running in a sandbox is refused (`source_not_local`): its files live in the box, and publishing from a box is not part of this lot.",
        "A source inside the daemon's own home, or one that contains it, is refused: that tree holds provider credentials.",
      ],
      humanGate: {
        when: "always",
        action:
          "Approve the `action:site:publish` request that pins `action`, `slug`, `expectedVersion`, the package's `digest`, its `entry` and `port`.",
      },
    },
    site_status: {
      effect: "read",
      examples: [
        {
          label: "Read one site",
          args: { siteId: "s_0123456789abcdef0123" },
          outcome: "The site as the service holds it, including `state`, `version`, `url` and any `lastError`.",
        },
      ],
      returns: "The site object; `lastError` names a code and a message without a secret or a host path.",
      pitfalls: [
        "Another account's site reads as `site_not_found`, so the answer never reveals that it exists.",
        "Reading needs no approval; only publishing and stopping do.",
      ],
    },
    site_stop: {
      effect: "external",
      examples: [
        {
          label: "Stop a site",
          args: { approvalId: "apr_9", siteId: "s_0123456789abcdef0123", expectedVersion: 3 },
          outcome:
            "The `action:site:stop` approval is consumed on `{ siteId, expectedVersion }` first, then `state` becomes `stopped` and `stoppedAt` is set; files and data stay.",
        },
      ],
      returns: "The site object with `state: \"stopped\"`.",
      pitfalls: [
        "Without an approval nothing is sent: the daemon's verbs are not behind another product's turn barrier, so the card is what makes a stop a decision.",
        "Stopping a site that is already stopped is an explicit `already_stopped` error, not a silent success.",
        "A stopped site still counts against the account's site limit.",
      ],
    },
  },
})
