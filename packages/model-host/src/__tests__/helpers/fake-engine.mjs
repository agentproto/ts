// Fake engine binary for tests: serves /v1/models on --port. FAKE_MODE=crash exits at once.
import { createServer } from "node:http"
const port = Number(process.argv[process.argv.indexOf("--port") + 1])
if (process.env.FAKE_MODE === "crash") {
  console.error("fake engine crashing")
  process.exit(3)
}
createServer((req, res) => {
  res.statusCode = req.url === "/v1/models" ? 200 : 404
  res.end("{}")
}).listen(port, "127.0.0.1", () => console.log("fake engine up"))
