#!/usr/bin/env node
import { defaultIo, main } from "./main"

const controller = new AbortController()
process.once("SIGINT", () => controller.abort())
process.once("SIGTERM", () => controller.abort())

main(process.argv.slice(2), { ...defaultIo(), signal: controller.signal })
  .then((code) => {
    // Let stdout flush on a pipe; exit anyway if something else keeps the loop alive.
    process.exitCode = code
    setTimeout(() => process.exit(code), 5000).unref()
  })
  .catch((err) => {
    process.stderr.write(`collect: unhandled error: ${err instanceof Error ? err.message : String(err)}\n`)
    process.exit(1)
  })
