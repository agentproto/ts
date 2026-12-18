import { TunnelClientError, type TunnelClient } from "@agentproto/pairing"

export async function fetchThroughTunnel(
  client: Pick<TunnelClient, "fetch" | "reconnect">,
  request: Request,
): Promise<Response> {
  try {
    return await client.fetch(request)
  } catch (err) {
    // The channel may close just after a request acquired it. Allow a read
    // to wait for the next channel without replaying a write.
    if (
      request.signal.aborted ||
      (request.method !== "GET" && request.method !== "HEAD") ||
      !(err instanceof TunnelClientError) ||
      (err.code !== "disconnected" && err.code !== "offline")
    ) {
      throw err
    }
    client.reconnect()
    return client.fetch(request)
  }
}
