import { expect, it } from "vitest"
import { localServiceSettings } from "../index.js"

it("names the proxies and model addresses that are on this machine, and nothing else", () => {
  const local = {
    HTTPS_PROXY: "http://user:secret@127.0.0.1:1", http_proxy: "localhost:3128", ALL_PROXY: "socks5h://[::1]:1080", ANTHROPIC_BASE_URL: "http://127.0.0.1:4000",
    OPENAI_API_BASE: "http://0.0.0.0:4000/v1", OLLAMA_HOST: "127.0.0.1:11434", AZURE_OPENAI_ENDPOINT: "https://model.localhost",
  }
  const other = {
    NO_PROXY: "localhost:80", no_proxy: "127.0.0.1:80", HTTP_PROXY: "http://proxy.acme.test:3128", OPENAI_BASE_URL: "https://api.acme.test/v1", DB_HOST: "localhost:5432",
    OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318", PAGE_URL: "http://localhost:3000", GEMINI_BASE_URL: "", PATH: "/usr/bin", EMPTY: undefined,
  }
  expect(localServiceSettings({ ...local, ...other })).toEqual(Object.keys(local))
})

it.each(["localhost", "127.0.0.1", ":11434", "localhost.:11434", "http://localhost.:11434"])("reads OLLAMA_HOST=%s as this machine", value => {
  expect(localServiceSettings({ OLLAMA_HOST: value })).toEqual(["OLLAMA_HOST"])
})

it("leaves a model served elsewhere alone, and a proxy variable that holds no address", () => {
  expect(localServiceSettings({ OLLAMA_HOST: "models.acme.test", USE_PROXY: "0" })).toEqual([])
})
