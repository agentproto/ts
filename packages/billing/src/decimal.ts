/**
 * Exact decimals for rates (AIP-74 E4, E7). A rate is read as text and handled
 * as a scaled BigInt, never as a binary float: the product is computed in
 * integers and the floor is taken once on the exact result.
 */

/** A decimal `int / 10^scale`. */
export interface Decimal {
  readonly int: bigint
  readonly scale: number
}

const PLAIN = /^[0-9]+(\.[0-9]+)?$/

/** Strict decimal string: digits, optional point and digits. No sign, no exponent, no blank. Null otherwise. */
export function parseDecimalString(s: unknown): Decimal | null {
  if (typeof s !== "string" || !PLAIN.test(s)) return null
  const [whole, frac = ""] = s.split(".")
  return { int: BigInt(whole! + frac), scale: frac.length }
}

/** The shortest decimal text of a finite JavaScript number (what a YAML `1.18` reads as), exponent expanded. */
export function decimalOfNumber(n: number): Decimal | null {
  if (!Number.isFinite(n) || n < 0) return null
  const m = /^(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(n))
  if (!m) return null
  const digits = m[1]! + (m[2] ?? "")
  const scale = (m[2]?.length ?? 0) - Number(m[3] ?? 0)
  return scale >= 0 ? { int: BigInt(digits), scale } : { int: BigInt(digits) * 10n ** BigInt(-scale), scale: 0 }
}

export const isPositive = (d: Decimal): boolean => d.int > 0n

/** Canonical text: no exponent, no leading `+`, no trailing zeros after the point, no point when whole. */
export function canonical(d: Decimal): string {
  let { int, scale } = d
  while (scale > 0 && int % 10n === 0n) {
    int /= 10n
    scale--
  }
  const s = int.toString().padStart(scale + 1, "0")
  return scale === 0 ? s : `${s.slice(0, s.length - scale)}.${s.slice(s.length - scale)}`
}

export function mul(a: Decimal, b: Decimal): Decimal {
  return { int: a.int * b.int, scale: a.scale + b.scale }
}

/** `floor(inMinor x ratio x 10^(toDecimals - fromDecimals))`, exact (rule 9, E7). */
export function convertMinorExact(inMinor: number, ratio: Decimal, fromDecimals: number, toDecimals: number): number {
  if (!Number.isSafeInteger(inMinor) || inMinor < 0) throw new Error(`convertMinor: '${inMinor}' is not a non-negative safe integer`)
  const shift = toDecimals - fromDecimals
  let num = BigInt(inMinor) * ratio.int
  let den = 10n ** BigInt(ratio.scale)
  if (shift >= 0) num *= 10n ** BigInt(shift)
  else den *= 10n ** BigInt(-shift)
  const out = num / den
  if (out > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("convertMinor: the result exceeds the safe integer range")
  return Number(out)
}
