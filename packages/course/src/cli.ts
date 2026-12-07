#!/usr/bin/env node
import { main } from "./main.js"

process.exitCode = 1
main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code
  })
  .catch((err) => {
    process.stderr.write(`course: unhandled error: ${err instanceof Error ? err.message : String(err)}\n`)
    process.exitCode = 1
  })
