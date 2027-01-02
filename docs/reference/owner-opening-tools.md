# What an owner's session key may call

When the owner opens an app from a messaging client (AIP-53, "Owner opening from a messaging client"), the page gets a session key. The key is a kind of its own, sent in its own header, and it reaches one route: `POST /apps/<appId>/tool-call`. This page says what that route does with a call that carries one.

The key proves which account opened the app. A call uses either the screen-access rules or the registry owner's page-tool rules below. Both paths use the app page dispatcher and carry no caller session.

Bounds. A call is answered after at most 60 seconds, and an answer over 2 MiB (counted in bytes) is replaced by `result_too_large`. A call that fails answers the stable code `call_failed` (or `approval_required`), never the message of the error. The daemon's own journal keeps the shape of what the tool said, not its text: the line reads `reason=call_failed:agent_start:refused/auth_profile` for a refusal that named no wallet, `reason=call_failed:auth_profile_denied` for a coded one, and `reason=call_failed:tool_error` when the answer could not be read as either. Paths, addresses, secret-looking runs of characters and the arguments never reach it. The page's own answer to a failed call carries an `action` beside the code, always one of exactly four surfaces — `sign_in`, `daemon_package`, `choose_account`, `choose_model` — read from the whole words of the same shape (`opencode_login` → `sign_in`, `auth_profile` → `choose_account`, `not_installed` → `daemon_package`, `model` → `choose_model`) and never from its text. An answer that cannot be read as a code or a `<tool>: <what>` form (`tool_error`) carries none, so the page shows its generic sentence and invents nothing. That sentence comes in the same two languages as the rest: a failed call whose answer named a surface answers with that surface's sentence, in the body's `message` and in the bridge's small notice. At most 8 calls run at once per key: the ninth answers `429 {"error":"too_many_calls"}`. A slot is held until the underlying work really ends, not until the answer is given. The abort signal reaches an app's driver; a host tool's dispatch accepts none, so there the held slot is the bound. A refused call is charged to the same budget as the refusals of the opening's own POSTs, and the key is checked in its cheap form (exists, not expired, right app) before the body is read.

## Accounts and bots

`apps.ownerOpening.telegramBotIds` is a list, like `telegramIds`. Any listed account may enter through any listed bot: the account decides who a person is, the bot does not, and no account is paired with a bot. A code and a key remember the bot whose proof opened them, so removing a bot closes what was opened through it at the next check (its keys, the codes not yet swapped, its launcher grants and the session links of its keys), and leaves what the other bots opened. This holds with or without the setting of the next section.

## Who may enter: `access.doors.telegram`

By default the accounts of `apps.ownerOpening.telegramIds` are the whole answer to who may enter. The local operator can require the access registry (`<agentproto home>/access/registry.json`) to allow the account as well. In a terminal with the operator credential, use `agentproto access init --telegram-id <digits> --door telegram` when creating the registry, or `agentproto access door telegram on` when the registry already has an active owner with an active Telegram identity. Both preview this setting in `config.json` before asking for a typed `yes`:

```json
{ "access": { "doors": { "telegram": "registry" } } }
```

The preview names Telegram owner accounts omitted from the list and listed accounts without active records. It also warns if owner opening is disabled or invalid. To remove the registry check, use `agentproto access door telegram off`. `agentproto access show` reports the switch as `off`, `on` or `unusable`. `config_set` refuses everything under `access`.

The switch is read again at every check, with no restart, from the same single read of `config.json` as `apps.ownerOpening`; a read of the file or of the registry that takes more than 5 s refuses. A misspelt top-level key (`acces`, `Access`) cannot be told apart from an unknown setting: the line of an opening says `door=off` or `door=registry`.

| `access.doors.telegram` | registry | what a Telegram entry gets |
| --- | --- | --- |
| absent | not read | the checks of `apps.ownerOpening`, as without this setting |
| `"registry"` | readable | those checks, **and** the registry must allow the account |
| `"registry"` | missing or not valid | refused, with a fixed sentence; no fallback |
| anything else, an unknown key under `access`, a key written twice in the file, or a `config.json` that cannot be read | not read | refused |

With `"registry"`, an account must be **both** on the list and allowed by its records: removing it from either closes. The Telegram adapter only proves the identity (`telegram`, the account id); the registry says which person that is, and the person needs `app.screen.open` on the app, through a binding such as `role://owner` on `host`. The app judged is the one installed and served, so a binding on one id of a renamed app does not cover the other (a deny covers both). An app id that cannot be written as a resource is refused. `closedApps`, `access.remote: false` and isolation are also given to the decision as denies, derived each time and never written to the registry; a setting that cannot be turned into a deny refuses every app, and the audit line says which one.

The check is made at the opening, at the swap of the code, on every call of a key (the target of a cross-app call included), on the launcher and on the session link. So a key, a code, a launcher grant or a session link already issued is refused at its next check once the account is removed, the person disabled, the identity suspended or a deny added; a long-lived read of a session link ends within the same delays as for any other withdrawal (below).

With `"registry"`, a listed account that is refused gets the same answer (`no_access`) whether the app is installed, closed or unknown; with records or a switch that cannot be used, that one answer is `access_unavailable`, given before the app is looked at. The registry is read only after the proof is checked. A session link is honoured on the route of the installed app that was judged, not on another id of a renamed app.

A read that fails or takes too long (the setting, the switch or the registry) refuses a session link without dropping its key: the link answers again after a complete fresh read allows it. A real refusal drops the key with every link made from it. A check that started earlier never reopens what a later one refused.

A button value is made only for an account the registry allows on that app, and it opens nothing the registry refuses.

With an `access` section in `config.json`, a key written twice anywhere in the file also stops every writer (`config_set`, the CLI, the editor extension): saving would keep only the last one. The phone connection setting reads as invalid then.

An audit line of a judged entry adds `identity=telegram:<account> person=<id> decision=<reason> binding=<id>` (the last three when known): ids and fixed words, no name and no argument (a value that is not plain prints as `(unprintable)`). With the switch absent an opening's line adds only `door=off`.

## Registry owner page tools

When the registry door is on, the host also asks for `app.tools.use` on the exact installed app. The built-in `role://owner` covers this permission. An account with only `app.screen.open` gets the screen-access reads. With the door absent, the screen-access rules below are used as before.

Registry owners can call tools available to the app's own page, including its `ui.pageTools` on its own route. The host checks `ui.remote.close` on the tool inside an `app_tool_call` envelope. A tool whose read status is unknown requires an opening from the host's own menu button, as does a write. The stable code `owner_button_required` asks the page to reopen from the menu.

Normal approval cards and deny rules apply. After a yes, the host checks the key, button, door and permission again before running the tool. The request carries no caller session. Page-declared session controls and user preset changes require a button opening. Session controls accept ordinary targets and a limited set of arguments, including an existing access profile where the tool supports it. The app can start its own declared workflow file and stop work that belongs to it. Direct host commands and dispatchers that cannot carry the checks stay in the paired browser. The answer keeps the page's result envelopes, with credential fields, owner links and button values redacted.

A pending native or rule-based app-tool approval can return `approval_required` before the call deadline. The card retains its usual expiry. After approval, repeat the same call with the same opening key. The daemon checks access again and consumes the approval once. When there is no pending card to use, follow the paired-browser guidance.

Approval and permission answers belong on their cards in the chat. Pairing and trust, access records, host settings, tool modes, approval rules, credentials and account changes belong in the paired browser or on the computer. Link and button minting retain their own routes. Registry tool refusals carry a short `message` and, when there is a destination, `where` set to `approval-card`, `paired-browser` or `reopen`. The owner call audit records the account, app, inner tool and outcome of each call outside the known reads, subject to the existing refusal log cap.

## Screen-access tool rules

One pure function (`apps/owner-opening/decide.ts`) answers open or closed, in this order:

1. An envelope call (`app_tool_call`) is unwrapped, up to 3 levels, and the inner tool is what is judged. An inner call naming another app is closed.
2. The closed set wins over everything, `ui.remote.open` included.
3. The tool must be in this app's own `ui.tools`. The tools a page gets for free (the runner pickers' listings) have no exemption: list them in `ui.tools` like any other.
4. A tool in `ui.remote.close` is closed.
5. Who runs the tool is resolved before the class is decided. An imported tool is closed, unless the operator agreed to that exact tool in the daemon's configuration (see "Imported tools the operator agreed to"). A tool the app bundles (a TOOL.md) is the app's, even when it bears the name of a host tool, unless the name is in the closed set (see below). Anything else is a host tool. The decided runner is passed to the dispatch: an "app" tool never falls through to a daemon tool if its card is gone, and a "host" tool never runs a bundled one; either way the answer is `host_only`.
6. A host tool is open only if it is in the host's open list (below), with only the arguments that list allows for it. An app tool is a read when its `exposes` entry says `access: read` or its TOOL.md says `risk_level: 0`, `cost_class: trivial` and no approval. Where the two disagree the stricter wins: a TOOL.md with an approval, a cost other than trivial, a non-empty `mutates` or a risk above 0 is not a read, whatever `exposes` says. A tool with no TOOL.md is closed.
7. `ui.remote.open` may open a small write: the tool must be in `ui.tools`, outside the closed set, have a TOOL.md with `approval: auto`, a trivial cost and a risk of at most 1, and not be exposed as `access: approve`.

On `app_data_*` and `app_state_*` the app id of the route is forced. A value naming another app is refused, never rewritten.

A closed call answers `403` with `error: "host_only"`. The reason is written to the audit line. These rules refuse calls that would ask for approval. App tools and host reads are judged for `owner-opening:<account>`.

## One proof, one use

A Telegram proof serves one of these: the entry page without a button value, the entry page with one, the launcher, or `link-auth`. Any other use of the same proof is refused, in either order. The entry page may take the same proof again for the same app, with or without a value as the first time; the launcher may not. At `link-auth` the use is one link: the same link may come again (a page may run `link-auth` again with the proof it has), another link is refused, even of the same app. A proof that has expired is never recorded.

`link-auth` records a use unless the owner opening is off; off, it is unchanged. An invalid setting does not stop a signed link: the use is recorded all the same. It answers 403 for a proof already put to another use or expired, and 503 when the use cannot be recorded. A link of another app than the route's is refused before anything is recorded. On or off, it refuses a proof with a line break inside a parameter or a parameter named twice, as the entry page does.

## The host's own button

The session link, imported tools and registry owner calls outside the known reads need a key opened from the host's own button. A button without a value still opens the app for reads.

- The button's address is the entry page with `?button=<value>`: `<public base>/apps/<appId>/open/telegram[/<page>]?button=<value>`. The page takes the value out of the address before it sends anything, sends it to the exchange (`{ "initData": "...", "button": "..." }`), and never passes it to the app's page.
- A value is made for one app, one account and one bot, has an expiry of 30 days at most, and counts only together with a proof of that account and bot. It is an HMAC under a key of its own (`keys/owner_button_hmac` in the host's home, mode 0600).
- Without a value the code and the key are not marked. A value that is present and not valid (another app, account, bot or epoch, expired, altered, blank, given twice) is refused with `button_invalid`: "Open this again from the chat." A marked key never marks another one. The launcher's exchange takes a value too, made for the launcher's own app: the keys of the apps it then starts are marked; without a value they are not.
- Without the mark, `session-link` answers 403 `button_required` and an agreed imported tool stays closed (`host_only`).
- To withdraw every value made so far, raise `apps.ownerOpening.buttonEpoch` (a whole number, default 0) or replace the key file.
- In an incident, raise `buttonEpoch`: from the next use it cuts what relies on the button value (session links and imported tools), keys and links already open included. Never lower it again. Replacing the key file, or the expiry of a value, does not cut a key already open, and unlisting a bot does not cut the keys already open yet.

### Making a value

`POST /owner-opening/button-value`, from the operator's own tools only: the operator's proof (`operatorCredentialHeaders` of `@agentproto/runtime/operator-credential`), directly on the loopback address, with no `Origin`. A session, a paired device, an app, a link token, a device token and an owner key are refused. It is not an MCP or agent tool.

```json
{ "appId": "@example/notes", "accountId": "42", "botId": "7000000001", "ttlSeconds": 604800 }
```

answers

```json
{ "ok": true, "value": "obv1....", "param": "button", "exp": 1800000000, "appId": "@example/notes" }
```

`exp` is in epoch seconds and `ttlSeconds` is a whole number from 1 to 2592000. Refusals: `operator_proof_required`, `forbidden_origin`, `bad_request`, `switch_off`, `not_listed`, `bot_not_listed`, `app_unknown`, `app_closed`, `remote_denied`, `app_isolated`, `button_key_unavailable`. A button lasts as long as its value: make it again before then.

## One exception: a link for one agent session

A page that needs a session-scoped authorization uses `POST /apps/@agentproto/session-chat/open/telegram/session-link` with `{ "sessionId": "<id>" }`, the key in its own header. It needs a key opened from the host's own button (above). It trades the key of the session app (never another app's) for the same link-session token that the link a chat message carries yields: the same claims, the same `ui.toolScope`, the same reads of that one session, nothing more. The key itself opens no tool it did not open before.

What the route adds, each with a test:

- the app is fixed in the host (the key of any other app is refused with 403, no token); the body is read for `sessionId` only, and the app, the account and the duration come from the host;
- the session is an agent session named by its exact id (a terminal, a command, a browser, an external client, a name or an unknown id is refused alike);
- the token is bound to the key that issued it: on every use the key must still live and its access still be allowed (account, bot, app switch, `allowedApps`, `closedApps`). A withdrawal is re-read before a tool call, within 5 s for a read, and within 10 s every long-lived read opened with the token (the event stream, the live view, the screencast) is closed, the access being re-read and awaited at each check. A host restart forgets every key, so every token bound to one stops working;
- it lasts 30 minutes, or what is left of the key if that is less. The page asks again before it ends (the bridge's `openSession(sessionId)` returns the token without exposing the key);
- one audit line per issue and per refusal, with the real address of the client (never the key or the token), and a limit per account, apart from the limit on openings.

## Another app, through `ui.crossApp`

For `?crossApp=<target>`, the host checks the target before evaluating the `ui.crossApp` declaration and the target's exposed tool rules. With the registry door on, a key from the launcher also requires the target to be in the launcher's `allowedApps`. The target's `ui.remote.close`, `closedApps`, `access.remote: false` and isolation apply. When the registry grants `app.tools.use` on both apps, the shared page rules for writes and approvals apply. Screen access supports only an exposed read whose tool card also declares a read. Page-only tools are reserved to the target's own route.

## Files a page shows

An image or a PDF loaded from a host folder comes from `GET /apps/<appId>/external-blob`, through an `<img>` or an `<iframe>` that cannot send a header. The key never goes in a URL, so this route stays closed to it.

## Host reads under screen access

The data plane of the app itself (`app_data_list`, `app_data_read`, `app_state_get`, `app_state_list`, with the route's app id forced), the runner pickers (`adapter_list`, `adapter_models`, `catalog_models`, `harness_capabilities`, `harness_list`, `harness_models`, `harness_preset_list`), the plain status of the host (`daemon_health`, `host_load`, `tool_help`), and these lists, in their compact shape only:

| read | allowed arguments | removed from the answer |
| --- | --- | --- |
| `app_list`, `app_catalog` | `limit`, `cursor`, `fields` | user-info and query of any URL |
| `workflow_list`, `routine_list`, `cron_list` | `limit`, `cursor`, `fields` | `command`, `args`, tool args, `env` (routine and cron) |
| `task_list` | `boardId`, `status`, `includeClosed`, `view`, `staleDays`, `limit`, `cursor`, `fields` | |
| `activities_list` | `sessionId`, `state`, `kind`, `source`, `includeTerminal`, `limit`, `cursor`, `fields` | |
| `session_list` | `kind` (`agent-cli` or `all`), `onlyAlive`, `status`, `includeArchived`, `collapseLineage`, `ids`, `q`, `label`, `cwd`, `excludeLabelPrefix`, `excludeLabels`, `excludeKinds`, `rootOnly`, `parentSessionId`, `updatedSince`, `startedSince`, `excludeNoise`, `limit`, `cursor`, `fields` | `command`, `argv`, `ptyResumeEnv`, `env` |
| `catalog_provider_models` | `endpoint`, `route`, `limit`, `cursor`, `fields`, `full` | |
| `user_preset_list` | none | |
| `usage_rollup` | `window`, `groupBy` (required, without `profile`) | never `probe`, `githubEgress` or `profileRef` |
| `app_data_list`, `app_data_read`, `app_state_get`, `app_state_list` | `appId` (forced to the route's app), `dir` / `path` / `tail` / `stage`, `item`, `kinds`, `since`, `limit` | |
| `adapter_list`, `harness_list`, `adapter_models`, `harness_models`, `catalog_models`, `harness_capabilities`, `harness_preset_list` | the filters and page parameters of each tool (`harness`, `adapter`, `vendor`, `route`, `runnableOnly`, `providers`, `harnessSlug`, `limit`, `cursor`, `fields` where it takes it) | |
| `app_status` (`appRunId`, `full`), `workflow_status` (`runId`, `full`), `workflow_artifact_get` (`runId`, `key`), `agent_output` (`sessionId`, `lastN`, `clean`), `app_session_events` (`sessionId`, `since`, `limit`), `session_artifact_list` (`sessionId`) | only for the route's own app (see below) | `command`, `argv`, `ptyResumeEnv`, `env` on `app_status` |
| `daemon_health`, `host_load`, `tool_help` | `appPageCalls`; `detail` (only `summary`); `name`, `topic` | `fresh` and `budgetMs` of `host_load` are refused (they make the host sample again) |

**Own app only.** The reads of one run or one session are open only when the host's own record ties the run or the session to the app of the route: the run record (`appOfRun`), the `app_run` record (`appOfAppRun`) or the session's app boundary. The id the page names is never trusted: an id that is unknown, of another app or of no app gets the same `host_only` (reason `not_own_app` in the audit line), and so does a call with no id. A session is named by its `sessionId` only (no name, slug or alias). `app_session_tree` takes no id and lists every session of the host, so it stays in "not opened yet".

`workflow_artifact_get` reads a file declared by the run inside the run's workspace; for every caller, the real path (symlinks followed) must stay inside that workspace, or the artifact is answered as not found.

`session_list` always runs with `kind: "agent-cli"`: with no kind, or `all`, it is narrowed to agent sessions (the tool's own default would include terminal rows); `terminal`, `command` and `external` are refused. `fields` only picks among the compact columns (the call runs with `compact: true`), and the projection runs after it, so it cannot bring back a removed field. `full` is dropped, except on `catalog_provider_models` (a static catalogue), `app_status` and `workflow_status`, which accept it (the projection still removes the command line, argv and env of a session descriptor).

Any other argument is refused (`host_only`, reason `host_read_args`). The answer of an app's own tool is the app's data and is handed over as it is; only a host read is projected and has URL credentials removed. A projection per read removes the fields above, wherever they sit in the answer (`apps/owner-opening/project.ts`).

One thing is removed from every answer, whatever ran (a host read, the app's own tool, its data or state, an imported tool, a read of another app): signed link tokens and button values, whole or cut, in any string or object key, are replaced by `[removed]` (`apps/owner-opening/redact.ts`). What goes: a run of base64url characters holding the start those values share, a run after `obv1.`, and any run followed by a dot and 64 hex characters, so a name such as `x.<sha256>` is removed too. The rest of the text stays.

The lists are in `apps/owner-opening/closed-set.ts` and are frozen by a test: a new host read is closed until someone classifies it by hand. The closed set states rule 8 and nothing more: accounts and credentials, devices and pairing, tunnels, host configuration, host files and directories, terminals and command output, imported MCP servers, approvals, and anything that spends, starts an agent, installs, updates or removes. A host read that no screen uses and rule 8 does not close stays closed in its own group, `NOT_OPENED_YET`: `conversation_read`, `session_evidence`, `session_usage`, `session_context_status`, `session_capabilities`, `session_queue_list`, `agent_sessions_list`, `cron_get`, `app_modules`, and `app_session_tree`.

An app tool that bears the name of a host tool in the closed set stays closed by name. This is a deliberate, stricter choice than the spec's comment (which says the name decides nothing for an app tool): the names of the host's own tools are not the apps' to reuse.

## The entry page

`ui.remote.page` is the landing sub-path of the entry page when the address names none; an address that names one wins. The declared value is parsed with the same strict sub-path parser as the address, and the page falls back to `/ui` when it does not parse or the app is not installed.

## Moving between the app's own pages

An app opened from a chat can move to another page of the SAME app in the same tab without losing its key. The page bridge's `navigate(url)` (on the connection `window.McpApp.connect()` resolves) accepts only a same-origin URL below this app's own `/ui` path; another origin, another app, another scheme or a path escape (`..`, an encoded dot or slash) is refused.

`POST /apps/<appId>/open/telegram/handover`, with the session key in `x-agentproto-owner-key` and an empty JSON body, answers `{ "ok": true, "code": "aoc_…", "exp": …, "appId": … }`. It runs every check a normal call runs (account, bot, app installed and not closed, `access.remote`, isolation, the door and the registry, the launcher's list) and issues a single-use code for the same app, account, bot, button mark and launcher grant. The code lives 30 s and is redeemed by the existing `POST /open/telegram/key`; the redeem checks access to the screen again, and every call of the new key is judged in full. It is rate limited like the other POSTs and audited with fixed words; the code and the key are never logged. A missing key, another app's key, an app-link token, a device token or an agent session's claim is refused.

The new key never outlives the old one: the old key's own end is carried in the code and is a ceiling for the new key, so a chain of moves ends at the same moment as the first key. The old key stays valid until its own end (the back button, and another tab of the same app).

In the bridge, with an owner key, `navigate(url)` asks for a handover code and assigns the target with the code and the Telegram facts in the fragment (the app's own fragment is kept), exactly as the opening does. Without an owner key (paired browser, computer) it is a plain `location.assign`. If the handover fails, the page does not navigate and shows the existing notice. When the browser has `window.navigation`, a cancelable cross-document `navigate` event to this app's own pages (a reload included; not a download, a posted form or a step back by the browser) is prevented and handled the same way; a navigation that already carries a code is let through. The fragment also carries `ownerTrail`, the pages of this app just left (at most 8, path and query only): the Telegram back button is shown on such a page, and a press opens the previous one again with a fresh code, in place of the current one. The key itself never goes in a URL, in storage, in `history.state` or in a log.

## The chat window's own header

A page shown inside a chat window gets one shared brick for the parts of the window it does not own, instead of writing them itself. `window.AgentprotoWindow` is that brick; it is spliced into the page bridge (`/apps/<appId>/ui`) and also served as its own file, `GET /apps/<appId>/open/telegram/window.js`, so a page the host does not rewrite (one opened by a link) may include it with `<script src>`.

- `fullscreen`: on a client of 8.0 and up the brick asks for fullscreen once the page has announced itself (`web_app_request_fullscreen`), and on an older client it asks for nothing. `fullscreen_changed` and `fullscreen_failed` are followed into `AgentprotoWindow.fullscreen` (`on`, `off`, `failed`, or `pending` while the answer is out) and into a `data-tg-fullscreen` attribute on `<html>`.
- `safe areas`: on the same clients it asks for the safe area and the content safe area (`web_app_request_safe_area`, `web_app_request_content_safe_area`) and turns `safe_area_changed` and `content_safe_area_changed` into the `--tg-safe-area-inset-top|bottom|left|right` and `--tg-content-safe-area-inset-top|bottom|left|right` variables on `<html>`; a page reads them in its CSS and moves nothing itself.
- `back button`: `AgentprotoWindow.backButton = { show(), hide(), onPress(fn) }`, on a client of 6.1 and up. `show()` asks for the button even on the first page; `onPress(fn)` takes one handler at a time (the newest wins, and the returned function removes it). The bridge keeps the press while there is a step back to take, so `fn` runs only when none is left.

The client version it judges is the page's own word: the launch key of its own address (`tgWebAppVersion`, or `tgVersion` as the opening writes it) or the query of its own `<script src>`. It is read for display only — no origin, version or start parameter is ever an authorization here, and nothing in the brick adds, widens or carries a right.

The served file is public in the same way as the entry page: the answer is a constant built from no request, so the same bytes answer every app and every caller, and a key, a token, a cookie or a query changes nothing. It names no app, no account, no key, no token and no address of the host; the only hosts in it are the public web client origins a frame may post to. Including it grants nothing, and it holds no credential a page could spend.

## The install and update plans

From the paired page of a registry owner, `app_install`, `app_install_plan_apply` and `app_resync` always ask a person on an approval card, after the page's own confirm step; the preview call asks nothing. An answer that comes too late cannot run the call: ask again for a new card. `app_uninstall` asks no card, as in the paired page. The page's confirm value is spent when the confirmed call is sent, before the card is answered: after a pending card and a yes, the page asks for the preview again, and the second confirmed call uses that yes without a new card. A card for a page call stays open for 10 minutes unless a time was named; the call stops waiting at its own limit and says where the card is. A tool that names another installed app (`appId`) needs `app.screen.open` and `app.tools.use` on that app too, checked again before it runs; the app's closed list, `access.remote` and isolation do not apply to it there, since they decide what a messaging client is opened to, not what the App Store page manages. Judging an update by what it changes (its source or the rights its manifest adds) before it is written is not done: every update asks.

`app_install_plan` lists, on a step read from a local directory, `ownerOpens`: the tools of `ui.remote.open`. `app_resync` answers `ownerOpens` and, when the update adds one, `ownerOpensAdded`. Install also warns about an `ui.remote.open` entry the host will never open.

## Imported tools

A registry owner can use a listed `imported:<alias>/<tool>` or `mcp_imported_call` from a button opening. Both forms use the existing import guard with `owner-opening:<account>`. The import's tool limits apply. Calls that ask for approval or use local file resolution are refused, and `mcp_app_tool_call` stays closed. Discovery and inventory lists provide their compact entries through the owner opening.

### Screen-access agreement

With the registry door absent, an imported tool (`imported:<alias>/<tool>`) is closed by default, with the audit reason `imported`. The agreement below counts only for a key opened from the host's own button. The operator can open selected tools for each app by editing `apps.ownerOpening` in the daemon's configuration file.

```json
{
  "apps": {
    "ownerOpening": {
      "enabled": true,
      "telegramIds": ["42"],
      "telegramBotIds": ["7000000001"],
      "importedOpen": {
        "@acme/viewer": { "alias": "media", "tools": ["list", "read"] }
      }
    }
  }
}
```

Each key is an app id; `alias` is the import's alias and `tools` the exact tool names. A call is open only when all of these hold, and each is read again at every call, so removing an entry (or a name) acts on the very next call of a key that is still alive:

- the entry lists that exact tool name: no wildcard, no prefix, no case folding (`list2` or `List` is not `list`);
- the alias is bound to this app in the imports file (`appId` of the import, set by the app's install), and only one import answers to that name; an unbound alias, an alias of another app or an ambiguous one stays closed;
- the app lists `imported:<alias>/<tool>` in its own `ui.tools`, and has not closed it: `ui.remote.close` wins, and `ui.remote.open` cannot open an imported tool or add one to the list;
- the tool is not in the host's closed set, which keeps its priority (the host tools that call imports by name, such as `mcp_imported_call`, stay closed);
- the call is judged by the imported-call guard on its real target `<alias>/<tool>`, for the subject `owner-opening:<account>`: a deny rule, a `hooks.json` deny, the action gate's deny refuse it; anything that would ask a person for a yes (an `ask` rule, a `hold` or `approve` hooks rule, a `tools.modes` line set to `approve`, an approval held) is refused instead, never opened, and a `bypass` line (reserved to the operator) never applies. A `tools.modes` line set to `auto` is the operator's own choice and runs the call;
- a tool that announces `x-client-resolve` (the daemon would read a local file named by an argument) is refused to the key, whatever the agreement says;
- the import's own `allowTools` still applies. The daemon does not check the arguments against the tool's schema: the imported server does. The usual bounds hold (60 seconds, 2 MiB, credentials in URLs removed from the answer, 8 calls at once per key). The server's own answer, an error text included, is handed over as it is. A refused call is audited with its reason, like every other call.

No entry, or an entry of another app, changes nothing: every imported tool stays closed, with the same reason. A wrong form (a wildcard, a prefix, a slash, an unknown field, an empty list, an alias that is not an alias) makes the whole `apps.ownerOpening` setting invalid, which closes the opening and says which entry is wrong; it is checked even when `enabled` is false. Calls through `ui.crossApp` never use an agreement: an imported tool of another app stays closed there.

**Warning.** Do not list a tool that takes a path or a URL chosen by the caller (a tool that reads, writes or fetches wherever the caller points it, or publishes to a folder it names). The owner's key is a credential held by a phone page: whatever the tool accepts, the page can ask for, and the host cannot inspect an imported tool's arguments. List only tools whose arguments are identifiers, filters or page parameters.

**The agreement follows the name.** It is tied to the alias and to the app the alias is bound to, not to one server. If another server is imported under the same alias and ends up bound to the same app (an app reinstalled or resynced, or a second import of that app taking the alias), it inherits the agreement for the same exact tool names. Managing imports already needs the operator's rights on the daemon; review the listed names when an import changes.

## Imported tools under a link-session token

A link-session token that reaches an `imported:` tool through the app's `ui.toolScope` is a call from a phone as well. The call is judged by the imported-call guard as `app-link:<account>` (`owner-opening:<account>` when the token was obtained with an owner key): what would ask a person is refused, a `bypass` line never applies, and a tool announcing `x-client-resolve` is refused. The alias must be bound to the token's app in the imports file, `mcp_imported_call` and `mcp_app_tool_call` are refused under any link token, and a token obtained with an owner key also needs the `importedOpen` agreement above for that exact tool. `ui.toolScope` stays the allowlist and still pins arguments. Where `approvals.rules` exists and has no rule for the tool, the call is refused: write a rule for it.


## Host app link policy

`apps.linkPolicy.enabled` defaults to `false`. When enabled, Telegram owner access requires the installed app to declare `ui.linkRoute: telegram-allowed`. A missing or unrecognized declaration is treated as `end-to-end-only`. The owner can set `apps.linkPolicy.overrides[installedAppId]` to `end-to-end-only` to require the paired browser for that app. An override applies under either ID of a renamed app. The host warns about override IDs that match no installed app.

Telegram exchanges, key redemption and checks, and signed-link exchanges read the current host policy. The enabled policy directs requests to mint legacy signed app links, bearer phone links, and external approval console links to the paired browser. A previously minted signed link and sessions issued from it require a current route that allows Telegram. An invalid policy temporarily withholds access. Native Telegram approval decisions remain available when the full request reaches the chat.

Edit `apps.linkPolicy` in `config.json` by hand. A malformed policy or a duplicate key in a file that mentions the policy closes the affected link routes and prevents daemon configuration writes until the file is corrected. While the daemon runs, an enabled policy ends only with a readable file that no longer enables it: a missing or unreadable file keeps the affected links closed.

With the policy enabled, a new manifest declaration of `ui.linkRoute: telegram-allowed` is reported as `linkRouteAdded` in install, provision, and resync results, apply results that install an app, and install plans that can read the local manifest. The daemon warns when a startup reinstall or re-point finds the same change.

## The capability list

A page must not guess what its caller may do. The daemon says it, computed by the functions that judge real calls, never copied by hand. It is
**information for display and never an authorization**: every call is judged again when it is made.

| Answer | Field | What it describes |
|---|---|---|
| `POST …/open/telegram/key` | `capabilities` | the key |
| `POST …/open/telegram/capabilities` (header `x-agentproto-owner-key`, body `{}`) | `capabilities` | the key, read again: a withdrawal is refused like a call |
| `POST …/open/telegram/session-link` | `capabilities`, `tokenCapabilities` | the key, and the session token just made |
| `POST /apps/:appId/link-auth` | `capabilities` | the link-session token: never anything of the owner's |

In an owner window the page never holds the key: it reads the list with `window.McpApp.capabilities()`, and `window.McpApp.openSession(id)` also
resolves `capabilities` and `tokenCapabilities`. An absent field means an older host.

```json
{
  "access": "owner",
  "channel": "telegram",
  "fromButton": true,
  "appId": "@agentproto/session-chat",
  "can": {
    "listSessions": true, "readConversation": false, "createSession": true,
    "prompt": true, "message": false, "interrupt": true, "stop": true, "markDone": true,
    "restart": true, "continueFresh": true, "rename": true, "archive": true, "pin": true, "compact": true,
    "setModel": true, "setEffort": true, "setPosture": true,
    "queue": { "read": true, "deliver": true, "promote": true, "drop": true },
    "permissions": { "read": true, "answer": false },
    "usage": true, "sessionUsage": false, "artifacts": false, "activity": true, "settings": false,
    "tasks": { "read": true, "create": false, "update": false },
    "presets": { "read": true, "save": true, "delete": true },
    "accounts": { "read": true, "write": false },
    "schedule": { "read": true, "create": false, "update": false, "delete": true, "run": true },
    "approvals": false, "pair": false, "accessSettings": false, "tunnels": false
  },
  "where": { "permissions.answer": "approval-card", "schedule.create": "paired-browser" }
}
```

The values above are an example: they follow the app's `ui.tools` or `ui.toolScope` and the caller.

- `access`: `owner`, `guest` (screen only) or `link` (a link-session token). `channel` comes from the credential the daemon verified.
- `fromButton`: key lists only. `sessionId`: set when the list holds for that one session.
- `can`: a fixed vocabulary. The tool behind each name is `CAPABILITY_WITNESSES` (`apps/owner-opening/capabilities.ts`).
- `where`: for some refused entries of a registry owner's key, the word the refused call would carry.

A `true` entry says the door lets the call through. A host approval rule, the action gate or an approval card can still stop or hold it. A read tied
to the app's own sessions is `false` for an arbitrary session.
