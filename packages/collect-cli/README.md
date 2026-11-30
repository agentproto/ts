# @agentproto/collect-cli

The `collect` binary: a command-line tool for collecting public posts and
articles with provenance. It drives `@agentproto/collect` (engine, stores,
HTTP and API transports) from recipes and from the shell.

```sh
npm i -g @agentproto/collect-cli
collect --help
```

## Usage

```sh
collect init ./store                       # create a store
collect connectors                         # shipped connectors (web, hackernews, reddit) plus any loaded with --connector
collect connectors --connector ./my-connector.mjs
collect doctor recipe.yaml                 # access level, secret presence (name only), transports
collect run recipe.yaml --store ./store    # run a recipe
collect run recipe.yaml --dry-run          # print the planned tasks, fetch and write nothing
collect run --connector ./my-connector.mjs \
  --source my-source --query "term" --subject "topic" --max 20 --store ./store   # trial run, no recipe
collect runs --store ./store
collect status <runId> --store ./store
collect resume <runId> --store ./store     # done tasks are not fetched again
collect export --store ./store > items.jsonl   # also safe through a pipe
collect export --store ./store --format csv --source my-source --out items.csv
collect reparse --store ./store --into ./rebuilt --connector ./my-connector.mjs
```

The store is `--store <path>`, else `$COLLECT_STORE`, else `./collect-store`.

### Recipe

YAML, validated with the `Recipe` schema of `@agentproto/collect`. An extra
top-level `connectors:` lists connector modules (paths relative to the recipe).

```yaml
name: weekly
connectors:
  - ./my-connector.mjs
sources:
  - connector: my-source
    queries:
      - { text: "some term", subject: "topic" }
workers: 4
caps: { total: 200 }
```

An invalid recipe prints each issue with its path (for example
`sources[0].queries[0].subject: ...`) and exits 2.

### Connector modules

`--connector <file>` (repeatable) imports a module and registers every
connector it exports (a default export, named exports, or an array), made with
`defineConnector`. A module may also export `apiAuth`
(`{ type: "bearer" | "header" | "query", ... }`) to say how the connector's
secret is sent; the default is a bearer token. `resume` loads again the
modules the original run used (recorded from `--connector` and the recipe's
`connectors:`) in the run record, so `resume` needs no flags; connectors that
come from the process-wide registry need no module. A module whose connector
declaration is invalid is refused at load time, naming the module.

### Secrets

A connector that declares `access: { level: "key", secret: "NAME" }` reads its
secret from the environment variable `NAME`, and gets its own credential:
several keyed connectors with different keys can run together, and a connector
without a key never receives one. Every secret value resolved during a command
is scrubbed (raw, percent-encoded and JSON-escaped forms, for values of 4
characters or more) from stdout, stderr, `--json` output, error messages and
the stored run files. `doctor` shows only the variable name and whether it is
set.

### Transports

`http` and `api` are always wired. The `browser` transport is wired when a
browser MCP endpoint is given (run, resume and doctor):

| Flag | Environment | Meaning |
|---|---|---|
| `--browser-mcp <url>` | `COLLECT_BROWSER_MCP` | streamable-HTTP MCP endpoint of an already-connected browser |
| `--browser-profile <name>` | `COLLECT_BROWSER_PROFILE` | `chrome-devtools` (default: chrome-devtools-mcp v1.14 and later, stable page ids), `chrome-devtools-index` (older servers that name pages by index; exclusive mode) or `tab-tools` |
| `--browser-proxy-tool <name>` `--browser-alias <alias>` | `COLLECT_BROWSER_PROXY_TOOL`, `COLLECT_BROWSER_ALIAS` | reach the browser tools through one tool taking `{ alias, toolName, args }` (the two go together) |
| `--browser-instance <name>` | `COLLECT_BROWSER_INSTANCE` | instance sent with every call (`tab-tools`) |
| `--browser-header 'Name: value'` | `COLLECT_BROWSER_HEADER` (one per line) | extra header, repeatable, for authentication |
| `--browser-pace <min>-<max>` | `COLLECT_BROWSER_PACE` | wait between page actions in ms (default `2000-6000`) |

Header values, and the user, password and query values of the endpoint URL,
are scrubbed from all output (do not put a token in the URL path: the path is
printed by `doctor`). The browser only reads pages, in new background tabs that are closed
at the end of the run, even when it fails or is interrupted. A verification
page stops the connector and is never bypassed.

`collect doctor --browser-mcp <url> ...` connects, lists the tools, checks that
every tool the profile needs exists (`list_pages` included, `select_page` too
for `chrome-devtools-index`; through a proxy tool, that the proxy tool exists)
and that the profile matches how the server names pages (`pageId` or `pageIdx`), then
runs one probe through the same direct or proxy path a run uses: it opens a
probe tab, navigates it to a safe `data:` URL, evaluates `1+1` in it and closes
it; a probe tab that cannot be closed makes the browser unhealthy (exit 1), and disposal is still tried. It also says whether the browser can list tabs: without that, a tab whose
creation times out cannot be found and closed afterwards. Then, for each
requested `session` connector, it runs the connector's `sessionCheck` page-side
and reports `open`, `none`, `unknown` (no check, or a verification page) or
`error` (the check could not run). Only a fixed code crosses back from the page
(`open` only for exactly `true`) and no page text or error message is reported.
`none` makes the connector unusable (exit 1), as does a browser that was asked
for and does not work; the JSON `ok` and the exit code come from the same test.
Without a browser, a connector that needs one is reported unusable.

On cancellation (Ctrl-C, SIGTERM) the run stops and every tab it opened is
closed with its own short deadline, including a tab whose creation was still
in flight; `collect resume <runId>` then finishes the run. The `chrome-devtools`
profile routes every call by the page's stable id and never changes the
browser's selection; the `chrome-devtools-index` fallback works in exclusive mode
only (a browser session no other client drives), fails closed when it cannot
re-establish ownership of its page, and, if it cannot get its lock in time on
cleanup, leaves a tab open rather than close one by index (a warning says so).
Use `tab-tools` or `chrome-devtools` for a shared browser.

`--rate-ms <n>` sets the minimum gap between two requests to one host
(default 1000).

### Output and exit codes

Results go to stdout, progress events to stderr (`--quiet` hides them).
`--json` gives machine output on every command (`export` needs `--out` with it, since without `--out` it already writes JSONL to stdout): one JSON document on stdout
(`export` writes JSONL), events as JSON lines on stderr.

| Code | Meaning |
|---|---|
| 0 | success |
| 1 | partial failure: a connector or task failed, was skipped, or the run was interrupted; the rest is written. `doctor`: a requested connector is unusable. `reparse`: a raw could not be rebuilt, or a legacy fallback or interruption happened. `export`: stored lines were skipped. A process that dies unexpectedly also exits 1 |
| 2 | usage error: bad arguments, invalid recipe, unknown run |
| 3 | store locked, missing or unreadable (including corrupt run metadata) |

### Export

`--out` creates the file exclusively (an existing file is never overwritten),
refuses a path inside the store, and removes a half-written file if the
stream fails. Stdout is written with back-pressure, so a slow reader gets the
whole export. Exit 1 if unreadable stored lines were skipped.

JSONL (one item per line, the stored shape) by default; `--format csv` writes
one row per item, structured fields (`subjects`, `links`, `ext`, ...) as JSON
text in their cell. `--view flat` is not available yet (exit 2).

### Reparse

`collect reparse --into <new store>` rebuilds items, observations, actors and
pickups from the stored raw responses through each connector's pure `parse`,
with no network. It never rewrites the source store.

- The target path must not exist. It is reserved by creating the directory
  exclusively, resolved through symlinks, may not lie inside the source store,
  and its writer lock is held for the whole rebuild. Two rebuilds into the
  same path cannot both win (the loser exits 2).
- Each raw is parsed with the task that fetched it, read from the run log
  through the task id kept in the raw index. A raw without a task id (an older
  store) gets a synthetic task: it is counted (`legacyTaskFallbacks`), warned
  about, and makes the exit code 1, as do unreadable index lines.
- The result is written at the current schema version, with the raw bodies and
  their index copied, so it stands alone. Run history is not copied. Dedup
  follows the engine (native id, then canonical URL). Failed raws are copied
  but not parsed.
- SIGINT and SIGTERM stop it between raws: locks are released, the new store is
  incomplete, exit 1.
- The source store is locked while it is read (exit 3 if a run holds it).
  Check the result, then swap the directories yourself.

## License

Apache-2.0
