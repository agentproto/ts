/**
 * Account slots: a named indirection between a `slot:<name>` ref and a real account id.
 *
 * Code and presets name a SLOT (`slot:claude-primary`), never a real account. The slot map
 * translates it to an account id at the moment of use. A slot is one account, or an ordered list:
 * `slot:<name>` resolves to the FIRST account that exists, is enabled, may run the requested
 * model, and is not `exhausted`. When every account of a multi-account slot is exhausted the
 * resolution throws {@link AccountSlotExhaustedError} with the nearest return time; it never
 * hands out a spent account, and there is never a silent fallback to another account.
 */
import type { AccountHealthStore, AccountHealthView } from "./health.js"
import type {
  AccountSlotTarget,
  ModelAllowlist,
  ProfileSource,
  SlotSource,
} from "./ports.js"

export const SLOT_REF_PREFIX = "slot:"
/** Slot names carry no dot: config paths are dotted, so a dotted name could not be addressed. */
export const ACCOUNT_SLOT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/

/** The accounts of a slot target, in order. */
export function slotMembers(target: AccountSlotTarget): string[] {
  return typeof target === "string" ? [target] : [...target]
}

export type AccountSlotErrorCode =
  | "account_slot_invalid"
  | "account_slot_unknown"
  | "account_slot_profile_missing"
  | "account_slot_profile_disabled"
  | "account_slot_profile_ineligible"
  | "account_slot_exhausted"

/** A slot reference that cannot be resolved. Always surfaced to the caller, never swallowed. */
export class AccountSlotError extends Error {
  readonly code: AccountSlotErrorCode
  readonly slot: string
  constructor(code: AccountSlotErrorCode, slot: string, message: string) {
    super(message)
    this.name = "AccountSlotError"
    this.code = code
    this.slot = slot
  }
}

/** Every account of a multi-account slot is `exhausted`: carries the data to say "back at ...". */
export class AccountSlotExhaustedError extends AccountSlotError {
  /** ISO time the first account of the slot returns. */
  readonly retryAfter: string
  readonly accounts: Array<{ profileRef: string; until: string; untilBasis: string; reason: string }>
  constructor(slot: string, accounts: AccountHealthView[]) {
    const nearest = [...accounts].sort((a, b) => Date.parse(a.until) - Date.parse(b.until))[0]!
    super(
      "account_slot_exhausted",
      slot,
      `account slot "${slot}": ${accounts.length === 1 ? "its account is" : "every account of the slot is"} ` +
        `exhausted (${accounts.map(a => `${a.profileRef} until ${a.until}`).join(", ")}). ` +
        `Nearest return: ${nearest.until}. Clear one with: agentproto accounts health --clear <profile>`,
    )
    this.name = "AccountSlotExhaustedError"
    this.retryAfter = nearest.until
    this.accounts = accounts.map(a => ({
      profileRef: a.profileRef,
      until: a.until,
      untilBasis: a.untilBasis,
      reason: a.reason,
    }))
  }
}

/** True when `ref` is a `slot:<name>` reference. */
export function isSlotRef(ref: string | undefined | null): ref is string {
  return typeof ref === "string" && ref.startsWith(SLOT_REF_PREFIX)
}

/** The slot name of a `slot:<name>` ref, or undefined for a plain id. */
export function slotNameOf(ref: string | undefined | null): string | undefined {
  return isSlotRef(ref) ? ref.slice(SLOT_REF_PREFIX.length) : undefined
}

/** `slot:<name>` for a slot name. */
export function slotRef(name: string): string {
  return `${SLOT_REF_PREFIX}${name}`
}

export interface ResolveSlotDeps {
  slots: Pick<SlotSource, "load">
  profiles: ProfileSource
  allowlist: ModelAllowlist
  health: Pick<AccountHealthStore, "get">
  /** The model the caller is about to run: a multi-account slot skips an account that refuses it. */
  model?: string
}

export interface ResolvedProfileRef {
  /** The real account id to bill. */
  profileRef: string
  /** The slot the caller named, when the ref was `slot:<name>`. */
  slot?: string
}

/**
 * THE resolution point for an account ref. `slot:<name>` -> the real account id the slot points at
 * now; a plain id is returned unchanged. Throws {@link AccountSlotError} for a malformed slot name,
 * an unknown slot, a slot whose target is itself a slot, or a target that is missing or disabled.
 */
export async function resolveSlot(ref: string, deps: ResolveSlotDeps): Promise<ResolvedProfileRef> {
  const name = slotNameOf(ref)
  if (name === undefined) return { profileRef: ref }
  if (!ACCOUNT_SLOT_NAME_RE.test(name)) {
    throw new AccountSlotError(
      "account_slot_invalid",
      name,
      `account slot "${name}" is not a valid slot name (letters, digits, "_" and "-", no dot).`,
    )
  }
  const slots = await deps.slots.load()
  const target = slots[name]
  if (target === undefined) {
    const known = Object.keys(slots).sort()
    throw new AccountSlotError(
      "account_slot_unknown",
      name,
      `account slot "${name}" is not defined in config.json accountSlots` +
        (known.length > 0 ? ` (defined: ${known.join(", ")})` : " (no slot is defined)") +
        `. Set it with: agentproto config set accountSlots.${name} <profile-id>`,
    )
  }
  const members = slotMembers(target)
  for (const member of members) {
    if (isSlotRef(member)) {
      throw new AccountSlotError(
        "account_slot_invalid",
        name,
        `account slot "${name}" points at "${member}": a slot must name a real auth profile, not another slot.`,
      )
    }
  }
  const single = members.length === 1
  const closed: AccountHealthView[] = []
  const problems: string[] = []
  const refusedForModel: string[] = []
  let firstMissing: AccountSlotError | undefined
  let firstDisabled: AccountSlotError | undefined
  let firstEnabled: string | undefined
  for (const member of members) {
    const profile = await deps.profiles.get(member)
    if (!profile) {
      problems.push(`${member}: missing`)
      firstMissing ??= new AccountSlotError(
        "account_slot_profile_missing",
        name,
        `account slot "${name}" points at auth profile "${member}", which does not exist (see auth_profile_list).`,
      )
      continue
    }
    if (profile.disabled === true) {
      problems.push(`${member}: disabled`)
      firstDisabled ??= new AccountSlotError(
        "account_slot_profile_disabled",
        name,
        `account slot "${name}" points at auth profile "${member}", which is disabled. ` +
          "Re-enable it, or point the slot at another profile.",
      )
      continue
    }
    firstEnabled ??= member
    if (deps.model !== undefined && !deps.allowlist.allows(profile, deps.model)) {
      refusedForModel.push(member)
      continue
    }
    const view = await deps.health.get(member).catch(() => undefined)
    if (view !== undefined && view.state === "exhausted") {
      closed.push(view)
      continue
    }
    return { profileRef: member, slot: name }
  }
  // Nothing usable. A multi-account slot whose reachable accounts are all spent says so, with the
  // nearest return time; it never falls through to a spent account.
  if (closed.length > 0) throw new AccountSlotExhaustedError(name, closed)
  if (single) {
    if (firstMissing) throw firstMissing
    if (firstDisabled) throw firstDisabled
    // The one account exists but its allow-list refuses the model: hand it back so the spawn
    // reports its own precise `access_profile_ineligible`.
    return { profileRef: members[0]!, slot: name }
  }
  if (firstEnabled !== undefined && refusedForModel.length > 0) {
    throw new AccountSlotError(
      "account_slot_profile_ineligible",
      name,
      `account slot "${name}": no account of the slot [${members.join(", ")}] may run ` +
        `"${deps.model}" (${[...refusedForModel.map(m => `${m}: model not allowed`), ...problems].join("; ")}).`,
    )
  }
  if (firstDisabled && !firstMissing) throw firstDisabled
  if (firstMissing && !firstDisabled) throw firstMissing
  throw new AccountSlotError(
    "account_slot_profile_missing",
    name,
    `account slot "${name}": no account of the slot is usable (${problems.join("; ")}).`,
  )
}
