/**
 * ISO 8601 duration parsing for relative dates ("in three days" is
 * `P3D`). Calendar units are fixed: a month is 30 days, a year 365: a host
 * that needs calendar arithmetic passes an absolute instant instead. The host
 * resolves a relative date from ITS clock at opening; an agent never
 * supplies "now".
 */

const RE = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/

/** Milliseconds for an ISO duration, or `undefined` when it is not one (or
 *  is zero). Years and months are refused on purpose. */
export function parseIsoDurationMs(raw: string): number | undefined {
  const m = RE.exec(raw.trim().toUpperCase())
  if (!m || raw.trim().toUpperCase() === "P" || raw.trim().toUpperCase().endsWith("T")) return undefined
  const [, w, d, h, min, s] = m
  const ms =
    Number(w ?? 0) * 7 * 86_400_000 +
    Number(d ?? 0) * 86_400_000 +
    Number(h ?? 0) * 3_600_000 +
    Number(min ?? 0) * 60_000 +
    Number(s ?? 0) * 1000
  return ms > 0 && Number.isFinite(ms) ? ms : undefined
}
