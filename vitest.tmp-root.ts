/**
 * One temporary root per test run, removed when the run ends. The temporary
 * homes are made under it, so a test or a worker cut short leaves nothing
 * behind. Only the directory made here is removed.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

export default function setup(): () => void {
  const root = mkdtempSync(join(tmpdir(), "agp-run-"))
  // Workers are started after this and inherit it.
  process.env.AGENTPROTO_TEST_TMP_ROOT = root
  const remove = (): void => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  // A dead worker ends the run by `process.exit`, without the teardown. Prepended:
  // vitest's own exit listener exits again, and later listeners never run.
  process.prependOnceListener("exit", remove)
  return remove
}
