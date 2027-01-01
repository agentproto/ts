#!/usr/bin/env node
/**
 * `agentproto` — the binary entry. Three verbs:
 *
 *   agentproto install <slug>            install an adapter's underlying CLI
 *   agentproto run <slug> [--cwd <dir>]  spawn the adapter and stream a turn
 *   agentproto serve --connect <url>     daemon — relay spawns over WS
 *
 * Adapter slugs resolve through the registry (see ./registry/resolve.ts).
 * Out of the box we ship `claude-code`, `hermes` etc. via npm-installed
 * `@agentproto/adapter-<slug>` packages.
 *
 * argv handling: we identify the verb manually (first non-flag token)
 * and hand the rest verbatim to the verb's parser. Going through one
 * top-level parseArgs would either need to know every flag of every
 * verb up front (lossy) or use `strict: false` (which then eats verb
 * flags as positionals — see commit history for the bug this caused).
 */

// Side effect: register static loaders for first-party providers before any
// command touches a provider registry.
import "./first-party-modules.js"
import { runAuth } from "./commands/auth.js"
import { runConfig } from "./commands/config.js"
import { runToolModes } from "./commands/tool-modes.js"
import { runInstall } from "./commands/install.js"
import { runSetupCommand } from "./commands/setup.js"
import { runAdapters } from "./commands/adapters.js"
import { runHarness } from "./commands/harness.js"
import { runRun } from "./commands/run.js"
import { runChat } from "./commands/chat.js"
import { runChatTui } from "./commands/chat-tui.js"
import { runModels } from "./commands/models.js"
import { runRunSwarm } from "./commands/run-swarm.js"
import { runServe } from "./commands/serve.js"
import { runWorkspace } from "./commands/workspace.js"
import { runSessions } from "./commands/sessions.js"
import { runConversation } from "./commands/conversation.js"
import { runUsage } from "./commands/usage.js"
import { runQuota } from "./commands/quota.js"
import { runAccounts } from "./commands/accounts.js"
import { runHost } from "./commands/host.js"
import { runBrain } from "./commands/brain.js"
import { runTunnel } from "./commands/tunnel.js"
import { runVoice } from "./commands/voice.js"
import { runSentinel } from "./commands/sentinel.js"
import { runHook } from "./commands/hook.js"
import { runRemote } from "./commands/remote.js"
import { runProviderPresets } from "./commands/presets.js"
import { runPreset } from "./commands/preset.js"
import { runBrowser } from "./commands/browser.js"
import { runMcpBridge } from "./commands/mcp-bridge.js"
import { runMcpApp } from "./commands/mcp-app.js"
import { runInstallMcp } from "./commands/install-mcp.js"
import { runOnboard } from "./commands/onboard.js"
import { runCron } from "./commands/cron.js"
import { runCall, runTools } from "./commands/tools.js"
import { runPack } from "./commands/pack.js"
import { runApp } from "./commands/app.js"
import { runAgent } from "./commands/agent.js"
import { runCatalog } from "./commands/catalog.js"
import { runWorktree } from "./commands/worktree.js"
import { runBranch } from "./commands/branch.js"
import { runPolicy } from "./commands/policy.js"
import { runWorkflow } from "./commands/workflow.js"
import { runReview } from "./commands/review.js"
import { runJury } from "./commands/jury.js"
import { runMaintain } from "./commands/maintain.js"
import { runSteward } from "./commands/steward.js"
import { runTask } from "./commands/task.js"
import { runPermissions } from "./commands/permissions.js"
import { runSudo } from "./commands/sudo.js"
import { runAccess } from "./commands/access.js"
import { runApprovals } from "./commands/approvals.js"
import { runAcp } from "./commands/acp.js"
import { runOperatorCredential } from "./commands/operator-credential.js"
import { runPair } from "./commands/pair.js"
import { runDevices } from "./commands/devices.js"
import { runReach } from "./commands/reach.js"
import { runRendezvous } from "./commands/rendezvous.js"
import { runSandbox } from "./commands/sandbox.js"
import { runGithub } from "./commands/github.js"
import { runLlm } from "./commands/llm.js"
import { runSettings } from "./commands/settings.js"
import { runMcp } from "./commands/mcp.js"
import { runHelp } from "./commands/help.js"
import { cliFreshnessLine } from "./registry/freshness.js"
import { NEW_HERE_BLOCK, unrecognisedArgumentsMessage } from "./top-level-messages.js"

const USAGE = `agentproto — AIP-45 agent CLI host

${NEW_HERE_BLOCK}
Usage:
  agentproto github    <connect|list|verify|remove> [args]
  agentproto auth      <provider|profile|discover|phone-connect|login|status|logout|…> [args]
                                           provider API keys, auth profiles, host login
  agentproto config    <show|path|get|set|unset|edit> [args]
  agentproto tool-modes <list|set|unset> [args]
                                           how an app tool call runs (auto/human/bypass)
  agentproto sudo       request|status [args]
  agentproto access     <init|show|explain|bind|deny|remove|identity|withdraw|repair>
                                           persons of this host and what they may do (at this machine)
  agentproto approvals  panel [--print]    open the approvals panel (Rules tab, for the operator)
  agentproto approvals  routing <ls|get|set|unset|explain> [args]
                                           where the daemon delivers an approval
  agentproto daemon    <install|uninstall|start|stop|status|logs> [args]
  agentproto doctor    [--json] [--fix] [--only <step>...] [--skip <step>...]
                                           read-only check of this install
  agentproto install   <slug> [--force] [--dry-run] [--skip-setup] [--allow-unverified]
                       <slug> ∈ { <adapter-slug> | runtime-profile/<name> }
                       --allow-unverified: run a curl/download installer that
                       declares no verify_sha256 (refused by default in
                       non-interactive contexts)
  agentproto adapters  <list|show|outdated|install|uninstall|enable|disable> [args]
  agentproto harness   <outdated|check|upgrade> [args]
                       freshness + safe upgrades of the agent CLI the adapter
                       spawns (the harness) — see agentproto harness --help
  agentproto setup     [--yes] [--dry-run] [--json] [--only <step>...] [--skip <step>...]
                       [--install-agent <slug>...]
                                           onboarding wizard: zero to a working install
  agentproto setup     <slug> [--force] [--dry-run] [--only <stepId>...]
  agentproto run       <slug> [--cwd <dir>] [--prompt <text>] [--resume <session-id>]
  agentproto chat      <adapter> [--model <id>] [--cwd <dir>] [--keep] [--no-color]
  agentproto chat-tui  <adapter> [--model <id>] [--cwd <dir>] [--keep]
  agentproto models    [adapter] [--json]                  runnable models + provider-key status
  agentproto run-swarm --manifest <path> [--once] [--interval <duration>] [--verbose]
  agentproto serve     [--profile <name>]
                       [--workspace <dir>] [--port <n>] [--bind <ip>]
                       [--connect <url> [--token <jwt>] [--label <name>]]
                       [--allow-origin <url> …] [--interactive | -i]
  agentproto workspace <add|list|remove|use|remote|check> [args]
                       check <dir>: AIP-34 workspace/v2 tree verifier
  agentproto sessions  [--watch] [--attach <id-or-name>] [--json]
  agentproto sessions  start <adapter> [--cwd <dir>] [--workspace <slug|path>]
                                       [--prompt <text>] [--label <text>] [--attach]
                                       [--hold-permissions]
  agentproto sessions  terminal -- <argv...> [--cwd <dir>] [--workspace <slug|path>]
                                             [--name <slug>] [--label <text>]
                                             [--cols <n>] [--rows <n>] [--attach]
  agentproto sessions  mirror <id-or-name>   read-only tail (Ctrl-C to exit)
  agentproto sessions  export <id-or-name> [--json] [-o <file>]
  agentproto sessions  story  <id-or-name> [--json] [--no-color]
                                           readable per-session timeline
  agentproto sessions  stop <id-or-name>   (alias: kill)
  agentproto conversation locate <sessionId | native-jsonl-path> [--json]
                                           session ↔ native transcript, either direction
  agentproto host     load [--full] [--json] [--watch <s>] [--budget <ms>]   host load report + warnings
  agentproto host     health [--json] [--watch <s>] [--warn-load <x>] [--crit-load <x>]
                                           OK/WARN/CRIT verdict: ok to spawn more agents? (exit 0/1/2)
  agentproto host     guard [--dry-run] [--json] [--agent <slug>]   close only idle sessions on WARN/CRIT
  agentproto usage    rollup --window <5h|7d|P7D> [--profile <ref>] [--json]
                                           local spend estimate over a rolling window
  agentproto quota    status --profile <ref> [--refresh] [--json]
                                           live provider quota for a named auth profile
  agentproto accounts slots [--json]       account slots (accountSlots) + alive sessions on each
  agentproto accounts prefer <slot> <profile> [--move-alive]  put an account at the head of a slot
  agentproto accounts health [--clear <profile>]  which accounts are exhausted, and until when
  agentproto accounts swap <family> [--move-alive] [--dry-run]
                                           swap <family>-primary and <family>-secondary
  agentproto brain    query "<query>" [--workspace <slug>] [--topk <n>] [--json]
                                           fuzzy search over session transcripts
  agentproto browser   install <adapter> [--force] [--dry-run]
  agentproto browser   start <adapter> [--port N] [--camofox-port N] [--label L]
  agentproto browser   list  [--alive] [--json]
  agentproto browser   stop  <session-id>
  agentproto browser   status <session-id>
  agentproto voice     list|status|setup|prefs [<provider>] [--json]
  agentproto tunnel    create --port <n> [--provider quick] [--name <slug>]
                              [--label <text>] [--host <host>] [--json]
  agentproto tunnel    list   [--active] [--json]
  agentproto tunnel    start  <id-or-name> [--json]   (alias: restart)
  agentproto tunnel    stop   <id-or-name> [--json]
  agentproto tunnel    status <id-or-name> [--json]
  agentproto sentinel  watch pr <url> [--session <id>] [--urgency <u>] [--until closed] [--json]
  agentproto sentinel  list   [--json]
  agentproto sentinel  rm     <id> [--json]
  agentproto sentinel  status <id> [--json]
  agentproto hook      inbox [--session <id>] [--event <name>] [--max <n>]
                                           Claude Code hook: inject unread inbox items as untrusted context
  agentproto remote    enable [--qr] [--target-port <n>] [--json]
                                           publish this gateway (or another local port) to the internet
  agentproto remote    disable | status [--json]
  agentproto provider-preset list [--json]   provider gateway definitions + key-env status
  agentproto presets  list [--json]          deprecated alias for provider-preset
  agentproto preset   <list|show|resolve|add|delete> saved user spawn configurations
  agentproto mcp-bridge                    stdio MCP proxy to daemon /mcp endpoint
  agentproto mcp-app <appId>               stdio MCP server scoped to one installed app's tools
  agentproto install-mcp [--agent <name>...] [--all] [--yes] [--update] [--uninstall]
                                           register the daemon's MCP server with coding CLIs
                         [--app <appId>]  write a scoped mcp-app entry instead (book apps only)
                         [--approvals [--write]]
                                           Claude Desktop approval cards: print / add the agentproto-approvals entry
  agentproto onboard     [--yes] [--no-skills] [--skills <slug>] [--agent <name>...]
                                           alias of \`agentproto setup\` (the wizard)
  agentproto cron      add --schedule <cron> (--command <cmd> | --harness <slug> --prompt <text>) [--once]
  agentproto cron      list [--json]
  agentproto cron      remove <id>
  agentproto cron      run    <id>
  agentproto tools     [--json]            list the tools this caller may call, by MCP name
  agentproto call      <name> [--<field> <value> ...] [--input @file.json] [--json]
                             [--wait-for-job [--job-timeout <s>]]
                                           call a daemon tool (exit 0 ok, 2 invalid input, 1 refused, failed
                                           or a wait that ran out)
  agentproto pack      skill --manifest <path> [--source <dir>] [--version <semver>]
                             [--bump patch|minor|major] [--dry-run] [--out <dir>]
  agentproto pack      build [dir]             build a skill-pack package: flat skills/ +
                                               .claude-plugin/ at the package root, plus
                                               dist/<name>-v<version>/ bundle + .zip
  agentproto worktree  ls      [--repo <dir>] [--json]
  agentproto worktree  archive <path> [--base <ref>] [--keep-branch] [--json]
  agentproto branch    gc [--repo <dir>] [--scopes local,remote,orphan] [--apply] [--json]
  agentproto branch    review-queue [--repo <dir>] [--all]
  agentproto policy    attach (--session <id>|--sessions <id,id,…>) [--then emit|commit]
                              [-- <gate-cmd> [args...]] [--wait] [--json]
  agentproto policy    status <policyId> [--json]
  agentproto policy    wait   <policyId> [--timeout <duration>] [--json]
  agentproto policy    ack    <policyId> (--approve|--reject) [--json]
  agentproto policy    ls     [--json]
  agentproto policy    cancel <policyId> [--json]
  agentproto review    run [--binding <name>] [--supersede] [--headless] [--pr <url>] [--json]
                       run a REVIEW.md binding; exit 0 pass / 1 block / 2 incomplete / 3 could not run
  agentproto review    verify [<attestation|dir>] [--if-exported]   verify an exported attestation
  agentproto review    init [--ci github]   scaffold REVIEW.md + pre-push hook (+ Actions shim)
  agentproto jury      run --request <file.json> [--jury <name>] [--wait] [--json]
                       run a jury (blind scores, reveal, bounded debate); --resume <juryId> continues one
  agentproto jury      status [<juryId>] [--json]   read one run, or list recent runs
  agentproto jury      cancel <juryId> [--json]     stop a running jury (kills its juror sessions)
  agentproto workflow  start --workflow-id <id> --stages-json <json|@file> [--cwd <dir>] [--json]
  agentproto workflow  run-file <path> [--input-json <json|@file>] [--cwd <dir>] [--json]
  agentproto workflow  status <runId> [--json]
  agentproto workflow  list [--json]
  agentproto workflow  definitions [--scope workspace|app|created] [--limit <n>] [--cursor <token>] [--full] [--json]
  agentproto workflow  definition <ref> [--validate] [--full] [--json]
  agentproto workflow  cancel <runId>
  agentproto workflow  resolve <runId> (--approve|--reject) [--who <name>] [--note <text>]
  agentproto maintain  [--repo <dir>] [--apply-merged] [--json]
                       plan/review (and optionally apply) branch + worktree gc for a repo
  agentproto steward   [classify] [--rules <file>] [--idle <min>] [--relaunch-window <min>] [--llm] [--json]
                       classify sessions at one instant → a snapshot with ONE recommended action each
  agentproto steward   analyze [<snapshotId|latest>] [--session <ids>] [--only <actions>] [--judge <agent|jev>]
                       LLM pass over the relevant rows: reason / question / errorKind / nextStep
  agentproto steward   act [<snapshotId|latest>] [--rules <file>] [--only <actions>] [--session <ids>] [--apply]
                       apply a snapshot by the rules (dry run by default); steward --apply = classify + act
  agentproto task      create <title> [--description <text>] [--board-id <id>] [--json]
  agentproto task      list [--board-id <id>] [--status <s>] [--include-closed] [--json]
  agentproto task      claim <taskId> --rev <n>
  agentproto task      update <taskId> --rev <n> [--status <s>] [--owner <id>] [--release]
  agentproto permissions ls    [--json]                   held tool-permission requests
  agentproto permissions <approve|deny> <id> [--always]   resolve a held request
  agentproto acp       ls      [--json]
  agentproto acp       add <slug> --bin <bin> [--args <arg>…] [--env <K=V>…] [--resumable]
  agentproto acp       rm  <slug>
  agentproto operator-credential <status|rotate>   the secret this machine presents to its daemon
  agentproto pair      offer  [--ttl 10m] [--rendezvous <wss://…>] [--no-qr]
  agentproto pair      accept "<offer-url>" [--name <label>]
  agentproto pair      ls     [--json]
  agentproto pair      revoke <fingerprint|name>
  agentproto pair      exec   <fingerprint|name> -- <verb> [args…]
  agentproto devices   list   [--json]
  agentproto devices   rename <fingerprint|name> <new-name>
  agentproto devices   revoke <fingerprint|name>
  agentproto reach     connect <kind> | status [--json] | test <id> [--json]
                     connect a messaging bot from the terminal and run test cards
  agentproto rendezvous serve [--port <n>] [--host <ip>]
  agentproto sandbox   list [--json] | attach <provider> <sandboxId> | rm <id|label> [--box] | gc [--apply]
  agentproto sandbox   exec <provider> [--sandbox-id <id>] [--env-profile NAME=<profile>] [--file <local>:<box>] -- <command...>
  agentproto sandbox   egress-health [--provider <slug>] [--model <id>] [--probe <model>] [--json]
  agentproto app       pack <appDir> [--out <path.agentapp>] [--json]
  agentproto app       unpack <file.agentapp> [--dir <outDir>] [--json]
  agentproto app       install <appDir>
  agentproto app       list
  agentproto app       serve [appDir] [--port <n>] [--app <appId>] [--json]
                     serve an app's .agentproto/ui/ with an MCP bridge
  agentproto agent     create <slug> [dir] [--force] [--model <id>] [--description <text>]
                     render an AIP-42 AGENT.md at <dir>/.agents/<slug>/AGENT.md
  agentproto agent     list [dir]              agents discovered under <dir>/.agents/
  agentproto catalog  build <entry.json|dir>... --out <apps.json> [--base <f>] [--check] [--emit-ts <f.ts>]
                     merge pack --release --entry outputs into the published apps.json
  agentproto llm       endpoints <list|test> [--json]
                     the LLM gateway's named local/LAN model endpoints
                     (~/.agentproto/llm-endpoints.json)
  agentproto mcp       add <name> (-- <command> <args…> | --url <address>)   # import an MCP server
  agentproto mcp       list | remove <name>
  agentproto mcp       migrate-secrets [--apply]   # move imported-MCP header/env secrets to the keychain (dry-run default)
  agentproto mcp       mount-default <adapter> <importId…>   # natively mount imported MCPs in every <adapter> spawn
  agentproto settings  export [--out <file>] [--include-secrets <id>...] [--passphrase-env <VAR>]
  agentproto settings  import <file> [--dry-run] [--yes] [--unseal-passphrase-env <VAR>]
                     bring your setup to (or from) another machine — adapters,
                     harness presets, auth-profile metadata, LLM endpoints,
                     imported MCPs, sanitized config.json
  agentproto help      <tool> [--topic <section>]
                     long-form MCP tool docs — the same text as the
                     tool_help MCP tool, read locally, no daemon needed
  agentproto --help
  agentproto --version
  agentproto --version --check-updates
                                           also compare against the published
                                           @agentproto/cli on npm (network;
                                           prints nothing extra when offline)

Examples:
  agentproto auth login --host wss://example.com     # device flow → ~/.agentproto/credentials.json
  agentproto install claude-code
  agentproto install runtime-profile/standard  # drops .claude/ swarm scaffolding into the cwd
  agentproto setup openclaw                # re-run setup (idempotent via skip_if + ledger)
  agentproto run claude-code --cwd . --prompt "summarise this repo"
  agentproto harness outdated --json   # which spawned agent CLIs are behind
  agentproto harness upgrade opencode  # upgrade one harness in place (rollback on failed probe)
  agentproto run-swarm --manifest .runtime/local.yaml --verbose
  agentproto workspace add ~/code/my-project --slug my-project
  agentproto workspace list
  agentproto serve --connect wss://example.com/api/v1/agentproto/tunnel
  agentproto sessions start claude-code --workspace my-app --attach
  agentproto sessions terminal --name claude-tui --attach -- claude
  agentproto sessions stop claude-tui
  agentproto config set daemon.port 18791
  agentproto config set daemon.allowedOrigins https://example.com
  agentproto daemon install            # write launchd plist + start (macOS)
  agentproto daemon status             # plist? loaded? /health probe?
  agentproto doctor                    # check the whole install (--fix: let bypass sessions accept messages)
  agentproto setup                         # guided first run (wizard)
`

const VERBS = new Set([
  "github",
  "auth",
  "config",
  "tool-modes",
  "daemon",
  "doctor",
  "install",
  "adapters",
  "harness",
  "setup",
  "run",
  "chat",
  "chat-tui",
  "models",
  "run-swarm",
  "serve",
  "workspace",
  "sessions",
  "conversation",
  "usage",
  "quota",
  "accounts",
  "host",
  "brain",
  "tunnel",
  "voice",
  "sentinel",
  "hook",
  "remote",
  "presets",
  "provider-preset",
  "preset",
  "browser",
  "mcp-bridge",
  "mcp-app",
  "install-mcp",
  "onboard",
  "cron",
  "tools",
  "call",
  "pack",
  "worktree",
  "branch",
  "policy",
  "workflow",
  "review",
  "jury",
  "maintain",
  "steward",
  "task",
  "permissions",
  "approvals",
  "access",
  "sudo",
  "app",
  "agent",
  "catalog",
  "acp",
  "pair",
  "operator-credential",
  "devices",
  "reach",
  "rendezvous",
  "sandbox",
  "llm",
  "settings",
  "mcp",
  "help",
])

async function main(argv: readonly string[]): Promise<number> {
  // Find the verb — first token that matches a known verb. Anything
  // before it is a top-level flag (--help/--version); anything after
  // is forwarded to the verb's own parser.
  const verbIdx = argv.findIndex((a) => VERBS.has(a))

  if (verbIdx === -1) {
    if (argv.includes("--version") || argv.includes("-v")) {
      const build = __CLI_BUILD_SHA__
        ? ` (${__CLI_BUILD_SHA__}, built ${__CLI_BUILT_AT__}${__CLI_RELEASE__ ? `, counts as ${__CLI_RELEASE__}` : ""})`
        : ""
      process.stdout.write(`agentproto ${__CLI_VERSION__}${build}\n`)
      // Freshness is strictly opt-in (--check-updates): --version runs in
      // scripts and CI everywhere, so it must stay instant and offline.
      // The probe is read-only, time-bounded, and on ANY failure (offline,
      // slow registry, 404) prints nothing extra — the version line above
      // is byte-identical to the pre-flag output either way.
      if (argv.includes("--check-updates")) {
        const line = await cliFreshnessLine(__CLI_VERSION__)
        if (line) process.stdout.write(line)
      }
      return 0
    }
    if (argv.includes("--help") || argv.includes("-h") || argv.length === 0) {
      process.stdout.write(USAGE)
      return 0
    }
    process.stderr.write(unrecognisedArgumentsMessage(argv))
    return 2
  }

  const verb = argv[verbIdx]
  const rest = argv.slice(verbIdx + 1)

  switch (verb) {
    case "auth":
      return runAuth(rest)
    case "config":
      return runConfig(rest)
    case "tool-modes":
      return runToolModes(rest)
    case "daemon": {
      // Lazy-import the daemon command — its launchctl/systemd
      // shims pull in platform-specific code (plist templating,
      // shell-out helpers) we don't need until the verb fires.
      const { runDaemon } = await import("./commands/daemon.js")
      return runDaemon(rest)
    }
    case "doctor": {
      // Lazy: pulls in every onboarding probe (adapter resolution, skill
      // fan-out, credential discovery) — only needed when the verb fires.
      const { runDoctor } = await import("./commands/doctor.js")
      return runDoctor(rest)
    }
    case "install":
      return runInstall(rest)
    case "adapters":
      return runAdapters(rest)
    case "harness":
      return runHarness(rest)
    case "setup":
      return runSetupCommand(rest)
    case "run":
      return runRun(rest)
    case "chat":
      return runChat(rest)
    case "chat-tui":
      return runChatTui(rest)
    case "models":
      return runModels(rest)
    case "run-swarm":
      return runRunSwarm(rest)
    case "serve":
      return runServe(rest)
    case "workspace":
      return runWorkspace(rest)
    case "sessions":
      return runSessions(rest)
    case "conversation":
      return runConversation(rest)
    case "host":
      return runHost(rest)
    case "usage":
      return runUsage(rest)
    case "quota":
      return runQuota(rest)
    case "accounts":
      return runAccounts(rest)
    case "brain":
      return runBrain(rest)
    case "tunnel":
      return runTunnel(rest)
    case "voice":
      return runVoice(rest)
    case "sentinel":
      return runSentinel(rest)
    case "hook":
      return runHook(rest)
    case "remote":
      return runRemote(rest)
    case "presets":
      process.stderr.write("agentproto presets is deprecated; use `agentproto provider-preset list`.\n")
      return runProviderPresets(rest)
    case "provider-preset":
      return runProviderPresets(rest)
    case "preset":
      return runPreset(rest)
    case "browser":
      return runBrowser(rest)
    case "mcp-bridge":
      return runMcpBridge(rest)
    case "mcp-app":
      return runMcpApp(rest)
    case "install-mcp":
      return runInstallMcp(rest)
    case "onboard":
      return runOnboard(rest)
    case "cron":
      return runCron(rest)
    case "tools":
      return runTools(rest)
    case "call":
      return runCall(rest)
    case "pack":
      return runPack(rest)
    case "app":
      return runApp(rest)
    case "agent":
      return runAgent(rest)
    case "catalog":
      return runCatalog(rest)
    case "worktree":
      return runWorktree(rest)
    case "branch":
      return runBranch(rest)
    case "policy":
      return runPolicy(rest)
    case "review":
      return runReview(rest)
    case "jury":
      return runJury(rest)
    case "workflow":
      return runWorkflow(rest)
    case "maintain":
      return runMaintain(rest)
    case "steward":
      return runSteward(rest)
    case "task":
      return runTask(rest)
    case "permissions":
      return runPermissions(rest)
    case "sudo":
      return runSudo(rest)
    case "approvals":
      return runApprovals(rest)
    case "access":
      return runAccess(rest)
    case "acp":
      return runAcp(rest)
    case "operator-credential":
      return runOperatorCredential(rest)
    case "pair":
      return runPair(rest)
    case "devices":
      return runDevices(rest)
    case "reach":
      return runReach(rest)
    case "rendezvous":
      return runRendezvous(rest)
    case "sandbox":
      return runSandbox(rest)
    case "github":
      return runGithub(rest, (await import("@agentproto/runtime")).createHostGithubProfiles())
    case "llm":
      return runLlm(rest)
    case "settings":
      return runSettings(rest)
    case "mcp":
      return runMcp(rest)
    case "help":
      return runHelp(rest)
    default:
      // Unreachable — VERBS membership checked above.
      process.stderr.write(`agentproto: unknown verb '${verb}'\n\n${USAGE}`)
      return 2
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code
  },
  (err: unknown) => {
    const removed = err instanceof Error && err.name === "HarnessRemovedError"
    const plain = removed || (err instanceof Error && (err.name === "InvalidDaemonTargetError" || err.name === "ConfigUnreadableError" || err.name === "ConfigLockError" || err.name === "ConfigChangedError"))
    const msg = err instanceof Error ? (plain ? err.message : err.stack ?? err.message) : String(err)
    process.stderr.write(`agentproto: ${msg}\n`)
    process.exitCode = 1
  }
)
