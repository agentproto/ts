import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `reach/tools.ts` (the tool and its limits), `reach/tell.ts`
 * (statuses, dedupe).
 */
export const reachToolDoc = defineToolFamilyDoc({
  family: "reach",
  title: "Reach: tell the owner something",
  summary: "Send the owner a short, one-way notice on their phone or chat through the daemon's reach route.",
  whenToUse: [
    "A session has news the owner would want to know now, and no answer is needed.",
    "A long job finished or hit a blocker the owner should see without opening the daemon.",
  ],
  workflow: [
    "Call `reach_send` with a short `summary` and a stable `dedupeKey`.",
    "Read `status`: a delivered status means the route took it; `deduped` means the same key already went out in the last 24 hours; `undelivered` carries a `reason` (for example `no-route`).",
  ],
  cliCommands: [],
  seeAlso: ["messaging", "channels"],
  tools: {
    reach_send: {
      effect: "external",
      examples: [
        {
          label: "Tell the owner a job finished",
          args: {
            summary: "Nightly migration finished, 0 errors.",
            dedupeKey: "nightly-migration-2026-12-01",
            links: [{ url: "https://example.com/runs/42", label: "Run" }],
          },
          outcome: "Returns `{ status, adapterId?, attempts }` with one attempt per route entry tried.",
        },
        {
          label: "A digest-grade notice via a chosen route entry",
          args: { summary: "Three PRs are waiting for review.", dedupeKey: "review-queue-digest", urgency: "digest", via: "<route-entry-id>" },
          outcome: "May be grouped with other digests; `via` is tried first and the rest of the route follows.",
        },
      ],
      returns: "`status`, `adapterId`, `attempts[]` (each with status and, on failure, `reason`).",
      pitfalls: [
        "A tell only: no question, no answer comes back. Use `approval_request` when you need a decision.",
        "`summary` is 1 to 1000 characters, at most 3 `links`, https only; at most 20 tells per session per day.",
        "When the host sets `reach.tells.principal`, a tell from any other session is handed to that principal agent as a message: `status` is `redirected` and nothing reaches the owner directly. If the principal cannot be reached the answer is `reach_redirect_failed` and nothing is sent.",
        "Without a reach route configured, the answer is `reach_not_available` or `undelivered` with `no-route`.",
      ],
    },
  },
})
