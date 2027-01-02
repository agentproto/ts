// Credential rotation for the agentproto-run action: the pure half.
//
// A lane that funds its model with an API key used to take the FIRST key that
// was set (`secrets.A || secrets.B || secrets.C`), not the first one that still
// works. When that key's quota or credit ran out ("Free usage limit reached",
// "insufficient balance"), the review failed even though the next key was
// fine. The `credential-ladder` input lists the keys in order; run-with-
// rotation.mjs runs the driver with the first usable rung and, when a run
// fails because the key's quota or credit is exhausted, the key expired, or
// the turn came back empty (see `rotationDecision`), runs it again with the
// next rung. Nothing here reads or prints a key value except to pass it on.
//
// Ladder grammar, one rung per line (blank lines and `#` comments ignored):
//
//   <KEY_ENV | no-key> <ROUTE | MODEL> [first-reply=<seconds>s] [<EXPORT_ENV> ...]
//
//   · `no-key`: a declared keyless rung. It sends no credential at all, so it
//     must name a free MODEL and can export nothing. Only this word makes a
//     rung keyless: a KEY_ENV that is unset or empty is reported and skipped.
//   · KEY_ENV: the env var on the action step that holds the key (from a
//     secret). Every KEY_ENV is removed from the driver's env; only the active
//     rung's key reaches the daemon, under the action's `provider-key-env` and
//     in the adapter auth of `~/.agentproto/config.json`.
//   · ROUTE (`opencode`) or MODEL (`opencode-go/deepseek-v4.1-flash`): the
//     model route this key funds (the provider prefix before the `/`). When the
//     lane model is on that route the rung runs the lane model; otherwise it
//     runs MODEL, and a rung given only a ROUTE is skipped (that key cannot
//     fund the lane model).
//   · first-reply: cut the run when the agent has shown no tool call and no
//     token by then (a provider that answers nothing), instead of waiting for
//     the action's idle timeout.
//   · EXPORT_ENV: extra env names that also receive the rung's key (an adapter
//     that reads a second variable for the same route).

/** The word that declares a rung without a credential. Not a valid env name, so
 *  it can never be the name of a secret, misspelt or not. */
export const NO_KEY = "no-key"

/** Every env name that could hand a credential to the agent of a keyless rung. */
const CREDENTIAL_ENV_RE =
  /^(?:PROVIDER_KEY(?:_ENV)?|OPENCODE_(?:GO_)?API_KEY(?:_\w+)?|OPENCODE_CONFIG_CONTENT|ANTHROPIC_(?:API_KEY|AUTH_TOKEN)|CLAUDE_CODE_OAUTH_TOKEN)$/

/** `env` without any model credential (a copy). */
export const withoutCredentials = env => Object.fromEntries(Object.entries(env).filter(([name]) => !CREDENTIAL_ENV_RE.test(name)))

/** Failure reasons that move a lane to its next credential. A refused key
 *  (`Invalid credential`, 401) is the one failure that does not. */
export const ROTATE_CLASSES = ["usage-limit", "credit-exhausted", "key-expired", "silent", "empty-turn"]

// A quota cap on the key ("Free usage limit reached", "Go usage limit
// exceeded", Claude's "hit your weekly limit", OpenAI's "exceeded your current
// quota"). A plain rate limit (429, "too many requests") is NOT one: it clears
// with backoff on the same key, which the session's own turnRetry handles.
// OpenCode 2.6 replaces the server's "Free usage limit reached. This workspace
// has OpenCode Go ..." with "OpenCode Go is active. Switch to an OpenCode Go
// model to keep going.": same refusal, so it is the same class.
const USAGE_LIMIT_RE =
  /\bOpenCode Go is active\b.*\bswitch to an OpenCode Go model\b|\busage limit (?:reached|exceeded)\b|\bhit your (?:session|usage|weekly(?: usage)?) limit\b|\b(?:weekly|monthly|daily) limit (?:reached|exceeded)\b|\bquota (?:reached|exceeded|exhausted)\b|\bexceeded your (?:current )?quota\b|\binsufficient_quota\b|\bspend(?:ing)? limit (?:reached|exceeded)\b/i

// The key's prepaid balance is gone. "Invalid credential" / 401 is NOT one:
// a refused key is a configuration error, not something the next key fixes
// silently.
const CREDIT_EXHAUSTED_RE =
  /\binsufficient[ _-]?(?:credits?|balance|funds)\b|\bcredit balance (?:is )?too low\b|\bout of credits?\b|\bcredits? (?:exhausted|depleted)\b|\bbalance (?:is )?(?:exhausted|depleted|insufficient)\b|\bpayment required\b|\b(?:HTTP|status|code)[ :=]*402\b/i

// The key is dead for good ("This API key has expired. Create a new API key in
// OpenCode Console"): the next key may still work.
const KEY_EXPIRED_RE = /\b(?:api )?key (?:has )?expired\b|\bexpired (?:api )?key\b/i

// The provider refused the key itself. A wrong secret is a configuration error
// the owner must see, so the lane stops on it instead of hiding it.
const KEY_REFUSED_RE =
  /\binvalid[ _-]?(?:credentials?|api[ _-]?key|x-api-key|token)\b|\bunauthori[sz]ed\b|\b(?:HTTP|status|code)[ :=]*401\b|^\s*401\b/i

// The workflow host's wording for a turn with no assistant output and no tool
// call (sessions-registry-agent-host.ts). A capped or dead key often ends that
// way with no provider error line at all.
const EMPTY_TURN_RE = /\bproduced an empty turn\b/i

/**
 * Should a failed run move to the next rung? Checked in this order:
 *   1. a usage cap or exhausted credit (`classifyCredentialFailure`) rotates;
 *   2. an expired key rotates (`key-expired`);
 *   3. a refused key (`Invalid credential`, 401) does NOT rotate;
 *   4. a run the driver cut for showing no progress rotates (`silent`);
 *   5. an empty turn rotates (`empty-turn`): the run error says so, or the
 *      driver saw a session whose last turn was empty;
 *   6. anything else does not rotate.
 * The caller still only rotates a run that completed no step and delivered
 * nothing. Returns `{ rotate, reason }`.
 */
export function rotationDecision({ errorTexts, emptyTurn, idleExpired } = {}) {
  const texts = (errorTexts ?? []).filter(t => typeof t === "string" && t)
  const quota = classifyCredentialFailure(texts)
  if (quota) return { rotate: true, reason: quota }
  if (texts.some(t => KEY_EXPIRED_RE.test(t))) return { rotate: true, reason: "key-expired" }
  if (texts.some(t => KEY_REFUSED_RE.test(t))) return { rotate: false, reason: "key-refused" }
  if (idleExpired === true) return { rotate: true, reason: "silent" }
  if (emptyTurn === true || texts.some(t => EMPTY_TURN_RE.test(t))) return { rotate: true, reason: "empty-turn" }
  return { rotate: false, reason: "other" }
}

/** Classify one failed run from its error texts. Returns the first quota or
 *  credit class found, or undefined (the failure is not about the key's quota). */
export function classifyCredentialFailure(texts) {
  let credit = false
  for (const text of texts ?? []) {
    if (typeof text !== "string" || !text) continue
    if (USAGE_LIMIT_RE.test(text)) return "usage-limit"
    if (CREDIT_EXHAUSTED_RE.test(text)) credit = true
  }
  return credit ? "credit-exhausted" : undefined
}

// What OpenCode reports once the driver itself stopped the session: the result
// of the cut, never its cause.
const AFTER_CUT_RE = /\bOpenCode server is unavailable\b/i

/**
 * The provider's own words for a failed run, as one short line for the log, or
 * undefined when it gave none. The text that decided the class comes first;
 * the host's generic empty-turn wording and the error caused by our own idle
 * cut are not causes. Keys, workspace ids and links are removed.
 */
export function failureCause({ errorTexts, idleExpired } = {}) {
  const texts = (errorTexts ?? []).filter(
    t => typeof t === "string" && t.trim() && !EMPTY_TURN_RE.test(t) && !(idleExpired === true && AFTER_CUT_RE.test(t)),
  )
  const text = [USAGE_LIMIT_RE, CREDIT_EXHAUSTED_RE, KEY_EXPIRED_RE, KEY_REFUSED_RE].map(re => texts.find(t => re.test(t))).find(Boolean) ?? texts[0]
  if (!text) return undefined
  const line = text
    .replace(ANSI_RE, "")
    .replace(/https?:\/\/\S+/g, "<link>")
    .replace(/\b(?:sk|oc|ocg|key|wrk|org)[-_][A-Za-z0-9_-]{6,}/g, "<redacted>")
    .replace(/\s+/g, " ")
    .trim()
  return line.length > 200 ? `${line.slice(0, 200)}...` : line
}

/** Has any session of the run shown a tool call, a token or a finished turn? */
export const hasReplied = sessions =>
  Object.values(sessions ?? {}).some(s => [s.toolCallsThisTurn, s.tokensIn, s.tokensOut, s.turnsCompleted].some(n => Number(n) > 0))

/**
 * Watches for a model that answers nothing. Call it with the sessions of each
 * progress check: true once a session has been up for `seconds` without any
 * reply. The clock starts when a session is first listed, so the time a box
 * takes to start (several minutes are allowed) is not counted.
 */
export function firstReplyWatch(seconds) {
  let since
  let replied = false
  return (sessions, now = Date.now()) => {
    if (Object.keys(sessions ?? {}).length > 0) since ??= now
    replied ||= hasReplied(sessions)
    return !replied && since !== undefined && now - since >= seconds * 1000
  }
}

const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g

// A role heading of an `agent_export` markdown transcript ("### 🧑 User",
// "### ⚙️ System", "### 🔧 Tool · `bash`", see transcript-export.ts ROLE_ICON).
// Other `### ` lines (a prompt's own markdown) do not change the section.
const ROLE_HEADING_RE = /^### \S+ (User|Assistant|Tool|System)\b/u

/** The adapter-reported error lines of a session's output or exported
 *  transcript: lines that start with `[error] ` once ANSI colour is stripped.
 *  Lines of a `### 🧑 User` message (the prompt, which can quote a prior
 *  review) are skipped, so prompt text cannot pose as a provider error. */
export function errorLinesFromText(text) {
  const out = []
  let inUserSection = false
  for (const raw of String(text ?? "").split("\n")) {
    const line = raw.replace(ANSI_RE, "").trim()
    const role = ROLE_HEADING_RE.exec(line)
    if (role) {
      inUserSection = role[1] === "User"
      continue
    }
    if (inUserSection) continue
    if (line.startsWith("[error] ")) out.push(line.slice("[error] ".length))
  }
  return out
}

const routeOf = model => (typeof model === "string" && model.includes("/") ? model.slice(0, model.indexOf("/")) : "")

/** Same zero-priced test as the ci.yml metered guard. */
const isFreeModel = model => /-free$/.test(model) || /\/big-pickle$/.test(model)

/** Parse the ladder text into `{ keyEnv, keyless?, route, model?, firstReplySeconds?, exportAs }` entries. */
export function parseCredentialLadder(spec) {
  const entries = []
  for (const raw of String(spec ?? "").split("\n")) {
    const line = raw.replace(/#.*$/, "").trim()
    if (!line) continue
    const [keyEnv, target, ...rest] = line.split(/\s+/)
    const firstReply = rest.map(word => /^first-reply=([1-9]\d*)s$/.exec(word)).find(Boolean)
    const exportAs = rest.filter(word => word !== firstReply?.[0])
    const keyless = keyEnv === NO_KEY
    if (!keyless && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(keyEnv ?? "")) {
      throw new Error(`credential-ladder: "${keyEnv}" is not an env var name`)
    }
    if (!target) throw new Error(`credential-ladder: ${keyEnv} names no route or model`)
    for (const name of exportAs) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        throw new Error(`credential-ladder: ${keyEnv} exports to "${name}", which is not an env var name`)
      }
    }
    const isModel = target.includes("/")
    if (keyless && (!isModel || !isFreeModel(target))) throw new Error(`credential-ladder: ${NO_KEY} needs a free model, got "${target}"`)
    if (keyless && exportAs.length > 0) throw new Error(`credential-ladder: ${NO_KEY} has no key to export to ${exportAs.join(", ")}`)
    entries.push({
      keyEnv,
      ...(keyless ? { keyless } : {}),
      route: isModel ? routeOf(target) : target,
      ...(isModel ? { model: target } : {}),
      ...(firstReply ? { firstReplySeconds: Number(firstReply[1]) } : {}),
      exportAs,
    })
  }
  return entries
}

/**
 * Resolve the ladder into the rungs this run can try, in order.
 *
 *   · a rung whose KEY_ENV is unset or empty is skipped and listed in
 *     `missing`: it never runs without its key;
 *   · a `no-key` rung always runs its own MODEL, with no credential;
 *   · a rung holding the same key as an earlier one for the same model is
 *     skipped (one secret copied under two names would only be rotated onto
 *     itself); the same key may appear again with a different model;
 *   · the rung model is the lane model when it is on the rung's route, else
 *     the rung's own MODEL, else the rung is skipped. With `pinned`, a rung
 *     that names a MODEL runs that one (an ordered list of model and key);
 *   · a rung model other than the lane model must be zero-priced or listed in
 *     `allowedMetered` (the owner-only AGENT_ALLOWED_METERED_MODELS), the same
 *     fail-closed rule as the metered guard: the lane model already passed it;
 *   · a (key, model) pair listed in `exhausted` (an earlier lane of this job
 *     hit its cap) is skipped.
 *
 * Returns `{ rungs, skipped, missing }`; `skipped` holds one log line per dropped rung
 * (env names and models only, never a value).
 */
export function resolveCredentialRungs({ ladder, env, laneModel, allowedMetered = [], exhausted = [], pinned = false }) {
  const rungs = []
  const skipped = []
  const missing = []
  const seen = new Map()
  const lane = typeof laneModel === "string" ? laneModel.trim() : ""
  for (const entry of ladder) {
    const value = entry.keyless ? NO_KEY : env[entry.keyEnv]
    if (typeof value !== "string" || value.trim() === "") {
      skipped.push(`${entry.keyEnv} is not set`)
      missing.push({ keyEnv: entry.keyEnv, model: entry.model ?? lane })
      continue
    }
    let model
    if (entry.keyless) model = entry.model
    else if (lane && routeOf(lane) === entry.route && !(pinned && entry.model)) model = lane
    else if (entry.model) model = entry.model
    else {
      skipped.push(`${entry.keyEnv} funds the ${entry.route} route, the lane model ${lane || "(none)"} is not on it`)
      continue
    }
    const seenKey = `${value}\0${model}`
    if (seen.has(seenKey)) {
      skipped.push(`${entry.keyEnv} holds the same key as ${seen.get(seenKey)} for ${model}`)
      continue
    }
    seen.set(seenKey, entry.keyEnv)
    if (model !== lane && !isFreeModel(model) && !allowedMetered.includes(model)) {
      skipped.push(`${entry.keyEnv}: ${model} is metered and not listed in AGENT_ALLOWED_METERED_MODELS`)
      continue
    }
    if (exhausted.includes(`${entry.keyEnv} ${model}`) || exhausted.includes(`${entry.keyEnv} *`)) {
      skipped.push(`${entry.keyEnv} already reported an exhausted quota or credit for ${model} in this job`)
      continue
    }
    rungs.push({
      keyEnv: entry.keyEnv,
      ...(entry.keyless ? { keyless: true } : {}),
      model,
      ...(entry.firstReplySeconds ? { firstReplySeconds: entry.firstReplySeconds } : {}),
      exportAs: entry.exportAs,
    })
  }
  return { rungs, skipped, missing }
}

/** The exhausted-pair record of a failed rung: credit is per key, a usage
 *  cap is recorded for the (key, model) pair. */
export const exhaustedRecord = (rung, failureClass) =>
  failureClass === "credit-exhausted" && !rung.keyless ? `${rung.keyEnv} *` : `${rung.keyEnv} ${rung.model}`

const isPlainObject = v => v !== null && typeof v === "object" && !Array.isArray(v)

/**
 * The agentic-review config a rung runs with. The lane's model is what the
 * workflow's `model` selector reads (`reviewerModel`), so a rung model must
 * land there, not only in the adapter options: otherwise the session runs the
 * config's model with the rung's key (a Go key on a Zen model answers an
 * empty turn). Per-verb `commands.<verb>.reviewerModel` overrides and
 * `reviewerTurnRetry.rotate` targets on another route are moved to / dropped
 * for the rung model, since the rung's key cannot fund them.
 *
 * With `pinned` (the ordered list of model and key) the list is the only source
 * of models: see {@link pinnedLayer}.
 */
export function reviewConfigForRung(reviewConfig, model, { pinned = false } = {}) {
  if (!isPlainObject(reviewConfig) || typeof model !== "string" || !model) return reviewConfig
  if (pinned) {
    const next = pinnedLayer({ ...reviewConfig, reviewerModel: model, ...(reviewConfig.model !== undefined ? { model } : {}) }, model)
    // A config that names no harness gets the paid default downstream.
    next.reviewerAdapter = "opencode"
    if (isPlainObject(reviewConfig.commands)) {
      next.commands = Object.fromEntries(Object.entries(reviewConfig.commands).map(([verb, cfg]) => [verb, pinnedLayer(cfg, model)]))
    }
    return next
  }
  const route = routeOf(model)
  const next = { ...reviewConfig, reviewerModel: model, ...(reviewConfig.model !== undefined ? { model } : {}) }
  if (isPlainObject(reviewConfig.commands)) {
    const commands = {}
    for (const [verb, cfg] of Object.entries(reviewConfig.commands)) {
      commands[verb] =
        isPlainObject(cfg) && typeof cfg.reviewerModel === "string" && routeOf(cfg.reviewerModel) !== route
          ? { ...cfg, reviewerModel: model }
          : cfg
    }
    next.commands = commands
  }
  const retry = reviewConfig.reviewerTurnRetry
  if (isPlainObject(retry) && Array.isArray(retry.rotate)) {
    const rotate = retry.rotate.filter(t => !isPlainObject(t) || routeOf(t.model) === route)
    const { rotate: _dropped, ...rest } = retry
    next.reviewerTurnRetry = rotate.length > 0 ? { ...rest, rotate } : rest
  }
  return next
}

/** One config layer (global or per verb) that can name no other model and no
 *  other harness than the rung's: retry rotation and fallback targets,
 *  placement rung models and per-rung retry policies are all removed. */
function pinnedLayer(layer, model) {
  if (!isPlainObject(layer)) return layer
  const next = { ...layer }
  delete next.cloud
  delete next.reviewerFallbackModels
  if (next.reviewerModel !== undefined) next.reviewerModel = model
  if (next.reviewerAdapter !== undefined) next.reviewerAdapter = "opencode"
  if (isPlainObject(next.reviewerTurnRetry)) {
    const { rotate: _r, rotateOn: _o, fallback: _f, ...retry } = next.reviewerTurnRetry
    next.reviewerTurnRetry = retry
  }
  if (Array.isArray(next.reviewerPlacement?.ladder)) {
    next.reviewerPlacement = {
      ...next.reviewerPlacement,
      ladder: next.reviewerPlacement.ladder.map(({ model: _m, turnRetry: _t, ...rung }) => rung),
    }
  }
  return next
}

/** The config with no credential name left in a box's env passthrough: each name
 *  there is strict, and a keyless rung has none to give. */
function withoutKeyPassthrough(value, key) {
  if (Array.isArray(value)) {
    return key === "reviewerSandboxEnv" || key === "passthrough"
      ? value.filter(name => !CREDENTIAL_ENV_RE.test(name))
      : value.map(v => withoutKeyPassthrough(v))
  }
  if (!isPlainObject(value)) return value
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withoutKeyPassthrough(v, k)]))
}

/** WORKFLOW_INPUT (a JSON string) with its `reviewConfig` moved to the rung
 *  model. A non-JSON input or one without a reviewConfig is returned as is. */
export function workflowInputForRung(workflowInput, model, options = {}) {
  let parsed
  try {
    parsed = JSON.parse(workflowInput)
  } catch {
    return workflowInput
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.reviewConfig)) return workflowInput
  const reviewConfig = reviewConfigForRung(parsed.reviewConfig, model, options)
  return JSON.stringify({ ...parsed, reviewConfig: options.keyless ? withoutKeyPassthrough(reviewConfig) : reviewConfig })
}

/** `~/.agentproto/config.json` with the adapter's api-key auth and model
 *  option moved to the rung. Only an existing api-key auth is rewritten; a
 *  keyless rung has its auth removed. */
export function agentConfigForRung(config, adapter, rung, keyValue) {
  if (!isPlainObject(config)) return config
  const adapters = config.defaults?.adapters
  const current = isPlainObject(adapters) ? adapters[adapter] : undefined
  if (!isPlainObject(current)) return config
  const nextAdapter = { ...current }
  if (rung.keyless) delete nextAdapter.auth
  else if (isPlainObject(current.auth) && current.auth.mode === "api-key") {
    nextAdapter.auth = { ...current.auth, apiKey: keyValue }
  }
  if (rung.model) nextAdapter.options = { ...(isPlainObject(current.options) ? current.options : {}), model: rung.model }
  return {
    ...config,
    defaults: { ...config.defaults, adapters: { ...adapters, [adapter]: nextAdapter } },
  }
}

/**
 * Did a bot post a review on the PR since `since` (ms)? A host-side reviewer
 * posts without leaving an artifact marker, and its step is not done yet when
 * the idle cut lands, so a silent lane is checked against GitHub before the
 * next one runs. An API failure answers true: no second review on a doubt.
 * A dismissed or set-aside review, or one on another commit than `headSha` (the
 * commit to read, when the job names it), is not a posted review.
 */
export async function reviewPostedSince({ api = "https://api.github.com", repo, pr, token, since, headSha, fetchImpl = fetch }) {
  try {
    for (let page = 1; page <= 10; page++) {
      const res = await fetchImpl(`${api}/repos/${repo}/pulls/${pr}/reviews?per_page=100&page=${page}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" },
        signal: AbortSignal.timeout(20_000),
      })
      if (!res.ok) return true
      const reviews = await res.json()
      const counts = r =>
        r?.user?.type === "Bot" &&
        Date.parse(r.submitted_at) >= since - 5_000 &&
        r.state !== "DISMISSED" &&
        !String(r.body ?? "").trimEnd().endsWith("<!-- read-head -->") &&
        (!headSha || r.commit_id === headSha)
      if (reviews.some(counts)) return true
      if (reviews.length < 100) return false
    }
    return true
  } catch {
    return true
  }
}
