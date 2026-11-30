import { describe, it } from "vitest"
import { loadBillingManifest } from "../manifest/index.js"
import { transferContractCases } from "../contract/index.js"
import { REFERENCE_MANIFEST } from "../testing/reference-manifest.js"
import { InMemoryStorage, ManualClock } from "../testing/index.js"

describe("transfer contract (the kit's own engine over its in-memory store)", () => {
  const clock = new ManualClock(Date.UTC(2026, 10, 20, 12, 0, 0))
  const manifest = loadBillingManifest(REFERENCE_MANIFEST, { strategies: [] })
  const cases = transferContractCases({
    stores: () => ({ storage: new InMemoryStorage(clock) }),
    clock,
    manifest,
  })
  for (const c of cases) it(c.name, c.run)
})
