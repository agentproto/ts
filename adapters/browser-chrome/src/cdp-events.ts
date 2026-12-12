import { z } from "zod"

/** Schemas for the CDP events the driver tracks, parsed at the websocket boundary. */
const headers = z.record(z.string(), z.string())

export const requestWillBeSent = z.object({
  requestId: z.string(),
  loaderId: z.string().optional(),
  request: z.object({ url: z.string(), method: z.string(), headers }),
  type: z.string().optional(),
  timestamp: z.number(),
  wallTime: z.number(),
})

export const responseReceived = z.object({
  requestId: z.string(),
  response: z.object({
    status: z.number(),
    statusText: z.string().default(""),
    headers,
    fromDiskCache: z.boolean().optional(),
  }),
})

export const loadingFinished = z.object({ requestId: z.string(), timestamp: z.number() })

export const frameNavigated = z.object({
  frame: z.object({ parentId: z.string().optional(), loaderId: z.string(), url: z.string().optional() }),
})
