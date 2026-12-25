/**
 * The daemon config's `memory` block: its type, zod schema and documented
 * keys, in their own module so the frozen config files stay under their caps.
 */

import { z } from "zod"
import type { ConfigKeyEntry } from "./config-schema.js"

/**
 * Where the daemon's AIP-72 memory store lives (`memory-stores.ts`). The
 * `memory_*` MCP tools and the spawn digest read the store at this root
 * unless an agent's AIP-42 `memory.store` names its own files root.
 */
export interface MemoryStoreConfig {
  /**
   * Root of the default reference-layout store (`items/<type>/<id>.md`,
   * `proposals/<id>.md`). Absolute, `~/`, or relative to the home
   * directory. Read at boot; unset means `~/.agentproto/memory`.
   */
  root?: string
  /**
   * What the harness's own auto memory does in a session that binds no
   * AIP-72 memory (so nothing is projected into, or captured back from, its
   * native dir). `"keep"` (default): the harness keeps writing its private
   * notes, which die with the session's config dir. `"off"`: the harness's
   * auto memory is switched off for those sessions, so a lesson goes through
   * the shared `memory_write` tool instead of a file nobody reads again.
   * Only claude-code has an auto memory to switch off today. Read at spawn.
   */
  harnessAutoMemory?: "keep" | "off"
  /**
   * When the owner refuses an approval and says why, write the reason to the
   * memory store as a `feedback` PROPOSAL (`approvals/refusal-feedback.ts`):
   * nothing is in force until someone commits it. Default false. Read at each
   * refusal.
   */
  captureRefusals?: boolean
}

export const memoryConfigSchema: z.ZodType<MemoryStoreConfig> = z
  .object({
    root: z.string().optional(),
    harnessAutoMemory: z.enum(["keep", "off"]).optional(),
    captureRefusals: z.boolean().optional(),
  })
  .passthrough()

export const MEMORY_CONFIG_KEYS: readonly ConfigKeyEntry[] = [
  {
    path: "memory.root",
    schema: z.string(),
    apply: "restart",
    writable: true,
    section: "daemon",
    label: "Memory store root",
    help: "Root directory of the default AIP-72 memory store (items/<type>/<id>.md, proposals/<id>.md), read by the memory_* tools and the spawn digest. An agent's AIP-42 memory.store wins when it names a files root.",
    default: "~/.agentproto/memory",
  },
  {
    path: "memory.harnessAutoMemory",
    schema: z.enum(["keep", "off"]),
    apply: "hot",
    writable: true,
    section: "daemon",
    label: "Harness auto memory (sessions without bound memory)",
    help: "What a harness's own auto memory does in a session that binds no AIP-72 memory. keep: the harness keeps writing private notes that die with the session. off: auto memory is switched off for those sessions so a lesson goes through memory_write. claude-code only. Read at each spawn.",
    default: "keep",
  },
  {
    path: "memory.captureRefusals",
    schema: z.boolean(),
    apply: "hot",
    writable: true,
    section: "daemon",
    label: "Propose a memory from a refused approval",
    help: "When the owner refuses an approval and gives a reason, write it to the memory store as a feedback PROPOSAL: it is in force only once committed. Only a refusal the daemon can prove is the owner's counts (not a delegate's, a rule's, or an unverified click). Read at each refusal.",
    default: false,
  },
]
