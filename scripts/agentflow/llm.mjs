/**
 * agentflow LLM engine router — one call surface, two backends.
 *
 *   engine "local"  → spawn the Claude Code CLI (`claude -p`). Uses the
 *                     developer's subscription; no API key needed. This is
 *                     the default for local hooks.
 *   engine "cloud"  → POST api.anthropic.com (needs CLAUDE_CODE_OAUTH_TOKEN).
 *                     Used in CI and as a no-CLI fallback.
 *
 * Both return the model's raw text. Callers that expect JSON should strip
 * code fences (see `stripFences`) before parsing.
 */

import { spawnSync } from 'node:child_process'

const CLAUDE_CODE_PREFIX = "You are Claude Code, Anthropic's official CLI for Claude."
const DEFAULT_CLOUD_MODEL = 'claude-haiku-4-5-20251001'

/** Strip ```json … ``` / ``` … ``` fences a CLI model may wrap output in. */
export function stripFences(text) {
  const t = text.trim()
  const m = t.match(/^```(?:json)?\s*\n([\s\S]*?)\n```$/)
  return (m ? m[1] : t).trim()
}

/**
 * Robustly parse a JSON object a model returned, even when it ignored
 * "reply with only JSON" — handles ```json fences anywhere, leading/trailing
 * prose, etc. Tries: a fenced block → the raw text → the first `{`…last `}`
 * slice. Throws only if no parseable object is found. Use this instead of
 * `JSON.parse(stripFences(...))` for any model output.
 */
export function parseJsonLoose(text) {
  const raw = String(text)
  const candidates = []
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence) candidates.push(fence[1])
  candidates.push(raw)
  const s = raw.indexOf('{')
  const e = raw.lastIndexOf('}')
  if (s !== -1 && e > s) candidates.push(raw.slice(s, e + 1))
  for (const c of candidates) {
    try {
      return JSON.parse(c.trim())
    } catch {
      /* try next */
    }
  }
  throw new Error(`no parseable JSON object in model output: ${raw.slice(0, 120)}…`)
}

/**
 * Parse the LAST JSON object in a text — for outputs where the verdict is the
 * final message of a longer transcript (an agent session's output tail). The
 * loose parser above slices first-`{`…last-`}` across the whole text, which
 * breaks as soon as any earlier prose or tool output contains a brace; this
 * walks the `{` positions from the end and returns the first slice that
 * parses. Falls back to `parseJsonLoose` (fences, whole text) before giving up.
 */
export function parseLastJsonObject(text) {
  const raw = String(text)
  const end = raw.lastIndexOf('}')
  if (end !== -1) {
    for (let s = raw.lastIndexOf('{', end); s !== -1; s = raw.lastIndexOf('{', s - 1)) {
      try {
        const v = JSON.parse(raw.slice(s, end + 1))
        if (v && typeof v === 'object' && !Array.isArray(v)) return v
      } catch {
        /* keep walking back */
      }
      if (s === 0) break
    }
  }
  return parseJsonLoose(raw)
}

export async function runLlm({ system, user, engine = 'local', model, claudeBin = 'claude' }) {
  return engine === 'cloud'
    ? runCloud({ system, user, model })
    : runLocal({ system, user, model, claudeBin })
}

/**
 * Env for the spawned `claude`. Inside an agent session (CLAUDECODE set) the
 * inherited CLAUDE_CONFIG_DIR is the session's isolated adapter-config dir,
 * which holds no login: `claude -p` exits 1 with "Not logged in". Drop it so
 * the CLI falls back to the developer's own config. Set
 * AGENTFLOW_CLAUDE_CONFIG_DIR to point the child at a specific dir instead.
 */
export function buildLocalEnv(env = process.env) {
  const out = { ...env }
  if (env.AGENTFLOW_CLAUDE_CONFIG_DIR) {
    out.CLAUDE_CONFIG_DIR = env.AGENTFLOW_CLAUDE_CONFIG_DIR
  } else if (env.CLAUDECODE) {
    delete out.CLAUDE_CONFIG_DIR
  }
  return out
}

const MAX_ERR_CHARS = 2000

function bounded(text) {
  const t = String(text ?? '').trim()
  return t.length > MAX_ERR_CHARS ? `${t.slice(0, MAX_ERR_CHARS)}…` : t
}

/** `claude -p` prints its real failure (auth, config…) on stdout, so report both. */
export function describeLocalFailure(res, claudeBin) {
  const parts = []
  const stderr = bounded(res.stderr)
  const stdout = bounded(res.stdout)
  if (stderr) parts.push(`stderr: ${stderr}`)
  if (stdout) parts.push(`stdout: ${stdout}`)
  return `[agentflow] local engine: ${claudeBin} ${res.signal ? `killed by ${res.signal}` : `exited ${res.status}`}: ${parts.join(' | ') || '(no output)'}`
}

export function runLocal({ system, user, model, claudeBin = 'claude', env = process.env }) {
  // The CLI has no separate system slot in print mode, so prepend it.
  const prompt = `${system}\n\n--- INPUT ---\n${user}`
  const args = ['-p', prompt]
  if (model) args.push('--model', model)
  const res = spawnSync(claudeBin, args, {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    env: buildLocalEnv(env),
  })
  if (res.error) {
    throw new Error(
      `[agentflow] local engine: cannot spawn "${claudeBin}" ` +
        `(${res.error.message}). Install the Claude Code CLI or set ` +
        `engine "cloud" in .agentflow.local.json.`,
    )
  }
  if (res.status !== 0) {
    throw new Error(describeLocalFailure(res, claudeBin))
  }
  return res.stdout.trim()
}

async function runCloud({ system, user, model = DEFAULT_CLOUD_MODEL }) {
  const token = process.env.CLAUDE_CODE_OAUTH_TOKEN
  if (!token) {
    throw new Error('[agentflow] cloud engine: CLAUDE_CODE_OAUTH_TOKEN is not set.')
  }
  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'anthropic-beta': 'oauth-2025-04-20',
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model,
      max_tokens: 512,
      // The subscription token is only accepted for Claude Code traffic.
      system: [{ type: 'text', text: CLAUDE_CODE_PREFIX }, { type: 'text', text: system }],
      messages: [{ role: 'user', content: user }],
    }),
  })
  if (!response.ok) {
    throw new Error(`[agentflow] cloud engine: API error ${response.status}: ${await response.text()}`)
  }
  const data = await response.json()
  return (data.content?.[0]?.text ?? '').trim()
}
