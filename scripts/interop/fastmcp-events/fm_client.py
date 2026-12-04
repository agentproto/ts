"""FastMCP Events client checks against any host (our /mcp, or a FastMCP server).

  python fm_client.py --url http://127.0.0.1:18971/mcp --token T --name github.pull_request.synchronize \
      --args '{"repo":"o/r","number":1}' --trigger-cmd 'sh -c "..."  (uses $N)' --settle 20

Prints one JSON line per check; exit 1 if any failed.
"""
import argparse
import asyncio
import json
import os
import subprocess
import sys

from fastmcp import Client
from fastmcp.client.auth import BearerAuth
from fastmcp_events import EventsClientExtension, list_events, poll_events_mcp, subscribe_events

ap = argparse.ArgumentParser()
ap.add_argument("--url", required=True)
ap.add_argument("--token")
ap.add_argument("--name", required=True)
ap.add_argument("--args", default="{}")
ap.add_argument("--trigger-cmd", help="shell command that makes the host produce one event; $N = counter")
ap.add_argument("--settle", type=float, default=3.0, help="seconds a host may need to surface an event")
ap.add_argument("--stream-wait", type=float, default=30.0)
a = ap.parse_args()
ARGS = json.loads(a.args)
results = []


def check(name, ok, detail=None):
    results.append((name, ok))
    print(json.dumps({"check": name, "ok": bool(ok), "detail": detail}, default=str), flush=True)


def trigger(n):
    if a.trigger_cmd:
        subprocess.run(a.trigger_cmd, shell=True, check=True, env={**os.environ, "N": str(n)})


async def main():
    client = Client(a.url, auth=BearerAuth(a.token) if a.token else None, extensions=[EventsClientExtension()])
    async with client:
        listed = await list_events(client)
        entry = next((e for e in listed if e.name == a.name), None)
        check("list", entry is not None, [e.model_dump(by_alias=True, exclude_none=True) for e in listed][:3])
        check("list.delivery", entry is not None and {"poll", "push"} <= set(entry.delivery), entry.delivery if entry else None)

        first = await poll_events_mcp(client, a.name, ARGS)
        check("poll.first-returns-cursor", isinstance(first.cursor, str) and first.events == [], first.model_dump(by_alias=True, exclude_none=True))
        trigger(1)
        await asyncio.sleep(a.settle)
        second = await poll_events_mcp(client, a.name, ARGS, cursor=first.cursor)
        envs = [e.model_dump(by_alias=True, exclude_none=True) for e in second.events]
        check("poll.sees-event", len(second.events) >= 1, {"n": len(second.events), "first": envs[:1], "cursor": second.cursor})
        ids_polled = {e.event_id for e in second.events}

        # push, resumed from the poll cursor: nothing already polled may repeat
        trigger(2)
        got = []
        sub = subscribe_events(client, a.name, ARGS, cursor=second.cursor, delivery="push")
        try:
            async with asyncio.timeout(a.stream_wait):
                async for ev in sub:
                    got.append(ev)
                    break
        except TimeoutError:
            pass
        check("stream.receives-event", len(got) >= 1, [g.model_dump(by_alias=True, exclude_none=True) for g in got[:1]])
        check("cursor.poll-to-stream-no-replay", all(g.event_id not in ids_polled for g in got), {"polled": sorted(ids_polled), "streamed": [g.event_id for g in got]})
        stream_cursor = sub.cursor
        check("stream.cursor-advanced", isinstance(stream_cursor, str) and stream_cursor != second.cursor, {"poll": second.cursor, "stream": stream_cursor})

        # poll from the stream cursor, after one more event
        trigger(3)
        await asyncio.sleep(a.settle)
        third = await poll_events_mcp(client, a.name, ARGS, cursor=stream_cursor)
        streamed = {g.event_id for g in got}
        check("cursor.stream-to-poll", len(third.events) >= 1 and all(e.event_id not in streamed for e in third.events), {"streamed": sorted(streamed), "polled": [e.event_id for e in third.events]})

        # disconnect + resume: reopen push from the last cursor, everything produced meanwhile arrives once
        trigger(4)
        got2 = []
        sub2 = subscribe_events(client, a.name, ARGS, cursor=third.cursor, delivery="push")
        try:
            async with asyncio.timeout(a.stream_wait):
                async for ev in sub2:
                    got2.append(ev)
                    break
        except TimeoutError:
            pass
        seen = {e.event_id for e in third.events} | streamed
        check("resume.after-disconnect", len(got2) >= 1 and all(g.event_id not in seen for g in got2), {"resumed": [g.event_id for g in got2]})

        try:
            await poll_events_mcp(client, "no.such.event", {})
            check("error.unknown-event", False, "no error")
        except Exception as e:  # MCPError
            check("error.unknown-event", getattr(getattr(e, "error", None), "code", None) == -32023, repr(e))
    fails = [n for n, ok in results if not ok]
    print(json.dumps({"summary": {"total": len(results), "failed": fails}}))
    sys.exit(1 if fails else 0)


asyncio.run(main())
