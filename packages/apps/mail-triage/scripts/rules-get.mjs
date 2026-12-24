#!/usr/bin/env node
// Prints the composed triage rules as JSON. Reads rules.json and
// settings.json from the app data directory the host passes in
// AGENTPROTO_APP_DATA_DIR. Dependency-free.
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { composeRules } from "../lib/rules.mjs"

const dir = process.env.AGENTPROTO_APP_DATA_DIR
if (!dir) {
  console.error("AGENTPROTO_APP_DATA_DIR is not set: the host did not pass the app data directory.")
  process.exit(2)
}

async function readJson(name) {
  try {
    return JSON.parse(await readFile(join(dir, name), "utf8"))
  } catch (err) {
    throw new Error(`cannot read ${name} in the app data directory: ${err.message}`)
  }
}

try {
  const [rules, settings] = await Promise.all([readJson("rules.json"), readJson("settings.json")])
  process.stdout.write(JSON.stringify(composeRules(rules, settings)))
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
}
