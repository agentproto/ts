// Entry-based handle for the agentproto-run lane's PR review gate.
// Replaces the hand-rolled scripts/review-pr.mjs with an agentproto-driven
// claude-code session that posts reviews and writes changesets directly.
//
// The command-AGNOSTIC sandbox machinery (placement spec, Phase-0 bootstrap,
// gh-free REST delivery recipes, hard rules) is factored into
// `../lib/sandbox-agent.mjs`, shared with the `agent-verb` workflow (/pr,
// /fix) — this entry only owns the REVIEW prompt and its delivery choice.

import {
  adapterFor,
  bootstrapBlock,
  changesetRulesBlock,
  ghPostReviewLines,
  hardRulesBlock,
  restPostReviewBlock,
  reviewerModelFor,
  reviewerPlacementFor,
  reviewerTurnRetryFor,
  sandboxRefFor,
  workspaceCwdFor,
} from "../lib/sandbox-agent.mjs"

// placement "local" is always a HOST spawn on the CALLER's daemon, in the
// caller's cwd — regardless of what reviewConfig says. This is a deliberate
// second line of defense: the daemon caller (scripts/agentflow/primitives/
// review.mjs#reviewViaDaemon) already strips reviewerSandbox / reviewerPlacement
// before sending reviewConfig, but this step must not depend on that — a
// mis-scoped or stale reviewConfig reaching here must never accidentally route
// a "local" run through a sandbox (something a dev's own daemon has no way to
// provision) or hand it the CI lane's paid-model fallback.
const isLocal = (bindings) => bindings?.input?.placement === "local"

// The ordered placement ladder (reviewerPlacement): computer fleet, then e2b,
// then the paid model on the fleet, reordered by the owner-controlled
// AGENT_REVIEW_PLACEMENT repo variable (e.g. `e2b` = e2b first).
// undefined ⇒ no ladder configured.
const placementLadder = (bindings) =>
  isLocal(bindings) ? undefined : reviewerPlacementFor(bindings?.input?.reviewConfig, "review")

// A single-sandbox declaration (reviewerSandbox) is only consulted when there
// is no ladder: `placement` and `sandbox` are mutually exclusive on a spawn.
const sandboxRef = (bindings) =>
  isLocal(bindings) || placementLadder(bindings) !== undefined
    ? undefined
    : sandboxRefFor(bindings?.input?.reviewConfig, "review")

const inSandbox = (bindings) => placementLadder(bindings) !== undefined || sandboxRef(bindings) !== undefined

// The three delivery placements a review step can run under:
//   - "host"    — CI runner checkout, `gh` CLI already authenticated.
//   - "sandbox" — ephemeral e2b clone, no `gh`, curl-REST delivery.
//   - "local"   — a dev's own pre-push gate: no PR, no GitHub call at all;
//     the agent's job ends at printing a structured verdict for the caller
//     to parse (the caller drives this over the LOCAL daemon — see
//     scripts/agentflow/README.md for the current single-shot gate this
//     placement is meant to eventually replace).
const placementFor = (bindings) => {
  if (bindings?.input?.placement === "local") return "local"
  return inSandbox(bindings) && Boolean(bindings?.input?.repo) ? "sandbox" : "host"
}

// The single JSON shape a "local" run must emit as its FINAL message — no
// markdown fences, no prose around it, so a caller can `JSON.parse` the tail
// of the session's own output without an LLM-shaped extraction step.
const LOCAL_VERDICT_SHAPE =
  '{ "conclusion": "approve" | "request_changes", "summary": "one-line verdict", "findings": [{ "severity": "high|medium|low", "file": "path", "note": "what + why" }] }'

// How to post the review — the ONE Phase-2 posting instruction, switched on
// placement so the sandbox path never references the absent `gh` CLI, and
// the local path never references GitHub at all.
const postReviewInstruction = (placement, prNumber, repo, headSha) => {
  if (placement === "local") {
    return [
      `   Do NOT call \`gh\` or \`curl\` — this is a LOCAL run, there is no PR to post to.`,
      `   Emit your verdict as the LAST thing you output: a single JSON object matching this shape, with nothing before or after it (no markdown fences, no prose):`,
      `   \`${LOCAL_VERDICT_SHAPE}\``,
    ].join("\n")
  }
  return placement === "sandbox"
    ? restPostReviewBlock({ repo, prNumber, headSha })
    : (ghPostReviewLines({ repo, prNumber, headSha }) ?? [
        `   Run (the flag must match your verdict deterministically):`,
        `   \`\`\`bash`,
        `   gh pr review ${prNumber} --approve --body "<your review markdown>"`,
        `   \`\`\``,
        `   Use \`--approve\` when your verdict is approve (low-severity findings stay under an approve).`,
        `   Use \`--request-changes\` ONLY for real correctness problems (bugs, broken contracts, security).`,
        `   NEVER use \`--comment\` for a final verdict - GitHub does not count it as an approval.`,
      ]).join("\n")
}

// Changeset delivery, switched on placement: the host lane's checkout is the
// CI workspace (the job commits it); a sandbox clone is ephemeral AND must not
// push (moving the PR head mid-turn races the dedupe gates in ci.yml), so the
// box hands the file over as a marked PR comment that the host "Commit
// changeset" step materializes after the gates. A local run writes nothing.
const changesetDeliveryInstruction = (placement, prNumber, repo) =>
  placement === "sandbox"
    ? [
        `   Sandbox delivery: do NOT commit and do NOT push — the box must never move the PR head (a mid-turn push races the CI dedupe gates and produces duplicate reviews). Heal any guessed package name, then hand the file to CI as a PR comment; the host job commits it AFTER the review gates:`,
        `   \`\`\`bash`,
        `   node scripts/check-changesets.mjs --fix || true   # heal a mis-scoped name (e.g. @agentproto/vscode → agentproto-vscode) BEFORE it is handed over`,
        `   node -e 'const fs=require("fs");const p=".changeset/pr-${prNumber}-agentic.md";const body="<!-- agentic-changeset:"+p+" -->\\nProposed changeset (not committed by the reviewer; CI commits it after the review gates):\\n\\n\`\`\`md\\n"+fs.readFileSync(p,"utf8").replace(/\\n?$/,"\\n")+"\`\`\`\\n";fs.writeFileSync("changeset-comment.json",JSON.stringify({body}))'`,
        `   curl -sS -X POST -H "Authorization: Bearer \${GITHUB_TOKEN}" -H "Accept: application/vnd.github+json" \\`,
        `     "https://api.github.com/repos/${repo}/issues/${prNumber}/comments" --data @changeset-comment.json`,
        `   \`\`\``,
        `   If the POST fails, retry once; never fail the review over changeset delivery.`,
      ].join("\n")
    : ""

const reviewPrompt = (bindings) => {
  const {
    prNumber,
    baseRef = "main",
    repo = "",
    reviewConfig = {},
    lastReviewedSha = "",
    priorReviewBody = "",
  } = bindings.input
  const cfg = {
    blocking: true,
    botMention: "@agentproto-bot",
    maxReviewTurns: 50,
    merge: { alwaysEscalateGlobs: [] },
    ...reviewConfig,
  }

  const escalateGlobs = cfg.merge?.alwaysEscalateGlobs || []
  const escalateNote =
    escalateGlobs.length > 0
      ? `If the PR touches any of these paths, be extra careful and flag risks explicitly, but review normally — merge-time escalation handles final approval: ${escalateGlobs.join(", ")}`
      : ""

  const placement = placementFor(bindings)
  const sandboxed = placement === "sandbox"
  const local = placement === "local"

  // Incremental review: the reviewer has already reviewed this PR through
  // `lastReviewedSha` (resolved host-side in ci.yml — the e2b box has no gh).
  // On the first review it's empty; a defensive "HEAD" guard avoids a no-op
  // range if the host ever passes the head sha itself.
  const incremental = Boolean(lastReviewedSha) && lastReviewedSha !== "HEAD"
  const incrementalBlock = incremental
    ? [
        `## Incremental review (IMPORTANT)`,
        ``,
        `You have ALREADY reviewed this PR through commit \`${lastReviewedSha}\`. New commits have been pushed since.`,
        `- Review the INCREMENT: \`git diff ${lastReviewedSha}...HEAD\` — this is what you have not seen yet.`,
        `- Use the full \`git diff origin/${baseRef}...HEAD\` ONLY for context (understanding call-sites), not to re-raise findings on unchanged lines.`,
        `- Do NOT repeat findings you already made that are unaffected by the new commits. If a prior finding is now RESOLVED by the increment, briefly acknowledge it. If still OPEN and still relevant, restate it concisely (one line) so the verdict stays honest.`,
        `- If the increment is trivial or purely addresses your prior feedback, APPROVE with a short note.`,
        priorReviewBody && priorReviewBody.trim()
          ? [``, `Your previous review (for reference — do not repeat verbatim):`, ``, `<<<PRIOR_REVIEW`, priorReviewBody.trim(), `PRIOR_REVIEW`].join("\n")
          : ``,
        ``,
      ].join("\n")
    : ""

  const actPhase = local
    ? [
        `## Phase 2: Report`,
        ``,
        `1. **EMIT THE VERDICT** (mandatory — this is your only output):`,
        postReviewInstruction(placement, prNumber, repo, bindings.input.headSha),
        `   Every finding needs a \`file\` and a one-line \`note\` explaining what + why. Use "request_changes" only for real correctness problems (bugs, broken contracts, security) — simplifications are "low" findings under "approve".`,
        `   Do NOT write to \`.changeset/\` — a local run has no PR to attach a changeset to.`,
      ].join("\n")
    : [
        `## Phase 2: Act (in this order)`,
        ``,
        `1. **POST THE REVIEW FIRST** (mandatory — do this before anything else):`,
        postReviewInstruction(placement, prNumber, repo, bindings.input.headSha),
        `   The review body must follow this format:`,
        ``,
        `   \`\`\`markdown`,
        `   ## Summary`,
        `   [1-3 sentence overview]`,
        ``,
        `   ## Changeset`,
        `   [Table: package | bump | reason]`,
        ``,
        `   ## Findings`,
        `   ### [Category]`,
        `   - [finding with file:line]`,
        ``,
        `   ## Verdict`,
        `   [LGTM ✅ / Changes needed ❌ / Observations 💬] — [rationale]`,
        `   \`\`\``,
        ``,
        `   Do NOT add a signature or footer — the CI runner stamps a deterministic`,
        `   \`${cfg.botMention}\` provenance footer (session id, cost, run) onto your`,
        `   posted review automatically. Just write the review body above.`,
        ``,
        `2. **Write a changeset** if the PR touches published packages:`,
        `   Run \`node scripts/list-changed-packages.mjs\` — it prints the EXACT`,
        `   \`package.json\` name of every workspace package this PR changed, one per`,
        `   line. Use those names VERBATIM as the changeset keys; do NOT infer or`,
        `   re-scope them. In particular the VS Code package is \`agentproto-vscode\``,
        `   (unscoped), NOT \`@agentproto/vscode\` — inventing the scoped form is not a`,
        `   real package and breaks every Release. If the script prints nothing, no`,
        `   workspace package changed → no changeset.`,
        `   If \`git diff --diff-filter=A --name-only origin/main...HEAD -- '.changeset/*.md'\` lists changesets`,
        `   that already declare EVERY one of those packages, write no changeset at all (a second one only duplicates the release note).`,
        `   Then write a changeset file to \`.changeset/pr-${prNumber}-agentic.md\` with the format:`,
        ``,
        `   \`\`\`yaml`,
        `   ---`,
        `   "package-a": minor`,
        `   "package-b": patch`,
        `   ---`,
        ``,
        `   Description of the change (one paragraph per package is fine).`,
        `   \`\`\``,
        ``,
        `   ONE frontmatter block listing EVERY package, never one \`---\` block per`,
        `   package: changesets reads only the first block, so packages in later`,
        `   blocks are silently never bumped (pr-1505 shipped exactly that).`,
        ``,
        changesetRulesBlock(),
        ``,
        changesetDeliveryInstruction(placement, prNumber, repo),
        `3. If you requested changes (REQUEST_CHANGES), note that fixes are applied only on request (\`/fix\`) or when the PR opted into auto-fix (label \`agentflow:autofix\`); write the review so it is actionable either way.`,
      ].join("\n")

  return [
    `You are an expert code reviewer for the @agentproto/ts monorepo — a TypeScript implementation of open agent standards (AIPs).`,
    ``,
    local
      ? `Your job: review the current branch diff (\`git diff origin/${baseRef}...HEAD\`) and return a structured verdict — this is a LOCAL pre-push check, there is no PR and nothing to post.`
      : `Your job: review PR #${prNumber} and post a structured GitHub review.`,
    ``,
    sandboxed ? bootstrapBlock({ repo, baseRef, prNumber, defaultTools: true }) : "",
    `## Config (from .github/agentic-review.json)`,
    `- blocking: ${cfg.blocking} — the gate job will fail if you request changes.`,
    `- maxReviewTurns: ${cfg.maxReviewTurns} — this session should finish well within that.`,
    `- botMention: ${cfg.botMention} — the runner stamps this as a provenance footer; do not add it yourself.`,
    escalateNote,
    ``,
    incrementalBlock,
    `## Phase 1: Analyze`,
    ``,
    `1. Run \`git diff origin/${baseRef}...HEAD\` to see what changed.`,
    `2. Use read_file and search (grep / rg) to follow references, check call-sites, and understand context.`,
    `3. Identify: correctness issues, type safety, AIP alignment, test coverage, and whether a changeset is needed.`,
    ``,
    actPhase,
    ``,
    hardRulesBlock({
      sandboxed,
      extra: [
        `- Keep exploration tight — posting the review is the most important action.`,
        `- If the PR is trivial (e.g. only CI changes, only docs), approve quickly with a brief comment.`,
        ...(escalateGlobs.length > 0
          ? [
              `- If the PR touches sensitive paths (migrations, auth, security, workflows, env files), be extra careful and request changes if anything looks off.`,
            ]
          : []),
      ],
    }),
  ]
    .filter(Boolean)
    .join("\n")
}

export default {
  name: "Agentproto PR Review",
  id: "agentproto-pr-review",
  description:
    "Agentic PR reviewer that reads the diff, writes an accurate changeset, and posts a structured review (APPROVE / REQUEST_CHANGES / COMMENT). Driven by the configured reviewerAdapter over the agentproto daemon.",
  version: "0.1.0",
  inputs: {
    placement: {
      type: "string",
      description:
        "Delivery placement: \"host\" (gh CLI, default) | \"sandbox\" (inferred from reviewConfig.reviewerPlacement / reviewerSandbox + repo) | \"local\" (no PR, no posting — emit a structured verdict as the final message).",
      default: "host",
    },
    prNumber: {
      type: "number",
      description: "The pull request number to review. Unused (may be 0) when placement is \"local\".",
      default: 0,
    },
    baseRef: { type: "string", description: "Base branch ref.", default: "main" },
    repo: { type: "string", description: "owner/repo slug — required for the sandbox bootstrap clone.", default: "" },
    lastReviewedSha: { type: "string", description: "SHA the reviewer last posted a review against; empty on first review.", default: "" },
    priorReviewBody: { type: "string", description: "The markdown body of the reviewer's prior review, for continuity.", default: "" },
    githubToken: { type: "string", description: "GitHub token for posting reviews." },
    anthropicApiKey: { type: "string", description: "Fallback API key (not used by this workflow, but passed for compatibility)." },
    reviewConfig: { type: "object", description: "Parsed .github/agentic-review.json config.", default: {} },
  },
  outputs: {
    conclusion: { type: "string", description: "approved | changes_requested | comment" },
    reviewBody: { type: "string", description: "The markdown review body posted." },
    changesetWritten: { type: "boolean", description: "Whether a changeset was written." },
    error: { type: "string", description: "Error message if the review failed." },
  },
  steps: [
    {
      id: "review",
      kind: "agent",
      // Adapter is configurable via .github/agentic-review.json
      // (reviewerAdapter). Defaults to claude-code but that adapter drives the
      // Claude Code CLI, which no-ops headless in CI ("Authentication
      // required" / empty turn) — claude-sdk (SDK-based) authenticates headless.
      adapter: (b) => adapterFor(b?.input?.reviewConfig, "review"),
      // Model id override (reviewerModel in .github/agentic-review.json) —
      // same selector semantics as `adapter`; undefined ⇒ adapter default.
      model: (b) => reviewerModelFor(b?.input?.reviewConfig, "review"),
      // Single-sandbox placement (reviewerSandbox, e.g. "e2b"): the daemon-internal
      // spawn failure on the CI runner does not reproduce inside a sandbox —
      // the box's OWN daemon spawns the adapter (proven via agent_start
      // sandbox:"local", 5/6 adapters green). undefined ⇒ host spawn.
      sandbox: sandboxRef,
      // Placement ladder (reviewerPlacement): rungs tried in order, the first
      // box that places and passes its preflight hosts the session. Exclusive
      // with `sandbox` above (this step sets at most one).
      placement: placementLadder,
      // Graceful answer to a free-tier cap (reviewerTurnRetry): the SAME
      // session switches model instead of failing the review. Shared with the
      // supervised review/fix steps through lib/sandbox-agent.mjs.
      turnRetry: (b) => (isLocal(b) ? undefined : reviewerTurnRetryFor(b?.input?.reviewConfig, "review")),
      // A remote box can't see the runner's checkout path — land in the box
      // workspace and let the Phase 0 bootstrap clone the repo there. Same
      // "local" override as sandboxRef above — undefined ⇒ run in the
      // caller's own cwd (its already-checked-out worktree).
      cwd: (b) =>
        isLocal(b)
          ? undefined
          : placementLadder(b) !== undefined
            ? "/home/user"
            : workspaceCwdFor(b?.input?.reviewConfig, "review"),
      prompt: reviewPrompt,
    },
  ],
}
