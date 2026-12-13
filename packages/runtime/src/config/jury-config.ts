/**
 * `~/.agentproto/juries.json` — host-local jury configuration, next to
 * `presets.json` and `harness-presets.json`. It names juries (a list of
 * jurors with their access profile and exposure), and carries the host's
 * limits: how many jurors may run at once per access profile, and the spending
 * ceilings. The file is never part of a repository; the repo ships only a
 * neutral example (`packages/jury/examples/juries.example.json`).
 *
 * A request names a jury (`{ jury: "default" }`); the host resolves the name
 * here into `jurors` (and the jury's default `protocol`) before calling the
 * pure core, which refuses an unresolved name.
 */

import { agentprotoHome } from "../agentproto-home.js"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { z } from "zod"
import { JurorSpecSchema, type JuryRequest, type JurorSpec } from "@agentproto/jury"

export class JuryConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "JuryConfigError"
  }
}

/** Jurors running at once on one access profile when the file says nothing. */
export const DEFAULT_MAX_CONCURRENT_PER_PROFILE = 2

const namedJurySchema = z.object({
  /** Default protocol fields for this jury; a request's own `protocol` wins. */
  protocol: z.record(z.string(), z.unknown()).optional(),
  jurors: z.array(JurorSpecSchema).min(1),
})

export const JuriesFileSchema = z.object({
  $comment: z.string().optional(),
  /** Jurors running at once per access profile (default 2). */
  maxConcurrentPerProfile: z.number().int().positive().default(DEFAULT_MAX_CONCURRENT_PER_PROFILE),
  /** Per-profile override of `maxConcurrentPerProfile`, keyed by profile id. */
  profileLimits: z.record(z.string(), z.number().int().positive()).default({}),
  /** Spending ceiling (USD, metered billing only) applied to every batch. */
  maxCostUsdPerBatch: z.number().positive().optional(),
  juries: z.record(z.string(), namedJurySchema).default({}),
})

export type JuriesFile = z.output<typeof JuriesFileSchema>

export const defaultJuriesPath = (): string => join(agentprotoHome(), "juries.json")

/** Validate an already-parsed file. */
export function parseJuriesFile(raw: unknown): JuriesFile {
  const parsed = JuriesFileSchema.safeParse(raw)
  if (!parsed.success) {
    throw new JuryConfigError(
      `juries.json is invalid: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`,
    )
  }
  return parsed.data
}

/** Read and validate the file. A missing file is an empty configuration (an
 *  inline `jurors` request still works); an unreadable or invalid one is an
 *  error — never silently ignored. */
export async function loadJuriesFile(path: string = defaultJuriesPath()): Promise<JuriesFile> {
  let text: string
  try {
    text = await readFile(path, "utf8")
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return parseJuriesFile({})
    throw new JuryConfigError(`cannot read ${path}: ${err instanceof Error ? err.message : String(err)}`)
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (err) {
    throw new JuryConfigError(`${path} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`)
  }
  return parseJuriesFile(raw)
}

/** Concurrency ceiling of one access profile. */
export function profileLimit(file: JuriesFile, profile: string): number {
  return file.profileLimits[profile] ?? file.maxConcurrentPerProfile
}

/** Resolve a request's `jury` name into `jurors` (+ the jury's default
 *  protocol). A request that already carries inline `jurors` is returned as
 *  is. An unknown name is an error that lists the names that exist. */
export function resolveJuryRequest(request: JuryRequest, file: JuriesFile): JuryRequest {
  if (request.jurors) return request
  if (!request.jury) return request
  const named = file.juries[request.jury]
  if (!named) {
    const known = Object.keys(file.juries)
    throw new JuryConfigError(
      known.length > 0
        ? `jury "${request.jury}" is not defined in juries.json (known: ${known.join(", ")})`
        : `jury "${request.jury}" is not defined: juries.json has no juries (create ${defaultJuriesPath()} or pass \`jurors\` inline)`,
    )
  }
  return {
    ...request,
    jurors: named.jurors as JurorSpec[],
    ...(named.protocol ? { protocol: { ...named.protocol, ...(request.protocol ?? {}) } as JuryRequest["protocol"] } : {}),
  }
}
