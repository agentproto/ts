/** Subjects of a call: other targets it touches, computed by the daemon, recorded once. */

/** Trimmed, deduplicated, and without the `target` itself, in the order given. */
export function normalizeSubjects(target: string | undefined, subjects: readonly string[] | undefined): string[] {
  const out: string[] = []
  for (const raw of subjects ?? []) {
    const subject = raw.trim()
    if (subject === "" || subject === target || out.includes(subject)) continue
    out.push(subject)
  }
  return out
}

/** Every subject the call has now is among the recorded ones. A new subject asks again. */
export function subjectsCovered(recorded: readonly string[] | undefined, current: readonly string[]): boolean {
  const known = recorded ?? []
  return current.every(subject => known.includes(subject))
}
