import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `orchestration-tools.ts` (permissions_list, permissions_respond),
 * `permissions-tools.ts` and `permissions.ts` (permissions_explain),
 * `docs/cli/verbs/permissions.md` (CLI).
 */
export const permissionsToolDoc = defineToolFamilyDoc({
  family: "permissions",
  title: "Permissions: held requests and access decisions",
  summary:
    "List the tool permission requests parked by permission-hold sessions, approve or deny them, and ask which rule allows or refuses an action.",
  whenToUse: [
    "A session spawned with `permissionHold` is waiting for a decision on a tool call or a question.",
    "Find out why a message, drive, spawn or profile use was refused, and which rule decided.",
    "Answer a multi-field question an agent asked.",
  ],
  workflow: [
    "Call `permissions_list` (optionally with `sessionId`); an empty list means nothing is waiting.",
    "Read the request: `resolvedToolName` (the tool's own name, when the harness established it), `declaredToolName` (the name an OpenCode request declares: declared, not proved, never a basis for an approval), `toolName` (the title shown to a person, such as `Write new.txt`: not an identity), `rawInput`, `options`, `question`. Decide with the operator when the effect is not obvious.",
    "Call `permissions_respond` with the request `id` and `decision`, or `answers` for a question.",
    "Use `permissions_explain` to understand a refusal elsewhere; it never changes anything.",
  ],
  cliCommands: [
    {
      verb: "permissions",
      command: "agentproto permissions ls --json",
      note: "Twin of `permissions_list`; `approve|deny|answer <id>` map to `permissions_respond`, and `watch` auto-answers by tool pattern. No CLI for `permissions_explain`.",
    },
  ],
  seeAlso: ["approvals", "ap-approvals"],
  tools: {
    permissions_list: {
      effect: "read",
      examples: [
        {
          label: "Everything waiting",
          args: {},
          outcome: "Returns `{ permissions }`; each has `id`, `sessionId`, `adapter`, `toolName` (a title), `resolvedToolName` (when established), `rawInput`, `options`, `ageMs`.",
        },
        {
          label: "One session, full rows",
          args: { sessionId: "<session-id>", full: true },
          outcome: "Also returns the ACP `text` line, `_meta` and `toolCallId`.",
        },
      ],
      returns: "`permissions[].id`, taken by `permissions_respond`.",
      pitfalls: [
        "Only sessions spawned with `permissionHold` park requests; otherwise the daemon answers them itself.",
        "`rawInput` has the harness's own shape (for a shell tool, the command string): do not assume a stable schema.",
        "A scoped caller sees only requests from sessions in its own subtree.",
      ],
    },
    permissions_respond: {
      effect: "write",
      examples: [
        {
          label: "Allow once",
          args: { id: "<permission-id>", decision: "approve" },
          outcome: "The agent's turn resumes with an allow option.",
        },
        {
          label: "Deny with a redirect",
          args: { id: "<permission-id>", decision: "deny", feedback: "Do not delete; archive it instead." },
          outcome: "The agent gets a reject outcome; adapters that support it fold `feedback` into the resume data.",
        },
        {
          label: "Answer a question with several fields",
          args: { id: "<permission-id>", answers: { language: { selected: ["ts"] }, notes: { text: "keep it short" }, confirm: { value: true } } },
          outcome: "Submits the question; keys are the field ids of `question.fields`.",
        },
      ],
      returns: "The chosen outcome; an unknown or already resolved `id` is a `not_found` error.",
      pitfalls: [
        "Pass `decision` or `answers`; an explicit `optionId` wins over the decision mapping.",
        "`scope: \"always\"` picks an allow-always option when one is offered, which lets the agent repeat that tool call without asking again.",
        "A scoped caller can resolve only requests of its own subtree; others answer `not_found`.",
        "By default only the owner answers: a call with no operator proof is refused with `operator_proof_required` (`defaults.identity.anonymousOperator`).",
        "An agent session with no delegation is refused with `not_delegated`. An orchestrator answers inside its own subtree as a delegated answer: it resolves the harness request, signs nothing. Once a producer links an engine approval to a request (not the case yet), that approval is cancelled with reason `delegated` and the `approval:cancelled` audit event names the delegating session; until then the answer only resolves the harness request. Every such answer, by an orchestrator or the operator, leaves an unsigned `approval.delegated` audit line (subject, delegate, scope, time, cancelled approvals, possibly none). This tool never signs an approval; a human decides through an approval channel and can still take over.",
      ],
      humanGate: {
        when: "approving a request that runs a command or changes state, unless the operator already told you to allow it",
        action:
          "The operator decides, in their own words or with `agentproto permissions approve <id>`. Pass their decision here; do not approve on the agent's behalf.",
      },
    },
    permissions_explain: {
      effect: "read",
      examples: [
        {
          label: "May I message that session?",
          args: { action: "session.message", sessionId: "<session-id>" },
          outcome: "Returns `{ ok, principal, decision, action }`; `decision` names the rule that allowed or refused.",
        },
        {
          label: "Why was a drive refused, as another session",
          args: { action: "session.drive", sessionId: "<session-id>", asSessionId: "<caller-session-id>", tool: "agent_kill" },
          outcome: "Explains the `session:control` decision for that principal and drive tool.",
        },
        {
          label: "May this session use a profile?",
          args: { action: "auth.profile.use", profile: "team-primary" },
          outcome: "Explains the profile gate for the caller.",
        },
        {
          label: "What would the agent x tool rules say?",
          args: { target: "app:crm/send_mail" },
          outcome: "Returns `{ ok, target, policy, source }`: the verdict (`allow`, `notify`, `ask` or `deny`; `notify` lets the call through only once a notice is written, else asks, and approves nothing), the rule, the reason, the responders and whether the sealed rules, a stricter unsealed rule or today's path answered. Nothing is enforced from this answer yet.",
        },
        {
          label: "What would the gate say for this agent?",
          args: { target: "app:crm/send_mail", agent: "drafter" },
          outcome: "Returns `{ ok, target, preview }`: the gate's own answer (`pass`, `refuse`, `ask` or `path`; a `pass` with `notice: true` is a `notify`: the call would go through and leave a notice, which nothing shows yet) for the agent named, read as proved and launched by nobody, with `assumed`, `notForeseen` and `noOwnRule` (`true`, `false`, or `\"unknown\"` when the rules could not be read in full). A note that the answer is the common one is added only when it is known that no rule names the agent. It reads the configuration, the seal and the journal the way the daemon's gate does: a corrupt or vanished seal, or an unreadable configuration, gives `ask`, as it does for a call. Nothing is opened, remembered, counted or written.",
        },
        {
          label: "Read the sealed rules",
          args: { rules: true },
          outcome: "Returns `{ ok, provenance, layers, rules, handWritten, reports, state }`: one row per sealed rule (layer, target, verdict: `allow`, `notify`, `ask` or `deny`, responders, exception; responders and exception have no effect on a `notify`), the author, channel and date of the seal for the whole block (`author` and `writtenAt` per rule are `unknown`; an entry of a list has `listed`, a conditional one `when`, and one that cannot be read `rejected`, its `verdict` then being only what its calls get at least: `ask`, or `deny` when it says so), the rules written by hand outside the seal, apart, each with its real effect (`effectKind`: none, ask, deny or ignored; a hand-written `notify` is `none`, never applied; the responders and exceptions written on such a rule are not shown, the gate ignores them), and `state` (an unreadable configuration or a vanished seal, in words).",
        },
      ],
      returns: "`decision` and the `action` description; with `target`, `policy` and `source` instead, and an `identity` block: `{ identified: false, reason }`, or `{ identified: true, operator, proved }` with `unprovedBecause` (`launched_without_proof` or `predates_proof`) when the operator was not proved at launch.",
      pitfalls: [
        "It uses the same `decide()` the daemon enforces with, but a decision marked `authoritative: false` is for an action not yet routed through it.",
        "`asSessionId` must be yourself or a descendant, except for the operator; otherwise `forbidden_as_session`. " +
          "`rules: true` (the sealed rules, one row each) and `agent` (a preview for an agent name, with `target`) are read-only and the operator's lens: a caller with no session. An app call (a call token and no session) is refused (`forbidden_app_caller`); a session gets `forbidden_rules_view` for the view and may name only its own agent (`forbidden_agent`). Giving any other parameter with `rules`, or one the preview ignores with `agent`, is `invalid_input`. The preview does not know a real session's launchers, inherited refusals, scope, settings, approvals already given or `hooks.json`: `notForeseen` lists them.",
        "Give `action` or `target`, not both. With `target`, `matchString`, `shell`, `category` and `toolInput` describe the call; `policy.source` is `current-path` when no rule applies and the call keeps the path it follows without rules. A `deny`, `ask` or `notify` also plays on the command a part really runs (an `allow` never does): `policy.reading` gives `text`, `via` and `doubtful`, and a doubtful `deny` is a question for a person. A native line given to a harness only applies if the harness asks the question, under another writing of a command too. A pattern may hold a list of rules, and only an entry of a list carries `when`, read as `true`, `false` or `unknown`. The daemon computes no fact yet, so every condition is `unknown`: that `allow` or `notify` does not apply, that `ask` or `deny` asks (a `deny` under `exception: none` stays `deny`).",
        "For an agent whose operator was not proved at launch, the `allow` written for its own agent is read as not written, and so is its `notify` unless it makes the result stricter: `policy.ignoredOwnAllow` lists those rules and `source` says why; its `ask` and `deny` still apply.",
        "`tool` applies to `session.drive` only and defaults to `agent_prompt`; its values are `agent_prompt`, `agent_interrupt`, `agent_kill`, `session_restart`, `session_continue_fresh`.",
      ],
    },
  },
})
