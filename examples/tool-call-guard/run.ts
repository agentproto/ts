/**
 * Sample guardpoint evaluation over the tool-call-guard example pack.
 * Build @agentproto/guardpoint first, then run with Node:
 *   node examples/tool-call-guard/run.ts
 */
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  createRewriteLedger,
  evaluate,
  loadPack,
  type Projection,
} from "../../packages/guardpoint/dist/index.mjs"

const packDir = dirname(fileURLToPath(import.meta.url))
const loaded = await loadPack(packDir)
if (!loaded.ok) {
  console.error(loaded.errors.join("\n"))
  process.exit(1)
}

const projection: Projection = {
  text: "Please run an unrelated-refactor and fix the missing-test.",
  facts: { "tests-passed": true },
}

const verdict = await evaluate({
  seam: { canRewrite: true, canHold: true, canAnnotate: true, budgetMs: 250 },
  pack: loaded.pack,
  projection,
  turnId: "sample-turn",
  ledger: createRewriteLedger(),
})

console.log("verdict:", JSON.stringify(verdict, null, 2))
console.log("decision:", JSON.stringify(verdict.decision, null, 2))
