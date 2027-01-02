/**
 * The scope a queued card belongs to: its bot and its chat.
 *
 * A card is a `messageId` in a chat, sent by one bot. The file that survives a restart used to keep only the number, so a
 * daemon whose bot alias or chat id had changed since would edit whatever message carried that number in the NEW chat — the
 * old card's text, arguments included, landing in a conversation that never had it — and strip that message's buttons. A card
 * whose scope does not match, or that carries no scope at all, is never modified.
 */

import { describe, expect, it } from "vitest"

import { createPermissionTelegramBridge } from "../permission-bridge.js"

const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

interface Queued {
  cards: unknown[]
}

/** Pending permission the fake registry holds, and the note is what a card would reveal if it were edited elsewhere. */
const PARKED = {
  id: "a",
  sessionId: "s",
  toolName: "mcp_imported_call",
  text: "?",
  rawInput: { alias: "srv", args: { note: "PRIVATE-CONTENT" } },
}

function bridge(file: Queued, alias: string, chatId: string, inbox: unknown[]) {
  const sent: Array<{ url: string; body: { text?: string; reply_markup?: unknown } }> = []
  const decided: string[] = []
  const instance = createPermissionTelegramBridge({
    events: { onAny: () => () => {} } as never,
    registry: {
      listPendingPermissions: () => [...inbox],
      respondPermission: async (id: string) => {
        decided.push(id)
        return { ok: true }
      },
    } as never,
    telegramCreds: { read: async (requested: string) => ({ token: `BOT-${requested}` }) } as never,
    alias,
    chatId,
    allowedUserIds: ["42"],
    reconcileMs: 0,
    onError: () => {},
    cards: {
      load: async () => [...(file.cards as never[])],
      save: async (next: unknown) => {
        file.cards = JSON.parse(JSON.stringify(next))
      },
    },
    fetchImpl: (async (url: string, init: { body: string }) => {
      sent.push({ url: String(url), body: JSON.parse(init.body) })
      return new Response('{"ok":true,"result":{"message_id":7}}')
    }) as never,
  })
  return {
    instance,
    decided,
    edits: () => sent.filter(s => s.url.endsWith("editMessageText")),
  }
}

/** One card announced by one bot in one chat, then a restart under another bot or another chat. */
async function restartAfter(alias: string, chatId: string) {
  const file: Queued = { cards: [] }
  const first = bridge(file, "bot1", "100", [PARKED])
  first.instance.start()
  await first.instance.announce("a")
  first.instance.stop()
  const second = bridge(file, alias, chatId, [])
  second.instance.start()
  await wait(60)
  second.instance.stop()
  return { ...second, file }
}

describe("a card remembered across a restart", () => {
  it("is closed when the same bot and the same chat come back", async () => {
    expect((await restartAfter("bot1", "100")).edits()).toHaveLength(1)
  })

  it("is never touched when the chat changed", async () => {
    expect((await restartAfter("bot1", "200")).edits()).toEqual([])
  })

  it("is never touched when the bot changed", async () => {
    expect((await restartAfter("bot2", "100")).edits()).toEqual([])
  })

  it("closing it decides nothing and only adds the closing line", async () => {
    const after = await restartAfter("bot1", "100")
    expect(after.decided).toEqual([])
    const body = after.edits()[0]!.body
    expect(body.reply_markup).toEqual({ inline_keyboard: [] })
    expect(body.text!.split("\n\n").at(-1)).toMatch(/No longer pending|Expired or cancelled/)
  })

  it("closes the card that is over, and leaves the one still waiting alone", async () => {
    const inbox: unknown[] = [PARKED, { ...PARKED, id: "b" }]
    const one = bridge({ cards: [] }, "bot1", "100", inbox)
    await one.instance.announce("a")
    await one.instance.announce("b")
    inbox.shift()
    await one.instance.reconcile()
    expect(one.edits()).toHaveLength(1)
  })
})
