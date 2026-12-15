import type { IncomingMessage } from "node:http"

/** True when the request's content-type is `application/json` or a `+json`
 *  type (parameters such as `; charset=utf-8` ignored). */
export function isJsonContentType(req: IncomingMessage): boolean {
  const raw = req.headers["content-type"]
  if (typeof raw !== "string") return false
  const type = (raw.split(";")[0] ?? "").trim().toLowerCase()
  return type === "application/json" || type.endsWith("+json")
}
