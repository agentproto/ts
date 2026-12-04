#!/usr/bin/env node
// Minimal Standard Webhooks receiver over https for Events interop checks.
//   node webhook-receiver.mjs --port 9443 --key key.pem --cert cert.pem --secret whsec_... --out received.jsonl
// Echoes the verification challenge, verifies every signature (HMAC-SHA256, v1,), appends each
// delivered body to --out as {headers, body, signatureOk}.
import { createServer } from "node:https"
import { createHmac, timingSafeEqual } from "node:crypto"
import { readFileSync, appendFileSync } from "node:fs"
const argv = process.argv.slice(2)
const opt = k => argv[argv.indexOf(`--${k}`) + 1]
const secret = opt("secret")
const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64")
const verify = (headers, raw) => {
  const id = headers["webhook-id"], ts = headers["webhook-timestamp"], sig = headers["webhook-signature"]
  if (!id || !ts || !sig) return false
  const mac = createHmac("sha256", key).update(`${id}.${ts}.${raw}`).digest("base64")
  return sig.split(" ").some(s => {
    const [v, b] = s.split(",")
    return v === "v1" && b && b.length === mac.length && timingSafeEqual(Buffer.from(b), Buffer.from(mac))
  })
}
createServer({ key: readFileSync(opt("key")), cert: readFileSync(opt("cert")) }, (req, res) => {
  let raw = ""
  req.on("data", c => (raw += c))
  req.on("end", () => {
    const body = JSON.parse(raw || "{}")
    const signatureOk = verify(req.headers, raw)
    appendFileSync(opt("out"), JSON.stringify({ headers: req.headers, body, signatureOk }) + "\n")
    res.setHeader("content-type", "application/json")
    if (body.type === "verification") return res.end(JSON.stringify({ challenge: body.challenge }))
    res.end("{}")
  })
}).listen(Number(opt("port")), "127.0.0.1", () => console.log("receiver listening"))
