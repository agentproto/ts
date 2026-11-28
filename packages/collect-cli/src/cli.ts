#!/usr/bin/env node
import { defaultIo, main } from "./main"

// Failure until the command says otherwise: a crash or a kill never reads as success.
process.exitCode = 1
process.stdout.on("error", () => process.exit(1)) // a closed pipe
const controller = new AbortController()
process.once("SIGINT", () => controller.abort())
process.once("SIGTERM", () => controller.abort())

main(process.argv.slice(2), { ...defaultIo(), signal: controller.signal })
  .then((code) => {
    // Let stdout flush on a pipe; exit anyway if something else keeps the loop alive.
    process.exitCode = code
    // Wait until everything written to stdout has been handed over.
    process.stdout.write("", () => undefined)
    setTimeout(() => process.exit(code), 5000).unref()
  })
  .catch((err) => {
    process.stderr.write(`collect: unhandled error: ${err instanceof Error ? err.message : String(err)}\n`)
    process.exit(1)
  })
