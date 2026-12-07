import { z } from "zod"
import { EXPOSURES } from "./types.js"

const id = z.string().min(1)

/** A participant id is a short, plain token: it becomes a label, a journal key and (in a host) a path
 *  segment. No separator, no dot-only name, no leading dot. */
const participantId = z
  .string()
  .regex(/^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/, "a participant id is 1 to 64 characters of letters, digits, `_`, `.` and `-`, not starting with `.` or `-`")

const relativePath = z
  .string()
  .min(1)
  .refine((p) => !p.startsWith("/") && !/^[A-Za-z]:/.test(p) && !p.split(/[\\/]/).includes(".."), {
    message: "a file path must be relative and must not contain `..`",
  })

export const ParticipantSpecSchema = z
  .object({
    id: participantId,
    label: z.string().optional(),
    instructions: z.string(),
    context: z.string(),
    files: z.array(z.object({ path: relativePath, text: z.string() })).optional(),
    harness: z.string().optional(),
    model: z.string().optional(),
    /** Opaque: the core never reads it, the host passes it at launch. */
    profile: z.string().optional(),
    spawnPreset: z.string().optional(),
    effort: z.string().optional(),
    family: z.string().optional(),
    exposure: z.enum(EXPOSURES).default("third-party"),
  })
  .refine((p) => !(p.profile && p.spawnPreset), { message: "`profile` and `spawnPreset` exclude each other" })

export const StopSchema = z.object({
  maxTurns: z.number().int().min(1),
  endMarker: z.string().min(1).optional(),
  maxSpendUsd: z.number().positive().optional(),
  turnTimeoutMs: z.number().int().positive(),
  totalTimeoutMs: z.number().int().positive(),
})

export const OrderSchema = z.union([z.literal("alternate"), z.literal("floor"), z.array(participantId).min(1)])

export const ConversationSubjectSchema = z.object({
  title: z.string().optional(),
  context: z.string().optional(),
  sensitivity: z.enum(["public", "private"]),
})

export const ConversationRequestSchema = z
  .object({
    participants: z.array(ParticipantSpecSchema).min(2),
    order: OrderSchema.default("alternate"),
    stop: StopSchema,
    subject: ConversationSubjectSchema,
    allowExposure: z.array(z.enum(EXPOSURES)).default(["local"]),
    opening: z.string().optional(),
    partial: z.boolean().default(false),
    minParticipants: z.number().int().min(1).default(2),
    batchId: z.string().optional(),
  })
  .superRefine((r, ctx) => {
    const ids = new Set<string>()
    for (const p of r.participants) {
      if (ids.has(p.id)) ctx.addIssue({ code: "custom", message: `duplicate participant ${p.id}` })
      ids.add(p.id)
    }
    if (Array.isArray(r.order)) {
      for (const o of r.order) {
        if (!ids.has(o)) ctx.addIssue({ code: "custom", message: `order names an unknown participant ${o}` })
      }
    }
  })

export type ParticipantSpec = z.output<typeof ParticipantSpecSchema>
export type StopRules = z.output<typeof StopSchema>
export type ConversationRequest = z.input<typeof ConversationRequestSchema>
export type ResolvedConversationRequest = z.output<typeof ConversationRequestSchema>
