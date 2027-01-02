/**
 * `agent_start`'s input shape, extracted so every caller that lowers to an
 * `agent_start` call validates against the SAME definition: the MCP tool
 * itself (agent-tools.ts), a cron `kind:"agent"` action
 * (orchestration-tools.ts / cron-scheduler.ts) and an AIP-41 routine
 * `target.agent` (routine-registrar.ts). A new field added here works in all
 * three with no extra code.
 *
 * Fields carry no per-field `tool_help` pointer: the tool's own description
 * (agent-tools.ts) gives it once for all of them. Detail (edge cases,
 * cross-field interactions, examples) lives in `docs/mcp-tools/agent_start.md`,
 * one `##` section per field, fetched on demand via
 * `tool_help {name:"agent_start", topic:"<field>"}`.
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
    .describe("Harness slug."),
  adapter: z
    .string()
    .min(1)
    .optional()
    .describe("Deprecated alias of `harness`."),
  presetId: z
    .string()
    .min(1)
    .optional(),
  workspaceSlug: z
    .string()
    .optional(),
  cwd: z
    .string()
    .optional(),
  prompt: opaque(promptInputSchema)
    .optional(),
  label: z
    .string()
    .optional(),
  labelAddressing: z
    .enum(["open", "tree", "operator"])
    .optional(),
  exclusiveLabel: z
    .boolean()
    .optional(),
  mode: z
    .string()
    .optional(),
  origin: z
    .string()
    .min(1)
    .optional(),
  parentSessionId: z
    .string()
    .min(1)
    .optional()
    .describe("Leave it out; the daemon knows the caller."),
  parent: z
    .string()
    .regex(/^(?:cc:)?[A-Za-z0-9._-]{1,128}$/)
    .optional(),
  succeeds: z
    .string()
    .min(1)
    .optional(),
  attach: jsonTolerant(opaque(attachFieldSchema))
    .optional(),
  boardId: z
    .string()
    .min(1)
    .optional(),
  taskId: z
    .string()
    .min(1)
    .optional(),
  idempotencyKey: z
    .string()
    .min(1)
    .optional(),
  dedupe: mcpBool
    .optional(),
  permissionHold: mcpBool
    .optional(),
  notifyParentOnCrash: mcpBool
    .optional(),
  notifyParent: notifyParentSchema,
  sentinel: mcpBool
    .optional(),
  allowSharedCwd: mcpBool
    .optional(),
  keepAlive: mcpBool
    .optional(),
  options: jsonTolerant(
    opaque(
      z.record(z.string(), z.union([z.boolean(), z.number(), z.string()])),
    )
  )
    .optional(),
  skills: jsonTolerant(z.array(z.string()))
    .optional(),
  bundles: jsonTolerant(z.array(z.string()))
    .optional(),
  bundleValidation: z.enum(["warn", "strict"]).optional(),
  daemonMount: mcpBool
    .optional(),
  model: z
    .string()
    .optional(),
  effort: z
    .string()
    .optional(),
  route: jsonTolerant(
    opaque(
      z.object({ gateway: z.string().min(1), baseUrl: z.string().url().optional() }),
    )
  )
    .optional(),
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
    .optional(),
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
    .optional(),
  posture: z
    .string()
    .optional(),
  contextProfile: z
    .string()
    .optional(),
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
    .optional(),
  mcpServers: jsonTolerant(opaque(z.array(mcpServerMountEntrySchema)))
    .optional(),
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
    .optional(),
  remoteParent: jsonTolerant(
    opaque(
      z.object({
        sessionId: z.string().min(1),
        url: z.string().min(1),
        token: z.string().min(1),
      }),
    )
  )
    .optional(),
  credentialRelay: jsonTolerant(
    opaque(
      z.object({
        url: z.string().min(1),
        token: z.string().min(1),
      }),
    )
  )
    .optional(),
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
    .optional(),
  notifySecret: z
    .string()
    .refine(s => decodeWhsecSecret(s) !== null, {
      message: "must be a whsec_<base64> Standard Webhooks secret (24-64 decoded bytes)",
    })
    .optional(),
  wait: mcpBool
    .optional(),
  maxCostUsd: mcpPositiveNumber
    .optional(),
  costBudget: jsonTolerant(
    opaque(
      z.object({
        maxCostUsd: z.number().positive(),
        window: z.string().min(1),
        scope: z.enum(["session", "profile"]),
      }),
    )
  )
    .optional(),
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
    .optional(),
  turnRetry: jsonTolerant(opaque(turnRetryInputSchema))
    .optional(),
  modelPolicy: jsonTolerant(opaque(modelPolicyInputSchema))
    .optional(),
  hooks: jsonTolerant(opaque(clerkHooksInputSchema))
    .optional(),
  contextContinuity: jsonTolerant(
    opaque(contextContinuityInputSchema)
  )
    .optional(),
  contextSettings: jsonTolerant(
    opaque(contextContinuityInputSchema)
  )
    .optional(),
  agent: z
    .string()
    .min(1)
    .optional(),
  agentId: z
    .string()
    .min(1)
    .optional(),
  agentPath: z
    .string()
    .min(1)
    .optional(),
  operator: z
    .string()
    .min(1)
    .optional(),
  operatorDigest: z
    .string()
    .min(1)
    .optional(),
  role: z
    .string()
    .optional(),
  allowPromptFrom: z
    .array(z.string().min(1))
    .optional(),
  promptAppend: z
    .string()
    .optional(),
  deferredTools: z
    .boolean()
    .optional(),
  browser: opaque(
    z.preprocess(
      // `true` is sugar for the only mode; stringified booleans tolerated.
      v => (v === true || v === "true" ? "headless" : v === "false" ? false : v),
      z.union([z.literal("headless"), z.literal(false)]),
    ),
  )
    .optional(),
  trace: z
    .boolean()
    .optional(),
  sandbox: jsonTolerant(
    opaque(
      z.union([z.string().min(1), sandboxSpecWithReuseSchema]),
    )
  )
    .optional(),
  sandboxCheckpoint: jsonTolerant(sandboxCheckpointOverrideSchema)
    .optional(),
  preflight: jsonTolerant(z.array(z.string().min(1)))
    .optional(),
  placement: jsonTolerant(opaque(placementInputSchema))
    .optional(),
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
    .optional(),
  secrets: jsonTolerant(opaque(secretsInputSchema))
    .optional(),
  cloud: z
    .string()
    .min(1)
    .optional(),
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
    .optional(),
  commandSandbox: commandSandboxSchema
    .optional(),
  commandSandboxWrites: commandSandboxWritesSchema
    .optional(),
  commandSandboxUnreadable: opaque(commandSandboxUnreadableSchema)
    .optional(),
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
    .optional(),
  // CONTROLLER-INTERNAL (issue #1647) — NOT for tool callers. The device
  // sandbox proxy (`bootSandboxAgentSession`, session-spawn.ts) stamps it
  // when it forwards an explicit `workspaceSlug` across the /device-spawn
  // bridge, so the TARGET daemon's `agent_start` treats the slug as
  // bridge-ffi: registry-first, no active-workspace fallback — an
  // unresolvable slug fails loudly (`device_bridge_workspace_unknown`)
  // instead of silently landing wherever the target happens to have active.
  deviceBridge: mcpBool
    .optional(),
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
    .optional(),
  // ── RESPONSE-SHAPE switches (they change NOTHING about the spawn) ──
  // `agent_start` answers with the session's descriptor. By DEFAULT it
  // answers with the COMPACT projection (identity/routing + counters) -
  // the bulky fields (availableCommands, availableModes, configOptions,
  // mcpServers, appendSystemPrompt, …) stay behind `full: true`. Same
  // precedent as `session_list` / `adapter_list`.
  full: z
    .boolean()
    .optional(),
  fields: z
    .array(z.string())
    .optional(),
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
