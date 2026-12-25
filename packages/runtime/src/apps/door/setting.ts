/**
 * The operator's setting `apps.door`. Hand-edited, applied on restart. On: the session of an app reaches the daemon through an access
 * of its own, and the other network addresses of this machine are closed to it. Absent or `false`: nothing changes. Anything else reads as on.
 */
export function readDoorSetting(apps: unknown, warn: (line: string) => void = line => console.warn(line)): boolean {
  const raw = apps !== null && typeof apps === "object" ? (apps as Record<string, unknown>).door : undefined
  if (raw === undefined || raw === false) return false
  if (raw !== true) warn("[apps] `apps.door` must be true or false; it is read as true until it is fixed")
  return true
}
