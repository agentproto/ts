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
import { jsonTolerant } from "../json-tolerant.js"
import { turnRetryInputSchema } from "../lifecycle/turn-retry-policy.js"
import { modelPolicyInputSchema } from "../model-policy.js"
import { clerkHooksInputSchema } from "@agentproto/clerk"
import { sandboxSpecWithReuseSchema } from "../sandbox/spec-schema.js"
import { sandboxCheckpointOverrideSchema } from "../sandbox/checkpoint-schema.js"
import { placementInputSchema } from "../placement-ladder.js"
import {
  attachFieldSchema,
  commandSandboxSchema,
  commandSandboxWritesSchema,
  commandSandboxUnreadableSchema,
  contextContinuityInputSchema,
  promptInputSchema,
} from "./field-schemas.js"
import { decodeWhsecSecret } from "../webhook-egress/signing.js"
import { opaqueSchema } from "../tools/tool-schema-opaque.js"
import { secretsInputSchema } from "../secret-session.js"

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

/** Child lifecycle events `notifyParent` accepts. */
export const NOTIFY_PARENT_EVENTS = ["turn-end", "awaiting-input", "exited"] as const

/** `notifyParent` tolerates the three shapes clients actually send: a real
 *  array, a JSON-stringified array, or a comma-separated string. */
export function coerceNotifyParent(v: unknown): unknown {
  if (typeof v !== "string") return v
  const trimmed = v.trim()
  if (trimmed === "") return []
  if (trimmed.startsWith("[")) {
    try {
      return JSON.parse(trimmed)
    } catch {
      // fall through to comma splitting so the inner schema reports it
    }
  }
  return trimmed.split(",").map(part => part.trim()).filter(Boolean)
}

export const notifyParentSchema = z.preprocess(
  coerceNotifyParent,
  z.array(z.enum(NOTIFY_PARENT_EVENTS)).optional(),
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
      `Harness slug. ${help("harness")}`
    ),
  adapter: z
    .string()
    .min(1)
    .optional()
    .describe(
      `Deprecated alias of \`harness\`. ${help("adapter")}`
    ),
  presetId: z
    .string()
    .min(1)
    .optional()
    .describe(help("presetId")),
  workspaceSlug: z
    .string()
    .optional()
    .describe(help("workspaceSlug")),
  cwd: z
    .string()
    .optional()
    .describe(help("cwd")),
  prompt: opaque(promptInputSchema)
    .optional()
    .describe(help("prompt")),
  label: z
    .string()
    .optional()
    .describe(help("label")),
  labelAddressing: z
    .enum(["open", "tree", "operator"])
    .optional()
    .describe(help("labelAddressing")),
  exclusiveLabel: z
    .boolean()
    .optional()
    .describe(help("exclusiveLabel")),
  mode: z
    .string()
    .optional()
    .describe(help("mode")),
  origin: z
    .string()
    .min(1)
    .optional()
    .describe(help("origin")),
  parentSessionId: z
    .string()
    .min(1)
    .optional()
    .describe("Leave it out; the daemon knows the caller. " + help("parentSessionId")),
  parent: z
    .string()
    .regex(/^(?:cc:)?[A-Za-z0-9._-]{1,128}$/)
    .optional()
    .describe(help("parent")),
  succeeds: z
    .string()
    .min(1)
    .optional()
    .describe(help("succeeds")),
  attach: jsonTolerant(opaque(attachFieldSchema))
    .optional()
    .describe(help("attach")),
  boardId: z
    .string()
    .min(1)
    .optional()
    .describe(help("boardId")),
  taskId: z
    .string()
    .min(1)
    .optional()
    .describe(help("taskId")),
  idempotencyKey: z
    .string()
    .min(1)
    .optional()
    .describe(help("idempotencyKey")),
  dedupe: mcpBool
    .optional()
    .describe(help("dedupe")),
  permissionHold: mcpBool
    .optional()
    .describe(help("permissionHold")),
  notifyParentOnCrash: mcpBool
    .optional()
    .describe(help("notifyParentOnCrash")),
  notifyParent: notifyParentSchema
    .describe(help("notifyParent")),
  sentinel: mcpBool
    .optional()
    .describe(help("sentinel")),
  allowSharedCwd: mcpBool
    .optional()
    .describe(help("allowSharedCwd")),
  keepAlive: mcpBool
    .optional()
    .describe(help("keepAlive")),
  options: jsonTolerant(
    opaque(
      z.record(z.string(), z.union([z.boolean(), z.number(), z.string()])),
    )
  )
    .optional()
    .describe(help("options")),
  skills: jsonTolerant(z.array(z.string()))
    .optional()
    .describe(help("skills")),
  bundles: jsonTolerant(z.array(z.string()))
    .optional()
    .describe(help("bundles")),
  bundleValidation: z.enum(["warn", "strict"]).optional(),
  daemonMount: mcpBool
    .optional()
    .describe(help("daemonMount")),
  model: z
    .string()
    .optional()
    .describe(help("model")),
  effort: z
    .string()
    .optional()
    .describe(help("effort")),
  route: jsonTolerant(
    opaque(
      z.object({ gateway: z.string().min(1), baseUrl: z.string().url().optional() }),
    )
  )
    .optional()
    .describe(help("route")),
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
    .describe(help("inference")),
  access: jsonTolerant(
    opaque(
      z.object({
        profileRef: z.string().min(1).optional(),
        profileRefs: z.array(z.string().min(1)).min(1).optional(),
        delegateProfileRefs: z.array(z.string().min(1)).min(1).optional(),
        // Unknown keys reach the spawn core, which refuses or reports them:
        // stripped here, `access: { profile }` would bill the default account.
      }).passthrough(),
    )
  )
    .optional()
    .describe(help("access")),
  posture: z
    .string()
    .optional()
    .describe(help("posture")),
  contextProfile: z
    .string()
    .optional()
    .describe(help("contextProfile")),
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
    .describe(help("auth")),
  mcpServers: jsonTolerant(opaque(z.array(mcpServerMountEntrySchema)))
    .optional()
    .describe(help("mcpServers")),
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
    .describe(help("orchestrator")),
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
    .describe(help("remoteParent")),
  credentialRelay: jsonTolerant(
    opaque(
      z.object({
        url: z.string().min(1),
        token: z.string().min(1),
      }),
    )
  )
    .optional()
    .describe(help("credentialRelay")),
  // Daemon-internal: the host forwards fake tokens, the relay proxy and the public CA into a box.
  blindSecrets: jsonTolerant(
    opaque(
      z.object({
        env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/), z.string().max(4096)),
        caPem: z.string().min(1).max(65_536),
      }),
    )
  )
    .optional(),
  notifyUrl: z
    .string()
    .url()
    .optional()
    .describe(help("notifyUrl")),
  notifySecret: z
    .string()
    .refine(s => decodeWhsecSecret(s) !== null, {
      message: "must be a whsec_<base64> Standard Webhooks secret (24-64 decoded bytes)",
    })
    .optional()
    .describe(help("notifySecret")),
  wait: mcpBool
    .optional()
    .describe(help("wait")),
  maxCostUsd: mcpPositiveNumber
    .optional()
    .describe(help("maxCostUsd")),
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
    .describe(help("costBudget")),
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
    .describe(help("restartPolicy")),
  turnRetry: jsonTolerant(opaque(turnRetryInputSchema))
    .optional()
    .describe(help("turnRetry")),
  modelPolicy: jsonTolerant(opaque(modelPolicyInputSchema))
    .optional()
    .describe(help("modelPolicy")),
  hooks: jsonTolerant(opaque(clerkHooksInputSchema))
    .optional()
    .describe(help("hooks")),
  contextContinuity: jsonTolerant(
    opaque(contextContinuityInputSchema)
  )
    .optional()
    .describe(help("contextContinuity")),
  contextSettings: jsonTolerant(
    opaque(contextContinuityInputSchema)
  )
    .optional()
    .describe(help("contextSettings")),
  agent: z
    .string()
    .min(1)
    .optional()
    .describe(help("agent")),
  agentId: z
    .string()
    .min(1)
    .optional()
    .describe(help("agentId")),
  agentPath: z
    .string()
    .min(1)
    .optional()
    .describe(help("agentPath")),
  operator: z
    .string()
    .min(1)
    .optional()
    .describe(help("operator")),
  operatorDigest: z
    .string()
    .min(1)
    .optional()
    .describe(help("operatorDigest")),
  role: z
    .string()
    .optional()
    .describe(help("role")),
  allowPromptFrom: z
    .array(z.string().min(1))
    .optional()
    .describe(help("allowPromptFrom")),
  promptAppend: z
    .string()
    .optional()
    .describe(help("promptAppend")),
  deferredTools: z
    .boolean()
    .optional()
    .describe(help("deferredTools")),
  browser: opaque(
    z.preprocess(
      // `true` is sugar for the only mode; stringified booleans tolerated.
      v => (v === true || v === "true" ? "headless" : v === "false" ? false : v),
      z.union([z.literal("headless"), z.literal(false)]),
    ),
  )
    .optional()
    .describe(help("browser")),
  trace: z
    .boolean()
    .optional()
    .describe(help("trace")),
  sandbox: jsonTolerant(
    opaque(
      z.union([z.string().min(1), sandboxSpecWithReuseSchema]),
    )
  )
    .optional()
    .describe(help("sandbox")),
  sandboxCheckpoint: jsonTolerant(sandboxCheckpointOverrideSchema)
    .optional()
    .describe(help("sandboxCheckpoint")),
  preflight: jsonTolerant(z.array(z.string().min(1)))
    .optional()
    .describe(help("preflight")),
  placement: jsonTolerant(opaque(placementInputSchema))
    .optional()
    .describe(help("placement")),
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
    .describe(help("resumeFrom")),
  secrets: jsonTolerant(opaque(secretsInputSchema))
    .optional()
    .describe(help("secrets")),
  cloud: z
    .string()
    .min(1)
    .optional()
    .describe(help("cloud")),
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
    .describe(help("appServe")),
  commandSandbox: commandSandboxSchema
    .optional()
    .describe(help("commandSandbox")),
  commandSandboxWrites: commandSandboxWritesSchema
    .optional()
    .describe(help("commandSandboxWrites")),
  commandSandboxUnreadable: opaque(commandSandboxUnreadableSchema)
    .optional()
    .describe(help("commandSandboxUnreadable")),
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
    .describe(help("worktree")),
  // CONTROLLER-INTERNAL (issue #1647) — NOT for tool callers. The device
  // sandbox proxy (`bootSandboxAgentSession`, session-spawn.ts) stamps it
  // when it forwards an explicit `workspaceSlug` across the /device-spawn
  // bridge, so the TARGET daemon's `agent_start` treats the slug as
  // bridge-ffi: registry-first, no active-workspace fallback — an
  // unresolvable slug fails loudly (`device_bridge_workspace_unknown`)
  // instead of silently landing wherever the target happens to have active.
  deviceBridge: mcpBool
    .optional()
    .describe(help("deviceBridge")),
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
    .describe(help("resumeSessionId")),
  // ── RESPONSE-SHAPE switches (they change NOTHING about the spawn) ──
  // `agent_start` answers with the session's descriptor. By DEFAULT it
  // answers with the COMPACT projection (identity/routing + counters) -
  // the bulky fields (availableCommands, availableModes, configOptions,
  // mcpServers, appendSystemPrompt, …) stay behind `full: true`. Same
  // precedent as `session_list` / `adapter_list`.
  full: z
    .boolean()
    .optional()
    .describe(help("full")),
  fields: z
    .array(z.string())
    .optional()
    .describe(help("fields")),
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
  blindSecrets: true,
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
