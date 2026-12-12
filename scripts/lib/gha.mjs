// GitHub Actions workflow-command helpers.
import { appendFileSync } from 'node:fs'

/** Appends `name=value` to $GITHUB_OUTPUT. A no-op outside Actions. Returns whether it wrote. */
export function setOutput(name, value, env = process.env, append = appendFileSync) {
  if (!env.GITHUB_OUTPUT) return false
  append(env.GITHUB_OUTPUT, `${name}=${value}\n`)
  return true
}

/** The `::error::` / `::warning::` / `::notice::` line for a message. */
export function annotation(level, message) {
  if (!['error', 'warning', 'notice'].includes(level)) throw new Error(`unknown annotation level: ${level}`)
  const text = String(message).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
  return `::${level}::${text}`
}

export const isActions = (env = process.env) => Boolean(env.GITHUB_ACTIONS)
