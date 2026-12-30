import { loadConfigStrictWithRaw } from "./config-strict.js"
import { withConfigLock } from "./config-lock.js"
import { saveConfig, CONFIG_FILE_PATH } from "./save-config.js"
import type { AgentprotoConfig } from "./config.js"
import { readFileSync } from "node:fs"

/**
 * The one way to change `config.json`: under the configuration lock, read STRICTLY, apply `mutate` to what is there NOW, write only if the file
 * still holds the bytes that were read (`commitIf`, the guard against a writer that does not take the lock). `mutate` returns the new
 * configuration, or `undefined` to write nothing, and a `value` handed back to the caller. Throws `ConfigLockError` (nothing written) when the
 * lock is not had in time, `ConfigUnreadableError` when the file cannot be read, and `ConfigChangedError` when an unlocked writer changed the file
 * between the read and the commit.
 */
export async function updateConfig<T>(
  mutate: (current: AgentprotoConfig) => { config?: AgentprotoConfig; value: T } | Promise<{ config?: AgentprotoConfig; value: T }>,
  opts: { path?: string; rejectDuplicateKeys?: boolean; preserveVersion?: boolean } = {},
): Promise<T> {
  const target = opts.path ?? CONFIG_FILE_PATH()
  return withConfigLock(target, async () => {
    const { config, raw } = await loadConfigStrictWithRaw(opts.path, { ...opts, forWrite: true })
    const out = await mutate(config)
    if (out.config === undefined) return out.value
    await saveConfigIfUnchanged(out.config, raw, target, opts)
    return out.value
  })
}

/** An unlocked writer (an editor) changed the file between the read and the commit; nothing was written. */
export class ConfigChangedError extends Error {
  constructor() {
    super("the configuration changed while it was being written; nothing was written, try again")
    this.name = "ConfigChangedError"
  }
}

/**
 * Writes `next` only if the file still holds `raw` (the text it was read as, `null` for an absent file): checked right before the rename, so a
 * writer that does not take the configuration lock (an editor) cannot have its change overwritten. Throws `ConfigChangedError` (nothing written).
 * For a caller that already holds the lock and read with `loadConfigStrictWithRaw`.
 */
export async function saveConfigIfUnchanged(next: AgentprotoConfig, raw: string | null, path?: string, opts: { preserveVersion?: boolean } = {}): Promise<void> {
  const target = path ?? CONFIG_FILE_PATH()
  let committed = false
  await saveConfig(next, path, {
    ...opts,
    commitIf: () => {
      try {
        committed = readFileSync(target, "utf8") === raw
      } catch (error) {
        committed = raw === null && (error as NodeJS.ErrnoException).code === "ENOENT"
      }
      return committed
    },
  })
  if (!committed) throw new ConfigChangedError()
}
