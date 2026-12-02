/**
 * `agent_start`'s input shape, extracted so every caller that lowers to an
 * `agent_start` call validates against the SAME definition: the MCP tool
 * itself (agent-tools.ts), a cron `kind:"agent"` action
 * (orchestration-tools.ts / cron-scheduler.ts) and an AIP-41 routine
 * `target.agent` (routine-registrar.ts). A new field added here works in all
 * three with no extra code.
 *
 * Field descriptions here are deliberately short — the contract, not the
 * manual. Full detail (edge cases, cross-field interactions, examples) lives
 * in `docs/mcp-tools/agent_start.md`, one `##` section per field, fetched on
 * demand via `tool_help {name:"agent_start", topic:"<field>"}`.
 */

import { z } from "zod"
import { jsonTolerant } from "./json-tolerant.js"
import { turnRetryInputSchema } from "./turn-retry-policy.js"
import { modelPolicyInputSchema } from "./model-policy.js"
import { clerkHooksInputSchema } from "@agentproto/clerk"
import { sandboxSpecWithReuseSchema } from "./sandbox-spec-schema.js"
import { sandboxCheckpointOverrideSchema } from "./sandbox-checkpoint-schema.js"
import { placementInputSchema } from "./placement-ladder.js"
import {
  attachFieldSchema,
  commandSandboxSchema,
  contextContinuityInputSchema,
  promptInputSchema,
} from "./spawn-field-schemas.js"
import { decodeWhsecSecret } from "./webhook-egress/signing.js"
import { opaqueSchema } from "./tool-schema-opaque.js"

/** MCP clients commonly stringify scalar arguments ("true"/"false"/"42").
 *  These coercers let a flag work whether the client sends a real JSON
 *  boolean/number or its string form — avoids opaque "expected boolean,
 *  received string" validation errors over the wire. */
export const mcpBool = z.preprocess(
  v => (v === "true" ? true : v === "false" ? false : v),
  z.boolean(),
)
export const mcpPositiveNumber = z.preprocess(
  v => (typeof v === "string" && v.trim() !== "" ? Number(v) : v),
  z.number().positive(),
)

/** `Details: tool_help {name:"agent_start", topic:"<field>"}` — shared
 *  suffix so every field's pointer stays byte-identical. */
const help = (field: string) => `Details: tool_help {name:"agent_start", topic:"${field}"}`

/** Opaque nested field (real validation + parsed output kept) — see
 *  tool-schema-opaque.ts. */
const opaque = <T extends z.ZodTypeAny>(real: T) => opaqueSchema(real)

/**
 * ONE MCP-server-mount entry — the shape both `agent_start.mcpServers` (below)
 * and the restart-override paths (`session_restart` MCP verb + the
 * `POST /sessions/:id/restart` route, via {@link mcpServerMountsOverrideSchema})
 * validate against, so they can't drift.
 */
export const mcpServerMountEntrySchema = z.object({
  name: z.string().min(1),
  transport: z.enum(["stdio", "http", "sse"]),
  ref: z.string().optional(),
  headers: z
    .record(z.string(), z.string())
    .optional()
    .describe("Static HTTP headers for `http`/`sse` transports. Ignored for `stdio`."),
  credentialRef: z
    .string()
    .optional()
    .describe(
      "Brokered credential resolved into `headers` at mount time (wins on " +
        "collision with `headers`); the secret never lives in env/config."
    ),
  args: z
    .array(z.string())
    .optional()
    .describe("`stdio` only: argv passed to the `ref` command."),
  env: z
    .record(z.string(), z.string())
    .optional()
    .describe("`stdio` only: extra environment for the launched server."),
})

/**
 * A full mcpServers list for a RESTART override. Every entry must carry a
 * `ref` (the transport's URL or command — an entry without one would mount a
 * broken server the agent can never call); fail-loud instead.
 */
export const mcpServerMountsOverrideSchema = z
  .array(mcpServerMountEntrySchema)
  .superRefine((entries, ctx) => {
    entries.forEach((entry, i) => {
      if (entry.ref === undefined) {
        ctx.addIssue({
          code: "custom",
          message:
            `mcpServers[${i}] ("${entry.name}", ${entry.transport}) requires a ` +
            "`ref` — the URL the `http`/`sse` mount points at, or the command " +
            "a `stdio` mount launches. An entry without one cannot be mounted.",
          path: [i, "ref"],
        })
      }
    })
  })

export const agentStartInputShape = {
  harness: z
    .string()
    .min(1)
    .optional()
    .describe(
      `Harness slug (e.g. 'claude-code', 'hermes'); omit when \`presetId\` supplies one.`
    ),
  adapter: z
    .string()
    .min(1)
    .optional()
    .describe(
      `Deprecated alias of \`harness\` (same values); removed in the next major of @agentproto/runtime. Using it adds a warning.`
    ),
  presetId: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Saved spawn preset id (`agentproto preset list`); explicit fields on this call override it."
    ),
  workspaceSlug: z
    .string()
    .optional()
    .describe(
      "Workspace slug (`agentproto workspace list`) resolved to a path; with `sandbox` its remote is cloned into the box."
    ),
  cwd: z
    .string()
    .optional()
    .describe(
      `Absolute path to spawn in; wins over \`workspaceSlug\`.`
    ),
  prompt: opaque(promptInputSchema)
    .optional()
    .describe(
      `Optional initial prompt — spawns and dispatches it in one call. Plain string or content-block array. ${help("prompt")}`
    ),
  label: z
    .string()
    .optional()
    .describe("Free-text label shown in `agent_sessions_list` and the UI. When a session spawns the child, it is also stamped as the child's `label:` address unless the policy is \"operator\" (see `labelAddressing`)."),
  labelAddressing: z
    .enum(["open", "tree", "operator"])
    .optional()
    .describe(
      "Who may reach this session by name (`label:<x>`): \"tree\" (default `defaults.messaging.labelAddressing`) = a family name for the parent and siblings only, unique in the family; \"open\" = anyone, no uniqueness check; \"operator\" = only an operator-stamped label.",
    ),
  mode: z
    .string()
    .optional()
    .describe(
      `Manifest-declared mode id (AIP-45); adapters without \`modes\` reject any value.`
    ),
  origin: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Source label for this spawn (codex, cowork, vscode, cron, …) — descriptor-only."
    ),
  parentSessionId: z
    .string()
    .min(1)
    .optional()
    .describe(
      `Parent-lineage hint: nest this spawn under that session; ignored through the scoped gateway.`
    ),
  parent: z
    .string()
    .regex(/^(?:cc:)?[A-Za-z0-9._-]{1,128}$/)
    .optional()
    .describe(
      "Declared parent for a caller the daemon cannot identify (Claude Code on a static MCP URL): " +
        "`cc:<session_id>` or a live session id. The child's `message_parent` then reports to it. " +
        "Declared, not proven (same trust as `replyTo`). Also accepted, as `cc:<session_id>` only, from the shared "+
        "unverified `claude-desktop` identity (Claude Desktop MCP entries): pass your own Claude Code session id " +
        "(hook payload `session_id`) so follow-ups wake you. Refused for any other call that carries an identity."
    ),
  succeeds: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Lineage handover: declare this NEW session the SUCCESSOR of that session id. " +
        "Its LIVE children are re-parented onto this session (drive rights + message_parent " +
        "routing follow), and this session takes the replaced row's place in the spawn tree. " +
        "Only the human operator, the replaced session itself, or the session that owns it " +
        `may declare it. ${help("succeeds")}`
    ),
  attach: jsonTolerant(opaque(attachFieldSchema))
    .optional()
    .describe(
      `Parent-attach override, mirrors \`worktree\`. \`false\` = independent root. ${help("attach")}`
    ),
  boardId: z
    .string()
    .min(1)
    .optional()
    .describe(
      `Task-board pin for the child (\`meta.boardId\`), resolved before parent-lineage.`
    ),
  idempotencyKey: z
    .string()
    .min(1)
    .optional()
    .describe(
      `Retried call with the SAME key+adapter+cwd within ~10min returns the SAME session.`
    ),
  dedupe: mcpBool
    .optional()
    .describe(
      `Override implicit dedup-by-\`label\`: \`false\` opts out, \`true\` forces it.`
    ),
  permissionHold: mcpBool
    .optional()
    .describe(
      "Hold ACP permission requests in the cross-session inbox instead of auto-answering. ACP only."
    ),
  notifyParentOnCrash: mcpBool
    .optional()
    .describe(
      `Notify this session's parent in-band if it later crashes. Default true for an executor with a declared or attached parent, false otherwise; pass false to opt out.`
    ),
  sentinel: mcpBool
    .optional()
    .describe(
      `Set false to opt this spawn out of sentinel auto-link.`
    ),
  allowSharedCwd: mcpBool
    .optional()
    .describe(
      "Acknowledge running in place in a shared working tree: the parent's dirty tree for a nested spawn, or the primary checkout of a git repo (see config `worktrees.sharedCheckout`). Silences the warning / the guard. Default false."
    ),
  keepAlive: mcpBool
    .optional()
    .describe(
      "Exempt this session from the idle-reaper. Default false; toggle later with `session_set_keepalive`."
    ),
  options: jsonTolerant(
    opaque(
      z.record(z.string(), z.union([z.boolean(), z.number(), z.string()])),
    )
  )
    .optional()
    .describe(
      `Manifest-declared option id → value map (AIP-45); validated against each option's declared type. ${help("options")}`
    ),
  skills: jsonTolerant(z.array(z.string()))
    .optional()
    .describe(
      `Normalized skill ids (e.g. ['agentproto']). REPLACES config defaults when set. ${help("skills")}`
    ),
  bundles: jsonTolerant(z.array(z.string()))
    .optional()
    .describe(
      `Capability bundle ids (\`bundle_list\`) to attach. REPLACES config defaults when set. ${help("bundles")}`
    ),
  daemonMount: mcpBool
    .optional()
    .describe(
      `Explicitly mount the daemon's own scoped /mcp gateway for this spawn. Default false.`
    ),
  model: z
    .string()
    .optional()
    .describe(
      "Model identifier for the adapter. claude-code applies it via session/set_config_option, not a CLI flag."
    ),
  effort: z
    .string()
    .optional()
    .describe(
      "Reasoning effort label ('low'/'medium'/'high'/'xhigh'/'max'/'ultracode'), calibrated PER MODEL. Omit for the model default."
    ),
  route: jsonTolerant(
    opaque(
      z.object({ gateway: z.string().min(1), baseUrl: z.string().url().optional() }),
    )
  )
    .optional()
    .describe("Billing route/gateway. Independent of `model` and `access`."),
  inference: jsonTolerant(
    opaque(
      z.object({
        endpoint: z.string().min(1).optional(),
        model: z.string().min(1).optional(),
        force: mcpBool.optional(),
        headroomPct: z.number().min(0).max(95).optional(),
      }),
    )
  )
    .optional()
    .describe(
      `Bind to a local/LAN inference endpoint instead of a cloud model; fit-checked before spawning. ${help("inference")}`
    ),
  access: jsonTolerant(
    opaque(
      z.object({
        profileRef: z.string().min(1).optional(),
        profileRefs: z.array(z.string().min(1)).min(1).optional(),
        delegateProfileRefs: z.array(z.string().min(1)).min(1).optional(),
      }),
    )
  )
    .optional()
    .describe(
      "Named auth profile to bill at initial spawn; resolved from the local keychain. Any ref may be an " +
        "account slot `slot:<name>` (config.json accountSlots), resolved on the host at spawn. " +
        "`delegateProfileRefs` (sandbox + orchestrator spawns only): extra host profiles the box " +
        "supervisor's own nested spawns may bill, resolved on the HOST per nested spawn (the box " +
        "never holds them); its own profile is always allowed.",
    ),
  posture: z
    .string()
    .optional()
    .describe("Canonical agent posture (plan, bypass, accept-edits, read-only) or native harness mode."),
  contextProfile: z
    .string()
    .optional()
    .describe("Context intake profile (for example full or lean)."),
  auth: jsonTolerant(
    opaque(
      z.object({
        mode: z.enum(["subscription", "api-key"]).optional(),
        token: z.string().optional(),
        source: z.string().optional(),
        apiKey: z.string().optional(),
        loginFile: z.boolean().optional(),
      }).passthrough(),
    )
  )
    .optional()
    .describe(
      `Explicit billing-auth mode + credential; FAILS FAST when the resolved mode has no credential. ${help("auth")}`
    ),
  mcpServers: jsonTolerant(opaque(z.array(mcpServerMountEntrySchema)))
    .optional()
    .describe(
      "MCP servers to mount into the spawned agent's session at spawn time; adapters without MCP mounting ignore it."
    ),
  orchestrator: jsonTolerant(
    opaque(
      z.union([
        z.boolean(),
        z.object({
          tools: z.array(z.string()).optional(),
          maxDepth: z.number().int().min(1).max(8).optional(),
          maxChildren: z.number().int().min(1).optional(),
        }),
      ]),
    )
  )
    .optional()
    .describe(
      `For a \`sandbox\` spawn, FORWARDED to the box daemon (the sandboxed session orchestrates children ON THE SAME BOX through the box daemon's own loopback gateway); otherwise this host auto-mounts the scoped orchestrator gateway. ${help("orchestrator")}`
    ),
  remoteParent: jsonTolerant(
    opaque(
      z.object({
        sessionId: z.string().min(1),
        url: z.string().min(1),
        token: z.string().min(1),
      }),
    )
  )
    .optional()
    .describe(
      "A REMOTE parent (host relay): the parent session lives in the HOST daemon's registry, " +
        "so `message_parent` relays the report to the host's relay endpoint instead of a local " +
        "lookup. DAEMON-INTERNAL: only the host daemon's own spawn path sets it when it boots a " +
        "box (a root-gateway call into the box daemon); a session caller that supplies it is " +
        "refused (see parent-relay.ts).",
    ),
  credentialRelay: jsonTolerant(
    opaque(
      z.object({
        url: z.string().min(1),
        token: z.string().min(1),
      }),
    )
  )
    .optional()
    .describe(
      "A CREDENTIAL relay: where this box session's nested spawns ask the HOST to resolve an auth " +
        "profile the box does not hold. DAEMON-INTERNAL, exactly like `remoteParent`: only the host " +
        "daemon's spawn path sets it when it boots a box; a session caller that supplies it is " +
        "refused (see credential-relay.ts).",
    ),
  notifyUrl: z
    .string()
    .url()
    .optional()
    .describe(
      "Optional per-session webhook URL, POSTed on turn-end / awaiting-input / exited events."
    ),
  notifySecret: z
    .string()
    .refine(s => decodeWhsecSecret(s) !== null, {
      message: "must be a whsec_<base64> Standard Webhooks secret (24-64 decoded bytes)",
    })
    .optional()
    .describe(`Standard Webhooks secret (\`whsec_...\`) signing \`notifyUrl\` POSTs.`),
  wait: mcpBool
    .optional()
    .describe(
      `Block until the first turn completes (~40-90s+) and include its output. Default false.`
    ),
  maxCostUsd: mcpPositiveNumber
    .optional()
    .describe(
      "Hard ceiling on cumulative session cost (USD); stopped at a turn-end once exceeded."
    ),
  costBudget: jsonTolerant(
    opaque(
      z.object({
        maxCostUsd: z.number().positive(),
        window: z.string().min(1),
        scope: z.enum(["session", "profile"]),
      }),
    )
  )
    .optional()
    .describe(
      `Windowed cost-budget cap (DISTINCT from \`maxCostUsd\`); trips \`policy:failed\`, never kills. ${help("costBudget")}`
    ),
  restartPolicy: jsonTolerant(
    opaque(
      z.object({
        on: z.array(z.enum(["crashed", "error", "sandbox-gone"])).min(1),
        maxRetries: z.number().int().positive(),
        windowMs: z.number().int().positive(),
        baseDelayMs: z.number().int().positive(),
        factor: z.number().positive(),
        maxDelayMs: z.number().int().positive(),
        resume: z.boolean().optional(),
      }),
    )
  )
    .optional()
    .describe(
      `Opt-in auto-restart of an unexpected death in place after backoff. Omit to stay dead. ${help("restartPolicy")}`
    ),
  turnRetry: jsonTolerant(turnRetryInputSchema)
    .optional()
    .describe(
      `Retries a transiently failed turn; executor/sandbox on, supervisors off; null opts out. ${help("turnRetry")}`
    ),
  modelPolicy: jsonTolerant(opaque(modelPolicyInputSchema))
    .optional()
    .describe(
      `Model rules for this session, over model-list ids (see model_list_*): { allow?: string[], block?: string[] }. block always wins; when allow is present a model outside every allow list is refused (uncataloged ids too). Enforced at spawn, live model switch, restart and every turnRetry.rotate target. Omit for no restriction. ${help("modelPolicy")}`
    ),
  hooks: jsonTolerant(opaque(clerkHooksInputSchema))
    .optional()
    .describe(
      `Semantic hooks for this session (the AGENT level of the three-level config: agent > workspace > daemon). "clerk" configures the AIP-68 clerk pass that runs after a turn ends.`
    ),
  contextContinuity: jsonTolerant(
    opaque(contextContinuityInputSchema)
  )
    .optional()
    .describe(
      `Context-continuity policy: warning, compaction, fresh-continuation and hard-stop thresholds. ${help("contextContinuity")}`
    ),
  contextSettings: jsonTolerant(
    opaque(contextContinuityInputSchema)
  )
    .optional()
    .describe(
      `Context settings (AIP-46): the absolute compaction threshold, the floor and the reservation of compaction to the operator, plus the host's percent bands. Each setting layers on its own over the adapter and daemon blocks. Same keys as contextContinuity, which stays an alias. ${help("contextSettings")}`
    ),
  agent: z
    .string()
    .min(1)
    .optional()
    .describe(
      `AIP-42 agent to run: an AGENT.md path, an agent id (<cwd>/.agents/<id>/AGENT.md), or a role name (executor, supervisor, pack roles). Replaces agentId, agentPath and role, which stay as aliases. ${help("agent")}`
    ),
  agentId: z
    .string()
    .min(1)
    .optional()
    .describe(
      `AIP-42 agent by id: loads <cwd>/.agents/<id>/AGENT.md as spawn defaults. Alias of agent. ${help("agentId")}`
    ),
  agentPath: z
    .string()
    .min(1)
    .optional()
    .describe(
      `AIP-42 agent by AGENT.md path (absolute or relative to cwd); wins over agentId. Alias of agent. ${help("agentPath")}`
    ),
  operator: z
    .string()
    .min(1)
    .optional()
    .describe(
      `AIP-46 operator ref this session is bound to: operator:<slug>[@<owner>/<workspace>] or ws://operators/<slug>. ${help("operator")}`
    ),
  operatorDigest: z
    .string()
    .min(1)
    .optional()
    .describe(
      `Host's digest of the operator body, recorded for stale detection. Needs operator. ${help("operatorDigest")}`
    ),
  role: z
    .string()
    .optional()
    .describe(
      `Deprecated alias of agent. Delegation gate: 'executor' = leaf (cannot delegate), 'supervisor' = may delegate. ${help("role")}`
    ),
  allowPromptFrom: z
    .array(z.string().min(1))
    .optional()
    .describe(
      "Session ids allowed to drive the new session through the daemon's drive tools " +
        "(agent_prompt / agent_interrupt / agent_kill / session_restart / session_continue_fresh), " +
        "or [\"any\"] to allow any caller session, or \"label:<label>\" / \"label:<prefix>*\" " +
        "entries to allow a ROOT caller session (no parent) whose operator-assigned, immutable label matches (set by agent_start when the human operator spawns it; session_rename does not count). By default only the session's owner " +
        "(the caller that spawned it) and the human operator may drive it."
    ),
  promptAppend: z
    .string()
    .optional()
    .describe(
      "One-off runtime text layered onto the resolved role's disposition and prepended to `prompt`."
    ),
  deferredTools: z
    .boolean()
    .optional()
    .describe(
      `Override lazy MCP tool loading: \`true\` hides most tools from tools/list. ${help("deferredTools")}`
    ),
  browser: opaque(
    z.preprocess(
      // `true` is sugar for the only mode; stringified booleans tolerated.
      v => (v === true || v === "true" ? "headless" : v === "false" ? false : v),
      z.union([z.literal("headless"), z.literal(false)]),
    ),
  )
    .optional()
    .describe(
      `\`"headless"\` gives the session its own isolated headless Chrome; \`false\` = none (default). ${help("browser")}`
    ),
  trace: z
    .boolean()
    .optional()
    .describe(
      "Emit Langfuse observability traces for this session. Off by default; needs langfuse creds."
    ),
  sandbox: jsonTolerant(
    opaque(
      z.union([z.string().min(1), sandboxSpecWithReuseSchema]),
    )
  )
    .optional()
    .describe(
      `Run in a sandbox box (provider slug or inline AIP-36 spec) instead of the host. DISTINCT from \`commandSandbox\`. ${help("sandbox")}`
    ),
  sandboxCheckpoint: jsonTolerant(sandboxCheckpointOverrideSchema)
    .optional()
    .describe(`Per-spawn sandbox checkpoint override: false disables, or an object. ${help("sandboxCheckpoint")}`),
  preflight: jsonTolerant(z.array(z.string().min(1)))
    .optional()
    .describe(
      `Sandbox preflight probe ids run on the booted box before the agent starts (e.g. ["model-answers"]); a failing probe destroys the box and fails the spawn with sandbox_preflight_failed. Requires \`sandbox\`. ${help("preflight")}`
    ),
  placement: jsonTolerant(opaque(placementInputSchema))
    .optional()
    .describe(
      `Placement ladder: { ladder: [{ sandbox, model?, access?, preflight?, turnRetry?, agentStartTimeoutMs? }, ...] }. \`agentStartTimeoutMs\` caps the box's own agent_start for that rung (default 5 min); on expiry the rung fails and the next is tried. Rungs are tried in order; a rung is skipped on a failed preflight, a capacity / overflow / egress-pool refusal or a boot failure before the agent started. Omitted rung axes inherit the top-level values. Mutually exclusive with \`sandbox\`. ${help("placement")}`
    ),
  resumeFrom: jsonTolerant(
    opaque(
      z
        .object({
          sessionId: z.string().min(1).optional(),
          label: z.string().min(1).optional(),
          taskId: z.string().min(1).optional(),
        })
        .strict(),
    ),
  )
    .optional()
    .describe(
      `Resume the work of a DEAD session: its last checkpoint is restored onto this spawn's checkout ` +
        `(\`git restore --source=<ref>\`) and its work branch is reused. \`sessionId\` names the session ` +
        `explicitly, \`label\`/\`taskId\` correlate with the dead sessions carrying that label. A live session ` +
        `is never resumed.`,
    ),
  cloud: z
    .string()
    .min(1)
    .optional()
    .describe(
      `Managed cloud vendor slug (AIP-66, e.g. 'anthropic'); the VENDOR owns the machine. ${help("cloud")}`
    ),
  appServe: jsonTolerant(
    opaque(
      z
        .object({
          dir: z.string().min(1),
          port: z.number().int().min(1).max(65535).optional(),
        })
        .strict(),
    )
  )
    .optional()
    .describe(
      `Serve an agentproto app's UI from INSIDE the sandbox box. Requires \`sandbox\`. ${help("appServe")}`
    ),
  commandSandbox: commandSandboxSchema
    .optional()
    .describe(
      `OS-level confinement of the adapter's OWN process on THIS host; NOT \`sandbox\`.`
    ),
  worktree: jsonTolerant(
    opaque(
      z.union([
        mcpBool,
        z
          .object({
            slug: z
              .string()
              .regex(
                /^[a-z0-9][a-z0-9-]*$/,
                "slug must be lowercase kebab-case (letters, digits, hyphens)",
              )
              .optional(),
            base: z.string().min(1).optional(),
            async: z.boolean().optional(),
            stallTimeoutMs: z.number().int().min(0).optional(),
            maxMs: z.number().int().min(0).optional(),
          })
          .strict(),
      ]),
    )
  )
    .optional()
    .describe(
      `Isolate this session in its own git worktree instead of \`cwd\`; ROOT spawns only. ${help("worktree")}`
    ),
  // CONTROLLER-INTERNAL (issue #1647) — NOT for tool callers. The device
  // sandbox proxy (`bootSandboxAgentSession`, session-spawn.ts) stamps it
  // when it forwards an explicit `workspaceSlug` across the /device-spawn
  // bridge, so the TARGET daemon's `agent_start` treats the slug as
  // bridge-ffi: registry-first, no active-workspace fallback — an
  // unresolvable slug fails loudly (`device_bridge_workspace_unknown`)
  // instead of silently landing wherever the target happens to have active.
  deviceBridge: mcpBool
    .optional()
    .describe(
      "Internal: set by the controller's device-sandbox bridge when this spawn crossed a device pairing. Do not set."
    ),
  // CONTROLLER-INTERNAL — not a tool-caller surface. The host daemon's box
  // re-attach path (`session_restart` on a session whose sandbox box is
  // still alive) hands the BOX daemon the prior in-box session id so the
  // box continues that adapter conversation instead of starting blank; the
  // HTTP `POST /sessions` route passes a raw adapter conversation id. The
  // box resolves a session id on ITS OWN registry to that row's adapter
  // conversation + isolated config dir (the same ACP-level resume a local
  // restart uses) and reports the outcome on the descriptor's `resumeVia`.
  resumeSessionId: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Internal: reattach to a prior adapter conversation. Not for tool callers."
    ),
  // ── RESPONSE-SHAPE switches (they change NOTHING about the spawn) ──
  // `agent_start` answers with the session's descriptor. By DEFAULT it
  // answers with the COMPACT projection (identity/routing + counters) -
  // the bulky fields (availableCommands, availableModes, configOptions,
  // mcpServers, appendSystemPrompt, …) stay behind `full: true`. Same
  // precedent as `session_list` / `adapter_list`.
  full: z
    .boolean()
    .optional()
    .describe(
      `Return the FULL raw descriptor instead of the compact projection, ` +
        `every field, including the bulky ones (availableCommands, ` +
        `availableModes, configOptions, mcpServers, appendSystemPrompt). ` +
        `${help("full")}`
    ),
  fields: z
    .array(z.string())
    .optional()
    .describe(
      `Keep only these fields in the response (allowlist); \`id\` is always kept. ` +
        `Overrides the default projection for the named fields. ${help("fields")}`
    ),
}

export const agentStartInputSchema = z.object(agentStartInputShape)

/** Parsed (post-coercion) `agent_start` input. */
export type AgentStartInput = z.infer<typeof agentStartInputSchema>

/**
 * `agent_start` minus the fields meaningless for a detached fire (a cron job
 * or routine has no caller to block on, so `wait` is dropped). This is what a
 * cron `kind:"agent"` action and a routine `target.agent` accept.
 */
export const detachedAgentStartSchema = agentStartInputSchema.omit({
  wait: true,
  // Daemon-internal (see `remoteParent` above): a cron job / routine fires
  // later as a root call, so accepting it here would launder a session's
  // hand-made remote parent past the agent_start caller check.
  remoteParent: true,
  credentialRelay: true,
})

export type DetachedAgentStartInput = z.infer<typeof detachedAgentStartSchema>

/**
 * Lowers detached agent-spawn fields to the `agent_start` call that performs
 * the spawn: validates them against the shared schema (so a hand-edited
 * persisted job fails loudly instead of reaching the handler unparsed) and
 * stamps `opts.origin` unless the caller set one. Throws on invalid input.
 */
export function toAgentStartCall(
  fields: unknown,
  opts: { origin?: string; context: string },
): { tool: "agent_start"; inputs: Record<string, unknown> } {
  const parsed = detachedAgentStartSchema.safeParse(fields)
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map(i => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ")
    throw new Error(`${opts.context}: invalid agent_start fields: ${issues}`)
  }
  const inputs: Record<string, unknown> = { ...parsed.data }
  if (inputs.origin === undefined && opts.origin) inputs.origin = opts.origin
  return { tool: "agent_start", inputs }
}
