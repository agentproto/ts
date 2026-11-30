import { describe, it } from "vitest"
import { createHolds } from "../spend/index.js"
import { storeContractCases } from "../contract/index.js"
import { InMemoryStorage, ManualClock } from "../testing/index.js"

describe("store contract (the kit's own engine over its in-memory index)", () => {
  const clock = new ManualClock(Date.UTC(2026, 10, 20, 12, 0, 0))
  const cases = storeContractCases({
    storage: () => new InMemoryStorage(clock),
    clock,
    engine: storage => createHolds({ storage, clock }, { asset: "credits" }),
    asset: "credits",
  })
  for (const c of cases) it(c.name, c.run)
})
