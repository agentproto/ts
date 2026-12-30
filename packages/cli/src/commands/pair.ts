/**
 * `agentproto pair <subcommand>` — E2E daemon pairing (design: DESIGN §6).
 *
 *   offer  [--ttl 10m] [--rendezvous wss://…] [--no-qr | --qr | --url [--pair-page <url|template>]] [--host]
 *          daemon side: mint an offer URL (+ QR) and start listening on the
 *          rendezvous. `--qr` renders the phone link instead: the web pair page
 *          with the offer in its fragment (`https://<fp>.agentproto.cloud/pair#…`).
 *          `--url` prints that same browser link on its own, with no QR, for a
 *          desktop browser. `--qr`, `--url` and `--no-qr` are mutually exclusive.
 *          `--host` mints a HOST-scoped offer: the accepting side may register
 *          this daemon as a driveable device (`agentproto devices add`), not
 *          just remote-control it.
 *   accept "<offer-url>" [--name <label>]                 client side: verify +
 *          persist the pairing.
 *   ls     [--json] [--client]                                       list pairings (daemon
 *          side via REST; falls back to the client store when no daemon).
 *   pending [--json]                                      daemon side: list
 *          handshakes waiting for the operator's confirmation.
 *   confirm <code|fingerprint>                             daemon side.
 *   decline <code|fingerprint>                             daemon side.
 *   revoke <fingerprint|name>                             daemon side.
 *   exec   <fingerprint|name> -- <verb> [args…]           route session commands over the
 *          pairing's E2E channel (client routing).
 *
 * offer/ls/revoke round-trip the local daemon's `/pairings/*` REST routes (the
 * same surface the MCP `pair_*` tools drive); accept + exec run on the client.
 */

import { parseArgs } from "node:util"
import { spawn } from "node:child_process"
import {
  discoverDaemon,
  printNoDaemonError,
  httpGetJson,
  httpPostJson,
  httpDelete,
} from "./_daemon-helpers.js"
import {
  acceptOffer,
  openPairChannel,
  createLoopbackBridge,
} from "../util/pair-transport.js"
import {
  loadClientPairings,
  removeClientPairing,
  findClientPairing,
  findHostPairing,
  type ClientPairing,
} from "../util/client-pairings.js"
import { printQr } from "../util/qr.js"
import { DEFAULT_PAIR_PAGE, encodeOfferWebUrl, resolvePairPageUrl } from "@agentproto/secrets/pairing"
import { loadConfig } from "@agentproto/runtime/config"

const USAGE = `agentproto pair — end-to-end daemon pairing over an untrusted rendezvous

Usage:
  agentproto pair offer  [--ttl 10m] [--rendezvous <wss://…>] [--no-qr | --qr | --url [--pair-page <url|template>]] [--json] [--host]
  agentproto pair accept "<offer-url>" [--name <label>]
  agentproto pair ls     [--json] [--client]
  agentproto pair pending [--json]
  agentproto pair confirm <code|fingerprint>
  agentproto pair decline <code|fingerprint>
  agentproto pair reconnect [--json]    re-dial the standing connections of offline pairings (no daemon restart)
  agentproto pair revoke <fingerprint|name> [--force]
  agentproto pair purge  --revoked [<fingerprint|name>]
  agentproto pair exec   <fingerprint|name> -- <verb> [args…]
  agentproto pair --help

  offer   Daemon side: mint a single-use offer URL (+ QR) and start listening on
          the rendezvous. Share the URL with the client; it carries the daemon's
          public keys (MITM-proof) and a short-lived secret. --qr shows a QR
          for a phone browser instead: ${DEFAULT_PAIR_PAGE}#<offer>
          ({fp} = the daemon fingerprint: one browser origin per daemon; the
          offer rides in the fragment, never sent to a server). --url prints
          that same browser link with no QR, for a desktop browser. --qr, --url
          and --no-qr are mutually exclusive.
          --pair-page (or config pairing.pairPage) picks another page: a
          template with {fp} in the host, or a plain URL (one shared origin).
  accept  Client side: verify the daemon's identity from the URL and persist the
          pairing to ~/.agentproto/pair-credentials.json.
  ls      List persisted pairings. Uses the daemon's REST route when reachable;
          otherwise lists this machine's client-side pairings.
  pending List handshakes waiting for confirmation: the daemon holds them in
          memory only and they can drive nothing until confirmed. Compare the
          short code with the one on the client's screen.
  confirm Promote a pending pairing into pairings.json and start serving it.
          Takes the short code or full fingerprint, never the client name.
  decline Drop a pending pairing without saving it. Takes the short code or
          full fingerprint, never the client name.
  revoke  Daemon side: drop a pairing so the client can no longer reconnect.
          On the accepting machine it removes only that machine's half and
          prints what to run on the offering one.
          For about two weeks a tombstone still answers that client "revoked"
          (and keeps its rendezvous connections). --force keeps no tombstone,
          and deletes the tombstone of an already revoked pairing.
  purge   Daemon side, with --revoked: delete tombstones now, every one or the
          one named, closing their rendezvous connections.
  exec    Client side: run sessions list or sessions start over a pairing from
          \`pair accept\` or a host from \`devices add\`, on the
          E2E channel (e.g. \`agentproto pair exec my-laptop -- sessions list\`).
`

export async function runPair(args: readonly string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(USAGE)
    return 0
  }
  const sub = args[0]
  switch (sub) {
    case "offer":
      return runOffer(args.slice(1))
    case "accept":
      return runAccept(args.slice(1))
    case "ls":
    case "list":
      return runLs(args.slice(1))
    case "pending":
      return runPending(args.slice(1))
    case "confirm":
      return runPendingDecision(args.slice(1), "confirm")
    case "decline":
      return runPendingDecision(args.slice(1), "decline")
    case "revoke":
    case "rm":
      return runRevoke(args.slice(1))
    case "purge":
      return runPurge(args.slice(1))
    case "reconnect":
      return runReconnect(args.slice(1))
    case "exec":
      return runExec(args.slice(1))
    case undefined:
      process.stdout.write(USAGE)
      return 0
    default:
      process.stderr.write(
        `agentproto pair: unknown subcommand "${sub}"\n  Known: offer | accept | ls | pending | confirm | decline | revoke | purge | reconnect | exec\n`,
      )
      return 2
  }
}

// ── offer ────────────────────────────────────────────────────────

async function runOffer(args: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    allowPositionals: false,
    strict: true,
    options: {
      ttl: { type: "string" },
      rendezvous: { type: "string" },
      "no-qr": { type: "boolean" },
      qr: { type: "boolean" },
      url: { type: "boolean" },
      "pair-page": { type: "string" },
      json: { type: "boolean" },
      host: { type: "boolean" },
    },
  })
  const webModes = [values.qr, values.url, values["no-qr"]].filter(Boolean).length
  if (webModes > 1) {
    process.stderr.write(
      `agentproto pair offer: --qr, --url and --no-qr are mutually exclusive\n`,
    )
    return 2
  }
  const wantsWebLink = Boolean(values.qr || values.url)
  if (values["pair-page"] && !wantsWebLink) {
    process.stderr.write(`agentproto pair offer: --pair-page only applies with --qr or --url\n`)
    return 2
  }
  if (values.url && values.host) {
    process.stderr.write(
      `agentproto pair offer: --host offers are accepted with \`agentproto devices add\` or \`pair accept\`; use them without --url\n`,
    )
    return 2
  }
  // The pair page: --pair-page, else config pairing.pairPage, else the default.
  // Checked BEFORE minting, so a bad template never spends an offer.
  let pairPage: string = DEFAULT_PAIR_PAGE
  if (wantsWebLink) {
    try {
      pairPage = values["pair-page"] ?? (await loadConfig()).pairing?.pairPage ?? DEFAULT_PAIR_PAGE
      resolvePairPageUrl(pairPage, "0".repeat(32))
    } catch (err) {
      process.stderr.write(
        `agentproto pair offer: ${values["pair-page"] ? "--pair-page" : "pairing.pairPage"}: ` +
          `${err instanceof Error ? err.message : String(err)}\n`,
      )
      return 2
    }
  }

  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto pair offer")
    return 2
  }
  const endpoint = report.found

  let ttlMinutes: number | undefined
  if (values.ttl) {
    const parsed = parseTtlMinutes(values.ttl)
    if (parsed === null) {
      process.stderr.write(`agentproto pair offer: invalid --ttl "${values.ttl}" (try 10m, 30s, 2h)\n`)
      return 2
    }
    ttlMinutes = parsed
  }

  const body: Record<string, unknown> = {}
  if (ttlMinutes !== undefined) body.ttlMinutes = ttlMinutes
  if (values.rendezvous) body.rendezvous = values.rendezvous
  if (values.host) body.host = true

  let result: {
    url: string
    fingerprint: string
    rendezvous: string
    rendezvousIsHostedDefault?: boolean
    expiresAt: string
    scope?: "host"
  }
  try {
    result = await httpPostJson(`${endpoint.url}/pairings/offer`, body, endpoint.token)
  } catch (err) {
    process.stderr.write(
      `agentproto pair offer: ${err instanceof Error ? err.message : String(err)}\n` +
        `  (Pass --rendezvous <wss://…> to route through a specific broker. If the\n` +
        `   daemon's pairing.rendezvous is set to "", that opt-out requires it.)\n`,
    )
    return 1
  }

  // The phone link: the same offer, carried in the fragment of the web pair
  // page (a fragment never leaves the browser).
  let webUrl: string | undefined
  if (wantsWebLink) {
    try {
      // A `{fp}` template resolves to this daemon's own origin.
      webUrl = encodeOfferWebUrl(result.url, pairPage)
    } catch (err) {
      process.stderr.write(
        `agentproto pair offer: ${err instanceof Error ? err.message : String(err)}\n`,
      )
      return 2
    }
  }

  if (values.json) {
    process.stdout.write(JSON.stringify(webUrl ? { ...result, webUrl } : result, null, 2) + "\n")
    return 0
  }

  // --url: the browser link on its own, with no QR and no CLI link.
  if (values.url) {
    const rvNote = result.rendezvousIsHostedDefault
      ? `The daemon is now relaying through ${result.rendezvous} (hosted default).\n`
      : `The daemon is now listening on ${result.rendezvous}.\n`
    process.stdout.write(
      `Pairing offer for daemon ${result.fingerprint}, expires ${result.expiresAt} (single use).\n\n` +
        `Open this link in any browser on the pairing machine:\n\n  ${webUrl}\n\n` +
        `Confirm the page shows daemon ${result.fingerprint} before you accept.\n\n` +
        rvNote +
        `This window can close.\n` +
        `When the client connects, run \`agentproto pair pending\` to see its\n` +
        `short code, compare it with the code on the client's screen, then run\n` +
        `\`agentproto pair confirm <code>\` (or \`agentproto pair decline <code>\`).\n`,
    )
    return 0
  }

  process.stdout.write(
    `\nPairing offer (daemon ${result.fingerprint}) — expires ${result.expiresAt}\n\n` +
      `  ${result.url}\n\n`,
  )
  if (result.scope === "host") {
    process.stdout.write(
      `This offer grants HOST CONTROL — the accepting machine will register you\n` +
        `as a driveable device (\`agentproto devices add\`), not just a remote-\n` +
        `control client.\n\n`,
    )
  }
  if (webUrl) {
    process.stdout.write(`Scan with a phone (opens the pair page in the browser):\n\n  ${webUrl}\n\n`)
    await printQr(webUrl)
    process.stdout.write(
      `No camera? Run \`agentproto pair offer --url\` for a link to open in any browser.\n\n` +
        `Confirm the page shows daemon ${result.fingerprint} before you accept.\n\n`,
    )
  } else if (!values["no-qr"]) {
    await printQr(result.url)
  }
  const rvNote = result.rendezvousIsHostedDefault
    ? `The daemon is now relaying through ${result.rendezvous}\n` +
      `  (hosted default — the broker sees only ciphertext, never your traffic.\n` +
      `   Self-host with \`agentproto rendezvous serve\` and set pairing.rendezvous,\n` +
      `   or pass --rendezvous, to route elsewhere.)\n`
    : `The daemon is now listening on ${result.rendezvous}.\n`
  process.stdout.write(
    `On the other machine:\n` +
      `  agentproto pair accept "${result.url}"\n\n` +
      rvNote +
      `This window can close.\n` +
      `When the client connects, run \`agentproto pair pending\` to see its\n` +
      `short code, compare it with the code on the client's screen, then run\n` +
      `\`agentproto pair confirm <code>\` (or \`agentproto pair decline <code>\`).\n`,
  )
  return 0
}

// ── accept ───────────────────────────────────────────────────────

async function runAccept(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: { name: { type: "string" } },
  })
  const offerUrl = positionals[0]
  if (!offerUrl) {
    process.stderr.write(`agentproto pair accept: missing "<offer-url>".\n`)
    return 2
  }

  let result: Awaited<ReturnType<typeof acceptOffer>>
  try {
    result = await acceptOffer(offerUrl, values.name)
  } catch (err) {
    process.stderr.write(
      `agentproto pair accept: ${err instanceof Error ? err.message : String(err)}\n`,
    )
    return 1
  }

  process.stdout.write(
    `\n✓ Paired with daemon ${result.fingerprint}\n` +
      `  name:       ${result.name}\n` +
      `  rendezvous: ${result.rendezvousUrl}\n` +
      `  confirmation code: ${result.code}\n\n` +
      `If confirmation is required, compare this code on the daemon with \`pair pending\`.\n` +
      `Confirm this fingerprint matches what the daemon showed at \`pair offer\`.\n` +
      `Run a verb over the pairing with:\n` +
      `  agentproto pair exec ${result.name} -- sessions list\n`,
  )
  return 0
}

// ── pending / confirm / decline ──────────────────────────────────

interface PendingRow {
  id: string
  fingerprint: string
  code: string
  name: string
  createdAt: string
  expiresAt: string
  rendezvous: string
  scope?: "host"
}

async function runPending(args: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    allowPositionals: false,
    strict: true,
    options: { json: { type: "boolean" } },
  })

  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto pair pending")
    return 2
  }

  let rows: PendingRow[]
  try {
    const body = await httpGetJson<{ pending: PendingRow[] }>(
      `${report.found.url}/pairings/pending`,
    )
    rows = body.pending ?? []
  } catch (err) {
    process.stderr.write(
      `agentproto pair pending: ${err instanceof Error ? err.message : String(err)}\n`,
    )
    return 1
  }

  if (values.json) {
    process.stdout.write(JSON.stringify({ pending: rows }, null, 2) + "\n")
    return 0
  }
  if (rows.length === 0) {
    process.stdout.write("No pending pairings.\n")
    return 0
  }
  process.stdout.write(
    `${"CODE".padEnd(10)}  ${"NAME".padEnd(20)}  ${"FINGERPRINT".padEnd(32)}  EXPIRES\n`,
  )
  for (const p of rows) {
    process.stdout.write(
      `${(p.code ?? "").padEnd(10)}  ${(p.name ?? "").slice(0, 20).padEnd(20)}  ${p.fingerprint.padEnd(32)}  ${p.expiresAt}\n`,
    )
  }
  process.stdout.write(
    `\nConfirm only if the code matches the one on the client's screen:\n` +
      `  agentproto pair confirm <code>\n` +
      `  agentproto pair decline <code>\n`,
  )
  return 0
}

async function runPendingDecision(
  args: readonly string[],
  action: "confirm" | "decline",
): Promise<number> {
  const { positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {},
  })
  const target = positionals[0]
  if (!target) {
    process.stderr.write(`agentproto pair ${action}: missing <code|fingerprint>.\n`)
    return 2
  }

  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, `agentproto pair ${action}`)
    return 2
  }

  try {
    const result = await httpPostJson<{ ok: boolean; message?: string }>(
      `${report.found.url}/pairings/${action}`,
      { target },
      report.found.token,
    )
    if (!result.ok) {
      process.stderr.write(
        `agentproto pair ${action}: ${result.message ?? `no pending pairing matched "${target}"`}\n`,
      )
      return 1
    }
  } catch (err) {
    process.stderr.write(
      `agentproto pair ${action}: ${err instanceof Error ? err.message : String(err)}\n`,
    )
    return 1
  }
  process.stdout.write(
    action === "confirm"
      ? `Confirmed pending pairing "${target}".\n`
      : `Declined pending pairing "${target}".\n`,
  )
  return 0
}

// ── ls ───────────────────────────────────────────────────────────

interface PairingRow {
  code?: string
  name: string
  fingerprint: string
  createdAt: string
  lastSeen: string
  rendezvous: string
  /** A pair/v1 pairing: can't connect until re-paired. */
  legacy?: boolean
}

async function runLs(args: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    allowPositionals: false,
    strict: true,
    options: { json: { type: "boolean" }, client: { type: "boolean" } },
  })

  const report = values.client ? null : await discoverDaemon()
  let rows: PairingRow[]
  let source: "daemon" | "client"
  if (report?.found) {
    try {
      const body = await httpGetJson<{ pairings: PairingRow[] }>(`${report.found.url}/pairings`)
      rows = body.pairings ?? []
      source = "daemon"
    } catch {
      rows = await clientRows()
      source = "client"
    }
  } else {
    rows = await clientRows()
    source = "client"
  }

  if (values.json) {
    process.stdout.write(JSON.stringify({ source, pairings: rows }, null, 2) + "\n")
    return 0
  }
  if (rows.length === 0) {
    process.stdout.write(
      source === "daemon" ? "No pairings.\n" : "No client-side pairings on this machine.\n",
    )
    return 0
  }
  process.stdout.write(
    `${source === "client" ? "(client-side)\n" : ""}` +
      `${"NAME".padEnd(20)}  ${"FINGERPRINT".padEnd(32)}  ${"LAST SEEN".padEnd(22)}  RENDEZVOUS\n`,
  )
  for (const p of rows) {
    process.stdout.write(
      `${(p.name ?? "").slice(0, 20).padEnd(20)}  ${p.fingerprint.padEnd(32)}  ${(p.lastSeen ?? "").padEnd(22)}  ${p.rendezvous ?? ""}${p.code ? `  [confirmation code: ${p.code}]` : ""}${p.legacy ? "  [legacy: re-pair]" : ""}\n`,
    )
  }
  if (rows.some(p => p.legacy)) {
    process.stdout.write(
      `\n[legacy] pairings use the retired pair/v1 protocol, which let the rendezvous\n` +
        `broker authenticate as a client; they can't connect. Re-pair: run\n` +
        `\`agentproto pair offer\` on the daemon and \`agentproto pair accept\` on the\n` +
        `client, then \`agentproto pair revoke <name>\` the legacy entry.\n`,
    )
  }
  return 0
}

async function clientRows(): Promise<PairingRow[]> {
  const file = await loadClientPairings()
  return file.pairings.map(p => ({
    name: p.name,
    ...(p.code ? { code: p.code } : {}),
    fingerprint: p.fingerprint,
    createdAt: p.createdAt,
    lastSeen: p.lastSeen,
    rendezvous: p.rendezvousUrl,
    ...(p.legacy ? { legacy: true } : {}),
  }))
}

// ── revoke ───────────────────────────────────────────────────────

async function runRevoke(args: readonly string[]): Promise<number> {
  const { positionals, values } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: { force: { type: "boolean" } },
  })
  const force = values.force === true
  const target = positionals[0]
  if (!target) {
    process.stderr.write(`agentproto pair revoke: missing <fingerprint|name>.\n`)
    return 2
  }

  const report = await discoverDaemon()
  if (!report.found) {
    // No daemon: fall back to dropping the CLIENT-side record so this machine
    // stops trying to reconnect. (The daemon-side revoke needs a live daemon.)
    const removed = await removeClientPairing(target)
    if (!removed) {
      printNoDaemonError(report, "agentproto pair revoke")
      return 2
    }
    process.stdout.write(
      `Removed client-side pairing ${removed.fingerprint} (${removed.name}).\n` +
        `Note: no daemon was reachable, so only THIS machine's record was dropped.\n`,
    )
    if (await findHostPairing(removed.fingerprint)) {
      process.stdout.write(
        `This machine still has it as an added host. Start the daemon, then run ` +
          `\`agentproto devices revoke ${removed.fingerprint}\`.\n`,
      )
    }
    return 0
  }

  try {
    await httpDelete(
      `${report.found.url}/pairings/${encodeURIComponent(target)}${force ? "?force=1" : ""}`,
      report.found.token,
    )
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    // 404: the pairing isn't the local daemon's to revoke. This machine may
    // still hold the client half of a pairing offered by another daemon.
    if (message.startsWith("HTTP 404")) {
      try {
        const local = await removeLocalHalf(target, report.found)
        if (local) {
          process.stdout.write(otherSideNotice(local))
          return 0
        }
      } catch (cleanupErr) {
        process.stderr.write(
          `agentproto pair revoke: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}\n`,
        )
        return 1
      }
    }
    process.stderr.write(`agentproto pair revoke: ${message}\n`)
    return 1
  }
  // Best-effort: also drop the client-side record if it lives here.
  await removeClientPairing(target).catch(() => {})
  process.stdout.write(`Revoked pairing "${target}"${force ? " (forced: no tombstone kept)" : ""}.\n`)
  return 0
}

/** Drop what this machine holds for a pairing another daemon offered: the
 *  `pair accept` record and/or the `devices add` host entry. The host entry is
 *  removed through the daemon, which owns `hosts.json`. */
async function removeLocalHalf(
  target: string,
  daemon: { url: string; token?: string },
): Promise<ClientPairing | undefined> {
  const paired = await findClientPairing(target)
  const host = await findHostPairing(paired?.fingerprint ?? target)
  if (host) {
    try {
      await httpDelete(`${daemon.url}/devices/${encodeURIComponent(host.fingerprint)}`, daemon.token)
    } catch (err) {
      // 404: the daemon no longer has that host, so there is nothing to remove.
      if (!(err instanceof Error && err.message.startsWith("HTTP 404"))) throw err
    }
  }
  if (paired) await removeClientPairing(paired.fingerprint)
  return paired ?? host
}

function otherSideNotice(removed: ClientPairing): string {
  const code = removed.code ? ` (confirmation code ${removed.code})` : ""
  return (
    `Removed this machine's pairing with ${removed.name} (daemon ${removed.fingerprint}).\n` +
    `The other machine still lists this pairing. To revoke it on its side, run these there:\n` +
    `  agentproto pair ls\n` +
    `  agentproto pair revoke <name|fingerprint>   # the entry for this machine${code}\n`
  )
}

// ── purge ────────────────────────────────────────────────────────

async function runPurge(args: readonly string[]): Promise<number> {
  const { positionals, values } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: { revoked: { type: "boolean" }, json: { type: "boolean" } },
  })
  if (!values.revoked) {
    process.stderr.write(`agentproto pair purge: say what to purge: --revoked\n`)
    return 2
  }
  const target = positionals[0]
  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto pair purge")
    return 2
  }
  let purged: string[]
  try {
    const result = await httpPostJson<{ ok: boolean; purged?: string[] }>(
      `${report.found.url}/pairings/purge-revoked`,
      target ? { target } : {},
      report.found.token,
    )
    purged = result.purged ?? []
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (target && message.startsWith("HTTP 404")) {
      process.stderr.write(`agentproto pair purge: no revoked pairing matched "${target}"\n`)
      return 1
    }
    process.stderr.write(`agentproto pair purge: ${message}\n`)
    return 1
  }
  if (values.json) {
    process.stdout.write(`${JSON.stringify({ purged })}\n`)
    return 0
  }
  process.stdout.write(
    purged.length === 0
      ? `No revoked pairing to purge.\n`
      : `Purged ${purged.length} revoked pairing(s):\n${purged.map(fp => `  ${fp}\n`).join("")}`,
  )
  return 0
}

// ── reconnect ────────────────────────────────────────────────────

async function runReconnect(args: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    allowPositionals: false,
    strict: true,
    options: { json: { type: "boolean" } },
  })
  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto pair reconnect")
    return 2
  }
  try {
    const r = await httpPostJson<{
      ok: boolean
      restarted?: number
      skippedOnline?: number
      parked?: number
    }>(
      `${report.found.url}/pairings/reconnect`,
      {},
      report.found.token,
    )
    if (values.json) {
      process.stdout.write(`${JSON.stringify(r)}\n`)
    } else {
      process.stdout.write(
        `Re-dialed ${r.restarted ?? 0} pairing(s); ${r.skippedOnline ?? 0} already online; ` +
          `${r.parked ?? 0} loop(s) parked at the broker.\n`,
      )
    }
    return 0
  } catch (err) {
    process.stderr.write(`agentproto pair reconnect: ${err instanceof Error ? err.message : String(err)}\n`)
    return 1
  }
}

// ── exec (client routing) ────────────────────────────────────────

async function runExec(args: readonly string[]): Promise<number> {
  const dashDash = args.indexOf("--")
  const target = args[0]
  if (!target || target === "--") {
    process.stderr.write(
      `agentproto pair exec: usage: agentproto pair exec <fingerprint|name> -- <verb> [args…]\n`,
    )
    return 2
  }
  if (dashDash !== 1 || dashDash + 1 >= args.length) {
    process.stderr.write(
      `agentproto pair exec: expected \`-- <verb> [args…]\` after the pairing name.\n`,
    )
    return 2
  }
  const childArgs = args.slice(dashDash + 1)

  const [verb, subcommand] = childArgs
  const list = (subcommand === "list" || subcommand === "ls") &&
    (childArgs[2] === undefined || childArgs[2].startsWith("-"))
  if (verb !== "sessions" || (!list && subcommand !== "start")) {
    process.stderr.write(
      "agentproto pair exec: unsupported remote command. Use `sessions list` or `sessions start`.\n",
    )
    return 2
  }

  const clientPairing = await findClientPairing(target)
  const pairing = clientPairing ?? (await findHostPairing(target))
  if (!pairing) {
    process.stderr.write(
      `agentproto pair exec: no client-side pairing or added host "${target}". ` +
        `Run \`agentproto pair ls --client\` or \`agentproto devices list\`.\n`,
    )
    return 2
  }

  let channel: Awaited<ReturnType<typeof openPairChannel>>
  try {
    channel = await openPairChannel(pairing, { persist: clientPairing !== undefined })
  } catch (err) {
    process.stderr.write(
      `agentproto pair exec: ${err instanceof Error ? err.message : String(err)}\n`,
    )
    return 1
  }

  const bridge = await createLoopbackBridge(channel.client)
  try {
    const routedArgs = list ? ["sessions", "list", ...childArgs.slice(2)] : childArgs
    const code = await runChild(routedArgs, bridge.url)
    return code
  } finally {
    await bridge.close().catch(() => {})
    await channel.close().catch(() => {})
  }
}

/** Spawn `agentproto <childArgs>` with the daemon URL pointed at the loopback
 *  bridge, so the child discovers + drives the paired daemon transparently. */
function runChild(childArgs: readonly string[], daemonUrl: string): Promise<number> {
  const selfScript = process.argv[1]
  if (!selfScript) {
    // Without our own entry path we'd spawn Node with an empty script arg,
    // which resolves to the CWD and fails opaquely — surface it instead.
    return Promise.reject(
      new Error("cannot re-invoke the CLI: process.argv[1] is empty"),
    )
  }
  return new Promise(resolve => {
    const child = spawn(process.execPath, [selfScript, ...childArgs], {
      stdio: "inherit",
      env: {
        ...process.env,
        AGENTPROTO_DAEMON_URL: daemonUrl,
        AGENTPROTO_PAIR_EXEC: "1",
        // The bridge injects the daemon's own bearer on the far side, so the
        // child needs no token; clear any inherited one to avoid confusion.
        AGENTPROTO_DAEMON_TOKEN: "",
      },
    })
    child.once("exit", code => resolve(code ?? 1))
    child.once("error", () => resolve(1))
  })
}

// ── helpers ──────────────────────────────────────────────────────

/** Parse a TTL like `10m`, `30s`, `2h`, or a bare number of minutes. Returns
 *  minutes, or null when unparseable. */
function parseTtlMinutes(raw: string): number | null {
  const m = raw.trim().match(/^(\d+(?:\.\d+)?)(s|m|h)?$/i)
  if (!m) return null
  const n = Number(m[1])
  if (!Number.isFinite(n) || n <= 0) return null
  const unit = (m[2] ?? "m").toLowerCase()
  const minutes = unit === "s" ? n / 60 : unit === "h" ? n * 60 : n
  return Math.max(1, Math.round(minutes))
}

