/**
 * Shared small pieces of the AIP-74 implementation: reference and currency
 * normalisation (rule 22), ISO 8601 durations, fiat asset declarations, and the
 * minor-unit conversion of rule 9.
 */
import type { AssetDeclaration } from "@agentproto/wallet"
import { convertMinorExact, decimalOfNumber } from "./decimal.js"

/** `aip://49/EUR` and `EUR` are the same asset (rule 22). */
export const normalizeRef = (ref: string): string => ref.replace(/^aip:\/\/49\//, "")

/** Upper-case, ASCII only (rule 22): `a-z` becomes `A-Z`, no other character changes. No Unicode case mapping: `ı`, `ſ`, `ß`, `ﬁ` stay. */
export const asciiUpper = (s: string): string => s.replace(/[a-z]/g, c => String.fromCharCode(c.charCodeAt(0) - 32))

/** Currency codes compare case-insensitively and are stored upper case, ASCII only (rule 22). */
export const normalizeCurrency = (c: string): string => asciiUpper(c)

/**
 * AIP-74 rule 22, the one normalisation of an asset ref, in this order: (1) the `aip://49/` prefix, recognised in lower
 * case only (`AIP://49/USD` and any other scheme fail the pattern), is removed; (2) the rest is put in upper case, ASCII
 * only; (3) the result must fully match `^[A-Z0-9][A-Z0-9_]{1,79}$` (the pattern of AIP-49 `ASSET.schema.json`, no
 * trailing newline). Answers `null` for any other ref: the parser rejects it. Case never tells two assets apart.
 */
const ASSET_PATTERN = /^[A-Z0-9][A-Z0-9_]{1,79}$/
export function canonicalAssetRef(ref: string): string | null {
  const bare = asciiUpper(ref.startsWith("aip://49/") ? ref.slice("aip://49/".length) : ref)
  return ASSET_PATTERN.test(bare) && !bare.includes("\n") ? bare : null
}

/** A fiat reference has the fiat form of rule 22 (AIP-74 schema `fiatRef`): `usd` and `aip://49/usd` are fiat, `uſd` is not a ref at all. */
export const isFiatRef = (ref: string): boolean => hasFiatForm(ref)

/**
 * AIP-74 rule 22, "Fiat form": a ref is fiat if, after normalisation (the `aip://49/` prefix removed, upper-case), it is
 * exactly three letters A-Z. A test of form, no ISO 4217 list: `XXX`, `XAU` and unlisted codes are fiat, `XP`, `G3M` and
 * `APP_CREDITS` are not. The parser, the store (`normalizeLimitAsset` applies the same form) and the host use this one test.
 */
export const hasFiatForm = (ref: string): boolean => /^[A-Z]{3}$/.test(canonicalAssetRef(ref) ?? "")

/** Fiat default partition, implicit in a manifest (AIP-74 assets). */
export const fiatPartition = (currency: string): string => `${normalizeCurrency(currency)}:default`

/** Currencies with no minor unit, or three. Everything else has two. */
const ZERO_DECIMALS = new Set(["BIF", "CLP", "DJF", "GNF", "ISK", "JPY", "KMF", "KRW", "PYG", "RWF", "UGX", "VND", "VUV", "XAF", "XOF", "XPF"])
const THREE_DECIMALS = new Set(["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"])
export const fiatDecimals = (currency: string): number => {
  const c = normalizeCurrency(currency)
  return ZERO_DECIMALS.has(c) ? 0 : THREE_DECIMALS.has(c) ? 3 : 2
}

/** The AIP-49 declaration of a fiat asset referenced by `{ ref: aip://49/EUR }`. */
export function fiatDeclaration(ref: string): AssetDeclaration {
  const code = canonicalAssetRef(ref) ?? normalizeRef(ref)
  return {
    ref: code,
    name: code,
    symbol: code,
    decimals: fiatDecimals(code),
    standard: "iso4217",
    // Fiat only leaves the journal by a rail refund (rule 6); nothing spends it.
    ruleSet: { settleOut: "stripe", spendableOn: [], convertEdges: [], transfer: "none" },
    partitions: [{ id: fiatPartition(code), asset: code, restriction: [] }],
  } as unknown as AssetDeclaration
}

const DURATION_RE = /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/

/**
 * `at` plus an ISO 8601 duration, in UTC. Years and months are calendar
 * arithmetic with the day clamped to the target month; the rest is exact.
 */
export function addDuration(at: number, iso: string): number {
  const m = DURATION_RE.exec(iso)
  if (!m) throw new Error(`invalid ISO 8601 duration '${iso}'`)
  const [y, mo, w, d, h, mi, s] = m.slice(1).map(v => (v === undefined ? 0 : Number(v)))
  let t = addMonthsUtc(at, (y ?? 0) * 12 + (mo ?? 0))
  t += ((w ?? 0) * 7 + (d ?? 0)) * 86_400_000 + (h ?? 0) * 3_600_000 + (mi ?? 0) * 60_000 + (s ?? 0) * 1000
  return t
}

/** `at` plus calendar months in UTC, the day clamped to the target month's length. */
export function addMonthsUtc(at: number, months: number): number {
  if (months === 0) return at
  const d = new Date(at)
  const total = d.getUTCFullYear() * 12 + d.getUTCMonth() + months
  const year = Math.floor(total / 12)
  const month = total - year * 12
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
  return Date.UTC(year, month, Math.min(d.getUTCDate(), last), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds())
}

/**
 * Rule 9: `out = floor(in x ratio x 10^(decimals(to) - decimals(from)))`, in
 * minor units, on the exact decimal of `ratio` (E7): no epsilon, one floor.
 */
export function convertMinor(inMinor: number, ratio: number, fromDecimals: number, toDecimals: number): number {
  const d = decimalOfNumber(ratio)
  if (d === null) throw new Error(`convertMinor: '${ratio}' is not a valid ratio`)
  return convertMinorExact(inMinor, d, fromDecimals, toDecimals)
}
