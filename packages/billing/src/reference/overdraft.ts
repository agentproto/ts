import { assertAppendAccountLimit, limitWriteAsset, normalizeLimitAsset, type AccountLimit, type AccountLimitEntry, type AppendAccountLimit, type BillingOverdraftStore } from "../ports.js"

/** Reference implementation for tests and hosts without a database. */
export class MemoryOverdraftStore implements BillingOverdraftStore {
  private readonly log = new Map<string, AccountLimitEntry[]>()
  private key(accountId: string, asset: string) { return JSON.stringify([accountId, normalizeLimitAsset(asset)]) }

  async getAccountLimit(accountId: string, asset: string): Promise<AccountLimit | undefined> {
    const list = this.log.get(this.key(accountId, asset))
    return list && list.length > 0 ? list[list.length - 1]!.limit : undefined
  }

  async appendAccountLimit(accountId: string, asset: string, entry: AppendAccountLimit): Promise<AccountLimitEntry> {
    assertAppendAccountLimit(entry)
    asset = limitWriteAsset(asset)
    const k = this.key(accountId, asset)
    const list = this.log.get(k) ?? []
    const row: AccountLimitEntry = {
      accountId, asset: normalizeLimitAsset(asset), seq: list.length + 1, setAt: entry.setAt, setBy: entry.setBy,
      ...(entry.remove === true ? {} : { limit: entry.limit }),
      ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
    }
    this.log.set(k, [...list, row])
    return { ...row }
  }

  async listAccountLimitHistory(accountId: string, asset: string): Promise<AccountLimitEntry[]> {
    return (this.log.get(this.key(accountId, asset)) ?? []).map((e) => ({ ...e }))
  }
}
