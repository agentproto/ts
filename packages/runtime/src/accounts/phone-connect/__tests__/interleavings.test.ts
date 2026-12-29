/**
 * Every order of a second gesture, two closes, the answer to a PUT, the answer to a deletion and time passing, after a
 * first gesture; with the three things an aborted call can do. After each run the rules of the life cycle hold:
 *
 * - I1 one lease: nothing is asked for a new opening until the previous authorization is over;
 * - I2 an operation that ended sends nothing of a start and starts no process;
 * - I3 every close ends, in bounded time;
 * - I4 every authorization is revoked once, after its last deletion;
 * - I5 nothing of a release is sent with a signal already aborted;
 * - I6 `onClosing` and `closed` once per operation, with the same reason;
 * - I7 an old lease changes neither the reservation nor the events of a newer opening.
 */
import { describe, expect, it } from "vitest"

import { createGateAddress, type CloseReason } from "../address.js"
import { exchangeProvisioningAuthorization, revokeProvisioningAuthorization } from "../provisioning.js"
import { FakeProvisioner, ROOT, signFor } from "./fake-provisioner.js"
import { fakeSpawner, flush, ManualClock, Wire } from "./support.js"

const PROVISIONER = "https://provisioner.example.test"
const ACTIONS = ["open", "close", "close", "PUT", "DELETE", "wait", "long wait"] as const
/** `wait`: short of one step of a release. `long wait`: past the refusal of a gesture that finds a lease in the way. */
const WAIT = { wait: 18_000, "long wait": 65_000 }
type Action = (typeof ACTIONS)[number]
/** Four steps of 20 s for the lease in the way, four for its own. */
const CLOSE_BOUND = 160_000

function permutations(items: readonly Action[]): Action[][] {
  if (items.length === 0) return [[]]
  return [...new Set(items)].flatMap(x => {
    const i = items.indexOf(x)
    return permutations([...items.slice(0, i), ...items.slice(i + 1)]).map(rest => [x, ...rest])
  })
}

async function play(actions: Action[], onAbort: Wire["onAbort"]): Promise<void> {
  const broken: string[] = []
  const clock = new ManualClock()
  const prov = new FakeProvisioner(() => clock.t)
  // Only the service can undo a call it receives after the client gave up on it; otherwise the client is on its own.
  prov.revokeFrees = onAbort === "deliver"
  const wire = new Wire(prov)
  const live = (): boolean => a.state().phase === "opening"
  const sp = fakeSpawner({ onSpawn: () => void (live() || broken.push("I2 a process was started for an operation that is over")) })
  const closings: CloseReason[] = []
  const closed: Array<CloseReason | undefined> = []
  const operations = new Set<string>()
  const closes: Array<{ at: number; took?: number }> = []
  let n = 0

  wire.onSend = c => {
    if (c.bornAborted) broken.push(`I5 ${c.kind} sent with an aborted signal`)
    if (c.kind === "POST" || c.kind === "PUT") {
      if (!live()) broken.push(`I2 ${c.kind} sent for an operation that is over`)
      for (const other of wire.sent) {
        if (other.kind !== "PUT" || other.token === c.token) continue
        if (!wire.sent.some(r => r.kind === "REVOKE" && r.token === other.token && r.settled)) broken.push(`I1 ${c.kind} sent while an earlier lease is not over`)
      }
    }
  }
  prov.onDeleted = (by, writtenBy) => void (by === writtenBy || broken.push("I7 an old deletion removed a newer reservation"))

  const a = createGateAddress({
    provisionerUrl: PROVISIONER,
    root: ROOT,
    daemonPorts: [],
    workspace: "/tmp/pc-test",
    clock,
    heartbeatMs: 20_000, // fewer timers to run; the default is not what is tested here
    authorize: () =>
      exchangeProvisioningAuthorization({
        provisionerUrl: PROVISIONER,
        botId: "b",
        installationId: "i",
        openingId: `o${++n}`,
        proof: prov.proofFor("b", "i"),
        sign: signFor("i"),
        fetch: wire.fetch,
        now: () => prov.now,
      }),
    revoke: x => revokeProvisioningAuthorization(PROVISIONER, x, wire.fetch),
    onClosing: r => closings.push(r),
    onEvent: e => {
      if (e.type === "closed") closed.push(e.reason)
      else if (e.type !== "opened" && a.state().phase === "open") broken.push(`I7 ${e.type} during a newer opening`)
    },
    providerDeps: { fetch: wire.fetch, spawner: sp.spawner, healthIntervalMs: 0, publicDns: false, probeFetch: prov.fetch },
  })
  const open = (): void => {
    a.open({ host: "127.0.0.1", port: 51_000 }).catch(() => {})
    operations.add(a.state().operationId!)
  }
  const close = (reason: CloseReason): void => {
    const c: { at: number; took?: number } = { at: clock.t }
    closes.push(c)
    void a.close(reason).then(() => (c.took = clock.t - c.at))
    for (const id of operations) if (a.isCurrent(id)) broken.push("I2 an operation is current after its close")
  }

  wire.onAbort = onAbort
  wire.hold.add("PUT").add("DELETE")
  open()
  await flush(3)
  for (const [i, action] of actions.entries()) {
    if (action === "open") open()
    else if (action === "close") close(i % 2 ? "cancelled" : "success")
    else if (action === "wait" || action === "long wait") await clock.run(WAIT[action])
    else wire.land(action)
    await flush(3)
  }
  close("shutdown")
  wire.hold.clear()
  await flush(3)
  await clock.run(CLOSE_BOUND)
  wire.land("PUT")
  wire.land("DELETE")
  await flush(3)
  await clock.run(60_000)

  if (closes.some(c => c.took === undefined || c.took > CLOSE_BOUND)) broken.push("I3 a close did not end in time")
  for (const token of new Set(wire.sent.map(c => c.token).filter(Boolean))) {
    const kinds = wire.sent.filter(c => c.token === token).map(c => c.kind)
    if (kinds.filter(k => k === "REVOKE").length !== 1 || kinds.at(-1) !== "REVOKE") broken.push(`I4 ${kinds.join(" ")}`)
    if (kinds.includes("PUT") && kinds.at(-2) !== "DELETE") broken.push(`I4 no deletion before the revocation: ${kinds.join(" ")}`)
  }
  if (closings.length !== operations.size || JSON.stringify(closings) !== JSON.stringify(closed)) broken.push(`I6 ${closings} / ${closed} for ${operations.size}`)
  if (prov.reservations.size > 0) broken.push("a reservation was left")
  if (sp.procs.some(p => !p.killed)) broken.push("a connector was left")
  if (a.state().phase !== "closed" || a.state().remote === "pending") broken.push(`left ${JSON.stringify(a.state())}`)
  expect(broken, `${onAbort}: open ${actions.join(" ")}`).toEqual([])
}

describe("life cycle of the address, every order", () => {
  const all = permutations(ACTIONS)
  it.each(["drop", "ignore", "deliver"] as const)("holds when an aborted call does: %s", { timeout: 60_000 }, async onAbort => {
    expect(all).toHaveLength(2520)
    // the runs share nothing: they are interleaved to share the event loop's turns
    for (let i = 0; i < all.length; i += 90) await Promise.all(all.slice(i, i + 90).map(p => play(p, onAbort)))
  })
})
