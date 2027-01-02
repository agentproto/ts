# @agentproto/apps

## 0.33.2

### Patch Changes

- f94846a: A card's button opens the page that can answer it, by role and only once the setting is on.

  A card whose request has to be read on a page carries a button to that page, and the address came from a hand-written base that named whatever app's page the owner had typed — a page with no code of its own, so the button led nowhere useful. The page that answers now has a role instead of an address.

  - `@agentproto/approval-page` is the approval page app: one request, and its two answers, served by the daemon itself (`/apps/@agentproto/approval-page/ui`) and reserved — an installed app can never take its id.
  - The page shows nothing at all until the opener's signed proof has been traded for a session bound to the act; it reads no list, no rules, no settings, and never the request directly, so an address alone reveals nothing.
  - While `approvals.pageDecides` is off, nothing changes: the page role stays the configured page and a card's button stays what it was. Turned on, the role is the page app, and the button's address names it — same origin and device route as the configured base, only the app segment changes. A base that names no app page is refused, and the request goes out in full where it can be answered instead of behind a dead button.
  - A card's button reads both settings once, at the moment it is built: the app the button names and the app the exchange accepts cannot disagree when the owner changes `approvals.uiBaseUrl` or `approvals.pageDecides` while the daemon runs, and an unreadable setting carries no button at all.

- 8cc98e3: A card's page can answer the request it shows, behind a switch that stays off.

  A request that must be reviewed on the page reached the chat as its whole text, with no way to answer it there. The page that
  names it read the act and stopped there. With `approvals.pageDecides` on, a card whose request needs the page carries a Mini App
  button, in a private chat only; the page presents the opener's signed identity in a request body, the daemon hands back the act's
  hash and a session bound to it, and a decision names that hash — so a request that moved is refused rather than answered blind.
  One proof serves one request, one session carries one decision, and somebody outside Telegram is told where the answer belongs
  instead of being shown a button that cannot work. Off, nothing changes: the daemon answers exactly what it answered before.

- 085dde7: The page a card opens on a phone takes its proof from the address, and only the person the card reached can spend the answer.

  A page opened from a Mini App button cannot ask the app who opened it, so the proof Telegram puts in the address is read before
  anything cleans it, kept for the exchange, and loaded from no other host. Each card carries a value drawn when it was sent: the
  receipt keeps it, the button's address carries it, and an exchange that names another card's value is refused. An exchange is
  charged to the person the card reached, while attempts that get nowhere are counted by request and for the route, so tries that
  never reach a card cannot spend someone else's answer, and a proof already served is recognised before any allowance is spent. The
  daemon hands back the request with the act and its hash, so the page shows what it was given instead of reading the request with no
  token — the one read a tunnel refuses; the request shown must be the act the session answers, and no request handed back means no
  button. The setting is read when a decision arrives and when an exchange runs, so turning it off closes both doors at once.

  Everything stays behind `approvals.pageDecides`, off by default. Off, the daemon answers exactly what it answered before.

- 10b8b9d: `worktree gc` now says why it keeps each worktree. Every held plan entry and apply outcome carries `heldBecause` (open PR, uncommitted changes, commits beyond the merged PR, unmerged commits, and so on), where most used to be a bare `held`. A worktree locked with `git worktree lock` is now held as `locked`, with the reason given to git, instead of ending as `failed`; the reviewed and leftover passes leave it alone too.
- 34cf8c6: Tighten app install by showing a clear trust notice and source details before an app is installed. The CLI, the app install approval card, and the store panel all show the same notice and the install source (publisher marked as declared, not verified, plus the package, file, or git address) before the install goes ahead. Updates that add new UI tools or access to other apps also report what is new.
- 32ef6af: A tool step's `timeout_ms` is now the host call ceiling of its dispatch: `runTool` receives it and the tightest of it, the tool contract's `timeoutMs` and the driver's override wins, where before the step's value only bounded the step's wall clock and the contract's tighter bound cut the call underneath. That is how the repo-maintenance `maintain` workflow died at `worktreeGcPlan` with "tool 'worktree_gc' timed out after 30000 ms": its passthrough contract is fixed at 30 s. The workflow's `worktree_gc`, `branch_gc` and `sandbox_checkpoint_gc` steps (plans, the verify re-plan, the applies and the leftovers pass) now declare a 570 s ceiling of their own, under the workflow's 600 s run bound, so a `wait: true` plan finishes instead of failing.
- d65ba07: Media Viewer: a failed folder read now shows an error with Retry in place of the empty-folder message.
- 840f116: Require operator proof or an already paired device to confirm a pending daemon pairing by default. The Config page shows how to confirm from the daemon's terminal or a paired device. If you wrote your own `defaults.identity.anonymousOperator.refuse` list, it replaces the default one: add `device_pairing` to it to get this check. A list that already names `host_exec_and_auth` or `unclassified` includes it on its own.
- f7394f3: A card's "Voir" opens the request it names, and a "later" that outlives it is not offered.

  A link that carries `?approval=<id>` was appended to whatever base the owner configured, and no page read that parameter: the approvals panel listed the inbox and ignored it, so a person who followed the link saw the list — or nothing, when the list was empty or the base named another app. A request whose content was on the page could therefore be unreadable at the one moment it mattered.

  - The approvals panel now reads the request a link names (`GET /approvals/<id>`) and says what became of it: waiting, approved, refused, expired, withdrawn, missing from this daemon, refused to this reader, or unreadable. It never decides, and never shows an empty list where it was asked for one request.
  - The panel's own origin may read that one route, on an id-shaped single segment: narrower than the inbox list it already reads.
  - A card no longer offers a "later" that lands after the request expires (a day, three days, a week on a request that dies in ten minutes): only the delays that still fit are shown, with "Drop it" always there.
  - A request that has to be read in full and has no page that can show it (every MCP server start) reaches the chat as the
    whole request, in successive messages, with no decision button and a closing line saying where it is answered -- instead
    of a notice that named the request, carried none of it, and pointed at a page address to configure.

- Updated dependencies [34cf8c6]
- Updated dependencies [9f5ae99]
  - @agentproto/app@2.16.0

## 0.33.1

### Patch Changes

- 39bc96b: A tool call served by a CLI driver is now bounded by a deadline the driver owns,
  and a call that reaches it says so.

  A bundled tool runs through its DRIVER.md's CLI driver, which had no deadline of
  its own: `runTool` aborted the signal at the tool contract's `timeout_ms` (30 s
  by default) and the driver answered with the stopped child's exit code, so the
  caller read `exit code 1` — not the tool, not the delay, not the child's last
  words. A provider that never watched its signal could hold its caller forever,
  since `runTool` awaited the dispatch without racing the abort.

  - `@agentproto/driver-cli`: new `DEFAULT_CLI_CALL_TIMEOUT_MS`, the documented
    default AIP-53's "Call timeout" asks a host to have. It sits at 30 minutes
    rather than at the spec's minute floor because the driver cannot see the work
    behind a call nobody bounded: bundled tools, tools `create_tool` generates and
    third-party tools all arrive with no `timeout_ms`, a bundled id may not declare
    one in its APP.md (AIP-53 reserves that field for `imported:` ids), and
    `timeout_override_ms` may only narrow (AIP-30). A shorter default would cut an
    install, a build, a download or an index whose author had no way to ask for
    more; a tool that knows its own duration narrows or widens it with `timeout_ms`,
    and that declaration wins. One call gets one deadline — the one `runTool`
    computes and hands over as `deadlineMs`, or the driver's own
    `timeoutOverrideMs`, or the constant. At the deadline the whole process group is
    stopped (SIGTERM, then SIGKILL for a survivor) and the call rejects with a
    `CliDriverError` of code `timeout` naming the tool, the delay, the child's last
    few lines of output, and the declaration that lifts the ceiling.
  - `@agentproto/driver`: `runTool` enforces the ceiling itself instead of
    trusting the provider to honour its abort — a provider that ignores the signal
    still answers its caller with `tool '<id>' timed out after <ms> ms`. **A ceiling
    applies only when one is declared** (contract, implementation, driver, or the
    host's per-call `timeoutMs`); an undeclared one is not a bound, so a provider
    whose work legitimately runs long — a search, a download, a provision, a card
    waiting on a person — is not cut by a default nobody asked for. New optional
    `timeoutMs` on `runTool` and `deadlineMs` on `ExecuteArgs`.
    `timeout_override_ms` now narrows the contract ceiling instead of replacing it,
    as AIP-30 states.
  - `@agentproto/tool`: `defineTool` no longer invents a 30 s ceiling;
    `ToolHandle.timeoutMs` is `undefined` unless the author declared one. The
    field's meaning is unchanged for contracts that do declare it.
  - `@agentproto/runtime`: an app's bundled tool call that may detach into a
    background job keeps the raised ceiling a detachable call gets everywhere else,
    instead of being cut at its contract's `timeout_ms` once nobody waits on it.
  - `@agentproto/worktree`: `worktree.provision`, `worktree.run-gate`,
    `worktree.run-script` and `worktree.start-service` now declare a 30-minute
    ceiling instead of inheriting the tool contract's 30-second default, which a
    provisioning that waits five minutes in the scheduler queue and then installs
    could never meet once `runTool` enforced its own ceiling.
  - `@agentproto/apps`: `mailtriage.rules.get` and `mailtriage.run.list` — the two
    reads a screen waits on — declare a 30-second ceiling instead of taking the
    driver's long default, so a stuck read answers quickly while the default stays
    permissive for work nobody described.

- b3fc955: Worktree gc rules accept `mergedIdleHours`: a finished worktree (PR merged, tree clean, no session) can leave after a short idle window while everything else still waits for `minIdleHours`. The maintain report now lists why worktrees are held and flags a pass that removes almost nothing from a large pool.

  Gc now backs up machine-local files (`.env*`, `*.local.json`) that differ from the main checkout before it removes a worktree, and keeps the worktree if the backup fails.

- a11b55a: Mail Triage grants its own pass-report tools (`mailtriage_run_open`, `mailtriage_run_record`) to its agents through `requires.apps`, so an `app_run` session can see them and the triager can record its pass.

  The triager now names the six mailbox tools filing needs and never files billing, payment, account or API-key alerts; the starting rules gain a guard term for them. Existing installs keep their own `rules.json`: add the guard term there by hand.

  The install planner and the catalog entry builder no longer treat an optional `requires.apps` entry that names the app itself as a dependency (it is a grant to the app's own agents): `app_install_plan` accepts such an app, and a packed catalog entry does not list the app as depending on itself. A non-optional self entry is still a cycle.

- e67181b: Mail Triage: the triager can now open and record its pass with the app's own run tools, so a pass leaves a report without writing a file outside the app. The older screen shows a mailbox error, including a rate limit, in the search results instead of "No results.".
- 5550531: Mail Triage on a phone (under 640 px) now reads as cards top to bottom: the sender and the age share the first line, then the subject (a 44 px tap target), then why the mail stayed in smaller type, then the reply state. The history totals stack as a counter name over its three named periods instead of squeezing three columns into the width, so no word is broken in the middle any more; each figure carries its period name in `data-label`. The rules page numbers each family once: the ordered list numbers it, the heading no longer repeats the number. The four rights stay on one line at the top of each page instead of wrapping over the content. Desktop is unchanged.
- c64c8aa: Mail Triage: on a phone (under 640 px) each row of the "to answer" table becomes a card, with the subject first, then the sender, why it stays, its age and its reply state, with their short labels. The table roles stay on the markup, desktop is unchanged, and a long mailbox address in the header line wraps instead of widening the page.
- d5e2b6b: Approval previews of a free-form shape (a list of objects, a plain object, invented keys) now render as readable text instead of raw JSON: one block per list item with its first short field as a bold title and `label: value` lines, long texts as paragraphs with real line breaks, and literal `\n` sequences shown as real breaks. A free-form preview too long for one Telegram message becomes a short card (title, summary, one title per item, an honest cut count) with the button to the approval page; the approval page renders the same free-form preview as readable text. The Telegram card shows expiry as a readable date in the host machine's time zone with its abbreviation instead of an ISO timestamp, no longer prints the session id in the body, and lays deferral buttons one per row with long labels visibly shortened. Legacy `approvals.telegramApprovalCards` conversion keeps every channel of a mixed route in route order (with a load warning) instead of silently narrowing it to the Telegram entries. `approval_request` still accepts a preview outside `{ summary, sections }` and adds a `warning` naming the expected shape; the pinned payload and its hash are unchanged.
- ab9476d: The injected UI bridge only lands after a real structural tag again: the tag
  name has to be followed by a space, `/` or `>`, so `<header>` is no longer
  taken for `<head>`. On a page without a `<head>`, the old pattern matched a
  `<header>` element — or a `<header>` string inside an inline script — and
  inserted the bridge there, breaking the script and spilling its source into
  the page as text. The fallback now reaches `<body>` (then `<html>`, then a
  prepend) as documented. A self-closing `<head/>` still counts as a head,
  which HTML agrees with: the closing slash is ignored on a non-void element.

  Same anchor in the four other copies of the pattern: the app-client
  runner-select script, the CLI's standalone `app serve` bridge, the install
  manifest/link tags (`injectIntoHead`), and the session-chat blob pass-through
  that adds `<base>` to the fetched widget html.

- Updated dependencies [048d1b5]
- Updated dependencies [084dd94]
- Updated dependencies [72c5211]
- Updated dependencies [ab9476d]
- Updated dependencies [4342c79]
- Updated dependencies [cdfb7cb]
  - @agentproto/app@2.15.0
  - @agentproto/app-client@0.10.1
  - @agentproto/workflow@0.10.0
  - @agentproto/agent@0.7.3

## 0.33.0

### Minor Changes

- a799253: The App Store panel and `agentproto app install <appId>` show everything an install would add before installing it: the apps it requires in install order and where each comes from, what is already installed and what is optional. One confirmation installs exactly that list through `app_install_plan_apply`; if a step fails, the panel and the CLI say what was removed again and which data and state folders were left in place, and which folders of an earlier installation were set aside and are still there (also after a success, when one could not be deleted). `--yes` accepts the list without asking and `--no-dependencies` installs the app alone. An app that adds nothing installs exactly as before. The panel's tool list gains `app_install_plan` and `app_install_plan_apply`.
- 29680a8: Approval rules accept a `notify` verdict (AIP-7): the call goes through without a question and a notice is written for the person before it proceeds. When the notice cannot be written, the call is asked instead. `notify` ranks between `allow` and `ask`, is barred wherever `allow` is, opens no request and never counts as an approval. The approvals UI reads and drafts it. A harness that asks the daemon gets it as a question; a harness that decides alone, other than claude-code and opencode, does not apply it, as for `ask` and `deny`. Nothing changes without a `notify` rule.

  Notices are written but nothing shows them yet: reading them in the inbox is not part of this change.

### Patch Changes

- 353cf91: The rules page shows the condition of a conditional approval rule and why a rule cannot be read, instead of a plain
  verdict. It offers no removal for an entry of a list of rules.
- 2bbdace: The App Store panel and the CLI no longer offer to install a catalog showcase (a listing with no package, `installable: false`). The panel draws links to buy it and to the publisher's catalog instead of an Install button, and only for https addresses without credentials. `agentproto app catalog` lists showcases apart, and `agentproto app install` answers one with its addresses. `agentproto app catalog --json` now includes the `{ sources }` block of the daemon (each source's `keys` and `latestCoveredUrl`) when a source announces any, and the store's "available" count no longer counts showcases. `agentproto catalog verify` checks the release date of a paid showcase as it does for a paid entry, and a showcase file received to publish is written as the schema read it with unknown members refused, while a showcase of the base is still carried as written.
- Updated dependencies [65762ed]
- Updated dependencies [80199d3]
- Updated dependencies [addf7ad]
- Updated dependencies [5c6e629]
- Updated dependencies [fae136d]
- Updated dependencies [e2a04bc]
- Updated dependencies [e100062]
- Updated dependencies [16ee026]
- Updated dependencies [470041a]
  - @agentproto/app@2.14.0
  - @agentproto/app-client@0.10.0
  - @agentproto/agent@0.7.2
  - @agentproto/workflow@0.9.1

## 0.32.0

### Minor Changes

- 855a82f: The Rules tab of the approvals panel can prepare a change to the sealed rules, send it for confirmation, and follow it. A form (or a rule's "Prepare the removal" button, or a waiting request's "Prepare: always allow / always refuse / hand it to…" buttons) prepares a draft: the change in words, what changes in the rules, what the real gate says before and after, what is not judged, what the configuration's copy would lose, and the block that would be sealed. The screen says that sending writes nothing, and that the change is confirmed on the phone or at the terminal: when only the terminal can answer, it gives the full `agentproto approvals confirm <id>` command. A list or block that is cut says so, and that the whole change is read when it is confirmed. The request is followed every five seconds while it waits and the tab is in view; the result is told in the command's words, and never as "nothing was written" unless the daemon says so. A rule prepared from a waiting request's card is for the operator the daemon recognised for the session that asked (never the session's label), and otherwise the form asks who it is for; a rule for every agent says so first. An approval whose result is not there yet is followed a few reads more, and said as being written. Everything received is shown as text, and the form refuses a missing or too long value before sending it.
- c78d4a9: Mail Triage gets a main agent (`@agentproto/assistant`), an Agents page (the main agent first, bounds, model, tools and the agreement rule in force per tool), a Workflows page (workflows, routines, latest runs with their session, Run now) and "Request a change" on a filed mail, which starts the main agent's session with the request, the mail and the rule. The screen reads a manifest generated from APP.md and the files it names.
- 84d1394: The Mail Triage screen gains four pages: "To answer" (the mails from real people the latest pass left in the mailbox, with the reason and age), "Rules" (a read-only view of exactly what `mailtriage.rules.get` returns), a conversation reader that links to the mailbox only when the connector gives a web address, and a mailbox search. A waiting entry recorded by `mailtriage.run.record` may now carry `received_at` (the date the mail arrived) and `thread_id` (its conversation); a row without `thread_id` has no link to a thread.
- 2c4e44a: Mail Triage: a rules family can set `guard: false` to drop the guard terms from its query (the never-file exclusions always apply; reported as `guard_applied` by `mailtriage.rules.get`) and carry an optional `label_id` (trimmed, `null` means unset); the data dictionary describes the planned `rules-log.json` and `rules-pending.json`.
- 7ed69a0: Mail Triage's History page now shows the totals for the day, the week and the month, the health of the triage (last successful pass, passes without a report, a banner after a day without one) and one line per pass with what was filed per family, what was left and what the guard held. A value that was not measured reads "Not measured", never 0. Each pass has a detail page listing the mails filed per family, a link to the session that ran it when one matches, and an "Undo this pass" action: after a confirmation it asks the mailbox for a plan on exactly the pass's mail identifiers, applies it, then calls the new bundled `mailtriage.run.undo.record` tool, which marks the pass undone in its file and in the index without erasing anything. The run index now keeps per family counts.
- 6be45e8: Mail Triage ships a reply writer agent, whose only daemon tool reads the triage rules, and a `draft-reply` workflow that returns a subject and a body for a mail thread.
- a1d65a0: Mail Triage gains a Settings page under "More" (connection, mailbox, rights in plain words, link to the host's connections page) and the `mailtriage.settings.set` tool, which patches `settings.json` field by field and refuses unknown keys.

### Patch Changes

- 50cdba7: Device grants get their three routes, on the own origin of an app served on its own origin only: `POST /apps/<id>/device-grant/request`, `exchange` and `revoke`. The edge lets them through with POST and that origin's `Origin` only, and refuses them on the usual host; an app not served on its own origin gets `device_grant_app_not_isolated`. A request opens one approval of a new reserved kind, `app_device_grant`, that only the daemon's routes can open (an in-memory mark, like `rules_change`) and only the owner in person can answer: no rule, delegate, timer or session answers it. Its requester is a new kind, `{ appDevice: { appId, deviceId } }`: the page that asked, never the operator or a session, and it opens no other kind. The operator cannot consume or withdraw such a request (not even with its override), an operator's call never finds its yes, and its no binds no one else; the approval card names it as a page of the app, not the operator. Its card shows the app, the short key fingerprint and the 12-hour duration in the preview's `summary` and `sections`, the format every approval surface reads, with no other key; the page's label is cleaned, bounded and shown in a section titled as not verified. One request open per app, at most one a minute. The grant is written only on the owner's yes, once. `exchange` checks the grant before the signature and its nonce, and returns a short in-memory token (at most 15 minutes, never past the grant). A request that carries the `x-agentproto-app-device` header and is not a valid device caller of the app it is addressed to is refused with 403 `device_token_refused`, in one place, for every route and `/mcp`. Requests, creations, exchanges, refusals and revocations are logged with public ids and the short fingerprint only. The standalone bridge never tries an operator session on an app's own host. The request lives 5 minutes and is kept apart on disk (an `apd_` id under `.ephemeral/`, a folder no loader reads, pruned after a day): a restart closes it, it is never reused, and a daemon that predates this kind never loads it. Every reading that tells the operator apart from other requesters (the approval card, the readable card, the requester checks, the wake target, the audit actor) now goes through one exhaustive switch (`approvals/requester.ts`), so none of them infers the operator from a missing session id; the readings that only look for a session are left as they are. The approval panel names a device requester as a page of the app, not the operator, and offers no Approve button for a requester it does not recognise, for a request that names no requester, or for one whose content is withheld; the phone card does the same in its footer. A valid device token is refused for now, with 403 `device_token_not_supported_here`, on the routes that act (`tool-call`, `link-auth`, `external-blob`), and nothing is called. After a no or an unanswered request, the app waits 15 minutes before asking again, with any key, doubled each time, up to 12 hours; a yes starts the count afresh. What the daemon keeps in memory for a request or a grant is dropped once it ends (a decision, an expiry, a withdrawal, a revocation, the end of the grant), at the next call or within a minute.
- Updated dependencies [0f2665a]
- Updated dependencies [97178ad]
- Updated dependencies [d5d564c]
- Updated dependencies [659194a]
  - @agentproto/app-client@0.9.0
  - @agentproto/app@2.13.0
  - @agentproto/workflow@0.9.0

## 0.31.0

### Minor Changes

- 560d9fe: The approvals panel has a "Rules" tab. It reads the rules and previews what the rules would say for an agent and a tool, with the grant the operator's command gives: the page takes the one-time code from its address, erases it from the address bar at once, exchanges it on its first read for a token valid 15 minutes, and keeps that token in the page's memory only (nothing in a storage, a cookie or an address; a reload needs the command again). Reads are made one after the other. The tab shows one row per rule (layer, target, verdict, responders, exception, timeout, and whether it was read from an older setting or is not understood), the provenance of the seal once at the top, the rules written by hand in the configuration with the effect they really have, and says why whenever a list is empty or a row could not be read. The preview always lists what it takes for granted and what it cannot judge. Without a grant the tab stays visible and says how to open it; the other tabs work as before. Everything the page receives is escaped before it is shown.
- 48ada03: A read-only approvals panel. It lists what waits for a person (requests, held harness prompts, questions) and the requests already decided, and says for each one why it is there, since when, and where to answer. It decides nothing and holds no link that does. It is served on an origin of its own and reads the daemon's inbox there, the one read that origin may make; no tool is added. It is opened at `/apps/@agentproto/approvals/ui` on the daemon's address (the page redirects to its own origin); it is not in the app catalog, and a link to it comes later.

  `GET /approvals/inbox` takes `decided=true`: every decided request (any status but `pending`), newest opened first, with the same cursor. Only `true` is admitted, and it cannot be combined with `status` or `state`. The id `@agentproto/approvals` belongs to the panel: an installed app cannot take it.

  The registry no longer loads a record stored under the id of a built-in panel that is served on its own origin (an app installed before the panel existed): the panel is served under that id, the daemon logs one line naming the id, and the record and the app's files are left where they are.

- d22d127: Remove the Code Team and Content Team apps from `@agentproto/apps`. The `codeTeam` and `contentTeam` exports, the `@agentproto/apps/code-team` and `@agentproto/apps/content-team` subpaths and their agents and workflows are gone, and `agentproto-apps-sync` no longer emits them or lists them in the catalog. The package is still 0.x, where a minor carries breaking changes.

  Migration: stop importing them. If you still want either team, copy its agents and workflows from the last published version into your own app and declare it with `@agentproto/app`.

  `agentproto-apps-sync` only writes; it removes nothing. A machine that already ran it keeps the `code-team` and `content-team` folders and any installed copy until they are removed by hand (uninstall the apps and delete `<base-dir>/code-team` and `<base-dir>/content-team`). A fresh sync rewrites the catalog, so the two entries disappear from it; only the folders and the installation remain. The mastra-agent adapter test drops its Code Team case, and the `ap-apps` skill examples use a placeholder app id.

- bcb98fb: Adds a folder-form `mail-triage` app to the package (`app_install {dir}`), version 0.3.0. Its triage rules are data in the app data directory, seeded from neutral starting rules (three families, a short guard, a never-file list, an order and a cap, with no address or sender). `lib/rules.mjs` composes every query (family query, guard, cap, order, switched-off families, added senders) and the bundled `mailtriage.rules.get` tool serves it through a `cli` driver that receives `AGENTPROTO_APP_DATA_DIR`. The package `files` now include `mail-triage`. The existing `./mail-triage` export is unchanged.

  The folder form keeps the app id `@agentproto/mail-triage` and the agent id `@agentproto/triager` on purpose: installing it replaces the earlier `defineApp` form in place. That form and its `./mail-triage` export will be removed in a later change.

- ae62eb8: The folder-form `mail-triage` app now keeps a report of each triage pass. `lib/runs.mjs` owns the pass schema (`runs/<id>.json`, `runs/index.json`, `waiting.json`), the day, week and month totals (filed, marked read, trashed, drafts created, replies sent; a value that was not measured is `null`, never 0) and the health of the triage. A pass left started past `settings.stale_after_min` reads as failed without rewriting its file, and a later report replaces that failure. Three bundled tools, each with its `cli` driver and a proposed agreement level in its `TOOL.md`, are declared in `APP.md`: `mailtriage.run.open`, `mailtriage.run.record` (minimal shape check only) and `mailtriage.run.list` (paginated, with period, family and failure filters).
- 2d3b3f1: Mail Triage now ships a screen: the shell of the folder app, with its four pages (To answer, History, Rules, More), a bottom bar on phones and the mailbox in use at the top.

  The shell shows the states a page can be in: loading rows, no mailbox connected, a mailbox that can be read but not sorted (its actions stay greyed), a mailbox that does not answer (with a retry), and "Not measured" when the bridge fails. Rights read in plain words (read, sort, write a draft, send). Labels are English, with a French table chosen from the browser language. `APP.md` declares the `ui.path` and the `ui.tools` for the whole screen, and `build:ui:mail-triage` builds the page into the gitignored `.agentproto/ui/index.html`.

- b5782a3: `maintain` can now settle the work stopped sessions leave behind, not only report it. With `applyMerged` and the new `resolveLeftovers` (CLI: `--apply-merged --resolve-leftovers`), a worktree idle for 48 h with uncommitted changes or a detached HEAD is committed on a branch, locally, so the next run can review it; a tip the reviewer called `salvage` is pushed, opened as a draft PR (`maxDraftPrs`, default 5 per run) and its worktree removed, branch kept.

  Nothing is pushed or committed when it may hold a secret, unpushed work never goes to a public repository, and a PR somebody closed is not reopened. The report gains a "Leftovers" section with what was settled, what waits, and one short "Needs your answer" list. `worktree_gc` exposes the same pass as `leftovers` and `maxNewPrs`; `@agentproto/worktree` exports `resolveLeftovers`. Off by default.

- 608dd86: `maintain_run` nests its reviewer sessions under the repo-maintenance app's new permanent `repo-maintenance` agent, started when it is not live, or under the `supervisorSessionId` input.

### Patch Changes

- f120a34: `@agentproto/app-client/poll` adds `poll(fn, { intervalMs, pauseWhenHidden, signal, backoff, immediate })`, which runs `fn` on a repeating, non-overlapping schedule and returns `stop()`. While the document is hidden it stops polling the daemon, and it runs `fn` again as soon as the page is visible. The work-board and review panels now use it, so a hidden panel no longer polls.
- 318b02f: The rules are read by the operator only, and the approvals panel can now be handed that read for a short time. `POST /approvals/rules/grant` gives a one-time code (valid 60 seconds) against the operator's own proof, and to nothing else: not a session, an app call, a paired device, a link, a claimed or anonymous call, and not a request that carries an `Origin`. On the panel's own host, `GET /approvals/rules` and `GET /approvals/rules/preview` now pass the edge as reads the panel declares; they answer 403 unless the request carries a grant. The first read of the rules presents the code (`x-approvals-code`) and gets back a token (`x-approvals-grant`) valid 15 minutes; the code is then spent, and two presentations at once cannot both succeed. The token opens those two reads on that host and nothing else, is never part of an address, and changes nothing when presented anywhere else. Both are kept hashed in the daemon's memory only, compared in constant time, capped, never logged, and lost at a restart. Answers made with a grant carry `cache-control: no-store`. The operator's proof on the usual host reads the rules as before.

  The approvals panel's note that more entries exist than were read now has its own documented constant; its behavior is unchanged.

- cf3a2a8: `maintain --resolve-leftovers` no longer waits a flat 48 h before it settles a worktree. The wait now follows how the last agent session in it ended: 1 h when it was marked completed, 6 h when it was stopped and its parent is closed or it had none, 24 h when it may resume (parent still open, turn cut short, daemon restart, idle reap, crash, usage cap), and 48 h when no agent session is known. It counts from the last change or the session's end, whichever is later. A repo's `gc.minIdleHours` still wins when set. A worktree left alone says which wait applies and why. `@agentproto/worktree` exports `leftoverIdleRule` and `LEFTOVER_IDLE_HOURS` in place of `DEFAULT_LEFTOVER_IDLE_HOURS`.
- d49e43b: Map variable OpenRouter pricing to an explicit `variablePricing` flag: expose cache/reasoning metadata when supplied, treat 0/0 placeholders on variable-priced routes as unpriced (not free) in pricing, diffing, snapshots, usage and billing fallback paths, and label them as "variable pricing" in CLI and UI renderers.
- Updated dependencies [f120a34]
- Updated dependencies [718f0ee]
- Updated dependencies [120985d]
- Updated dependencies [e9afe63]
- Updated dependencies [1cdc7e5]
- Updated dependencies [8146de5]
- Updated dependencies [b3dc64e]
- Updated dependencies [cc43294]
  - @agentproto/app-client@0.8.0
  - @agentproto/app@2.12.0

## 0.30.2

### Patch Changes

- Updated dependencies [2175136]
- Updated dependencies [7e75691]
  - @agentproto/app@2.11.0
  - @agentproto/agent@0.7.1
  - @agentproto/workflow@0.8.5

## 0.30.1

### Patch Changes

- 5617083: Group the runtime's review and git modules into `review/` and `git/` folders. Pure move: no behaviour change, no shim at the old paths; the review panel and the internal scripts follow the new import paths.
- 49be9ee: Internal reorganisation: the app modules of the runtime source move into an `apps/` folder and the deep imports that pointed at them are updated. No behaviour or public export change.
- 8990513: Internal reorganisation: the configuration modules of the runtime (config loading, schema and tools, per-domain config readers, spawn and routing defaults) now live in `src/config/`. No behaviour change.
- a11aa6f: Internal reorganisation: the orchestration and automation modules of the runtime source move into `orchestration/` and `automation/` folders, the deep imports that pointed at them are updated, and the package docs that cite those paths follow. No behaviour or public export change.
- Updated dependencies [878e09b]
- Updated dependencies [49be9ee]
- Updated dependencies [a11aa6f]
- Updated dependencies [954ec48]
- Updated dependencies [9ee5ef9]
  - @agentproto/app@2.10.3
  - @agentproto/app-client@0.7.3
  - @agentproto/workflow@0.8.4

## 0.30.0

### Minor Changes

- ad4c471: Repo maintenance and session gc, three changes:

  - `maintain_run` takes `models` (`review.small` / `review.large` -> model or `{ model, profile? }`) and `agentproto maintain` takes `--review-model-small`, `--review-model-large` and `--review-profile`: the reviewer models go in at the workflow's `input` layer, so they win over a repo's `agentproto.json` `models` pin. When such a pin (or the daemon config `models`) masks a requested `reviewPreset`, `model_roles` returns `presetShadowed`, `maintain_run` lists it per repo, the CLI prints it and the run's report says so. The maintain workflow gains `reviewProfileSmall` / `reviewProfileLarge` inputs.
  - `workflow_run_file` takes `concurrencyGroup` + `concurrencyLimit`: runs over the cap are created at once with the new run status `queued` and start oldest first as running ones end (cancellable; a daemon restart fails them). Every maintain run uses the `maintain` group with config `maintain.concurrency` (default 2), so `maintain_run { all: true }` no longer starts every repo at once.
  - `session_gc` takes `wait: false` / `waitMs` and answers with a `jobId`, polled with the new `session_gc_status`. Archive mode no longer re-archives rows that are already archived.

- 7d659d2: maintain: every report now ends in an action. An agreed verdict under the line-coverage guard (dry run or apply) lands in the human decision queue with one ready-to-run operator script, also written to `~/.agentproto/branch-gc/<repo>/approve-<date>.sh`: it bundles every queued ref minus base, then runs one `agentproto branch gc approve <sha>` per tip with its coverage in a comment. Each salvage `pr-candidate` gets its `gh pr create` command, each `stale-salvage` a "re-review or abandon" line with its age. New config `maintain.salvage.openDraftPrs` (default false, or the `openDraftPrs` input) opens pushed candidates as draft PRs.
- 4d6b4c5: Repo maintenance survives restarts, partial failures and stale clones.

  - `branch_gc` without `base` fetches the remote first, then compares against its default branch (`origin/HEAD`, else an existing `origin/main` or `origin/master`); a repo with none fails with a clear `no base` reason (`BranchGcBaseUnresolvedError`) instead of a raw `rev-parse` error.
  - `branch_gc` holds every `remote` ref (`stale-remote-refs`) when the base remote's fetch failed, or was skipped (new `fetch: false` / `--no-fetch`) and FETCH_HEAD records no fetch of that remote within `maxFetchAgeHours` (default 24, also `--max-fetch-age-hours`). The plan reports it in `remoteFreshness`, and apply re-checks it before any upstream delete.
  - The `maintain` workflow keeps going when the branch or checkpoint plan fails (e.g. a refused `ls-remote origin`): the worktree gc and the report still run, the dependent verify/apply calls are skipped, and the report opens with a "Partial failures" section (also the run output's `failures`).
  - Workflows can set `resumeOnRestart: true`; the runner retries a run of such a workflow that a daemon restart interrupted at the next boot (completed steps replay from the journal). `maintain` opts in.

- 7e0840e: Rename the official session-chat app to `@agentproto/session-chat` ("Control Center") with a transition that keeps `@agentik/session-chat` accepted. A small `RENAMED_APPS` table (old id to new id, with `canonicalAppId`, `appIdAliases`, `isSameApp`, `resolveInstalledAppId`) is exported by `@agentproto/apps` and re-exported by the runtime. `/apps/<either id>/ui` (and its assets, manifest, icons and tool-call route) serve the installed app whichever id it is installed under, and an AIP-53 link token minted for one id is accepted for the other, and for nothing wider. The "is the Control Center installed" checks (remote phone link, agent_start launch card, builtin panel, onboarding, VS Code) accept both ids. Catalog entries gain an optional `replaces` (one id or a list): `app_updates` offers the entry to an app installed under a replaced id (the update carries `replacedBy`), `app_catalog` lists the field, and `catalog verify` checks it.

### Patch Changes

- 3852d25: Comments and READMEs now point at the new `docs/` sub-folder locations. No behaviour change.
- f60fb39: Remove stale `eslint-disable` comments. No linter is configured in this repo; behaviour is unchanged.
- Updated dependencies [30714bf]
- Updated dependencies [386d931]
- Updated dependencies [f60fb39]
  - @agentproto/agent@0.7.0
  - @agentproto/workflow@0.8.3
  - @agentproto/app-client@0.7.2
  - @agentproto/app@2.10.2

## 0.29.4

### Patch Changes

- Updated dependencies [0994a9b]
  - @agentproto/app-client@0.7.1

## 0.29.3

### Patch Changes

- b37c62f: Widen `check-private-names` to guard operator access-profile names and private
  app names, and neutralize the examples, tests and shipped defaults that leaked
  them. The guard's exception list now also accepts dated entries with a reason,
  for a real functional datum that cannot be renamed.
- Updated dependencies [af50e41]
- Updated dependencies [e24c060]
  - @agentproto/app-client@0.7.0

## 0.29.2

### Patch Changes

- 1a092d4: Maintenance reliability (follow-up to the worktree-gc / maintain-workflow / cron catch-up change): the repo-maintenance app's maintain workflow entry now runs its pre-flight probe turn from the review-root probe directory, so the app package is bumped alongside `@agentproto/runtime`.

## 0.29.1

### Patch Changes

- Updated dependencies [dcb57e2]
  - @agentproto/app@2.10.1

## 0.29.0

### Minor Changes

- a9fed9f: repo-maintenance `maintain`: a run whose reviewer cannot run now ends `failed`, not `done`. A pre-flight probe (`probeReviewer`, default true) runs one trivial turn per review model role on the same model, adapter and billing profile as the real turns and aborts before reviewing anything if it fails. After the fan-out, when more than `maxEmptyTurnShare` (default 0.5) of the reviewer turns ended with an empty turn, the run fails too. The report starts with `RUN FAILED` and names the model role, model, adapter and profile; the operator notification still goes out as a failure alert, never as a success report. The reviewer prompt also tells a superseded verdict how to find the PR to cite in `landedIn`. The 2026-11-16 nightly run failed 28 of 28 turns and still posted a normal report.
- a9fed9f: repo-maintenance `maintain`: every `salvage` verdict now ends in an explicit next action instead of waiting forever. The report gets a "Salvage follow-up" section (and the run output a `salvage` list): `pr-candidate` for a verdict at most `salvageStaleDays` (default 14) days old, with the reviewer's proposed PR title (new optional `triage.prTitle` on `branch_gc_verdict`, else `triage.salvage`, else the tip subject) and whether the tip merges cleanly into base (`git merge-tree --write-tree`), `stale-salvage` for an older one. A salvage tip is re-reviewed once when base gained more than `salvageRereviewMoved` (default 100) commits since the verdict (new `verdict.baseMoved` on branch_gc plan entries), since verdicts are keyed by sha only. Report only: no PR is opened and nothing is deleted.

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [e1e85fc]
- Updated dependencies [a62ef71]
- Updated dependencies [de785dd]
- Updated dependencies [6c16ee8]
- Updated dependencies [0223ee2]
- Updated dependencies [ea20a28]
  - @agentproto/app@2.10.0
  - @agentproto/agent@0.6.4
  - @agentproto/app-client@0.6.2
  - @agentproto/workflow@0.8.2

## 0.28.5

### Patch Changes

- 74b5f86: Run every harness adapter on the latest upstream release. claude-agent-acp 0.114.0, Copilot CLI 1.0.118, Gemini CLI 0.71.1 (spawned with `--acp`), pi 1.7.0, OpenClaw 2026.11.13, opencode 1.19.6 and mastracode 0.50.3 are now pinned (npx target or npm install) with a matching version_check guard; codex's exact guard is resynced to 2.12.1. In-process adapters move to @mastra/core 1.86.0 (memory 1.41.3, libsql 1.32.0, mastracode 0.50.3) and the ACP SDK 1.9 line. The Mastra event mapper (harness, mastra-controller, mastra-agent) now reads the id-addressed `message_update` deltas of @mastra/core 1.86 and mastracode 0.50, which streamed no text before; mastra-agent keys each controller session on the ACP session id, and mastra-controller no longer closes an aborted run as completed.
- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [861d2c5]
- Updated dependencies [87d4515]
- Updated dependencies [31c4639]
- Updated dependencies [74b5f86]
- Updated dependencies [d4fc593]
  - @agentproto/app@2.9.0
  - @agentproto/agent@0.6.3
  - @agentproto/app-client@0.6.1
  - @agentproto/workflow@0.8.1

## 0.28.4

### Patch Changes

- Updated dependencies [4b307d0]
  - @agentproto/agent@0.6.2
  - @agentproto/app@2.8.1

## 0.28.3

### Patch Changes

- Updated dependencies [9cfd7d7]
- Updated dependencies [ad9125f]
  - @agentproto/app@2.8.0

## 0.28.2

### Patch Changes

- Updated dependencies [fd9d763]
- Updated dependencies [6b5a1a7]
- Updated dependencies [b693448]
  - @agentproto/app@2.7.0

## 0.28.1

### Patch Changes

- a98623c: A tool result over the MCP result cap (`MCP_RESULT_MAX_BYTES`) is now sent as an error result (`isError: true`) carrying the `{ truncated, totalBytes, hint }` marker, instead of a successful one. Clients that read lists leniently (`Array.isArray(r) ? r : []`, `r.items ?? []`) showed a truncated payload as an empty list; now every generic unwrapper rejects. `@agentproto/app-client` adds `McpResultTruncatedError` (a `McpToolError` subclass) and `parseTruncatedMarker`, raised for both the error form and the successful form older daemons sent. The inline app panels (config, ops-panel, session-viewer, media-viewer, mail-triage) share one `unwrapText` that throws on the marker nested in `app_tool_call`'s envelope, and the session-steward scan fails instead of silently dropping a page that came back as the marker.
- 7bbbeee: List readers that called a daemon list tool unpaged now read every row through one shared helper, `pageAll` (`@agentproto/app-client`, also the `./page-all` subpath): it walks `nextCursor`, halves a page that hits the MCP result cap, and throws instead of resolving an empty list. Used by the config app (Models catalog, wallet model curation, imported MCP tools), the Store, the work board, the ops panel and session viewer (`session_list` pages), the mail-triage run history, the panel bridge's `callToolPaged`, and the runner selector (`adapter_list`, `harness_preset_list`). The session steward reads installed app ids with a bounded, projected `app_list`. `task_list` pages now carry `boardId` like the unpaged body.
- 48a0e38: `paginated()` gains `defaultBody` (shape the unpaged answer: a bare array, or fields beside the rows) and `pageExtra` (fields merged into every page), and passes a non-array handler output (a tool's own error result) through untouched. The four local `paginatedLegacyList` copies in the runtime (`app_list`, `app_list_applied`, `task_list`, `app_data_list`, `app_external_list`) now use it, so `fields` is honoured on the unpaged call too (`app_list { full: true, fields: ["appId"] }` no longer ships every full record). The `defaultLimit` first page now flags itself `partial: true`; `truncated: true` stays on it as a deprecated alias, so "first page of many" is no longer only spelled like the MCP result-cap marker. `paginated()` refuses a `maxLimit` above `PAGE_LIMIT_MAX` (200, the most the page schema accepts); `harness_models`/`adapter_models` declared an unreachable 500. `app_list` ships each app's latest 20 runs plus `runCount` (the registry never prunes runs, so the history grew every record without bound); `task_list` pages carry `boardId`. The Store shows "last N of runCount".
- Updated dependencies [a98623c]
- Updated dependencies [7bbbeee]
- Updated dependencies [8e61d2f]
  - @agentproto/app-client@0.6.0
  - @agentproto/app@2.6.2

## 0.28.0

### Minor Changes

- 5b792bc: Remove private product and repository names from comments, docs, examples and tests.

  `@agentproto/auth` no longer ships a vendor provider: the `acmeAuthProvider`-style builtin export is removed and `BUILTIN_AUTH_PROVIDERS` is empty, so the registry starts empty. A host declares its own provider with `parseAuthProviderManifest` (or `defineAuthProvider`) and `registerAuthProvider`, which already existed. Breaking for code that imported the old export or looked the old id up without registering it.

  `@agentproto/role-catalog`: the legacy role map export is now `LEGACY_OPERATOR_ROLE_MAP`.

  `@agentproto/apps` (session-steward): new `extraClosableOrigins` input appended to the closable origin list in force. The generic default roots are `orchestrator` and `orchestrator:*`; a host that stamps its own root label adds it with `extraClosableOrigins`.

  The private Replicate fine-tune entry is dropped from the model catalog.

### Patch Changes

- 6e0a7aa: Repo maintenance covers every repo agentproto manages, from the CLI and from the daemon. The default source is the workspace registry: every workspace registered with `agentproto workspace add` that is not app-owned and whose path is a git repo's toplevel, plus the repos owning a worktree under the worktrees roots.

  - New `maintain` section in `~/.agentproto/config.json` (`workspaces`, `discover`, `repos`, `exclude`, `maxReviews`, `reviewPreset`, `notify`), typed and validated like the rest of the config.
  - New `@agentproto/runtime/maintain-repos` module: worktree-owning repo discovery plus `resolveMaintainRepos(config, extra)` (workspaces/discover/repos/exclude, deduped by realpath of the main repo root), shared by the CLI and the daemon.
  - New daemon tool `maintain_run` (`all` or `repos`, `applyMerged`, `applyReviewed`, `requireOperatorBelowGuard`, `maxReviews`, `reviewPreset`, `notify`): installs the repo-maintenance app, starts one background `maintain` run per repo and returns `{repo, runId}` at once. A repo that fails to start does not stop the others. Usable from MCP and as a routine `target.tool`.
  - `agentproto maintain --all` honors the registry and `maintain.workspaces/discover/repos/exclude`, and every `maintain` run takes `maxReviews`/`reviewPreset`/`notify` from the config when the flags are absent (flags win). An invalid `maintain` section exits 2.
  - The shipped `repo-maintenance-daily`/`-weekly` routines now target `maintain_run` with `all: true` and hold no repo path and no chat id.

- 89258dd: Weekly dependency refresh (minor-patch).

  Held back: `@mastra/code-sdk` stays at 1.14.0 via a root `pnpm.overrides` entry.

  From 1.16.0, `@mastra/code-sdk` declares `@mastra/core` as a peer (`>=1.80.0`)
  instead of an exact dependency, so pnpm binds it to this workspace's deliberately
  pinned `@mastra/core@1.66.0` — a version whose "exports" map does not define the
  `./knowledge` subpath that code-sdk's dist imports, which makes importing
  `@agentproto/adapter-mastracode-inprocess` (and every CLI test that imports it)
  fail with `Package subpath './knowledge' is not defined by "exports"`. 1.14.0 is
  the resolution this lockfile already proved green, so the hold pins it exactly
  rather than float onto an untested 1.15.x. Lift the hold once the
  mastracode-inprocess adapter moves to a `@mastra/core` that exports
  `./knowledge` (>= 1.78.0).

- Updated dependencies [5b792bc]
- Updated dependencies [5b792bc]
- Updated dependencies [89258dd]
  - @agentproto/agent@0.6.1
  - @agentproto/app@2.6.1
  - @agentproto/app-client@0.5.1
  - @agentproto/workflow@0.8.0

## 0.27.2

### Patch Changes

- c0260c6: Reach Bureau natively from stdio clients, and stop the daemon browser relays from misleading agents.

  `@agentproto/cli`: `agentproto mcp-bridge --import <alias|importId>` dials the daemon's `/mcp/imported/<id>` instead of `/mcp`, so a stdio client (Codex app, Claude Desktop) gets one imported server (for example `bureau`) under its own tool names. Same auth and caller identity as `/mcp`; refused together with `--surface`. `agentproto install-mcp --import <alias>` writes such an entry (cursor, codex, claude-desktop, windsurf), named after the alias.

  `@agentproto/runtime`: every relayed `browser_*` tool's description now starts by saying it is a deprecated relay and names the Bureau tool it runs; the `deprecated` note on results says how to reach Bureau (a `bureau` MCP server, or `mcp_imported_call` with alias `bureau`). `browser_press_key` refuses `selector` and `count` with an error instead of forwarding them to a Bureau tool that ignores them. Stale comments and README lines about `browser_new_tab` / `browser_upload_file` corrected.

  `@agentproto/apps`: the `agentproto_bureau_sessions` panel description says what it is (a legacy chrome-live browser-session list, not Bureau).

- 02114df: A harness preset can omit `profileRef` and `defaultModel`. No `profileRef` means the harness bills on its own login (`claude-code-cloud`, or `claude-code`/`codex` logged in): a spawn through that default passes no `access`, exactly like an `agent_start` without `access`. No `defaultModel` means the vendor picks its own default (no model sent). An explicit `profileRef` keeps the existing exists/enabled/allowlist checks. `harness_preset_create`, `harness_preset_list`, default resolution at spawn, `agentproto preset resolve`, reviewer preset resolution `user_preset_resolve` and the config UI's display handle the absent fields (creating one from the config UI form is not supported yet).

## 0.27.1

### Patch Changes

- Updated dependencies [42ffebb]
- Updated dependencies [936d50e]
- Updated dependencies [6998655]
- Updated dependencies [8fc52f6]
- Updated dependencies [4616de7]
- Updated dependencies [bb3cc99]
- Updated dependencies [4945451]
  - @agentproto/app@2.6.0
  - @agentproto/app-client@0.5.0

## 0.27.0

### Minor Changes

- c7cbcb5: Make pairing the default phone path and the tunnel phone link opt-in
- 98ec20f: Require operator confirmation before a new pairing is usable
- bfff8fa: Add a single Remote access view with per-row and revoke-all actions

## 0.26.0

### Minor Changes

- 35a339d: branch gc: a deterministic `verified-pr` pass lets a reviewed branch past the line-coverage guard when a `superseded` verdict cites a PR (new optional `landedIn`, else `#N` in the gate) that the forge confirms merged into base, and every file with uncovered lines was touched by that PR, is a consumed `.changeset/*.md`, or is a path base deleted or moved after that PR merged. On by default; `requireOperatorBelowGuard` / `--require-operator-below-guard` turns it off. The outcome and restore log carry `guard: "verified-pr"` with the proof, refusals carry `verifiedPrRefusal`, and the maintain report lists auto-passed tips apart from the human decision queue. New `agentproto branch gc restore <restore-log>` (and the `branch_gc_restore` MCP tool) re-creates deleted refs from a restore log (commands rebuilt from validated fields, the log's repo must be the caller's), refuses to overwrite a ref at another sha, and drops the restored tips' operator approval so the next run re-judges them.
- 457da84: Remove agreed reviewed held worktrees via worktree_gc, keep the branch

### Patch Changes

- 8d3a80e: `branch gc --include-reviewed`: a second deterministic pass, `dep-bump`, reclaims a guard-refused tip with an agreeing `obsolete` or `superseded` verdict when every line it adds is in `pnpm-lock.yaml` or a `.changeset/*.md`, or is a `package.json` dependency spec (or `version`) that base already declares at an equal or higher semver lower bound. It is computed from git objects only. Any other line keeps the tip in the human queue, including a deleted line base still has, and `depBumpRefusal` names the first unexplained line (also shown on the maintain report's human decision queue rows). The pass is recorded as `guard: "dep-bump"` + `depBump` on the apply outcome and the restore log, and listed under "Auto-passed by dep-bump" in the maintain report. It is on by default, and `requireOperatorBelowGuard` turns it off together with verified-pr.
- 29a0599: `branch gc --include-reviewed`: a third deterministic pass, `history-covered`, runs when verified-pr and dep-bump both refuse. It reclaims a guard-refused tip with an agreeing `obsolete` or `superseded` verdict when every changed file is proven by the dep-bump per-file rules, or is a text file that deletes no line base still has and whose every uncovered added line was added to that same path (or the path base moved it to) by a commit in base's history. Lines from other paths never count. Each path's history is read once per plan, bounded at 50 files and 32 MiB of history per tip, and past the bound it refuses. The pass is recorded as `guard: "history-covered"` + `historyCovered` (files checked, lines matched, per file the oldest and newest base commit) on the plan entry, the apply outcome and the restore log; a refusal sets `historyRefusal`. The maintain report gains an "Auto-passed by history-covered" section and a "history refused" fragment on human queue rows. `requireOperatorBelowGuard` turns it off with the other two passes.
- f12741f: Let an operator approve a guard-refused branch verdict without retyping it.

  - New `agentproto branch gc approve <sha|branch>... --by <name> [--note <text>] [--repo <dir>] [--dry-run] [--json]`. It copies the stored verdict for each tip and adds `operator: { by, note }`. It refuses, and records nothing, when no verdict is stored, the stored `gate.agree` is not true, no ref named in the verdict still points at its sha, or `--by` is the reviewer.
  - The approval goes through the new daemon route `POST /branches/gc/approve`. The route accepts only `Authorization: Bearer <per-boot token>` (no loopback bypass, no allowlisted Origin, no `?token=`) and refuses any request carrying a session identity (a session token or a caller-session claim). The CLI forwards `$AGENTPROTO_SESSION_ID`, so the command is refused from inside an agent session. The existing `branch_gc_verdict` session refusal is unchanged.
  - `@agentproto/worktree` exports `approveBranchVerdict`; `@agentproto/runtime` exports the `BranchGcOperatorApprover` port (`approveBranchGcVerdict` in `createGateway`).
  - The repo-maintenance `maintain` report prints one `agentproto branch gc approve <sha> --by <your name>` command per queued tip instead of a JSON template, and counts and lists the decision queue and the reviewed-reclaimed list once per tip sha, with the ref kinds on one line.

- 7b7e06b: branch gc: the verified-pr pass now also explains an uncovered file the cited PR did not touch when the dep-bump per-file rules prove every line it changes (recorded as `why: "manifest-proven"`, shown by `maintain` as `N manifest-proven`), and the dep-bump rules prove a `packageManager` pin `<name>@<version>[+<hash>]` when base declares the same manager at the same or a newer version.
- e65057d: The repo-maintenance `maintain` workflow now re-reviews, once per tip, a tip whose stored verdict says superseded (triage and gate), agreed, cites no PR and sits under branch_gc's line-coverage guard, so the verified-pr pass can reclaim it once the reviewer cites the merged PR that landed the work (or the reviewer changes the verdict). Re-reviews come after every unreviewed tip under the same `maxReviews`, the report's Review section counts them, and `rereviewUncited: false` turns them off. The verdict store stamps `revision` on a record that replaces an earlier verdict for the same tip (so a re-review is never repeated), and branch_gc's plan entry verdict summary now carries `gateVerdict`, `citedPrs` (from `citedPrsOf`) and `revision`.
- 6c86b8c: Show branch PR state and evidence in the maintain decision queue. `branch_gc` plan entries for unmerged local and remote refs now carry `headPr`, the forge's PR for the branch name (open, newest merged, newest closed-unmerged, or none) read from bulk PR lists, through the new optional `ForgeClient.listClosedUnmergedPullRequests`. The maintain report prints that PR state instead of `unknown`, gives every human decision queue row its stored verdict, PR state and the reviewer's reason, prints one batch `agentproto branch gc approve` command (a sha per line, flags last), and its Worktrees header says `mode: apply` when worktree_gc applied.
- 9a31444: Make branch gc output something an operator can act on.

  - `summarizeBranchGcPlan` adds `summary.distinct`: branch counts keyed by name across ref kinds (a local branch and its remote twin count once), next to the per-kind ref counts. `agentproto branch gc` prints it.
  - The `branch_gc` MCP reply is compact by default: the summary, the plan metadata and one page of entries (name, kind, sha, class, status, reclaimReason / mergedPr / mergedPrMatch / holdReason / lineCoverage.pct / verdictGuard when set), 100 rows per page. An apply pages its outcomes by default (pass `section: "entries"` to page the plan entries instead) and keeps the restore log and `applySummary`. `cursor` pages the same run and the same filtered slice without re-running it, keeping the `section`/`classes`/`limit` it was created with. `fields`, `classes`, `section` and `limit` shape the page, and `full: true` returns today's whole result. Callers that read full plan entries must now pass `full: true`.
  - The repo-maintenance `maintain` workflow requests `full: true` on each branch_gc call, headlines "N branches (M refs)", lists the whole human decision queue (lowest line coverage first) with the `branch_gc_verdict` operator-approval call that clears an entry, and names where the full list is for every other capped list (`review` and `verdictRecords` are now in the run output).

- Updated dependencies [bb8ae6b]
- Updated dependencies [ef716d5]
  - @agentproto/app@2.5.0

## 0.25.0

### Minor Changes

- 8c86ff8: Add a read-only Sandboxes tab to the ops panel: one table across computer
  and e2b boxes with state, size, age, cost, per-provider and fleet totals,
  and the overflow reason when a box was placed by the auto provider's
  overflow. `OPS_PANEL_TOOLS` now includes `sandbox_list`.

### Patch Changes

- 467af3b: Reviewer-proposed changeset for PR #2323. The PR's own changeset covers the worktree/cli/runtime/apps changes; this file additionally bumps `agentproto-vscode` for the mirrored `skipped-stale` outcome and `reason` field in its worktree GC client types. All five packages are listed here in one frontmatter block so no changed package is missed.
- 1a3b9f9: Context settings now layer setting by setting over the request, adapter and daemon blocks (AIP-46 §Session context rule 4), and `contextSettings` is the name of the block on `agent_start`, `POST /sessions/agent`, `POST /sessions/:id/restart` and in `defaults.contextSettings` and `defaults.adapters.<slug>.contextSettings`; `contextContinuity` stays an alias. A layered block whose percent bands conflict fails the spawn as `invalid_context_settings` (HTTP 400) and names the layers.

  Minor, not major (`.changeset/README.md` reserves major for a removed export, a changed signature or a renamed type): nothing is removed or renamed, `ContextSettings` and `layerContextSettings` are new exports. A partial block now inherits its unset keys from the adapter and daemon blocks instead of the built-in defaults, which is the AIP-46 conformance fix.

- 467af3b: Follow-ups on `worktree gc`/`status` and the `maintain` workflow:

  - `worktree gc --apply` (and the daemon's `worktree_gc` apply from a precomputed plan) re-checks each entry's branch, HEAD sha and index mtime right before touching it, and skips with `skipped-stale` if anything moved since the plan was made.
  - Liveness now consults the daemon's session registry (an alive session whose cwd is the worktree, or under it, blocks reclaim) and the newest mtime among modified/untracked files, not only the index; it degrades to mtime-only and says so when the daemon is unreachable.
  - `pnpm-lock.yaml` is noise only when the worktree's `package.json` files are unchanged versus HEAD; a changed manifest keeps the lockfile as real dirt. An explicit `--noise` override still wins outright.
  - `worktree ls --status` and the gc/maintain integration state gain `closed-unmerged(#N)` for a branch whose PR was closed without merge.
  - The `maintain` reviewer input carries each candidate's PR state (open/merged/closed-unmerged/none) and a `git cherry` summary against the compare base; the maintain report prints one reason line per verdict.
  - Forge resolution normalizes `github.com-<alias>` SSH host aliases to `github.com` for the owner/repo slug, resolves the `gh` token from a neutral cwd, and both `ls --status` and `gc` print once to stderr when PR status can't be fetched instead of staying silent.
  - `worktree gc` lists and classifies worktrees with bounded concurrency instead of serially, cutting a ~40-worktree sweep from the 50s+ range down substantially (see PR body for before/after numbers).

- Updated dependencies [b67f58e]
- Updated dependencies [59256dd]
- Updated dependencies [152ec6e]
- Updated dependencies [e47f3cd]
- Updated dependencies [59256dd]
- Updated dependencies [152ec6e]
  - @agentproto/agent@0.6.0
  - @agentproto/app@2.4.1

## 0.24.2

### Patch Changes

- 97a0074: Rename three packages to their AIP-70 names: `@agentproto/llm-endpoint` to `@agentproto/inference-endpoint` (AIP-61), `@agentproto/app-kit` to `@agentproto/app` (AIP-53) and `@agentproto/mastra` to `@agentproto/bridge` (AIP-52). The old names stay as deprecated re-export shims with the same exports, and every workspace dependency, import, test and doc points at the new names.
- 97a0074: Complete the AIP-52/AIP-53/AIP-61 batch renames: add the canonical `@agentproto/bridge`, `@agentproto/app` and `@agentproto/inference-endpoint` packages (moved from `mastra`, `app-kit` and `llm-endpoint`), keep the old names as deprecated re-export shims, and repoint every workspace dependency, import, test and doc at the new names.

  This complements the changeset already in the PR (`.changeset/aip70-p3-batch7b-renames.md`); the two are merged by changesets so each package is bumped at most once.

- Updated dependencies [001368d]
- Updated dependencies [97a0074]
- Updated dependencies [d3dd524]
- Updated dependencies [5ab8114]
- Updated dependencies [f41d51c]
- Updated dependencies [97a0074]
- Updated dependencies [5ab8114]
- Updated dependencies [0865827]
  - @agentproto/agent@0.5.0
  - @agentproto/app@2.4.0
  - @agentproto/app-client@0.4.4
  - @agentproto/workflow@0.8.0

## 0.24.1

### Patch Changes

- c66d8bf: `@agentproto/app-config`: restore the executable bit on `bin/app-config.mjs` so the declared package.json `bin` entry is actually runnable, matching its sibling `packages/secrets/bin/agentproto-secrets.mjs`.

  `@agentproto/apps`: add `session-steward/scripts/sessions-digest.sh`, a companion to `sessions-snapshot.sh` that summarizes the last N hours of daemon sessions into attention/in-progress/closed/dead buckets.

- 1b79127: Bind routine workflow targets to their own workspace root
- 42f8b1c: Documentation sync for already-shipped features. The CLI references now document the `capabilities.deferredToolDiscovery` gate on the daemon self-mount (a harness that cannot call a tool omitted from its last `tools/list` gets an eager `?deferred=0` mount), the `sandbox_checkpoint_gc` plan/apply steps in the `maintain` workflow (with `safe`/`keep`/`unknown` classification and `--apply-merged` gating), and the corrected conditional requirement for `transmit_message.sessionId` (required with the default `bind: true`, optional with `bind: false`). No runtime behavior changes.
- 1b79127: Bind AIP-41 routine `target.workflow` targets to the routine's own workspace: relative `file` paths resolve against the workspace root, the dispatched `workflow_run_file` call runs with `cwd` set to it, and `input.repoRoot` defaults to it (an explicit `repoRoot` still wins). Adds an exported `RoutineTargetOptions` type and an optional third parameter to `routineTargetToToolCall`; documents the behavior in the routine README and the repo-maintenance ROUTINE manifests.
- e489439: Page the session-steward `session_list` scan under the MCP result cap (50 rows per page across 16 pages) and fail loudly on a truncation hint instead of reading it as an empty result. The runtime change is regression-test coverage only (bytes-capped `session_list` fixture plus pagination/workflow tests).
- Updated dependencies [d732326]
- Updated dependencies [a33bdeb]
  - @agentproto/app-kit@2.3.0
  - @agentproto/app-client@0.4.3

## 0.24.0

### Minor Changes

- cc06be2: Add sandbox_checkpoint_gc daemon tool and wire it into maintain workflow
- 8b228b0: Add `AgentStep.access` / `AgentStep.route` and forward model-role auth `profile` and `route` to the maintain workflow's reviewer spawns. Add the opt-in `maintain --apply-reviewed` input, which reclaims agreed `review`-class branches subject to `branch_gc`'s line-coverage guard and reports guard refusals in the run report.
- cc06be2: Add the `sandbox_checkpoint_gc` MCP tool (plus `sandbox_checkpoint_gc_status`) for sweeping stale `agentproto-checkpoint/*` refs, a `SandboxCheckpointGcRunner` port wired through the serve gateway, and checkpoint plan/apply steps in the repo-maintenance `maintain` workflow.
- 8b228b0: Pass a model role's auth `profile` and `route` to the maintain workflow's reviewer agent steps, and add the opt-in `applyReviewed` input that reclaims agreed reviewed branches under branch_gc's line-coverage guard.

### Patch Changes

- 7bf4955: Add `diffCatalog` (pure catalog-snapshot diff: appeared/removed/priceChanged/freeToPaid/paidToFree) to `@agentproto/model-intel`, and a `catalog_diff` MCP tool in `@agentproto/runtime` backed by a persisted snapshot store — plus a `model-catalog-watch` app (daily cron routine + workflow: sync → diff → gate → free-model digest).
- ed1462e: Add operator approval to bypass branch_gc guard; make verdict writes safe
- e2d0b48: Send the repo-maintenance notify step through the provider-agnostic `transmit_message` primitive (with an optional `notify` target of `{ provider, alias, address, source }`) instead of a hardcoded agentpush MCP alias; allow `transmit_message` to send with `bind: false` and no `sessionId`.
- 7bf4955: Add `diffCatalog` (pure catalog-snapshot diff: appeared/removed/priceChanged/freeToPaid/paidToFree) to `@agentproto/model-intel`, a persisted-baseline `catalog_diff` MCP tool to `@agentproto/runtime`, and ship the `model-catalog-watch` bundled app (daily cron routine + `watch` workflow: sync → diff → gate → free-model digest) in `@agentproto/apps`.
- ed1462e: Add an optional `operator` approval to branch verdicts: with `includeReviewed`, an operator block bypasses `branch_gc`'s deterministic line-coverage guard for the exact tip and the plan records who bypassed it. Also make verdict-store writes lossless under concurrency by serialising per-file writers in-process and committing each write with a unique temp file plus atomic rename.
- e2d0b48: Send the repo-maintenance notify step through the provider-agnostic `transmit_message` primitive (with an optional `notify` target of `{ provider, alias, address, source }`) instead of a hardcoded agentpush MCP alias, and allow `transmit_message` to send fire-and-forget with `bind: false` and no `sessionId`.

## 0.23.7

### Patch Changes

- 57ae214: `branch gc` gains two safety mechanisms. Orphan refs whose tip IS a base remote's `refs/pull/<N>/head` are classified `forge-mirror` and reclaimed without running the ladder (the forge keeps those refs forever, so the local ref is never the only copy), and their restore log re-fetches the PR head instead of `update-ref`. Separately, `includeReviewed` now refuses an agreeing verdict deterministically: the tip carries `lineCoverage` (the share of its non-trivial added lines already present verbatim in base's version of the same path), and an approval below `minLineCoverage` (default 95, configurable via `agentproto branch gc --min-line-coverage PCT`, the `branch_gc` MCP tool, and the daemon HTTP surface) leaves the ref `review` with `verdictGuard` / `refused-guard` rather than reclaiming it. The repo-maintenance reviewer prompt and review-queue builder surface `lineCoverage` so reviewers account for the missing lines.
- Updated dependencies [d81be85]
- Updated dependencies [d81be85]
  - @agentproto/app-kit@2.2.0

## 0.23.6

### Patch Changes

- 3c30cda: fix(apps): follow the `session_list` cursor in every first-party panel (sessions-panel, agents-overview, bureau-sessions, session-story, ops-panel, session-viewer) so the new default 50-row bound no longer silently truncates their lists
- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [70d533f]
- Updated dependencies [74f982c]
- Updated dependencies [70d533f]
- Updated dependencies [74f982c]
  - @agentproto/app-kit@2.1.0
  - @agentproto/agent@0.4.1
  - @agentproto/app-client@0.4.2
  - @agentproto/workflow@0.7.2

## 0.23.5

### Patch Changes

- f0a0d89: `@agentproto/runtime` now stamps installed app service-owner sessions with an explicit `origin` of `app-service:<appId>` at spawn time, so session lifecycle policy can distinguish app-managed roots from human-launched sessions without inferring ownership from a mutable display label.

  `@agentproto/apps`' Session Steward now treats `app-service:*` and `orchestrator` / `orchestrator:*` origins as machine-owned roots eligible for origin-bounded lifecycle actions, and documents the separation between classifier verdicts and deterministic mutation authorization.

- Updated dependencies [cc7ba9f]
- Updated dependencies [6ec4039]
  - @agentproto/app-kit@2.0.0

## 0.23.4

### Patch Changes

- Updated dependencies [3a02a3b]
- Updated dependencies [0d1cb7b]
- Updated dependencies [5a1a7e0]
- Updated dependencies [5a1a7e0]
  - @agentproto/agent@0.4.0
  - @agentproto/app-kit@1.10.0

## 0.23.3

### Patch Changes

- 50dffe6: Port the command-result summary to the session-story panel: a command tool's
  result is a JSON string with escaped newlines, which the panel's one-line
  renderer truncated to the JSON preamble plus the first output line (usually
  the cwd). Summarize the parsed stdout/stderr with the exit code instead, so
  the panel matches `@agentproto/runtime`'s fixed presenter.
- Updated dependencies [0bc2def]
- Updated dependencies [0bc2def]
  - @agentproto/app-kit@1.9.0

## 0.23.2

### Patch Changes

- 56efb5a: Cache the panel generation instead of re-running it on every apps command. `generate:ui` (the three Vite panel builds behind one entry) is now a turbo task — `packages/apps/turbo.json`, inputs scoped to the `ui/**` sources, `panel-bridge.ts`, the vite configs and the three build scripts, outputs the three gitignored `panel.generated.ts` modules — and `build` / `check-types` / `test` depend on it, so an unchanged UI is a cache hit instead of three fresh Vite builds. Outside turbo the `prebuild`/`precheck-types`/`pretest`/`pretest:watch` hooks fall back to `scripts/ensure-ui-generated.mjs`, which generates only when a file is missing, so a fresh clone still works with plain `pnpm --filter @agentproto/apps build` / `test`.
- a727b5f: Build the three panel HTML bundles (work-board, review-panel, store) at build time instead of committing `src/**/panel.generated.ts`. A new `generate:ui` script (the three existing `build:ui*` scripts behind one entry) runs from `prebuild`/`precheck-types`/`pretest`/`predev`, the generated files are gitignored and dropped from git, and CI's three UI drift-check steps go away — a PR that touches `panel-bridge.ts` or a panel UI no longer has to regenerate and commit a large generated file, and it can no longer conflict or land stale on main.
- Updated dependencies [38a1c34]
- Updated dependencies [8b4135e]
  - @agentproto/app-kit@1.8.0

## 0.23.1

### Patch Changes

- 65cd742: Add typed `SessionRestartError` (with helpers and types) to the runtime, and surface the typed restart failure reason through the apps panel bridge, the CLI `describeRestartFailure` output, and the VS Code extension.
- 65cd742: Session restart failures are now typed: a restart that cannot complete throws `SessionRestartError`, carrying a stable `code` (`sandbox_gone`, `sandbox_unreachable`, `sandbox_provider_missing`, `sandbox_box_start_failed`, `no_workspace`, `no_workspace_remote`, `no_known_branch`, `adapter_not_found`, `unsupported_strategy`, `retired`, `override_invalid`), a human `reason`, and an optional `action` hint (`fix-config` / `spawn-fresh` / `spawn-on-branch`) that a client can turn into a button. Transports surface these as a nested `{ error: { code, reason, action?, message }, message }` payload, so the HTTP route, the `session_restart` MCP verb and the CLI all report _why_ a restart failed and what to do next instead of leaking provider-internal strings. The session-chat bridge rejects a typed `session_restart` failure with its `reason` sentence rather than the raw payload, and `agentproto sessions restart` prints the `reason` first with the technical detail underneath.

## 0.23.0

### Minor Changes

- ff572e6: Model role presets: switch the repo-maintenance reviewers between five named model sets with one key.

  - `@agentproto/runtime`: `MODEL_ROLE_PRESETS` (`opus`, `sonnet`, `haiku`, `go-free`, `free-sonnet`) and a new `modelRolePreset` config key (hot), a layer between the daemon's `models` and the built-in defaults. `model_roles` takes a per-call `preset`, reports the preset in effect and each role's required `adapter` (`opencode/…`/`opencode-go/…` → `opencode`, `claude-*` → `claude-code`, via `adapterForModelId`).
  - `@agentproto/workflow-runtime`: an `entry.mjs` agent step may pass `adapter` as a run-time selector; a selector that returns undefined keeps the agent ref's adapter.
  - `@agentproto/apps`: the `maintain` workflow takes `reviewPreset` and spawns each reviewer on the adapter its model needs, so an OpenCode Go free model runs on opencode instead of claude-code.
  - `@agentproto/cli`: `agentproto maintain --review-preset <name>`.

### Patch Changes

- Updated dependencies [fe3c879]
  - @agentproto/agent@0.3.0
  - @agentproto/app-kit@1.7.5

## 0.22.1

### Patch Changes

- @agentproto/app-kit@1.7.4

## 0.22.0

### Minor Changes

- f3665ea: session-steward is now a three-step pipeline. `agentproto steward classify` writes a persisted snapshot (rules plus the Jev typed verdict, one recommended action per session from the closed set keep, mark-complete, mark-failed, relaunch, needs-input, close-abandoned, archive). `steward analyze` (or `classify --llm`) adds an LLM pass over the relevant sessions only (reason, question, errorKind, nextStep, relaunchHint). `steward act <snapshotId|latest>` applies the snapshot as a dry run by default, with a per-session staleness re-check, origin bounds, and custom rules from `.agentproto/steward-rules.yaml` or `--rules`. Bare `steward --apply` stays the one-shot.

  `relaunch` is recommended only for work that is not superseded by a later session of the same task, not owned by a workflow/gate/review/cron run, and failed within `--relaunch-window` (default 6h, rules key `failedMinutesAgo`); the rest are `mark-failed` with the reason.

  Fixes: a rule verdict for a stuck session now applies instead of being refused as `ambiguous_needs_judge`, and refusals say why; `benchmark-harness` and other machine origins are no longer treated as user sessions. Session outcomes now carry `reason`, `question`, `errorKind`, `nextStep` and `by`, written by `act` and by `agentproto sessions stop --outcome --reason --error-kind --next-step`. The steward reads sessions through a `fields` projection with filters and pagination instead of `session_list {full:true}`, so hourly runs no longer persist the whole registry as a step output.

### Patch Changes

- 1195dd6: Sessions past the boot-history cap are reachable again, and review/workflow noise is grouped.

  **Cold history fallback.** `HISTORY_CAP` bounds how many sessions the registry reinflates at boot; older ones kept their `index.json` sidecar and `events.jsonl` transcript but no tool could return them. `session_list` now serves them with `includeCold: true` (and automatically when a `q` matches nothing live), `session_search` searches them the same way, `session_recap` recaps a cold id, and `conversation_read` resolves a registry miss from disk — enriched by the `conversations.jsonl` link index so the conversation-id ladder binds exactly instead of searching by cwd. Cold rows are terminal records (`pid: null`, `alive: false`, flagged `cold: true`), honour every filter exactly like live rows, are never merged into a non-empty live result, and are skipped for a subtree-scoped caller. Backed by a 30s-TTL scan cache (`session-cold-list.ts`). `session_search`'s cursor also stops returning an empty page 2: the handler no longer pre-slices the rows the `paginated` transformer pages over.

  **Noise-first eviction.** `loadHistorySnapshot` now spends `HISTORY_CAP` per lane — real sessions first, `review:*`/`wf:*` rows last — so a host that blew past the cap on gate-review traffic keeps its real history instead of silently evicting it under the flood.

  **Review grouping.** `session_tree` and the live-session widget's `app_session_tree` collapse review-lane / workflow-stage ROOTS under one synthetic parent per checkout (`{ id: 'reviews:<key>', label: 'reviews · <key>', synthetic: true, children }`, keyed by worktree basename else workspace slug). The node is flagged `synthetic: true` — not a session, never focusable — and the widget renders it as a group header. `byOrigin` is derived from the grouped tree so the companion view mirrors it.

  **Filters.** `session_list` (and `GET /sessions`) gain `label` (exact, case-insensitive) and `cwd` (boundary-aware path prefix); the CLI mirrors them as `--label` / `--cwd`.

- Updated dependencies [0e8cd2d]
  - @agentproto/app-kit@1.7.3

## 0.21.2

### Patch Changes

- 86f43d7: Session steward: a PR is not proof a session is finished. A would-be `done` close is now downgraded to a flag (`needs-input`) when the last assistant message asks the user a question, announces a next action or leaves work pending — this includes the `parentEnded` path that closed children holding an open question to a dead parent. The terminal-session relabel gains `needs-follow-up` (open PR still awaiting review/merge) and PR numbers are repo-qualified (`owner/repo#N`). The loop rule no longer counts recursive `rg`/`grep` over a directory as a repeated file read, and the zero-candidate report breaks exclusions down per reason.

  Runtime: `session_wrapup_plan` evidence carries `worktree.pr` state (`open`/`merged`/`closed`) and a `worktreePrOpen` signal; a fresh `starting` session that is not stuck is kept instead of sent to the judge.

  Workflow loader: the workflow entry's relative imports are versioned with the entry (`agentproto_v`), so editing a helper next to `entry.mjs` is picked up on the next run instead of being served from Node's module cache.
  - @agentproto/app-kit@1.7.2

## 0.21.1

### Patch Changes

- eee0a3c: Fix the repo-maintenance `maintain` workflow's held-worktree review (0.21.0) never queuing anything. `reviewableWorktrees` read `tree.state`, but the daemon's `worktree_gc` tool flattens the tree to a bare string (`tree: "clean"`), so every idle worktree was silently dropped: a live run on agentproto/ts queued 0 of the eligible held worktrees. It now reads both shapes. The tests use the daemon's real projection, and the real-runner test feeds its output through `reviewableWorktrees`.
- 60a1fd2: Session steward: keepAlive sessions idle past `keepAliveAskAfterMinutes` with a merged or clean worktree can now be asked and closed on a declared DONE. Runtime: added tests covering this.
- 60a1fd2: Session steward: a `keepAlive` session can now be closed. With `askSessions`, a keepAlive session whose worktree is merged or clean (nothing uncommitted, nothing ahead of base) is asked `STEWARD: DONE / NOT-DONE` like any other idle session, and a declared DONE closes it through `session_wrapup_apply`. Before, `buildAskQueue` skipped every keepAlive session, so an idle keepAlive session stayed `judge` forever whenever Jev stayed under `minConfidence`. Closing is an active act, so an on-demand run (`agentproto steward --ask-sessions`) applies no idle delay beyond `--idle`. Only a scheduled run (new `recurring` input, set by the hourly routine) waits `keepAliveAskAfterMinutes` (new input, default 1440, 0 disables), so a session its owner meant to resume is not closed overnight. keepAlive keeps meaning "re-light after a daemon restart"; an unknown worktree, uncommitted work or unmerged commits keep the session out.
- Updated dependencies [68c5ce6]
  - @agentproto/app-kit@1.7.1

## 0.21.0

### Minor Changes

- 1645a51: The repo-maintenance `maintain` workflow now also reviews branches held only because they're checked out in an idle, clean linked worktree with no open PR (tip at least 3 days old). Until now `worktree_gc` held such a worktree because its branch wasn't provably merged, and `branch_gc` held the branch because a worktree had it checked out, so an abandoned worktree was never reviewed and stayed forever. These branches now join the existing reviewer queue (same small/large model roles, verdict store, re-prompt and retry). The reviewer prompt says why the branch was held. The report gains a "Held worktrees reviewed" section listing each verdict, plus the `agentproto worktree rm <path>` command when the reviewer agreed nothing of value is lost. Nothing is removed automatically. The new `reviewHeldWorktrees` input (default `true`) turns it off.
- 2e7d918: App Store panel: add an app detail view, icons and search. Clicking a card title or icon opens `?app=<appId>` (pushState/popstate, "← Back to store") showing icon, publisher, version and update badge, license, tier, size, origin/catalog (+ stale), requires, pinned source, install/data dirs (with a missing-dir warning), agents, workflows and the last 10 runs, with Install (existing two-step confirmation), Update, Uninstall and Open. A Copy block gives the equivalent CLI commands and the exact `app_install` MCP arguments (builtins show their MCP tool id / resource URI instead). Cards show the catalog `icon` and fall back to an initial-letter tile when the image is missing, unsafe or blocked by the host's CSP. A search box (name / appId / description / publisher) and category chips filter every section, with state in `?q=` / `?cat=` and an empty-result message. History writes refused by a host iframe degrade to in-panel navigation.

### Patch Changes

- 6cf7140: Every shipped `worktree_gc` caller now gets the real result instead of a background jobId. Without `wait: true`, the tool falls back to a background job after its 25 s default `waitMs` and returns only `{ jobId, status: "running" }`. On a repo with dozens of worktrees:

  - The repo-maintenance `maintain` workflow counted "0 worktree(s) classified", and an `applyMerged: true` apply ran in the background, unreported, after the workflow had finished. Both of its `worktree_gc` steps now pass `wait: true`.
  - The `worktree-gc-notify` workflow reported no outcomes. Its `gc` step now passes `wait: true`.
  - A `worktree-gc` routine cron run recorded the bare jobId as success, so a failed apply never reached `on_failure`. The routine template now passes `wait: true`.
  - The ops panel's Worktrees card showed "0 reclaim … (no linked worktrees)". It now polls `worktree_gc_status` (added to the panel's tool allowlist) until the plan lands, and shows a failed job as an error.

  `branch_gc` already blocks by default and is unchanged.

- 754a694: session-steward: `workflow` (workflow-step sessions) and `review` (reviewer lanes) are now closable origins by default. They are one-shot sessions spawned by the engine, never by a human, but an unrecognized root origin was treated as user-origin and therefore flag-only, so finished ones piled up. Still gated by idle time and a confident `done`/`abandoned` verdict.
- 6a86cd8: The `session-steward` workflow's two `session_wrapup_apply` steps (`autoApplyOne`, `judgedApplyOne`) now pass `wait: true`. Without it the tool falls back to a background job after its 25 s default `waitMs` and returns only `{ jobId, status: "running" }`. A slow close then came back as that bare jobId, and the report showed no outcome for a session that was in fact closed.
- ef1fb49: Fix the builtin App Store panel showing "No apps installed, and the app catalog is empty" when opened standalone at `/apps/@agentproto/store/ui`. The standalone `tool-call` route wraps a builtin tool's MCP result a second time, and the panel bridge's `callTool` peeled only one layer. It now unwraps nested envelopes recursively, honours `isError` at every layer, and returns non-JSON text as a string, which fixes every builtin panel opened standalone. The store lists builtin panels from the catalog's `category: "builtin"` rows (open by default, each with an Open button, never counted as Available or toward the empty state), and its status bar shows installed / available / builtin counts. `@agentproto/runtime` only gains a comment on the double-wrap; the wire shape is unchanged.
- Updated dependencies [b7ddf13]
  - @agentproto/app-kit@1.7.0

## 0.20.3

### Patch Changes

- 9aed05d: Repo maintenance: reviewers spawn again. A workflow agent step started in a review worktree (`branch_gc_review_worktree`) now gets that worktree and its repo's git dir as read-only zones, so `reviewOne` passes the app boundary check and git can read the branch under the OS sandbox. Before, every reviewer was refused with `app_boundary_cwd_outside` and the run recorded no verdicts. A look-alike directory in the review root is still refused. The maintain report also groups one failure that hit several branches as a single reason. `agentproto workflow status` prints step labels. Compact `workflow_status` folds repeated circuit-open skips into one row and caps large run outputs.
- 5733913: Docs: update CLI app verb list, session-steward workflow rule text, and VS Code README (App Store entry point).
- dad18f3: Session steward: errored sessions are no longer auto-closed as done, relabel proposes `unknown` instead of `abandoned` without PR evidence, and loop detection ignores anonymous calls and reads the file after the read verb.
- 70b8e9c: Session steward: a dry run (`apply: false`) no longer appends verdict memory to the `app_state` ledger, so its verdicts cannot be served from cache to a later real pass; the report says the memory was read but not written.
- Updated dependencies [0ea7fe9]
  - @agentproto/app-kit@1.6.2

## 0.20.2

### Patch Changes

- fdaaf7d: Remove every link to the retired cli.agentproto.sh host. The `PAIR_WEB_URL` export is removed from secrets and pair-client (breaking). The daemon no longer trusts the cli.agentproto.sh origin by default, and `remote_enable` only returns a `phoneUrl` when `@agentik/session-chat` is installed. The session-story panel's full-panel link now opens the daemon's live-session panel.
- fdaaf7d: Remove every link to the retired cli.agentproto.sh host. `PAIR_WEB_URL` (the opt-in shared pair page on that host) is no longer exported; the default per-daemon pair page is unchanged, and a self-hosted shared page still works through `pairing.pairPage` / `--pair-page`. The daemon no longer trusts the `https://cli.agentproto.sh` origin by default. `remote_enable` only returns a `phoneUrl` when the `@agentik/session-chat` app is installed (there is no hosted panel fallback anymore; pair a phone through rendezvous with `agentproto pair offer --qr`). The session-story panel's "panneau complet" link now opens the daemon's own live-session panel for that session, and is hidden when the panel is not served by the daemon.
- 11d503f: The session-chat launcher allowlists `session_artifact_add`, `session_artifact_list`, `session_artifact_get` and `session_artifact_pin`, so the chat can create, list, open and pin session artifacts through its UI bridge.
- baebdce: session-steward: the "terminal sessions missing an outcome" proposals now use real evidence instead of always falling back to `abandoned`. A session whose list row records an opened PR (`openedPrs` / `outcome.artifacts`) is proposed `done` with the PR in the reason (`PR #1738 merged`, `PRs #1738, #1740 opened`); a merged worktree/PR or an open PR seen through `session_evidence` is proposed `done` too. That lookup runs only for the newest 20 listed sessions; the rest stay `abandoned`.
- Updated dependencies [8e87002]
  - @agentproto/app-kit@1.6.1

## 0.20.1

### Patch Changes

- 1130a2d: App Store empty states and catalog verbs. `agentproto app install @scope/name` installs the daemon catalog entry's pinned source (an existing path still wins). New `agentproto app catalog`, `app uninstall`, `app update` and `app store` verbs, and `app list` points at the store when nothing is installed. The VS Code apps view offers "Browse the App Store" instead of a dead end, the session-chat launcher shows a working install command plus an absolute App Store deep link, and onboarding proposes featured catalog apps (opt-in, skipped offline).
- 1130a2d: App Store empty states and catalog verbs: `app install @scope/name`, `app catalog`, `app uninstall`, `app update`, `app store`; session-chat App Store deep link; VS Code apps view welcome state.
- 9018b92: session-steward: a 0-token session is only "never ran" (stuck) when it is not busy, not starting/provisioning, has no queued first prompt, and is both older and idler than `idleMinutes` (a just-started busy session used to be flagged), and the "terminal sessions missing an outcome" section now lists only sessions that ended within the new `relabelWindowHours` input (default 24), at most 20 newest first, with a per-label count and an "… and N more" line instead of hundreds of lines.

## 0.20.0

### Minor Changes

- f3e06dc: Add the App Store builtin panel (`@agentproto/store`, tool `agentproto_store`): the browse/install surface over `app_catalog` / `app_list` / `app_updates`, with confirmed installs (`app_install` issued from an app panel's tool-call surface now answers a `{needsConfirmation}` preview first and installs only on a second call echoing the preview's `confirm` token; direct MCP/CLI calls are unchanged), `app_resync` / `app_uninstall` actions, install-from-URL, catalog sources warnings, builtin panels, and `GET /store` redirecting to `/apps/@agentproto/store/ui` with the query preserved. VS Code: `agentproto.openStore` command.

### Patch Changes

- 3ea7d79: session-steward: the workflow now reads the un-paged `{sessions}` shape from `session_list` (a dry run over 545 sessions used to report "0 live, 0 terminal"), defaults its verdict-memory `appId` to the installed `@agentproto/session-steward` (resolved through `app_list`, so a missing app turns memory off with a report note instead of failing a step; `appId: ""` really disables it), and waits for `session_wrapup_plan` instead of accepting the `{jobId}` fallback.

## 0.19.0

### Minor Changes

- 58d5a41: Surface silent provider stream errors as turn errors. `@agentproto/driver-agent-cli` adds a stderr logfmt parser (`parseStderrStreamError`, `_onStderrLine` push subscription) so opencode's silent 429/usage-cap retry loop surfaces as a turn error instead of a hung session, and the opencode adapter spawns with `--print-logs --log-level ERROR`. `@agentproto/runtime` exports `NO_OUTPUT_STALL_TURN_ERROR` (new export ⇒ minor) and attaches it via the stall watchdog for zero-output turns. `@agentproto/apps` (session-steward) gains the `session-steward` skill, a session snapshot script, and APP.md skill wiring.
- ef89993: Session steward: port the `kill-idle-sessions` cron prototype's mechanical
  rules into pure, unit-tested functions wired into the workflow — loop
  detection, stall, never-ran, fast-path done, terminal relabel, self-exclusion,
  apply-time re-check, explicit 0-candidate reporting, host-saturation header,
  and verdict memory in `app_state` — and enrich `session_evidence` (origin,
  outcome, tool stats, last tool call, tokens, live children, previous verdict)
  with a rewritten concrete-signal wrap-up verdict criteria. Loop/stall nudges
  are reported only, never sent; user-origin sessions are never nudged or closed.
- 41917fd: feat(review): per-lane reviewer fallback. An agent check may declare `fallbackPresets: [...]` (also on a `uses[]` entry and in `uses[].overrides.<id>`); when the lane's reviewer is unavailable — spawn failure, a turn that ends in an error, an empty turn, or a session that exits early, after the per-preset retries — the lane runs on the next preset instead of settling `skipped`. Never after a verdict (a `block` is final), a timeout, a cancel, or an OpenRouter refusal; the chain shares the lane's single `timeoutMs`. The lane records the reviewer that actually ran (`preset`/`model`/`sessionId`) plus `fallbacks: [{ preset, error }]` for each unavailable one, shown in `agentproto review` output and the review panel; an exhausted chain settles the lane `skipped` listing every error.

### Patch Changes

- 2049adb: Bound the session-steward's apply by session origin: a pure origin policy (`origin-policy.mjs`) classifies each candidate as user-origin (chat-starter, vscode, or a root with no origin and no parent — flag-only, never closed) or closable (cron:*, gate, executors), configured by new `userOrigins` / `closableOrigins` workflow inputs. `SessionWrapupEntry` carries `origin` / `parentSessionId` through, and the steward report gains an `origin` column with the retained action.
- 2049adb: Bound the session-steward's apply by session origin: a pure origin policy (`origin-policy.mjs`) classifies each candidate as user-origin (chat-starter, vscode, or a root with no origin and no parent — flag-only, never closed) or closable (cron:*, gate, executors), configured by new `userOrigins` / `closableOrigins` workflow inputs. `SessionWrapupEntry` carries `origin` / `parentSessionId` through, and the steward report gains an `origin` column with the retained action.
- 205bade: `agentproto steward` goes back to the end-of-session wrap-up as its default:
  judge idle agent sessions, then close or flag them (dry run unless `--apply`).
  The attention-digest workflow (`session-attention`) and its `--wrapup` /
  `--include-children` / `--format` flags are removed from the open-source
  steward; the open-source steward keeps the minimal idle / done / errored policy
  with explicit close.
- Updated dependencies [1487de1]
- Updated dependencies [c72bbd4]
- Updated dependencies [530c3ec]
  - @agentproto/app-kit@1.6.0

## 0.18.0

### Minor Changes

- a878968: OpenAI MCP-extensions carriage (W-B): `AgnoMcpApp` gains an optional namespaced
  `openai` descriptor (§3.2 tool/resource metadata + icons); `performInstall`
  carries the app-kit-normalized `ui.extensions.openai` through `InstalledApp.ui`
  structurally; `registerMcpApps` serializes the declared entrypoints and icons
  under the generated UI tool's `_meta["openai/ui"]` and the display
  available/preferred modes under the `ui://` resource's `_meta["openai/ui"]`;
  `registerUiResource` accepts extra namespaced `meta` refused for the canonical
  `ui` key. Apps without `ui.extensions.openai` install and serve byte-identically.

## 0.17.2

### Patch Changes

- Updated dependencies [eb3d4d5]
  - @agentproto/app-kit@1.5.0

## 0.17.1

### Patch Changes

- c0101dd: Fix the session-steward agent judge lane: the `judgeOne` step forced `cwd: tmpdir()`, which lies outside the app boundary's readable zones, so every agent judge spawn was refused (`app_boundary_cwd_outside`) and judged candidates silently fell back to verdict `active`. Dropping the explicit `cwd` lets the agent host fall back to the run cwd (the app root), which is inside the boundary.
  - @agentproto/app-kit@1.4.1

## 0.17.0

### Minor Changes

- b63c311: Model roles: one config for which model the reviewers and judges use. The daemon config gains a `models` map (role → model id, or `{ model, route?, profile? }`), resolved as explicit input > repo `agentproto.json` `models` > daemon config `models` > built-in default (`DEFAULT_MODEL_ROLES`: `review.small`, `review.large`, `review.pr`, `judge.session`). `config_set models.<role>` warns (does not block) on a model id the catalog does not know, `config_get` lists the roles, and the new read-only `model_roles` tool reports each role's resolved model and source. An AGENT.md `model: role:<name>` is resolved before adapter selection and `app_run` spawn. The repo-maintenance `maintain` workflow (`reviewModelSmall`/`reviewModelLarge`) and the session-steward (`judgeModel`) now default to their roles instead of hard-coded ids; explicit inputs still win.
- a48ec1f: New `session-steward` built-in app: a workflow that classifies idle agent sessions, closes rule-certain ones, judges the ambiguous ones (Jev when `JEV_API_KEY` resolves, else a one-shot agent judge), and closes or flags only confident verdicts — a dry run by default. `@agentproto/cli` adds the `agentproto steward` command over it. `@agentproto/runtime` adds the read-only `session_evidence` and `session_judge_jev` MCP tools plus the exported `jev-client` and `session-evidence` modules behind them.

### Patch Changes

- 51561f3: Model roles no longer default to Haiku: `review.small` and `judge.session` now default to `claude-sonnet-5-5`, and `review.large` (and the retry reviewer) to `claude-opus-5-5`. Override any role via `models` in `agentproto.json` / the daemon config as before.
- 461df5e: Package-metadata refresh accompanying the vendored-specs resync (PR #1554): homepage URLs and keyword tags renumbered to the ratified AIP numbers (app-kit/apps → AIP-53, mastra → AIP-52, define-doctype → AIP-56, wallet → AIP-49), a stale agentik.net homepage corrected (redaction), new keyword tags (pair-client → AIP-59, runtime → AIP-46/AIP-58), and test/doc-comment updates replacing the retired sandbox AIP-61 placeholder with a 9999 fixture number (product, ref), plus bundled SKILL.md renumbering (skill-pack-agentproto) and a routine doc comment aligned with the now-upstream `targetAgent` variant. No runtime behavior changes.
- 2973a57: repo-maintenance: the review agents (the maintain workflow's large-residual reviewer and the repo-maintenance reviewer agent) now default to `claude-sonnet-5-5` instead of `claude-sonnet-5`. Override per run with the workflow's `reviewModelLarge` input as before.

  @agentproto/runtime: test-only update asserting the new default review model id in the repo-maintenance workflow routing tests.

- Updated dependencies [d9cd5d7]
- Updated dependencies [dfeebb6]
- Updated dependencies [88f2836]
- Updated dependencies [461df5e]
- Updated dependencies [6a1bedc]
  - @agentproto/app-kit@1.4.0
  - @agentproto/app-client@0.4.1
  - @agentproto/agent@0.2.5
  - @agentproto/workflow@0.7.1

## 0.16.0

### Minor Changes

- de2decc: Review attestation signing and composition: `@agentproto/review` gains `canonicalJson`, `canonicalAttestationBytes`, and `attestationSha256` plus optional `Attestor.signature` and `LaneResult.composedFrom` fields. `@agentproto/runtime` adds `review-signing.ts` (SSH-keygen-based `signAttestation`/`verifySignedAttestation`, key management, `ReviewConfig`) and `review-compose.ts` (delta re-review composition). `@agentproto/cli` adds the `review key` subcommand and `verify --allowed-signers/--require-signed` (exit code 6). The review panel shows signed/unsigned badges.
- 6f53567: Review panel: the agent-lane reviewer-session link now deep-links the live-session widget as a real per-session URL (`/apps/@agentproto/live-session/ui?sessionId=<id>`), opened via `openLink` with a `window.open` fallback — the same convention session-chat's card link uses. Runtime's `handleAppUiPage` reads the `sessionId` query param, validates it (`isValidDeepLinkSessionId`), and bakes it into the live-session widget's `window.__APP_INIT__` so it boots already pinned to that session; invalid or absent ids are ignored and every other builtin's html is served byte-identical. `REVIEW_PANEL_UI_TOOLS` keeps only the review tools (the deep link is a navigation, not a `tools/call`), and the panel exports `liveSessionUrl`.

## 0.15.0

### Minor Changes

- b7b85d6: Join tokens (SANDBOX-VISIBILITY-JOIN): a daemon can now mint a long-lived, revocable, reusable credential (`join_token_create`/`join_token_list`/`join_token_revoke` MCP tools, `POST/GET /devices/join-tokens` + `DELETE /devices/join-tokens/:id` REST routes, `agentproto devices join-token create|list|revoke` in `@agentproto/cli`) that a box daemon reads from its `AGENTPROTO_JOIN` env var at boot to auto-register itself as a host (`HostRegistry.add`, DEVICES-PLAN PR-C) with no offer URL to relay by hand — new `createJoinTokenRegistry`/`JoinTokenRegistry` in `@agentproto/runtime`, wired into `createGateway`'s `joinTokens` option, and boot-time `AGENTPROTO_JOIN` handling in `agentproto serve`. `HostRecord`/`Device` gain optional self-reported `provider`/`sandboxId`/`labels`, set via `HostRegistry.add`'s new optional `meta` parameter. New `device_sessions` MCP tool + `GET /devices/:id/sessions[/:sessionId/output]` REST routes + `agentproto devices sessions` (and the new `DeviceRegistry.forwardHttp`/`GET /sessions/:id/output` it's built on) let one daemon read another registered host's session list and tail a session's output over the same E2E channel `/devices/:id/exec` already uses. `@agentproto/apps`'s builtin Session Chat launcher additionally allowlists `device_list`/`device_sessions` for its UI.

### Patch Changes

- 83ffc2d: Fast worktree removal (rename to same-volume `.trash` + prune + detached background delete) wired into cleanup-worktree and gc, plus `agentproto maintain --all` with repeatable `--repo` to maintain every repo owning worktrees under the worktrees root.

## 0.14.0

### Minor Changes

- eba403e: Add the read-only `capabilities_inventory` MCP tool and its `GET /capabilities/inventory` HTTP twin (shared builder in the runtime), plus exported `CapabilitiesInventory*` types. Add a Capabilities (MCP & Skills) section to the `@agentproto/config` app, including the new `capabilities` deep-link fragment section.
- 753bfc7: `review_ledger` gains `includeRunning`, `requesterSessionId`, and `subtree` (backed by a lazy, incrementally-updated ledger index, never a full re-scan), and `ReviewRunner.list()` surfaces in-flight and settled-in-this-process runs. `session_tree` nodes that requested a review now carry a `reviews` badge (latest 3, newest first). A settled review with a known requester writes a display-only `notice` into that session's transcript (never a prompt, never a wake) via the new `SessionsRegistry.recordNotice`. New builtin panel `agentproto_reviews` (`packages/apps/src/review-panel`) — a verdict list + detail view over the review ledger, mounted alongside sessions-panel/work-board, with cancel / re-run-fresh / PR-status / export actions over the existing `review_*` tools.

### Patch Changes

- Updated dependencies [afe8324]
  - @agentproto/app-kit@1.3.1

## 0.13.1

### Patch Changes

- 7f50ff6: Branch gc prunes stale remote-tracking refs (`git fetch --prune`) before classifying and reports it as `plan.fetched`; its delete pushes skip git hooks (`--no-verify`) and a refused batch is retried as a batch before falling back to one push per ref. The `maintain` workflow now applies worktree gc before branch gc.

## 0.13.0

### Minor Changes

- 4e398a9: Unify the display-mode toggle into `@agentproto/app-client/display-mode`: the panel bridge and the `window.McpApp` bridges now share one installer with host-aware placement (`safeAreaInsets`), theme support, an `optimistic` mode, and `mountToggle` for inline placement. Runtime exports `injectMcpAppBridge` / `MCP_APP_BRIDGE_SCRIPT`; the bridges expose `getHostContext` / `onHostContext` / `displayMode`.
- 54983df: Allowlist session_restart on the builtin session-chat panel
- 48da1d4: Add repo-maintenance app (maintain workflow + reviewer agent) and agentproto maintain CLI shortcut
- ea5e30d: Add typed SessionMessage envelope + session-message transcript record for inter-session reports
- eabdd3c: Add the `@agentproto/config` read-only MCP app (wallets, harnesses, models, defaults, remote, advanced) with a new `./config` subpath export, the exported `configApp` handle, and the deep-link fragment helpers `parseConfigFragment`/`buildConfigFragment`/`CONFIG_SECTIONS`.
- 219e8cf: Additive engine features for tolerant fan-outs and cleanup: a spawn circuit breaker for `map`/`pipeline` with `onError: "collect"` (`maxConsecutiveSpawnFailures`, `AgentSpawnError`, `skipped` outcomes, `onStepFailed` hook), workflow-level `finally` cleanup steps, per-step agent `cwd` resolution against the run cwd, the `branch_gc_review_worktree` tool (disposable detached review worktrees), and parallelized/memoized `merge-base` sweeps in branch gc. The maintain workflow caps reviews per run (`maxReviews`, default 40) and runs every reviewer in its own detached worktree.
- 8de3a66: Config app: add the write/edit flows — wallet lifecycle and model curation, harness preset CRUD, a generic config_get/config_set editor (defaults, per-harness defaults, titler.model), and remote/pairing lifecycle with one-time reveals; new jsdom DOM test suite.
- be22e9f: Add optional view deep-link input to app_ui_* panel tools, routed via bridge tool-input

### Patch Changes

- 65777ee: Keep the reported context window sticky: a cost-bearing usage_update's size is authoritative and no longer downgraded by later inferred frames (claude-agent-acp guesses 200k for 1M models until its first result). The daemon seeds the window from the model catalog at spawn, carries the adapter's `_claude/model` and `sizeInferred` on usage_update events, records `reportedSize` when it corrects a size, and treats a trailing `[1m]` lane hint (`claude-opus-5-5[1m]`) as an explicit window choice — not part of model identity for pricing/alias lookups.
- 5a466d6: Mount daemon /mcp gateway on workflow agent steps; fix prompt sections, map scheduling, run output persistence, maintain --wait
- 5f923bb: Durable inter-session messaging inbox (AIP-46 §Session messages): new `message_send`, `message_reply`, `inbox_list`, `inbox_ack`, `inbox_wait` tools, `POST /sessions/:id/messages` / `GET /sessions/:id/inbox` / `POST /sessions/:id/inbox/ack` HTTP routes, `sessions inbox` / `sessions message` CLI commands, and a re-routed `message_parent` through `registry.sendMessage`.
- bdb5830: repo-maintenance: missing-verdict retry ladder (same-session nudge + large-model retry) via the new read-only `branch_gc_verdict_get` tool (`BranchGcVerdictReader` port); fixed the maintain report's worktree classification counts; `tool_search` option for the claude-code adapter, auto-disabled for allowlisted agent steps; `{{index}}` support in agent-step `sessionRef` for fan-out session reuse; step session descriptors now echo the pinned model/effort.
- 8dc445b: branch_gc: reclaim merged-PR-head tips without review; review queue groups by branch name
- Updated dependencies [4e398a9]
- Updated dependencies [cd00daa]
- Updated dependencies [d6d86b6]
- Updated dependencies [6c68009]
- Updated dependencies [9a5d311]
- Updated dependencies [502f4c9]
  - @agentproto/app-client@0.4.0
  - @agentproto/app-kit@1.3.0
  - @agentproto/workflow@0.7.0

## 0.12.0

### Minor Changes

- a169e72: Add launcher card fallback when host CSP blocks the session-chat iframe
- ec66e92: Ship a live, boot-stable embed token with each session-chat tool result so host-cached widgets re-arm after a daemon restart: new exported `stableAppEmbedToken()` in runtime, and new optional `SessionChatOutput.embedToken` / `SessionChatOps.mintEmbedToken` in apps.

### Patch Changes

- f84c972: Shim history.replaceState/pushState to survive cross-origin blob base href
- f6f2d75: Mint per-boot embed tokens so MCP-Apps widgets render in opaque hosts
- f6f2d75: MCP-Apps hosts with opaque widget origins (e.g. Claude Desktop) can now mount an app's `/ui` page: a per-boot embed token is baked into panel bridge scripts at registration and accepted (alongside `vscode-webview:` and `csp.frameDomains`) as a trusted-embedder proof by `handleAppUiPage`/`applyCors`, layered under the existing bearer-auth and `sec-fetch-dest: iframe` gates.
- a373209: Bind agent_start to session-chat widget via self-bootstrapping bridge
- 54e8f28: Regen work-board panel bundle after panel-bridge changes
- 4b31967: Hide session-chat launcher bar once the frame mounts

## 0.11.0

### Minor Changes

- 7941fc7: Rebuild the work-board panel as a single-file Vite app (committed generated artifact with a CI drift check) and add a standalone tool-call fallback to the shared panel bridge (`POST ./tool-call` when no host iframe is present), plus agentproto branding for the work-board UI.

### Patch Changes

- 13858b8: Fix builtin panels served standalone (`GET /apps/:appId/ui`) hanging on "Connecting to bridge…": `panelBridgeScript` now detects the standalone shape (`window.parent === window` plus a working `window.McpApp.connect`), short-circuits `initBridge()` with a default inline hostContext, and routes `callTool` through the injected standalone app bridge. The postMessage-host path is unchanged. Adds static script assertions in `@agentproto/apps` and real-jsdom coverage in `agentproto-vscode`.
- 7473ccd: Regenerate the stale work-board `panel.generated.ts` bundle so the committed artifact matches the post-#1303 panel-bridge sources (standalone connect behavior, display-mode/pin toggles). Also hardens the auto-merge workflow to skip arming while a PR is behind its base, closing the stale-merge race from #1302/#1303.
- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).
- Updated dependencies [c27f0b8]
  - @agentproto/agent@0.2.4
  - @agentproto/app-kit@1.2.1
  - @agentproto/workflow@0.6.1

## 0.10.0

### Minor Changes

- 264c4c7: Add a builtin `session-chat` panel: a thin launcher widget that deep-links/frames the installed `@agentik/session-chat` app's standalone UI (install notice when not installed), plus a new `csp.frameDomains` field on `AgnoMcpApp`.

  ***

  "@agentproto/runtime": minor
  ---

  Mount the `agentproto_session_chat` builtin panel and add an `?embed=1` trusted-embedder opt-out for the standalone app-UI host's anti-framing headers.

- 2125685: Add work-board builtin kanban panel over the Task ledger

### Patch Changes

- Updated dependencies [264c4c7]
- Updated dependencies [79991e7]
  - @agentproto/app-kit@1.2.0

## 0.9.3

### Patch Changes

- Updated dependencies [c809f12]
  - @agentproto/workflow@0.6.0
  - @agentproto/app-kit@1.1.1

## 0.9.2

### Patch Changes

- 81752fa: Update upstream dependencies for improved compatibility and stability: @anthropic-ai/claude-agent-sdk (0.3.263), @mastra/core (1.64.0), @mastra/memory (1.28.2), @types/react-dom (19.2.7), and @tauri-apps/plugin-opener (2.5.5).
- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [66f73d9]
- Updated dependencies [81752fa]
- Updated dependencies [2f37e7b]
  - @agentproto/app-kit@1.1.0
  - @agentproto/workflow@0.5.0
  - @agentproto/agent@0.2.3

## 0.9.1

### Patch Changes

- Updated dependencies [c4bff00]
- Updated dependencies [f9e21fd]
- Updated dependencies [c4ebbd3]
- Updated dependencies [4d01e5c]
- Updated dependencies [d66ffe3]
- Updated dependencies [a48dc03]
- Updated dependencies [ece3cae]
  - @agentproto/workflow@0.4.0
  - @agentproto/app-kit@1.0.0
  - @agentproto/agent@0.2.2

## 0.9.0

### Minor Changes

- e655351: Support UI-only apps in app-kit; move builtin daemon panels into @agentproto/apps

### Patch Changes

- 11b5564: Add forward-only branch step compilation and subworkflow input projection support to the workflow runtime compiler, plus validation of step references at compile time.
- Updated dependencies [8215419]
- Updated dependencies [e655351]
  - @agentproto/app-kit@0.8.0

## 0.8.2

### Patch Changes

- Updated dependencies [f0c51a7]
  - @agentproto/agent@0.2.2
  - @agentproto/workflow@0.3.1
  - @agentproto/app-kit@0.7.1

## 0.8.1

### Patch Changes

- 4ac9d37: Documentation sync: Update MCP tool naming conventions (resource_action pattern), version bumps (0.12.0 → 0.14.0), and add docs for new features (daemon status build identity, pack build subcommand, workspace-brain transcript chunking, ops-panel app).
- e2314b3: Weekly dependency update: minor/patch-range bumps across the workspace.
  - @mastra/core 1.57.0 → 1.59.0
  - @mastra/memory 1.26.0 → 1.26.2
  - @mastra/libsql 1.19.0 → 1.20.0
  - turbo 2.10.9 → 2.10.10
  - unpdf 1.8.0 → 1.8.1
  - e2b 2.38.2 → 2.39.0
  - @anthropic-ai/claude-agent-sdk 0.3.226/0.3.232 → 0.3.233
  - @earendil-works/pi-tui 0.84.1 → 0.84.2
  - mastracode 0.32.6 → 0.33.1

- b95e23b: Weekly dependency update: bump external dependencies to latest minor/patch versions.
  - @anthropic-ai/claude-agent-sdk 0.3.233 → 0.3.241
  - @ast-grep/napi 0.45.1 → 0.45.2
  - @mastra/core 1.59.0 → 1.61.0
  - @mastra/libsql 1.20.0 → 1.21.1
  - @mastra/memory 1.26.2 → 1.27.0
  - @tanstack/react-query 5.66.0 → 5.102.2
  - @types/react-dom 19.2.4 → 19.2.5
  - @types/vscode 1.90.0 → 1.134.0
  - e2b 2.39.0 → 2.45.0
  - mastracode 0.33.1 → 0.35.0
  - turbo 2.10.10 → 2.10.11

  No code changes; pnpm-lock.yaml updated to reflect new dependency versions.

- Updated dependencies [0097d36]
- Updated dependencies [e2314b3]
- Updated dependencies [b95e23b]
- Updated dependencies [b1a8b7e]
  - @agentproto/app-kit@0.7.0
  - @agentproto/workflow@0.3.0

## 0.8.0

### Minor Changes

- 1bd4dbd: Add ops-panel app — daemon operations cockpit bundling Session Watchdog (cron-ticked health checks, observe-only) and Sessions Manager (durable coordinator) agents with comprehensive UI panel for session lifecycle management, housekeeping, and cron administration.

## 0.7.0

### Minor Changes

- 85c391c: Add `session-viewer` app — a read-only conversation viewer for daemon sessions with a live-polling UI panel and plain-English narrator agent.

### Patch Changes

- Updated dependencies [e418ec7]
  - @agentproto/app-kit@0.6.1

## 0.6.0

### Minor Changes

- 172368f: Add support for multiple MCP server aliases in mail-triage app: `MAIL_TRIAGE_MCP_ALIASES` (overridable via env var, defaults to `["agentpush-prod", "agentpush"]`) enables flexible server selection at emit-time. UI now probes all candidate aliases at startup and auto-selects the first responding server, with a selector dropdown when multiple respond. Enhance plan builder with query input and action selector (mark read, archive, label, trash). Add "Past runs" section using new `app_list` tool to display agent run history with status and session counts. Export `MAIL_TRIAGE_MCP_ALIASES` constant for testing and configuration. Improve agent instructions to explain `mailbox_list` discovery step and new parameter contracts (mailbox ID, criteria, action schema).
- 2375019: Extend the MCP app bridge wire (spec 2026-01-26) with three new methods and integrate them into the mail-triage UI:
  - **`updateModelContext`** (`@agentproto/runtime`): lets an app push updated context back to the model over the bridge; marshaled through JSON-RPC on the postMessage bridge, rejected with a clear error on the standalone bridge.
  - **`openLink`** (`@agentproto/runtime`): lets an app request the host open a URL; the postMessage bridge marshals the request through JSON-RPC, the standalone bridge falls back to `window.open`.
  - **`onTeardown`** (`@agentproto/runtime`): registers a callback invoked when the host sends `ui/resource-teardown`; the bridge replies with `{result:{}}` after running registered callbacks synchronously.
  - **Mail-triage UI** (`@agentproto/apps`): adds email selection via checkboxes, a "send selection" action that pushes selected emails to the model via `updateModelContext`, and "open in Gmail" links wired through `openLink`.

### Patch Changes

- 59bc722: Three fixes around MCP app panels and session restart:
  - **MCP bridge injection** (`@agentproto/runtime`, `@agentproto/apps`): fix the idempotency check that incorrectly skipped injection for documents consuming `window.McpApp.connect()` — regex narrowed from `/window\.McpApp\b/` (any mention) to `/window\.McpApp\s*=/` (assignments only). Defensive guard in mail-triage UI when the bridge is missing.
  - **Credential re-resolution on restart** (`@agentproto/runtime`): pass `accessProfileRef` to `resolveResumeAuth` so restarting a session that used a named auth profile re-reads the current credential from the keychain instead of falling back to a stale mode-based path.
  - **Restart loading state** (`agentproto-vscode`): show a loading state and disable the restart button while a session restart is in flight; new `restartFailed` webview message resets the state on error.

- Updated dependencies [33e97d3]
- Updated dependencies [d22fec5]
- Updated dependencies [3d54f15]
  - @agentproto/app-kit@0.6.0

## 0.5.1

### Patch Changes

- 69e97d9: Documentation sync: version bumps, turn-liveness watchdog config details, UI surfaces/artifacts/dev-launch config examples, and agentproto-apps-sync binary documentation.
- Updated dependencies [69e97d9]
  - @agentproto/app-kit@0.5.1

## 0.5.0

### Minor Changes

- 1d3cbc2: Add stable id/name/version identity to bundled apps; fix app-registry persistence
- 4c91a47: Add UI panels for mail-triage and media-viewer apps with self-contained HTML dashboards using the McpApp bridge protocol. Introduce `agentproto-apps-sync` CLI utility to emit bundled apps to disk with catalog generation.

### Patch Changes

- b7171eb: Documentation update: add media-viewer app to package README
- Updated dependencies [4b73e28]
- Updated dependencies [b098b52]
  - @agentproto/app-kit@0.5.0

## 0.4.0

### Minor Changes

- 727ba11: Add media-viewer agentproto app for media file cataloging with cataloger agent and scan-media workflow.

## 0.3.0

### Minor Changes

- ea4313a: Add `mail-triage` app: a single-agent example that scans the inbox, categorizes unread mail, and applies triage actions (label, archive) via app-kit.

### Patch Changes

- 087f0ea: Declarative agent steps for AIP-15 workflows (WP-B4): author `kind:"agent"` steps with `agent.ref` (app-scoped agent ids) that resolve at compile time to concrete adapters + spawn options. Includes app installation/lifecycle tools (`app_install`, `app_run`, `app_list`, `app_status`, `app_stop`) for managing installed-app state and running agents as live sessions. Tool-id validation now shifts from STEP-DISPATCH time to INSTALL time, listing all missing ids upfront instead of failing one-at-a-time.
- Updated dependencies [47ca357]
- Updated dependencies [087f0ea]
- Updated dependencies [2b379e9]
  - @agentproto/app-kit@0.4.0
  - @agentproto/workflow@0.2.0

## 0.2.2

### Patch Changes

- c1399f3: Weekly dependency update: bump @modelcontextprotocol/sdk, @mastra/core and ecosystem packages, turbo, tsx, and React types to latest patch/minor versions within semver constraints.
- Updated dependencies [c1399f3]
  - @agentproto/app-kit@0.3.2

## 0.2.1

### Patch Changes

- 04aedad: Weekly dependency bump with semver-safe minor/patch updates across 18 packages. Includes Mastra ecosystem update (1.31-1.48.x → 1.52.1), Claude SDK patch (0.3.200 → 0.3.220), build tool updates (turbo, tsx), and general dependency maintenance (yaml, ws, react, etc.). All changes verified to pass build, test, and type checks.
- Updated dependencies [23fa73e]
- Updated dependencies [04aedad]
  - @agentproto/workflow@0.1.1
  - @agentproto/app-kit@0.3.1

## 0.2.0

### Minor Changes

- b2debf0: Add illustrator agent and produce-cover workflow to the content-team app: a new team member that art-directs cover illustrations for articles with visual discipline (flat shapes, limited palettes, strong negative space, text-free prompts).

### Patch Changes

- 4252c81: Fix subpath export types pointing at nonexistent flat .d.ts files
- Updated dependencies [a0b94fd]
  - @agentproto/app-kit@0.3.0

## 0.1.1

### Patch Changes

- c850b1b: Infer anthropic for bare claude model ids; grant team agents their workspace tools
- e3bacf3: Add app-kit pick()/only, fix content-team tools, self_inspect discovers app-emitted agents
- Updated dependencies [e3bacf3]
  - @agentproto/app-kit@0.2.0
