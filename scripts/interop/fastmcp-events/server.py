"""A small FastMCP server with the Events extension (SEP-3415), for interop tests.

Run: python server.py --port 8765
Event type `tick.demo` takes an optional `group` argument. A source emits one
event per second; the `fire` tool emits one on demand.
"""
import argparse
import asyncio

from pydantic import BaseModel

from fastmcp import FastMCP
from fastmcp_events import EventFeed, EventsExtension

import os
import ssl

_webhooks = None
_auth = None
if os.environ.get("INTEROP_WEBHOOK_CA"):
    # Webhook delivery needs an authenticated caller, an https receiver and (for a
    # loopback receiver) the private-address opt-in: all test-only settings.
    from fastmcp.server.auth.providers.jwt import StaticTokenVerifier
    from fastmcp_events import WebhookDelivery

    _auth = StaticTokenVerifier({"interop-token": {"client_id": "interop", "scopes": []}})
    _webhooks = WebhookDelivery(
        allow_private_addresses=True,
        ssl_context=ssl.create_default_context(cafile=os.environ["INTEROP_WEBHOOK_CA"]),
        interval=1.0,
    )

mcp = FastMCP("interop-events", auth=_auth)
events = EventsExtension(poll_interval_ms=1000, webhooks=_webhooks)
mcp.add_extension(events)


@events.event("tick.demo")
class Tick(BaseModel):
    "A demo tick."

    n: int
    group: str

    def for_subscription(self, group: str | None = None) -> "Tick | None":
        return self if group is None or self.group == group else None


@events.source
async def ticker(feed: EventFeed) -> None:
    n = int(feed.position or 0)
    while True:
        await asyncio.sleep(1)
        n += 1
        await events.emit(Tick(n=n, group="auto"), event_id=f"auto-{n}")
        await feed.save_position(str(n))


@mcp.tool
async def fire(group: str = "manual", n: int = 0) -> str:
    "Emit one tick.demo event now."
    await events.emit(Tick(n=n, group=group), event_id=f"{group}-{n}")
    return "ok"


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8765)
    a = ap.parse_args()
    mcp.run(transport="http", host="127.0.0.1", port=a.port)
