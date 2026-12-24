#!/usr/bin/env node
// Patches settings.json and prints the result as JSON.
// Usage: settings-set.mjs '<patch as one JSON object>'
import { setSettings } from "../lib/settings.mjs"
import { appDataDir, main } from "./cli-util.mjs"

await main(async () => {
  let patch
  try {
    patch = JSON.parse(process.argv[2] ?? "")
  } catch {
    throw new Error("the patch must be one JSON object argument")
  }
  return { settings: await setSettings(appDataDir(), patch) }
})
