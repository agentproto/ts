import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `orchestration-tools.ts` (transmit_message, inbound_endpoint_*,
 * inbound_watcher_*), `outbound-adapters.ts` (send result and blocked
 * statuses), `telegram-bot-creds.ts` (telegram_*).
 */
export const channelsToolDoc = defineToolFamilyDoc({
  family: "channels",
  title: "Channels: outbound messages, inbound endpoints, watchers and Telegram bots",
  summary:
    "Send a message to an external contact through a provider, receive replies by webhook or by polling and route them to a session, and set up a Telegram bot.",
  whenToUse: [
    "Message an outside contact (Telegram, an agentpush channel) and have their replies come back to the same session.",
    "Expose a signed `/inbound/<slug>` webhook that spawns or routes into sessions.",
    "Poll an agentpush source and spawn one agent per contact.",
    "Connect a Telegram bot and point its webhook at this daemon.",
  ],
  workflow: [
    "Telegram only: `telegram_bot_token_set`, check with `telegram_bot_token_status`, then `telegram_bot_set_webhook` with a public https URL (see `tunnels`).",
    "Receiving: `inbound_endpoint_create` (webhook; keep the generated `secret`) or `inbound_watcher_start` (polling; keep the `watcherId`).",
    "For a bot that answers approvals (the approval bot, `default` unless named, or `approvals.linkAnswerBots`), creating, changing or deleting its `telegram` entry and `telegram_bot_set_webhook` take the owner's proof: an agent session is refused. Existing approval webhooks renew in the background. The owner can also renew one with `agentproto approvals secure-webhook`.",
    "Sending: `transmit_message` with a `sessionId` binds the contact to that session, so their replies route into it. The `alias` must match the one the endpoint was created with.",
    "Clean up with `inbound_endpoint_delete` and `inbound_watcher_stop`; `inbound_endpoint_list` and `inbound_watcher_list` show what is live.",
  ],
  cliCommands: [],
  seeAlso: ["tunnels", "messaging", "reach"],
  tools: {
    transmit_message: {
      effect: "external",
      examples: [
        {
          label: "Message a Telegram chat and bind it to this session",
          args: { provider: "telegram", source: "<bot-source>", contact_ref: "<chat-id>", text: "Build finished, tests green.", sessionId: "<session-id>" },
          outcome: "Returns `{ sent: true, bound: true, message_id }`; the chat's next replies route into the session.",
        },
        {
          label: "Fire and forget through agentpush",
          args: { alias: "agentpush", source: "<channel>", contact_ref: "<contact-ref>", text: "Reminder: standup at 10.", bind: false },
          outcome: "Returns `{ sent: true, bound: false }`; nothing is bound.",
        },
      ],
      returns: "`sent`, `bound`, `message_id`; on failure `error`, and `blocked_reason` / `suggestion` when the provider refused the send.",
      pitfalls: [
        "Provider defaults to `agentpush`, which requires `alias`; telegram defaults the alias to `default`.",
        "`text` or `attachments` is required, and `sessionId` is required unless `bind: false`.",
        "A blocked send (opt-out, expired window, unapproved template) is an error result with `blocked_reason`, not `sent: true`.",
        "It is a real message to a real person: there is no dry run. The tool exists only when an MCP proxy and a binding store are wired.",
      ],
    },
    inbound_endpoint_create: {
      effect: "write",
      examples: [
        {
          label: "Create a webhook endpoint and keep its generated secret",
          args: { slug: "support-line", provider: "generic", alias: "agentpush", mode: "route-or-spawn" },
          outcome: "Returns `{ slug, provider, alias, mode, enabled, has_secret, secret }`; `secret` appears only when it was generated now.",
        },
      ],
      returns: "`slug` (the path of `POST /inbound/<slug>`) and `secret` (once).",
      pitfalls: [
        "It creates or updates by `slug`; an update keeps the existing secret unless you pass one.",
        "The owner can stage a secret for a carried-over approval webhook with `stage_approval_webhook_secret: true`. The current secret remains in use during staging.",
        "`alias` must match what `transmit_message` used, or replies will not find their binding.",
        "Modes: `spawn` always starts a fresh agent, `route` only delivers to a bound session, `route-or-spawn` (default) does both.",
        "The URL must be reachable from outside (see `tunnels`); the secret is shown once, so store it.",
        "A request without a valid signature gets 401. `insecure: true` creates an endpoint with no secret: it is served only off the public entry, refused at creation while a tunnel is active, and answers 401 to any request that crossed a proxy or tunnel. Endpoints saved before this rule with no secret are listed in a boot warning and stay off the public entry until a secret is set.",
      ],
    },
    inbound_endpoint_list: {
      effect: "read",
      examples: [
        { label: "Compact list", args: {}, outcome: "Returns `{ endpoints }` with slug, provider, alias, mode and enabled. No secret." },
        { label: "Full records", args: { full: true }, outcome: "Adds source, createdTs, lastSeenTs and `has_secret`." },
      ],
      returns: "`endpoints[].slug`.",
    },
    inbound_endpoint_delete: {
      effect: "write",
      examples: [
        { label: "Remove an endpoint", args: { slug: "support-line" }, outcome: "Returns `{ deleted: true }`, or `false` when the slug did not exist." },
      ],
      returns: "`deleted`.",
      pitfalls: ["Bindings made by `transmit_message` stay; only the webhook stops accepting posts."],
    },
    inbound_watcher_start: {
      effect: "write",
      examples: [
        {
          label: "Poll a source and spawn an agent per contact",
          args: {
            alias: "agentpush",
            source: "<channel-or-phone>",
            harness: "claude-code",
            promptTemplate: "{{count}} new message(s) from {{contact_ref}}: {{messages_json}}. Answer them.",
            pollIntervalMs: 5000,
            mode: "route-or-spawn",
          },
          outcome: "Returns the watcher descriptor with a `watcherId`.",
        },
      ],
      returns: "`watcherId` for `inbound_watcher_stop`.",
      pitfalls: [
        "Import the agentpush server first (`mcp_import`); `alias` names that import.",
        "`pollIntervalMs` is 1000 to 60000 (default 5000). `harness` is required; `adapter` is a deprecated alias.",
        "Each contact spawns an agent that replies through `mcpServersForChild`; without agentpush mounted there, the agent cannot answer.",
        "`mode` defaults to `spawn`, unlike the endpoint default.",
        "Not available to a session of an app.",
      ],
    },
    inbound_watcher_stop: {
      effect: "write",
      examples: [
        { label: "Stop a watcher", args: { watcherId: "<watcher-id>" }, outcome: "Returns `{ ok: true, status: \"stopped\" }`; the cursor is kept so a new watcher resumes there." },
      ],
      returns: "`ok`; an unknown id is an error result.",
    },
    inbound_watcher_list: {
      effect: "read",
      examples: [
        { label: "Watchers, running and stopped", args: {}, outcome: "Returns `{ watchers }` with watcherId, alias, source, adapter, status and spawned count." },
        { label: "With cursors", args: { full: true }, outcome: "Adds cursor, lastPollAt and lastFireAt." },
      ],
      returns: "`watchers[].watcherId`.",
    },
    telegram_bot_token_set: {
      effect: "write",
      examples: [
        { label: "Store the primary bot token", args: { token: "<bot-token-from-botfather>" }, outcome: "Returns `{ ok, alias: \"default\", fingerprint, last4 }`. The token is never returned." },
        { label: "A second bot", args: { token: "<bot-token>", alias: "support-bot" }, outcome: "Stored under that alias." },
      ],
      returns: "`alias`, `fingerprint`, `last4`.",
      pitfalls: ["Stored in a 0600 file under the user's agentproto home; setting it again rotates it. The token passes through your context once: do not echo it.", "An alias is a file name (letters, digits, `.`, `_`, `-`). Once `approvals.humanTelegramIds` names an owner, the alias the approval settings use (`approvals.permissionTelegramAlias`, default `default`, and `approvals.linkAnswerBots`) takes the operator proof."],
      humanGate: {
        when: "always",
        action: "The person creates the bot with @BotFather in Telegram and gives you the token it prints. No tool can create a bot or fetch that token.",
      },
    },
    telegram_bot_token_status: {
      effect: "read",
      examples: [
        { label: "Is a token stored?", args: {}, outcome: "Returns `{ alias, configured, fingerprint, last4 }`, or `configured: false`." },
        { label: "Does Telegram accept it, and whose bot is it?", args: { verify: true }, outcome: "Asks Telegram (`getMe`). Adds `verified: true` and `bot: { id, username, name }`, or `verified: false` with a `reason` (`token_rejected`, `telegram_error`, `timeout`, `network_error`, `telegram_token_not_configured`). Usable as an `expect` on `verified`." },
      ],
      returns: "`configured`; compare `fingerprint` and `last4` to confirm which token is loaded. With `verify: true`: `verified`, `bot`, or `reason`.",
      pitfalls: ["`verify` only checks a token that is already stored; it cannot create a bot or fetch a token. The token is never part of the result."],
    },
    telegram_bot_set_webhook: {
      effect: "external",
      examples: [
        {
          label: "Point the bot at a public https URL",
          args: { url: "https://bot.example.com/inbound/telegram" },
          outcome: "Calls Telegram's setWebhook with the stored token; returns `{ ok: true, alias, url, secret_token }`.",
        },
      ],
      returns: "`secret_token` (generated when omitted), the value Telegram echoes in a header on each delivery.",
      pitfalls: [
        "Without a stored token it fails with `telegram_token_not_configured`: run `telegram_bot_token_set` first.",
        "The URL must be public https and should end at an `inbound_endpoint_create` slug; keep `secret_token` and use it as that endpoint's secret.",
        "A Telegram refusal is an error result carrying `telegram_error`.",
      ],
    },
  },
})
