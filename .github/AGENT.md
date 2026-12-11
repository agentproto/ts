# Agent harness

The repo ships an AI agent that reviews PRs, fixes review comments, opens PRs,
and answers questions. Driven by GitHub Actions + agentproto's agent lanes.
The automatic review and auto-fix run on the free OpenCode Zen routes
(`opencode/deepseek-v4.1-flash-free`, then a free-to-free preset chain, with
`opencode-go/deepseek-v4.1-flash` only as the turn-retry usage-limit fallback):
free by default, with no Anthropic key. Two entry surfaces share one core.

## Surfaces

### Automatic (on every PR push) — `.github/workflows/ci.yml`
1. `build-and-test` — build, type-check, test.
2. `changeset-check` — fast check that a changeset exists.
3. `hygiene-check` — fast check that no root-level scratch docs (`PLAN.md`,
   `BRIEF.md`, `MERGE-CONFLICT-BRIEF*.md`) or AI-attribution trailers rode in.
4. `pr-review` - ONE supervised run
   (`.github/agentproto-workflows/pr-review-supervised/WORKFLOW.md`). **By
   default it is a single review**: the reviewer posts its structured review
   and verdict, the run ends, and no fixer, re-review or fix commit exists.
   Fixing is opt-in (label `agentflow:autofix` or repo variable
   `AGENTFLOW_AUTOFIX=true`, passed to the workflow as the `autofix` input,
   default false); otherwise a fix is requested on demand with `/fix`
   (`agent-command.yml`). With the opt-in, a fixer applies the findings to the
   working tree on `request_changes` and the reviewer re-reviews, bounded by
   `maxFixIterations`; the job then commits and pushes the fixer's working
   tree (`fixDelivery: "commit"`) once the build gate is green. Either way the
   reviewer's changeset is pushed as before (it is not a fix), and the job posts
   a check run titled with the final verdict whose summary lists every
   stage. Reviewer and fixer are children of the supervisor session the runner
   passes in. The single-shot
   `.github/agentproto-workflows/pr-review/WORKFLOW.md` remains the fallback
   tier if the supervised run cannot post.
5. `pr-fix` - opt-in (label `agentflow:autofix` or repo variable `AGENTFLOW_AUTOFIX=true`; otherwise skipped and a fix is asked with `/fix`), the cross-run fallback: if the supervised loop could not run (or
   was exhausted) and the live review still says `CHANGES_REQUESTED`, this job
   applies the fixes and pushes them. Same `maxFixIterations` budget and
   escalation; free OpenCode Zen model through
   `.github/agentproto-workflows/review-fix/WORKFLOW.md`, on the CI checkout.

### Automatic (on issue open) — `.github/workflows/issue-triage.yml`
When an issue is opened/reopened, the agent reads it, applies existing labels,
and posts a concise triage note (type · area · actionable? · next step). Re-run
on demand with `/triage`.

### Automatic (on discussion) — `.github/workflows/discussion.yml`
New discussions get an agent answer grounded in the code; discussion comments
that `/answer` or @mention the bot get a reply. Requires the App permission
**Discussions: Read & write** (the API is GraphQL-only).

### On-demand (comment a command) — `.github/workflows/agent-command.yml`
Triggered by **slash-commands** or an **@mention** on a PR or issue. Only
write-access authors (OWNER / MEMBER / COLLABORATOR) can invoke it.

| Command | Where | Effect |
|---|---|---|
| `/review` | PR | Re-review and post a verdict + changeset |
| `/fix` | PR | Apply the latest review's changes to the PR branch |
| `/fix --pr` | PR | Apply them on `bot/fix-<pr>` and open a **stacked PR** |
| `/pr <request>` | PR/issue | Implement `<request>` on a new branch, open a PR |
| `/implement` | issue | Implement the issue, open a PR |
| `/triage` | issue | Re-triage: summarize, apply labels, suggest next step |
| `/wiki <page>: <instruction>` | PR/issue | Create/update a wiki page, grounded in the code |
| `/explain <question>` | PR/issue | Investigate and answer as a comment |
| `/help` | anywhere | Post the command list |
| `@agentproto-bot <free text>` | PR/issue | Interpret intent and act (defaults to proposing a PR) |

The bot reacts 👀 on the triggering comment, then ✅ / ❌ when done.

## Configuration — `.github/agentic-review.json`

```jsonc
{
  "blocking": true,                 // CHANGES_REQUESTED fails the merge gate
  "model": "opencode/deepseek-v4.1-flash-free", // model for all flows
  "fixDelivery": "commit",          // default for on-demand /fix: "commit" | "pr"
  "botMention": "@agentproto-bot",  // literal trigger word — see note below
  "maxFixIterations": 3,            // auto-fix loop bound
  "describe": {                     // auto-fill an EMPTY PR body on open
    "auto": true,                   //   false → off; never clobbers a written body
    "minBodyChars": 80              //   bodies longer than this are left alone
  },
  "merge": {                        // OPT-IN auto-merge (off by default)
    "auto": false,                  //   true → arm GitHub auto-merge after APPROVED
    "method": "squash",             //   squash | merge | rebase
    "requireAck": false,            //   true → also need the ack label below
    "ackLabel": "agentflow:ack",    //   human ack gate when requireAck
    "maintainer": false,            //   true → a judge decides merge vs escalate-to-human
    "escalateTo": "agentiknet",     //   who gets @-tagged on escalation
    "alwaysEscalateGlobs": [        //   changed paths that ALWAYS go to a human
      "**/migrations/**", "**/*.sql", "**/auth/**", "**/security/**",
      ".github/workflows/**", "**/*.env*"
    ]
  },
  "skills": ["aip-conventions"],    // injected into every flow
  "externalSkills": { "allow": ["DietrichGebert/ponytail@ponytail-review"] },
  "commands": {                     // per-command overrides (model, skills, fixDelivery)
    "review": { "skills": ["aip-conventions", "ponytail-review"] },
    "pr":     { "fixDelivery": "pr" }
  }
}
```

> **`botMention` is a fixed command word, decoupled from the App's name.** It's
> matched literally against comment text — set it to whatever handle you want to
> type to summon the bot. It does NOT have to equal the installed App's name: the
> bot's *identity* (how its comments/commits appear) is derived automatically
> from the App token's `app-slug` at runtime, so you can rename or swap the App
> with no change here. Example: trigger `@agentproto-bot` while the App installed
> is "Ponytail Coder" → replies appear as `ponytail-coder[bot]`.
>
> Caveat: the **job-level gate** in `agent-command.yml` (`if:`) also hardcodes
> `@agentproto-bot`, because a workflow `if:` can't read this JSON. If you change
> `botMention`, update that gate string too (two places). Keeping the default
> `@agentproto-bot` as a stable convention avoids ever touching either.

### Auto-merge (opt-in)

The `auto-merge` job lets the bot close its own loop — once the agentic review
**APPROVES**, it flips on GitHub-native auto-merge so the PR merges itself when
all **required** checks pass. The merge *conditions* live in branch
protection / rulesets (required checks, required approvals); agentflow only
decides *when to arm* the auto switch.

**It is OFF by default.** Enable it either way:
- repo variable `AGENTFLOW_AUTOMERGE=true` (ops toggle), or
- `merge.auto: true` in this file (code-side toggle).

Optional gates: `merge.requireAck: true` holds the merge until a human adds the
`merge.ackLabel` (default `agentflow:ack`) to the PR; `merge.method` picks
squash/merge/rebase. Requires "Allow auto-merge" enabled in repo settings.

**Maintainer layer (`merge.maintainer: true`).** A further gate on top of the
auto switch: after APPROVED, a `maintainer` judge (`scripts/maintainer.mjs`)
decides **merge vs escalate-to-human** instead of merging blindly. Anything
critical — or matching `merge.alwaysEscalateGlobs` (migrations, auth/security,
secrets, CI, …) — is handed off: it @-tags `merge.escalateTo` and labels the PR
`needs-human-review` rather than arming the merge. The judge fails *safe* (any
error → escalate). Use this when you want autonomy for routine PRs but a human
in the loop for risky ones.

## Skills — `.github/agent-skills/*.md`

Markdown injected into the agent's system prompt. In-repo names resolve to
`<name>.md`; allow-listed `owner/repo@skill` refs are fetched at job time via
`npx skills`. See `.github/agent-skills/README.md`.

## Code layout

```
scripts/lib/agent-core.mjs   Anthropic loop · config · skills loader
scripts/lib/tools.mjs        developer toolbelt + buildToolset(names, ctx) + @groups
scripts/review-pr.mjs        auto/`/review` reviewer (thin)
scripts/apply-review.mjs     auto/`/fix` fixer, commit|pr delivery (thin)
scripts/agent-command.mjs    on-demand dispatcher (parses verb/@mention → flow)
```

A flow = a system prompt + a `buildToolset([...])` selection + a skill set. Add
a capability by adding a tool in `tools.mjs` and referencing it (or a `@group`)
from a flow.

## Secrets / vars (configure these)
- `secrets.OPENCODE_API_KEY_HODL`, `secrets.OPENCODE_API_KEY_WS03`,
  `secrets.OPENCODE_API_KEY`: Zen keys for the review and auto-fix lanes. The
  auto-fix lane takes the first key set: HODL, then WS03, then the base key. The
  review lanes rotate through a credential ladder that starts on the Go key
  (`OPENCODE_GO_API_KEY`, see below) and only then tries these Zen keys (primary
  lane: HODL, WS03, base; fallback lane: WS03, HODL, base). `OPENCODE_API_KEY_WS02` is no longer read. To change keys, update these
  secrets; no code change.
- `secrets.OPENCODE_GO_API_KEY_HODL` (optional): Go workspace key. In the
  review ladders it comes after `OPENCODE_GO_API_KEY` and the Zen keys; on the
  single-key `api-key` input of an `opencode-go/*` lane it is still read before
  `OPENCODE_GO_API_KEY`.
- `secrets.OPENCODE_GO_API_KEY`: Go subscription key (DeveloperWs003 workspace, its allowance ran out on 2026-12-11, so it is the last Go key read: `OPENCODE_GO_API_KEY_HODL`, then `OPENCODE_GO_API_KEY_WS01`, then this one). The Go keys form the FIRST rung of
  the review credential ladders (`credential-ladder` in ci.yml and
  agentic-review-manual.yml, as `OPENCODE_GO_API_KEY_DEFAULT`), ahead of the Zen
  keys, because the free Zen ids answer FreeUsageLimitError on every Zen key
  (2026-11-26). Also used by the other agent workflows (release notes, docs
  check). Not read by pr-fix.
- `secrets.ANTHROPIC_API_KEY`: legacy; no longer used by pr-review / pr-fix.
- `vars.BOT_APP_ID` + `secrets.BOT_APP_PRIVATE_KEY` — GitHub App; mints a token
  so the bot acts under its own identity with `contents`/`pull-requests` write.
  Falls back to `secrets.GITHUB_TOKEN` when absent.

## Required App permission grants

The harness code is complete; two surfaces need the GitHub App's permissions
widened in **Settings → GitHub Apps → (this app) → Permissions** before they
work live:

- **Discussions: Read & write** — for `discussion.yml` / the `discussion` tools
  (GraphQL `addDiscussionComment`). Also enable Discussions on the repo.
- **Wiki** — enable the repo wiki (Settings → Features → Wikis). The App token
  pushes to `<repo>.wiki.git` via `contents` write (already granted).

Everything else (review, fix, PRs, issues/triage, explain) runs on the
permissions already configured.
