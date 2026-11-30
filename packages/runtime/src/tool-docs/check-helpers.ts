/**
 * Pure helpers shared by the two engines that check the tool docs and the
 * hand-written skills against the real tool surface (the runtime docs test and
 * the skill pack test).
 */

type Json = Record<string, unknown>
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v)

/**
 * A field is deprecated when its description contains "deprecated" (any case),
 * except where the word is followed by a backticked identifier
 * (`deprecated \`adapter\``): that names ANOTHER field.
 */
export function isDeprecatedDescription(description: unknown): boolean {
  return /deprecated(?!\s*`[^`]+`)/i.test(String(description ?? ""))
}

/** Key paths of `args` missing from `parsed` (zod strips unknown keys without an error). */
export function missingKeys(args: unknown, parsed: unknown, path = ""): string[] {
  if (Array.isArray(args)) {
    return args.flatMap((item, i) =>
      missingKeys(item, Array.isArray(parsed) ? parsed[i] : undefined, `${path}[${i}]`),
    )
  }
  if (!isObj(args)) return []
  const out: string[] = []
  for (const [key, value] of Object.entries(args)) {
    const at = path ? `${path}.${key}` : key
    if (!isObj(parsed) || !(key in parsed)) out.push(at)
    else out.push(...missingKeys(value, parsed[key], at))
  }
  return out
}
