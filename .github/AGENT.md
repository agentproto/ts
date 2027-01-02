# Agent harness

The repo ships an AI agent that reviews PRs, fixes review comments, opens PRs,
and answers questions. Driven by GitHub Actions + agentproto's agent lanes.
The automatic review, the auto-fix and the manual review run on **free models
only**, from one ordered list (see "Review lanes"). The on-demand comment
commands and the other agent workflows are not covered by that list.

## Review lanes

An ordered list of `<provider>/<model>@<SECRET_NAME>`; the first entry that
posts a review wins, and a capped key moves to the next one. When every
entry fails the PR waits: these lanes never move to a billed model.

`opencode/<model>@no-key` declares a lane that runs without a credential (the
free Zen models answer without one, under a limit of their own). Only the word
`no-key` does that. A named secret that is unset or empty is an error annotation
on the job, the footer says `secret not set`, and that entry is skipped; an
unknown secret name fails the step. The log of a failed lane shows the
provider's own error when it gave one. A Go lane is cut after about a minute when the
provider answers nothing. A lane that stops
before it posts its review never counts as one.

1. The repo variable `AGENT_REVIEW_LANES` (entries separated by spaces, commas or new lines).
2. When it is unset, `reviewLanes.list` of `.github/agentic-review.json`, read from the base branch.

```bash
gh variable set AGENT_REVIEW_LANES -R agentproto/ts --body \
  "opencode/deepseek-v4.1-flash-free@OPENCODE_API_KEY_WS001 opencode-go/iceman-contributor-free@OPENCODE_GO_API_KEY"
gh variable delete AGENT_REVIEW_LANES -R agentproto/ts   # back to the file
```

A billed or malformed entry fails the step and names the entry
(`scripts/review-lanes.mjs`), and so does a billed model in the review presets,
the sandbox placement or a `commands.*.reviewerModel` override, and a harness other than
OpenCode on a review preset or a `commands.*` override (`reviewerAdapter`, `cloud`). The footer of an
automatic review shows the model, the secret name and `free`; the manual review
does not stamp a footer, and its `claude-cloud` backend is a separate opt-in
smoke test outside this list. Until the base branch has `reviewLanes`, the
checkout's list is read (with a warning). `AGENT_REVIEW_MODEL` and
`AGENT_ALLOWED_METERED_MODELS` are not read by these lanes.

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
- The secrets named by the review lane list: `OPENCODE_API_KEY_WS001`,
  `OPENCODE_API_KEY_WS03`, `OPENCODE_API_KEY`, `OPENCODE_API_KEY_HODL`,
  `OPENCODE_GO_API_KEY`, `OPENCODE_GO_API_KEY_WS01`, `OPENCODE_GO_API_KEY_HODL`.
  An unset one is skipped. Go keys run only free `opencode-go/*` ids in these
  lanes. Other agent workflows (release notes, docs check, conformance) still
  read some of these keys for their own models.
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
