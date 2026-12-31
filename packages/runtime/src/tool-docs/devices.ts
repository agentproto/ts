import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `devices/tools.ts` (list, add, rename, revoke, sessions, prompt),
 * `devices/access-tools.ts` (offer, pair_pending), `devices/access.ts` (offer
 * lifetime), `tool-profiles.ts` (profiles), `docs/cli/verbs/devices.md` (CLI).
 */
export const devicesToolDoc = defineToolFamilyDoc({
  family: "devices",
  title: "Devices: paired clients and host machines",
  summary:
    "List and manage the devices known to this daemon, register another machine as a driveable host, read and prompt its sessions, and offer an app-scoped phone link.",
  whenToUse: [
    "See every client and host machine this daemon knows, whether it is online, and rename or revoke one.",
    "Register another machine as a host from its host-scoped offer, then read or prompt the sessions running on it.",
    "Give a phone app a one-time connection link limited to some apps.",
  ],
  workflow: [
    "On the host machine mint a host-scoped offer (`pair_offer` with `host: true`); its operator confirms the registration there with `agentproto pair confirm <code>`.",
    "Call `device_add` with that `offerUrl` and a `name`; the host then appears in `device_list` with `role: \"host\"`.",
    "Call `device_sessions` with the host's `target` to list its sessions, or with `sessionId` to tail one; `device_prompt` sends it a follow-up turn.",
    "For a phone app, call `device_offer`; a human confirms the request on the confirmation channel (see `device_pair_pending`).",
  ],
  cliCommands: [
    {
      verb: "devices",
      command: "agentproto devices list --include-ended",
      note: "Same as `device_list`. `devices add|rename|revoke|sessions|prompt` map to the other tools of the same name.",
    },
    {
      verb: "devices",
      command: "agentproto devices status build-box",
      note: "Shows whether a registered host allows session starts, which actions are allowed, and the confinement it can provide.",
    },
    {
      verb: "devices",
      command: "agentproto devices allow-spawn on",
      note: "Run on the host with local operator proof. The setting applies on the next request.",
    },
  ],
  seeAlso: ["ap-devices", "pairing", "join-tokens"],
  tools: {
    device_list: {
      effect: "read",
      examples: [
        {
          label: "List live devices",
          args: {},
          outcome: "Returns `{ devices }`; each has `fingerprint`, `name`, `role` (`client` or `host`), `kind`, `online`, `lastSeen`, and for hosts `lastProbeAt` and `lastError`.",
        },
        {
          label: "Include joined hosts that are gone",
          args: { includeEnded: true },
          outcome: "Also lists ended joined hosts, marked `ended: true`.",
        },
      ],
      returns: "`devices[].fingerprint` and `.name`, accepted as `target` by the other device tools.",
      pitfalls: [
        "A manually added host that stays unreachable shows `stale: true` instead of disappearing; only joined hosts are hidden once ended.",
        "A host's `hostGrant` shows `startAllowed`, `actions`, and `confinement`. It is null when the host cannot report its current permissions.",
        "`kind` is a guess from the name the client reported about itself.",
      ],
    },
    device_add: {
      effect: "write",
      examples: [
        {
          label: "Register a host from its host-scoped offer",
          args: { offerUrl: "agentproto://pair?v=2&<host-scoped offer from the other machine>", name: "build-box" },
          outcome: "Returns `{ ok: true, fingerprint, name, rendezvousUrl }`; the host shows up in `device_list` with `role: \"host\"`.",
        },
      ],
      returns: "`fingerprint` and `name` of the new host, usable as `target`.",
      pitfalls: [
        "An offer that was not minted with `host: true` is refused before any dial: a plain remote-control offer does not allow registration.",
        "Failures come back as `{ ok: false, message }`, not as a tool error.",
        "The offering machine holds its side pending until its operator runs `agentproto pair confirm <code>`; until then nothing can drive the host: it is registered on one side only.",
        "`offerUrl` is a single-use secret; do not log or repeat it.",
      ],
      aip: [59],
    },
    device_rename: {
      effect: "write",
      examples: [
        {
          label: "Give a device a clearer name",
          args: { target: "my-laptop", name: "team-laptop" },
          outcome: "Returns `{ ok: true, target, name }`; cosmetic only.",
        },
      ],
      returns: "`ok`; when nothing matched, `message`.",
    },
    device_revoke: {
      effect: "write",
      examples: [
        {
          label: "Revoke a device by name",
          args: { target: "team-laptop" },
          outcome: "Returns `{ ok: true, revoked: \"team-laptop\" }`; its rendezvous connections are dropped.",
        },
      ],
      returns: "`ok`; when nothing matched, `message`.",
      pitfalls: [
        "To drop a host that joined through a join token, revoke the device here as well: revoking the token alone keeps the host registered.",
      ],
    },
    device_sessions: {
      effect: "read",
      examples: [
        {
          label: "List a host's sessions",
          args: { target: "build-box" },
          outcome: "Returns `{ ok: true, ... }` with the host's compact session list.",
        },
        {
          label: "Tail one session's output without ANSI codes",
          args: { target: "build-box", sessionId: "<host-session-id>", lastN: 100, clean: true },
          outcome: "Returns the last 100 lines of that session's output.",
        },
      ],
      returns: "`ok`, the host's response body, and `stale: true` with `capturedAt` when the host was offline and a cached answer was used.",
      pitfalls: [
        "`lastN` is 1 to 500 (default 80) and applies only with `sessionId`.",
        "Check `stale` before acting on the answer: the host may have moved on since `capturedAt`.",
        "The target must be a registered host; a plain client pairing is rejected.",
      ],
    },
    device_prompt: {
      effect: "external",
      examples: [
        {
          label: "Send a follow-up turn and return at once",
          args: { target: "build-box", sessionId: "<host-session-id>", prompt: "Run the failing test again and report." },
          outcome: "Returns `{ ok: true }` (with `pending`, `queueId`, `queuePosition` when queued behind a running turn).",
        },
        {
          label: "Wait for the turn to drain, at most 5 minutes",
          args: { target: "build-box", sessionId: "<host-session-id>", prompt: "Summarise your progress.", wait: true, pollMs: 2000, maxWaitMs: 300000 },
          outcome: "Returns `{ ok: true, waitedMs }` when the session is idle, or `{ ok: false, waitedMs, message }` on timeout.",
        },
      ],
      returns: "`ok`, `waitedMs` when waiting, `message` on failure.",
      pitfalls: [
        "The tool exists only when this daemon has a host registry wired.",
        "The host must have run `agentproto devices allow-spawn on` over a host-scoped pairing; otherwise the call is refused.",
        "`sessionId` is the host's own id, or a local controller id spawned with `sandbox: \"device:<fp>\"`; the controller id is mapped when the exact id is not found.",
        "`pollMs` is 10 to 10000 (default 1000) and each poll is a fresh encrypted dial. Without `maxWaitMs` the wait has no limit. With `wait: true` the call detaches by default, even on a host with no `tools` config: a session the daemon can wake, on a mount that exposes `tool_job_get`, gets a job id after about 15 s and one report when the turn drains. To keep the blocking call pass `detach: \"never\"`, set `tools.detach` for `device_prompt`, or call from a client that is not a wakeable session (an external client stays synchronous). `tool_job_cancel` stops only the polling and answers `stopped: \"unknown\"`; the job is then `cancelled` and has no result body to read. The prompt was already sent and the turn goes on on the host: check it with `device_sessions`. Without `wait` the call answers at once and never detaches.",
        "`interrupt` redirects a running turn and `force` jumps the queue; both change what the host is doing.",
      ],
    },
    device_offer: {
      effect: "write",
      examples: [
        {
          label: "Send a phone link by Telegram, limited to two apps",
          args: { apps: ["notes", "media-viewer"], ttlMinutes: 10, label: "team phone", deliver: "telegram" },
          outcome: "Returns `{ sent: true, deliver: \"telegram\", expiresAt, scope }` and no link: the secret never enters your context.",
        },
        {
          label: "Return the link to the caller instead",
          args: { apps: "*", sessionsRead: true, baseUrl: "https://daemon.example.com", deliver: "return" },
          outcome: "Returns `{ deliver: \"return\", expiresAt, scope, link, fallbackLink }`. Both links are secrets.",
        },
      ],
      returns: "`expiresAt` and `scope`; with `deliver: \"return\"` also `link` and `fallbackLink`.",
      pitfalls: [
        "PRIVILEGED: it is in the `full` MCP profile only (like `device_pair_pending`), and it refuses unless the daemon has a confirmation channel (approvals on).",
        "`apps` is `\"*\"` or exact app ids that have a UI; control of the whole machine is never granted, and there is no tool to widen a device later: more access means a new offer.",
        "The link works once; `ttlMinutes` is 1 to 60 (default 10). `baseUrl` must be a bare https origin (loopback may be http) or come from `AGENTPROTO_PUBLIC_HTTP_ORIGIN`.",
        "`deliver` defaults to `telegram` when Telegram is set up, otherwise `return`.",
        "Not available to a session of an app.",
      ],
      humanGate: {
        when: "always",
        action:
          "The person opens the link on the device, which shows a number; they compare it with the number in the confirmation message on the machine's confirmation channel (the Telegram card or the approval page) and confirm there. Nothing is granted before that, and no tool can do it for them.",
      },
    },
    device_pair_pending: {
      effect: "read",
      examples: [
        {
          label: "See the phone requests waiting for a human",
          args: {},
          outcome: "Returns `{ pending }` with device name, platform, the number it shows, what it asked to open and when it expires.",
        },
      ],
      returns: "`pending[]` rows. No secret is returned.",
      pitfalls: [
        "It only informs: confirming happens on the human channel, not through a tool.",
        "These are app-link requests from `device_offer`; client pairings waiting for a code are listed by `pair_pending`.",
      ],
    },
  },
})
