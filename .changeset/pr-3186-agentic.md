---
"@agentproto/runtime": patch
---

Add an opt-in cross-implementation interop check of the MCP Events extension (SEP-3415 / AIP-76): a raw 2026-07-28 JSON-RPC client (`probe.mjs`) against a FastMCP server, plus a FastMCP client (`fm_client.py`) against the daemon's `/mcp`. Test-only; skipped unless `FASTMCP_EVENTS_PYTHON` points at a Python with `fastmcp_events` installed.
