# @agentproto/collect

Building blocks for collecting public posts, articles and metrics with
provenance. The root entry is pure: no filesystem, no network, one runtime
dependency (`zod`). Only the `@agentproto/collect/node` entry touches the
filesystem (Node built-ins only).

## What is in it

- **Schemas** (zod, with inferred types): `CollectItem`, `Observation`,
  `Actor` (with audience readings), `Pickup`, `Recipe`, `RunReport`,
  `Coverage`.
- **Ids**: `itemId(source, nativeId)` gives `source:nativeId`;
  `itemIdFromUrl(source, url)` hashes the canonical URL when a platform gives
  no id.
- **`canonicalUrl(url)`**: lowercase host, no fragment, no credentials, no
  default port, tracking parameters removed (`utm_*`, `fbclid`, `gclid`,
  `mc_cid`, `mc_eid`, `ref_src`, `igshid`, ...; `si` on YouTube hosts only), remaining
  parameters sorted, no trailing slash. It only normalises http(s); any other
  input comes back trimmed and unchanged. The result is a dedup key: keep the
  original URL too, and pass the final URL (redirects are not followed).
- **`textFingerprint(text)`**: SHA-256 of the text after case, whitespace and
  punctuation normalisation. Hashing goes through Web Crypto
  (`crypto.subtle`), so it is async and needs no Node built-in. Text that normalises to nothing
  returns `undefined` (no content id).
- **`STORE_SCHEMA_VERSION`**: version of the stored shapes.
- **`CollectStore`**: the port the engine writes to (raws by content hash,
  items, observations, actors, pickups, a seen index, run records, a writer
  lock), and `memoryStore()` implementing it. Reads are streaming `Reader`s
  that expose a `skipped` count of unreadable lines.
- **`@agentproto/collect/node`**: `initStore(path)` / `openStore(path)`, the
  same port on disk (Node built-ins only). See "On-disk store" below.
- **Engine**: `createCollector({ store, transports, secrets, connectors, clock?, random? })`
  with `run(recipe, { signal, onEvent, runId? })` and `resume(runId)`. A
  connector (`defineConnector`, `registerConnector`) plans tasks, fetches
  through the transports it declares (`api`, `http`, `browser`, tried in
  order), and parses stored raws. 401/403/429, an empty body or a thrown
  `blocked`/`empty` error moves a task to the next transport (the report
  records the escalation); other statuses are `http` failures with no
  fallback. A verification (challenge) page seen by `http` or `api` moves the
  task to the next transport too, and fails it with cause `challenge` when none
  remains. A challenge seen by the `browser` is a hard stop: the raw is kept,
  there is no fallback, no new request is started for the connector for the
  rest of the run (requests already in flight are aborted) and its queued tasks are `skipped` with reason
  `challenge`.
  The whole root plan is written first in one atomic `plan.jsonl`. The engine
  stores every raw, parses and validates every raw of a task before writing
  anything, dedups on native id and canonical URL (the same exact text under two URLs keeps two items that share one `contentId`; the seen index maps
  each key to the item that owns it, so observations and links resolve to the
  owner), writes, then marks the task `done` with its counters. Observations
  and pickups carry `runId` and `taskId`, so a task redone after a crash does
  not double-count (readers drop the identical copy). A connector with no usable
  transport is `skipped` and the run goes on. A transport that throws
  `MissingSecretError` hands the task to the next declared transport; when none
  remains the task is `skipped` with reason `missing_secret:<NAME>` (the
  secret's name only) and a connector whose tasks were all skipped that way is
  reported `skipped`.
  Scheduling: a bounded pool (`recipe.workers`, default 8) for api/http
  attempts and a browser lane of one; each attempt is queued in the lane of its
  own transport, so a fallback moves the task between lanes. Every request goes
  through a per-host FIFO gate shared by all connectors (zero delay included).
  The host gate covers the `http` and `api` transports. The browser lane is
  serialised and paced by the connector delay (on `open` and `fetchInPage`);
  requests a page makes by itself are outside the engine.
  Start order is guaranteed per lane (by global order key) and non-browser
  tasks start first; there is no global order across the two lanes, by design.
  Each engine-written observation, pickup and actor carries a `recordKey` (hash of run,
  task, raw hash and position in the parse output): readers keep the first
  record of a key, so a task redone after a crash that fetches the same bytes never double-counts (a page whose bytes changed is a new raw and a new reading) while
  distinct readings with equal values are all kept. Limitation: two raws of the same task with identical bytes share record keys, so the second copy is dropped (identical bytes give identical readings). Each task start is recorded
  once (`started`) and charges the cap budget, so a crash after a start still
  counts. Resuming a run with no plan file plans it again from the frozen recipe.
  Also a per-connector cap, one writer, and the store lock held for the whole
  run and released last. One collector drives one store (the store lock makes a
  second run wait). A store failure surfaces as a `CollectRunError` after the
  active work has settled.
  `resume(runId)` reloads the frozen recipe, the plan and the task log, never
  refetches a `done` task, and redoes `pending`, `failed` and `skipped` ones in
  their recorded global order. Caps are restored from the task states: a
  retried failed task takes no new budget, and a task that took budget keeps its
  charge (`charged` on its records) even when it ends `skipped`.
  `computeCoverage(store, connectors)` gives the coverage cells;
  `withPrimaryMetric` counts only a declared primary counter. The transports are
  contracts only here (`HttpTransport`, `BrowserTransport`, `SecretsPort`,
  `TransportError`); implementations are supplied by the caller.
- `Recipe.sampling` is applied by the engine (see "Recipe sampling" below).

## Rules baked into the schemas

- A counter that is not available is absent from `metrics` and listed in
  `missing` with a reason. It is never zero.
- An item may have no subject and no author audience.
- An unknown audience is a reading with an `unknown` reason, never a zero.
  Karma stays typed `karma`.

```ts
import { CollectItem, canonicalUrl, itemIdFromUrl, textFingerprint } from "@agentproto/collect"

const url = canonicalUrl("https://Example.com/a/?utm_source=x#top") // https://example.com/a
const id = await itemIdFromUrl("web", url)
const contentId = await textFingerprint("Some article text")
CollectItem.parse({ id, source: "web", kind: "article", contentId, firstSeenAt: new Date().toISOString() })
```

## License

Apache-2.0

## On-disk store

```ts
import { initStore, openStore } from "@agentproto/collect/node"

const store = await initStore("./data") // creates it, or opens it if it exists
const lock = await store.acquireLock()
try {
  // ... write
} finally {
  await lock.release()
}
```

```
<store>/
  collect.json                 { "schemaVersion": 1 }
  raw/<connector>/<yyyy-mm>/<sha256>.<ext>.gz
  raw/index.jsonl              one line per fetch (url, date, status, transport, run, failure cause)
  items/<source>.jsonl         last line for an id wins
  observations/<source>.jsonl  append-only
  actors/<source>.jsonl        append-only
  pickups.jsonl                append-only
  seen.idx                     one dedup key per line (id:, url:, content:)
  runs/<runId>/                recipe.json, tasks.jsonl, sampling.jsonl, events.jsonl, report.json
```

- **Raws** are gzip, named by the SHA-256 of the body (the input bytes are
  copied before hashing). The same bytes for the same connector and month land
  on the same path and are written once; an existing file is verified (gunzip
  and hash) and rewritten if it is corrupt, in which case `stored` is `true`.
  The index line is appended on every fetch, failures included. Refs are
  parsed strictly (`parseRawRef`): anything but
  `raw/<connector>/<yyyy-mm>/<sha256>.<ext>.gz` is rejected.
- **Source filter**: items, observations and actors are filed by the prefix of
  their id (`hn` for `hn:1`, also for an actor ref). The `source` argument of
  `items()`, `observations()` and `actors()` means that prefix, in both stores.
- **Reads** skip lines that are not JSON or fail schema validation and count
  them in `reader.skipped`; they never throw. Only a missing file counts as
  empty; any other I/O error is raised. `getItem(id)` streams one source file
  and keeps the last match. A full `items()` read keeps the last line per id
  and buffers the unique ids of the files it reads in a map; run `compact`
  (planned) to keep files small.
- **Torn appends**: before the first append to a log file in a process (inside
  the write queue), a file whose last byte is not a newline gets a newline, so
  a torn tail stays a single skipped line. A torn `seen.idx` tail is ignored
  on load and removed once the lock is held.
- **Lock**: `collect.lock` is written to a unique tmp file and hard-linked into
  place, so it never exists empty; `EEXIST` means held, and a second
  `acquireLock()` throws `StoreLockedError`. A lock is stale when it was
  written on this host by a pid that is not alive (`pidAlive`, default
  `process.kill(pid, 0)`); a stale lock is broken automatically: the file is
  renamed to `collect.lock.stale-<token>` (one process wins the rename), read
  again, and only removed if it is still the dead holder's pid and token;
  otherwise it is linked back and the store is reported locked. A lock from
  another host, or an unreadable one, is never broken: remove it by hand.
  Taking the lock reloads the seen index from disk.
- **Writes** inside a process go through one queue, so appends never
  interleave; `seenAdd` persists before it updates the in-memory set and
  `rebuildSeenIndex` runs entirely inside the queue. One writer per store is
  assumed across processes: take the lock. Writing a task, sampling line,
  event or report for a run that was not created throws.
- **Versions**: `openStore` accepts the current schema version and refuses a
  newer one with `StoreVersionError`. For an older one it takes the lock
  (`StoreLockedError` if held), reads the version again, runs
  `options.migrations` (`{ [fromVersion]: ({ root }) => Promise<void> }`, each
  step moves N to N + 1) and rewrites `collect.json` after each step. A
  migration can be interrupted and run again, so write it to be idempotent. A
  missing step throws `StoreMigrationError`. `initStore` creates `collect.json`
  with an exclusive create, so concurrent calls are safe.
- `rebuildSeenIndex()` rewrites `seen.idx` from the current item of each id.

## HTTP and API transports (`@agentproto/collect/node`)

```ts
import { createApiTransport, createHttpTransport } from "@agentproto/collect/node"

const http = createHttpTransport({ minIntervalMs: 0 }) // the engine already gates each host
const api = createApiTransport({ http, secrets, auth: { type: "bearer", secret: "SERVICE_KEY" } })
const collector = createCollector({ store, transports: { http, api }, connectors })
```

`createHttpTransport(options)` is `fetch` with a policy, Node built-ins only:

- **Timeout** per attempt (`timeoutMs`, default 30 s; a request's own `timeoutMs` wins).
- **Retries** (`maxAttempts`, default 3) on network errors, 429 and 5xx, with
  exponential backoff and jitter (`baseDelayMs`, `maxBackoffMs`; `random` and
  `clock` are injectable). POST and PATCH are not retried unless
  `retryUnsafeMethods`.
- **`Retry-After`** replaces the backoff on 429 and 503. It is a
  non-negative integer number of seconds or an HTTP date (IMF-fixdate, RFC 850
  or asctime); anything else is ignored. Above `maxRetryAfterMs` (default
  30 s) the request gives up at once with cause `http` and the response status.
  Only a 429 then falls back to the next transport; a 503 is a final `http`
  failure.
- **Redirects** are followed by hand (at most `maxRedirects`); `url` in the
  response is the final one. `Authorization`, `Cookie`, `Proxy-Authorization`
  and the credential headers set by `createApiTransport` are dropped when a
  hop changes origin; a request whose credential is in the URL (query
  authentication) refuses such a hop with a `blocked` error. A redirect that
  turns a POST into a GET drops the body and its `Content-*` headers.
- **User-Agent** is `agentproto-collect` unless you set `userAgent` or a request header.
- **Size cap** (`maxBytes`, default 10 MiB): a 2xx body over the cap, declared
  or streamed, aborts the transfer with cause `http` and the response status
  (not retried, no fallback: a bigger page is not a transport problem). A
  non-2xx body is truncated to the cap instead.
- **Limiter** (`minIntervalMs`, default 1000, 0 turns it off): one pacing
  point at the send boundary. It paces the first send, every retry and every
  redirect hop to the same host, and a wait in its queue ends when the request
  is aborted. The engine gates the start of each task by the connector's
  `pace.delayMs`, so the first send of a task is paced by both; the two
  overlap (the later deadline wins) and do not add up. Retries and redirect
  hops never go back through the engine, so only this limiter paces them, even
  inside the engine: set `minIntervalMs` to the gap you want between those
  extra sends (0 leaves them unpaced). Used alone, keep the default.
- **Error responses**: once the headers arrived, the status and `Retry-After`
  are kept; a body that stalls or resets is cut short and the response still
  classifies by status. A cancellation by the caller always wins.
- Options are validated: a non-finite, negative or out-of-range value throws a
  `RangeError`.

Errors are always `TransportError`, with the failed body and extension kept
for the raw store:

| Situation | `cause` | Engine reaction |
|---|---|---|
| 401, 403 | `blocked` | falls back |
| 429 (retries used up or `Retry-After` too long) | `http`, status 429 | falls back |
| 503 (same) and other 5xx | `http`, status 5xx | final |
| verification page | `challenge` | falls back; stops the connector only when the browser met it |
| 2xx with no body | `empty` | falls back |
| DNS, reset, TLS, timeout, abort | `network` | no fallback |
| other 4xx, 5xx after retries, size cap | `http` | final |

A response is a verification page only with real evidence: the header
`cf-mitigated: challenge`; or a status of 403, 429 or 503 together with an
interstitial marker in the first 64 KiB of HTML (titles such as "Just a
moment" or "Attention required", "verify you are human", "checking your
browser", or a verification widget such as reCAPTCHA, hCaptcha or Turnstile);
or a page that is nothing but the interstitial (under 4 KiB, a marker or
widget, under 120 characters of visible text). A normal page that embeds a
widget or quotes a verification phrase is content, and non-HTML content types
are never flagged. These are heuristics: a page they miss is stored as a
normal response.

`createApiTransport({ http, secrets, auth })` adds the secret on every request:
`{ type: "bearer" | "header" | "query" }` (`name` for header and query,
`prefix` for header). A missing or empty secret throws `MissingSecretError`
before any request; the engine tries the next declared transport, else skips
the task with `missing_secret:<NAME>`. The secret value never leaves the
transport: every occurrence (raw, percent-encoded and form-encoded) is
replaced by `[redacted]` in the body bytes and headers of successful
responses, and in the message, url and body of errors; a query-parameter
secret is removed from the returned `url`, and the underlying error object is
dropped.

## Browser transport over an MCP client (`@agentproto/collect/node`)

`createMcpClient({ endpoint, headers?, protocolVersion?, timeoutMs?, signal? })`
is a streamable-HTTP MCP client on Node built-ins: `initialize`,
`notifications/initialized`, `listTools()`, `callTool(name, args, { signal, timeoutMs, detached })`.

- Replies are plain JSON or an event stream, read incrementally: each complete
  frame is consumed once (a bare CR, a bare LF or CRLF ends a line, also across
  chunks; multi-byte characters split across chunks are decoded whole), and
  only the JSON-RPC response whose id matches the request counts;
  notifications and other responses are ignored. The call returns as soon as
  its response is complete, even if the server keeps the stream open.
- The session id (`Mcp-Session-Id`) and the negotiated protocol version are
  taken from a successful `initialize` only, whose result must carry a
  `protocolVersion`. A server that gives no session id is used statelessly.
  Recovery is driven by the HTTP status 404 alone on a request that carried a
  session (the body is optional and read defensively: empty, `null`, an array
  with a `null`, or not JSON all work), uses the session generation the request
  carried, and is one serialised re-initialisation however many calls met it. A
  session whose replay fails is invalidated, never kept. A detached call
  (cleanup) waits for a handshake or recovery started by someone else only
  within its own deadline, and starts its own when that one was cancelled.
- Redirects are never followed by the platform (`redirect: "manual"`). A
  redirect to the same origin is followed, and the credentials are resent there
  only; a redirect to another origin is refused with a typed `http` error, for
  every method (a `DELETE` that ends the session included), and nothing is sent
  there. The location is not repeated in the message.
- Once its reply is read, the client lets go of the response stream without
  waiting for it to finish closing.
- Failures are `McpError` (`kind`: `http`, `rpc`, `protocol`, `timeout`,
  `aborted`, `network`) and keep the HTTP `status` and the JSON-RPC `code`.
- Scrubbing. The configured header values (any length) and credentials in the
  endpoint URL are removed from remote data before it leaves the client, field
  by field: every string of every content block (except its `type` and
  `mimeType`), structured content (keys and values), tool descriptions, error
  messages, error data and causes (an abort or timeout cause is rebuilt from a
  scrubbed message). Protocol control fields (`isError`, `type`, the shape of
  the result) are never touched. A caller that decodes wrappers itself (the
  proxy wrapper, a JSON text) passes `scrub: false`, decodes first, and then
  scrubs only the payload with `scrubResult` / `scrubValue` (decoded payload object keys included): raw JSON text that
  carries protocol structure is never scrubbed, and tool descriptors keep their
  name, schema keywords and property names (only `title` and `description`
  text is scrubbed). A raw occurrence is replaced by `[redacted]`. A text that
  still carries a value once its wrappers are removed (percent-encoding in
  either case, form `+`, JSON escapes such as `\uXXXX`, double encoding, inside
  JSON text) cannot be cut safely: it is dropped whole and replaced by
  `REDACTED_NOTICE`. Result blocks are scrubbed one by one, then the scrubbed
  concatenation is checked: a value that still shows there crosses a block
  boundary, and only the blocks that span touches are replaced.
  `client.scrub(text)` applies the same text rule.

`createBrowserTransport({ client, profile, instance?, proxy?, tools?, pace?, maxPages?, signal? })`
returns a `BrowserTransport` (`open`, `evaluate`, `fetchInPage`, `scroll`,
`waitFor`, `close`) plus `closeAll()`, `openPages()`, `pagesUsed()`,
`canList()` and `probe()`.

Tool profiles say how a browser server is driven:

| Profile | Tools | Addressing | Evaluate | Result |
|---|---|---|---|---|
| `CHROME_DEVTOOLS_PROFILE` (`chrome-devtools`) | `new_page`, `navigate_page`, `evaluate_script`, `close_page`, `list_pages` (chrome-devtools-mcp v1.14 and later) | the stable numeric `pageId` on every page tool | `function` argument | JSON in a fenced block |
| `CHROME_DEVTOOLS_INDEX_PROFILE` (`chrome-devtools-index`) | the same, plus `select_page` | fallback for servers that name pages by index (`pageIdx`) and act on the selected page | `function` argument | JSON in a fenced block |
| `TAB_TOOLS_PROFILE` (`tab-tools`) | `browser_new_tab`, `browser_navigate`, `browser_evaluate { expression, tabId, instance }`, `browser_close_tab`, `browser_list_owned_tabs` (optional) | the browser-issued `tabId` on every call | `expression`, so the body is wrapped as an IIFE | `content[0].text` is JSON `{ value, truncated }` |

`tools` overrides any tool name. `proxy: { tool, alias }` sends every call
through one tool taking `{ alias, toolName, args }`. `instance` is sent with
every call of a profile that takes one.

### The ownership lock

One lock per transport handle, separate from pacing, serialises verify, select,
act, close, create registration, sweeps and the page-budget reservation, so no
two of them interleave and an index never changes between the check and the
call. The engine runs one browser task at a time, so it costs nothing. Pacing
waits happen outside it. Cleanup (`close`, `closeAll`) takes it with its own
deadline (`cleanupTimeoutMs`) and, if it is still held then, acts anyway: it
only ever closes what it can prove is its own.

### Ownership of tabs

- **`tab-tools`**: the id the browser issued when the tab was created is the
  identity. Every call addresses that id. Nothing is ever matched by URL or by
  order.
- **`chrome-devtools`** (chrome-devtools-mcp v1.14 and later): the tools take a
  stable numeric `pageId` (`select_page`, `close_page`, `navigate_page`,
  `evaluate_script`), listed by `list_pages` as `<id>: <title> (<url>)`, and ids
  are never reused. Ownership is by id: a new page is created on a marker URL
  (a data URL with a full random UUID) and its id is the listed page whose URL
  equals that marker exactly. The transport never changes the browser's
  selection. If the server runs with page-id routing off it would act on the
  selected page, so right after a create the transport checks that a script run
  on the page it addressed really ran there, and fails closed (typed `blocked`)
  otherwise. `collect doctor` also says when the profile does not match the
  server's schema (`pageId` against `pageIdx`).
- **`chrome-devtools-index`** is the fallback for servers that return no page
  id: they name pages by index. It works in **exclusive mode only** (a browser
  session no other client drives). A page is found once, by its exact marker
  URL. After that, ownership is continuity: right before each call the pages are
  listed again, the count must be the one this transport's own opens and
  closes produce, and the page must still be at its index; a page that has not
  been navigated yet must still show its exact marker, so another page at the
  same index is never accepted. A different URL on a navigated page is a
  transition, checked for a verification page first. If continuity cannot be
  re-established nothing is done and the error is a typed `blocked` one. Every
  index-based mutation, cleanup included, runs under the ownership lock: if
  cleanup cannot get it within its deadline it does not close by index, and
  `leftOpen()` reports the tab (the CLI prints a warning).
  When the browser is shared, use `tab-tools` or `chrome-devtools`.

### Behaviour

- `evaluate(page, script)`: `script` is an expression (`document.title`) or a
  function body that returns (`const a = 1; return a`); the transport compiles
  it, without running it, to tell which. The value must be JSON. A `truncated: true` result is an error (`empty`, with the
  reason), never used silently. `isError: true`, a JSON-RPC error (`-32603`) and
  a timeout are `TransportError`s.
- `fetchInPage(page, request)`: only GET and HEAD. It navigates the tab to the
  target origin first when needed, then runs a same-origin `fetch` in the page
  and returns `{ status, headers, body, url }` (text bodies). A cross-origin
  redirect or a CORS failure has cause `blocked`. A response header that
  demands a verification (`cf-mitigated: challenge`, an `x-amzn-waf-action` of
  `captcha` or `challenge`) is a `challenge`, recognised from the headers
  alone, before the body is read. Otherwise only a bounded prefix (at most
  `maxBodyChars`) of the body is read; a larger body is cut off and is an
  `empty` error (its head is still checked for a verification page).
- Tabs: every tab is created on a unique marker URL
  (`data:text/html,collect-<random uuid>`, a tiny document that loads at once),
  one per `open`, closed by `close`. When `open` fails after creating the tab it
  closes it before throwing. When a create fails, times out or is cancelled
  without the tab id being learned, the tabs are listed and any whose URL is
  exactly that marker is closed.
- Late creates: `closeAll()` closes the tabs still open, lets creates still in
  flight settle (or reach their own deadline), sweeps, and, if a create that
  gave up left its tab unaccounted for, waits `lateCreateGraceMs` (3 s) and
  sweeps once more. **Without a list tool this is impossible**: a tab whose
  creation timed out cannot be found afterwards. `canList()` tells, and
  `collect doctor` reports it.
- Cleanup survives cancellation: closing and listing use their own deadline
  (`cleanupTimeoutMs`, 5 s) and ignore the run's `signal`.
- Pace: before each page action (open, evaluate, fetch, each scroll step) a
  wait drawn between `pace.minMs` and `pace.maxMs` (defaults 2 s and 6 s;
  `random` and `clock` are injectable). Reservations go through one queue, so
  concurrent actions never share a slot. `waitFor` polls no faster than
  `pace.pollMinMs` (500 ms), with a random extra up to `pollMaxMs`, and what is
  left of its deadline bounds each poll.
- Page budget: `maxPages` (default 100) is reserved under the lock before a tab
  is created (concurrent opens at the cap: exactly the free slots succeed) and
  enforced at navigation boundaries: the navigation that would exceed it is
  refused before it happens. Redirect
  hops the browser followed and page transitions (a URL other than the expected
  one after an action) are counted, so the next navigation can be refused.
- Challenges: after a navigation, after each evaluate, each scroll step, each
  `waitFor` poll and the evaluation of each `fetchInPage`, and before acting on a page that moved to another URL,
  the page is checked for a bot-check interstitial (`CHALLENGE_SCRIPT`): a
  challenge form or running-check container, on a short page (under 3 000
  characters of text) a turnstile or captcha widget or iframe (a normal article
  can carry a captcha badge, so a long page is never judged on it), a title such as "Just a moment" or "Attention required", or a short
  page (under 3 000 characters) that asks to verify the visitor, says the
  browser is being checked or mentions a captcha. A fetched response is checked
  the same way (`detectChallengeInBody`, `challengeInHeaders`). The error has
  cause `challenge`, which the engine turns into a hard stop of the connector;
  nothing is bypassed. A long article that talks about captchas is not a
  challenge.
- Outward-facing URLs (the `url` of an error, the final URL of a fetch, `openPages()`) are scrubbed; the raw URL is used for navigation only.
- Read-only: the transport has no click, type or form operation, and
  `fetchInPage` refuses anything but GET and HEAD.
- `probe()` (used by `collect doctor`): opens a probe tab, navigates it to a
  safe `data:` URL, evaluates `1+1` in it and closes it. A probe tab that cannot
  be closed is an error (the browser is not healthy), not something to swallow.

### Trust boundary

`evaluate` runs the connector's own script in the page, so a connector can do
anything a script in that page can do. Connectors are trusted code: they are
written or reviewed by whoever runs them, and the transport is not a sandbox
for them. What the transport guarantees is the surface it exposes (no click,
type, fill or form helper, GET and HEAD only for `fetchInPage`, only tabs it
opened), and the read-only rule binds connector authors: a connector must
never open a compose or publish field, and must not use `evaluate` to submit,
post or change anything. Do not run a connector you do not trust against a
browser that holds a logged-in session.

A connector with `access: { level: "session", site }` may declare
`sessionCheck: { url, evaluate }`. `collect doctor` opens `url` and runs
`evaluate` (a function body) in the page, wrapped there: an exception is caught
in the page, and only one of three fixed codes leaves it: `open` (the body
returned exactly `true`), `none` (anything else) or `error` (it threw). The
report uses four fixed words, `open`, `none`, `unknown` and `error`, and never
repeats page text or error messages. A check must answer from what the page
shows, never return cookies or tokens.

## Recipe sampling

`recipe.sampling` thins the candidate items a connector's `parse` returns from
listing or search tasks. Tasks of `kind: "read"` (an item fetched by URL) are
never sampled. Without a `sampling` block nothing changes.

```yaml
sampling:
  bands:
    - { metric: views, min: 0, max: 999, quota: 50 }
    - { min: 1000, max: 99999, quota: 50 }   # metric omitted: the connector's primary counter
  keepMissingMetric: false
  perDomainCap: 2
  seed: 42
```

Steps, in this order, for each candidate:

1. **Bands.** The candidate falls in the first band whose range contains its
   counter value (`min` and `max` are both inclusive; either may be omitted).
   The value comes from the observations the same parse returned for that item.
   A candidate with no value for any band's counter is dropped with rule
   `no_metric`, or kept outside every band when `keepMissingMetric` is true.
   A candidate with a value that fits no band is dropped as `out_of_bands`.
   A band keeps at most `quota` candidates (`band_quota` otherwise).
2. **Per-domain cap.** At most `perDomainCap` kept items per host. The host is
   the lower-cased hostname with a leading `www.` stripped (no public-suffix
   list) of the item's canonical URL; for a `submission` it is the host of
   `links.target` when that is a URL, else of the first `outboundLinks` entry,
   so a submission counts against the article's site, not the aggregator's.
   Beyond the cap the candidate is dropped as `domain_cap`. A candidate that
   fails a rule does not use up the quota or cap of the other rule.
3. **Seed.** When a quota or cap forces a choice, `seed` makes it
   deterministic: within each task's candidates, a mulberry32 shuffle seeded
   from `seed` and the task decides the order (candidates sorted by stable id
   first), so the same recipe, seed and candidates give the same selection
   whatever order the connector listed them in. Without a seed the first seen
   in plan order is kept.

Quotas, caps and the seed are all per connector: two connectors in one recipe
each have their own band counters and their own per-domain counts.

**Guarantee.** Fetching and parsing run in parallel, but outcomes are committed
(sampling, dedup, writes) strictly in plan order (`order` of the task, a
follow-up task right after its parent). A terminal failure or skip releases its
turn; a task in transport fallback keeps it. So the kept set does not depend on
worker count, latency or which transport answered first: it is identical to a
`workers: 1` run.

Results held behind a slow task are bounded: a task is launched only while
fewer than `lookahead` tasks are live (default `4 * workers`, set it in the
recipe) and its slot is within `lookahead` positions of the commit cursor. The
head of the order and a task in transport fallback always launch, so the window
cannot stall a run. A connector stopped by a challenge commits nothing more:
work of it that was waiting for its turn or arrives late writes and samples
nothing, creates no follow-up task, and its task is recorded as skipped with
reason `challenge`. A cancelled run or a failed store stops further commits; a
task that was already the head when the run was cancelled still completes.

**Which candidates are sampled.** An item that already exists in the store
(same id or same canonical URL) is a known item: it is not sampled, uses no
quota or cap, and gets its new observation as usual. Among the new ones, a
repeated id and several ids sharing one canonical URL form one candidate, so
aliases cannot use several slots; it is decided on the member with the highest
counter (ties: smaller URL, then smaller id), and a later alias of a decided
candidate's own URL follows that decision without a line of its own.

Every distinct candidate gets exactly one line in `runs/<id>/sampling.jsonl`:
`candidate`, `decision` (`kept` or `dropped`), `rule` when dropped, `band`,
`url`, `domain`, `seed`, `connector`, `taskId`, `at`. A dropped candidate writes no
item, no observation, no pickup, no seen key, and no actor only it
referenced, and is not counted as new, so coverage counts kept items only.

A task's lines are written in one append (`appendSamplingBatch`) before any
counter moves; if that write fails the run stops with a run error and nothing of
that task is ingested. On `resume` the counters are rebuilt from
`sampling.jsonl`, and a task that has its decisions but is not `done` reuses
them by candidate id; a candidate that is new after the refetch is decided
fresh. A decision kept for a candidate that a changed page no longer returns
stays reserved against its quota or cap (accepted: the page changed between
attempts). The report adds, per connector,
`sampled: { candidates, kept, dropped: { [rule]: n } }`.

## Per-connector API credentials, redaction, abort grace

- `transports.api` may be a factory `(connector) => HttpTransport`, called once
  per connector and run, so each keyed connector carries its own credential
  while a connector without a key can be given a plain transport.
- `recordSecrets(port)` wraps a `SecretsPort` and remembers every value it
  resolves. Give the same recorder to the collector and to anything else that
  resolves secrets (an API transport). The engine scrubs those values (raw,
  percent-encoded, JSON-escaped; values of 4 characters or more) from events,
  task records, plans, reports, `onEvent` payloads and the message of a
  `CollectRunError`.
- Raw index entries carry `taskId` (`<connector>/<task id>`), so a stored raw
  can be parsed again with the task that fetched it. The run record keeps
  `connectorModules` when the host passes `connectorModules` to `run`.
- `abortGraceMs` (default 10000): after the signal aborts, tasks that never
  settle (a connector that ignores the signal) are given up on after this
  long. The run writes a warning event, releases the store lock and returns;
  their tasks stay `started` (so `resume` redoes them) and their later writes
  are refused.

## Shipped connectors (`@agentproto/collect/connectors`)

Pure entry (no Node built-ins). `shippedConnectors` lists them; the `collect`
binary registers them by default.

### `web`: an article read by its URL

Capability `read-by-url`; transports `http`, then `browser` (declared: the
engine records that no browser transport is available until one is supplied);
access `none`; no counters; default pace one request per second per host.

- **Plan.** One task per URL, with the canonical URL as task id and kind
  `read` (never sampled). URLs come from `sources[].options.urls` (array of
  strings) and from queries whose text is an http(s) URL (the query's subject
  labels the item, `source.instance` becomes `sourceInstance`). An entry that
  is not a URL becomes a task that fails visibly (cause `other`) instead of
  being dropped. Other connectors queue articles with
  `webTask(url, { subjects?, sourceInstance?, query?, from?, canonicalAliases?, maxInputBytes?, maxChars? })`, which gives
  the same task id for the same canonical URL.
- **Fetch.** `http` with an HTML `Accept` header; the response `Content-Type`
  is recorded with the raw (`contentType` on the raw index entry), and a
  browser snapshot is stored as UTF-8 and marked so. A 2xx HTML page whose text
  extraction is empty (a script-only shell, a redirect stub, a page that is
  only links) throws an `empty` transport error with its body, so the raw is
  kept and the engine falls back to the next transport. A verification page,
  whether the transport flagged it or the page only looks like one (a marker
  plus almost no content), is a `challenge`: over `http` it falls back, in the
  browser it stops the connector, and it is never turned into an article. A
  non-HTML content type (`application/pdf`, others) is stored as a raw (`pdf` or
  `bin`) and yields no item. 401, 403 and 429 follow the transport's
  classification.
- **Parse** (pure, replayable on stored raws): `extractArticle(html, url)`. The
  HTML is read with `parse5` (spec-compliant tokenizing and the full entity
  table; it is a plain JavaScript dependency of this package with no Node
  built-ins, and already used by the monorepo's test tooling), then copied into
  a bounded tree. A readability-style scorer works on it: paragraph density,
  comma and length bonuses spread over every ancestor, class and id hints, a
  link-density penalty, and removal of navigation, footers, asides, forms,
  scripts, hidden elements, share bars, related lists, newsletter and paywall
  prompts and comment threads, inside the article as well. Paragraph breaks are
  kept (`\n\n`), `pre` blocks keep their lines, list items start with `- `.
  - **Bounds.** The HTTP transport caps the download (10 MiB) and the whole body is stored; at most 5 MiB of it is decoded and read (`options.maxInputBytes`), 150 000
    nodes are kept (deeper nesting is merged into its ancestor), 1 000 links,
    and rendering stops at 200 000 characters (`options.maxChars`). Hitting a
    bound sets `textTruncated` and a `note` in `ext` (`input_truncated`,
    `node_cap`, `text_cap`, `link_cap`).
  - **Encoding.** BOM, then the recorded `Content-Type` charset, then a
    `<meta>` of the first bytes (comments and unrelated attributes ignored),
    then UTF-8; a replay or `reparse` decodes the same way.
  - title: `og:title`, then the JSON-LD `headline`, then the first `h1`, and
    finally the live `<title>` (the site suffix is trimmed);
  - author: the page's JSON-LD article (found by its `url` or `@id`, or through
    `mainEntity`; references by `@id` are resolved), `meta author`,
    `article:author`, `rel=author`, `itemprop=author`, byline elements, then a
    leading `By Name` line. A profile link is attached only when it belongs to
    the chosen author;
  - `publishedAt`: `article:published_time`, JSON-LD `datePublished`, other
    date metas, then `<time datetime>`. Every candidate must be a real calendar
    date (no February 30); a timestamp with no zone is read as UTC, never in the
    host's zone, and a text date is only read when it names its zone;
  - `language`: `html lang`, then `og:locale` (primary subtag);
  - `canonicalUrl`: `link rel=canonical` only when it is on exactly the page's
    own host (`www.` ignored), or on a host listed in
    `options.canonicalAliases`; otherwise the cleaned final URL. The item id
    is `web:` plus the hash of it. `url` stays the URL that was asked for;
    the final URL after redirects only resolves links and the canonical URL;
  - `outboundLinks`: links of the kept text only (`pre` blocks included),
    resolved against `<base>`, absolute, canonical, de-duplicated, with
    same-page anchors and self links removed;
  - `wordCount`, `textTruncated`, `hasMedia`;
  - the extraction is `ok` only with editorial evidence: at least 15 words, a
    paragraph of real text with few links, and a text that is not mostly links.
- **Item.** `kind: article`, `source: web`, `contentId` from the text
  fingerprint, `authorRef: web:<domain>/<author-slug>` with an `Actor` record
  when an author is found, and `ext`:
  `{ site, extractedAuthor?, extraction: "ok" | "empty" | "not_html" | "blocked", paywalled?, note? }`.
  `extractArticle` returns the four statuses; only `ok` pages produce an item,
  so an item's `ext.extraction` is always `ok` and the other statuses are the
  reason no item was written. `paywalled` is set when the page's JSON-LD says the content is
  not free.

```sh
collect run --source web --subject docs --query https://example.com/post
```

### `hackernews`: a search, its submissions, their articles and their submitters

Capability `search` and `author-profile`; transport `http` only (the public
search API needs no key); access `none`; counters `points` (primary) and
`comments`; default pace one request per second per host.

- **Plan.** One task per query of a source: `queries[].text` is the search
  text and `queries[].subject` labels the items (the same search text asked
  twice is one task whose subjects are merged). `options.limit` (default 5,
  at most 50) and `options.tags` (default `story`) shape the search. An empty
  query becomes a task that fails visibly instead of being dropped.
- **Fetch.** The search answer is stored as it came. Each hit queues the
  submitter's page and, when the submission links to an article, the article
  itself with `webTask` (the task id is the canonical URL, so two submissions
  of the same page read it once). The article is read over http, extracted
  with the same machinery as the `web` connector, and a blocked or unreadable
  article fails its own task while the run goes on.
- **Parse.** A submission is `kind: submission`, `source: hackernews`, with
  `links.target` and an `outboundLinks` entry pointing at the article, and
  `ext { query, tags, articleUrl?, selfSubmission? }`. The submitter's
  `Actor` record is written by the user task, whose karma becomes a `karma`
  audience reading (`unknown: not_exposed` when the answer carries none).
  The article is written as a `web` item (same id semantics as the `web`
  connector, so a recipe that also reads the page with `web` deduplicates
  against it), with the `WebExt` ext of the `web` connector.

```sh
collect run --source hackernews --subject protocol --query MCP
```

### `reddit`: the hot listing of a subreddit, from a connected browser session

Capability `list`; transport `browser` only; access a logged-in session on
`reddit.com` (`collect doctor` reports whether the configured browser holds
one); counters `score` (primary) and `comments`; default pace four seconds
between browser actions, at most four tasks per run.

- **Plan.** One task per source: `options.subreddit` (required) and
  `options.limit` (default 5, at most 100). A name that is not a subreddit
  becomes a task that fails visibly instead of being dropped. A run with no
  browser configured skips the connector and goes on.
- **Fetch.** One background tab on the subreddit's `hot` listing. The
  listing JSON is tried first, as a same-origin `fetchInPage` (`/r/<sub>/hot.json`):
  when the endpoint answers, the listing is stored as it came. A refusal or
  any unreadable answer falls back to reading the rendered page on the same
  tab: the transport waits for the site's post elements and the attributes
  of each element are read (no screenshot, no text scraping, so the interface
  language does not matter). Both paths store the same listing shape, and a
  listing that reads no post at all fails `empty` (the raw is kept) rather
  than writing nothing silently.
- **Parse.** A post is `kind: post`, `source: reddit`, with `url` the
  permalink, `links.target` and an `outboundLinks` entry pointing at a
  linked article when there is one, and
  `ext { subreddit, listing: json | page, upvoteRatio?, postKind: text | link | media, domain?, stickied? }`.
  The upvote ratio is kept when the listing exposes it (the JSON endpoint
  and the rendered elements both carry it; a field the page does not show is
  absent, never zero). An author is an `Actor` record; a deleted author
  leaves the item without one.

```sh
collect doctor --source reddit --browser-mcp http://127.0.0.1:3000/mcp --browser-profile tab-tools
collect run --source reddit --store my-store   # with options.subreddit in the recipe
```

