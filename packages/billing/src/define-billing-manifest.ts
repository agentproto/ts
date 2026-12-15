import { createDoctype } from "@agentproto/doctype"
import {
  defineAsset,
  meet,
  verifyNoArbitrage,
  type AssetDeclaration,
  type ConvertEdge,
  type PartitionSpec,
  type Restriction,
} from "@agentproto/wallet"
import { billingFrontmatterSchema } from "./schema.js"
import type { BillingDefinition, Offer, Grant } from "./types.js"
import {
  canonicalAssetRef,
  fiatDeclaration,
  fiatPartition,
  hasFiatForm,
  isFiatRef,
  normalizeCurrency,
  normalizeRef,
} from "./model.js"
import { entryRatio } from "./rate.js"
import { canonical, decimalOfNumber, mul, parseDecimalString, type Decimal } from "./decimal.js"
import { createHash } from "node:crypto"
import { usageProblems } from "./spend/price.js"
import type { UsageConfig } from "./spend/types.js"

/** A conversion with its rate computed (rule 26) and its AIP-49 edge derived. */
export interface DerivedConversion {
  readonly id: string
  readonly from: string
  readonly to: string
  /** Destination major units per source major unit, derived for a fiat `from` (rule 26). */
  readonly ratio: number
  /** The same ratio as an exact decimal string (E7): computed in integers, never from the float. */
  readonly ratioDecimal: string
  readonly fromDecimals: number
  readonly toDecimals: number
  readonly rail?: string
  readonly mintPartition: string
  readonly expires?: { after: string } | { atPeriodEnd: true }
  readonly bonus?: {
    readonly partition: string
    readonly tiers: readonly (readonly [number, number])[]
  }
  readonly capMinor?: { amount: number; windowSec: number }
  readonly enabled: boolean
  /** Restriction tags of the bonus partition: no conversion draws a lot carrying them (rule 12). */
  readonly excludes: readonly string[]
  /** The edge declared on the asset `from`. `excludes` and `capMinor` are carried here, not in the wallet type (see README, wallet gaps). */
  readonly edge: ConvertEdge
}

export interface BillingDerived {
  readonly assets: ReadonlyMap<string, AssetDeclaration>
  readonly partitions: ReadonlyMap<string, PartitionSpec>
  readonly conversions: ReadonlyMap<string, DerivedConversion>
  readonly offers: ReadonlyMap<string, Offer>
  readonly features: ReadonlyMap<string, "boolean" | "credits">
  /** Resolved rate per fx currency, canonical decimal text (E4). The anchor currency is 1 (rule 26). */
  readonly rates: ReadonlyMap<string, string>
  /** `anchor.creditsPerUnit` as canonical decimal text. */
  readonly creditsPerUnit: string
}

/** The validated, normalised manifest plus everything derived from it. */
export type BillingHandle = Readonly<BillingDefinition> & {
  readonly derived: BillingDerived
  /** E4: SHA-256 (hex) of the JCS canonical JSON of `{ currency: canonical rate }` over the resolved fx. Informative. */
  readonly ratesDigest: string
}

export interface DefineBillingManifestOptions {
  /** Vendor strategies this host knows (`x-<vendor>:<name>`). An unknown one is refused (rules 21, 25). */
  strategies?: readonly string[]
  /** Oracle rates by source id, for the no-arbitrage check. An oracle edge with no entry is skipped. */
  oracleRates?: Readonly<Record<string, number>>
  /**
   * E4: rates read by the host (an environment variable, say), by currency code:
   * anchor units per local unit, as DECIMAL STRINGS only. A number or any other
   * type is refused so that no rate passes through a binary float. Resolved once,
   * before the manifest is sealed; a key present in `fx` too wins here.
   */
  fxRates?: Readonly<Record<string, string>>
}

const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k)

/** Reciprocal of a positive decimal, as canonical text: `1 / (int / 10^scale) = 10^scale / int`. Exact when it terminates; non-terminating values are rounded half-up at 18 fractional digits. */
function reciprocalText(cpu: Decimal): string {
  const num = 10n ** BigInt(cpu.scale)
  const den = cpu.int
  if (den === 0n) throw new Error("reciprocal of zero")
  let intPart = num / den
  let rem = num % den
  if (rem === 0n) return intPart.toString()
  const places = 18
  const digits: number[] = []
  let r = rem
  let exact = false
  for (let i = 0; i < places + 1; i++) {
    r *= 10n
    digits.push(Number(r / den))
    r = r % den
    if (r === 0n && i < places) {
      exact = true
      // keep digits produced so far; no rounding needed
      while (digits.length > 1 && digits[digits.length - 1] === 0) digits.pop()
      return `${intPart.toString()}.${digits.join("")}`
    }
  }
  if (!exact && r === 0n) {
    // terminated exactly at places+1 boundary (rare) - last digit is exact
    digits.pop()
    while (digits.length > 1 && digits[digits.length - 1] === 0) digits.pop()
    return `${intPart.toString()}.${digits.join("")}`
  }
  // round half-up
  const guard = digits.pop()!
  if (guard >= 5) {
    let i = digits.length - 1
    while (i >= 0) {
      if (digits[i]! < 9) {
        digits[i] = digits[i]! + 1
        while (digits.length > 1 && digits[digits.length - 1] === 0) digits.pop()
        return `${intPart.toString()}.${digits.join("")}`
      }
      digits[i] = 0
      i--
    }
    // carried into integer part (e.g. 0.999... rounded)
    intPart += 1n
    return intPart.toString()
  }
  while (digits.length > 1 && digits[digits.length - 1] === 0) digits.pop()
  return `${intPart.toString()}.${digits.join("")}`
}

/**
 * E4. Merge `fxRates` into `fx`, once. Pure. Every refusal of the clause is a
 * problem; none is a silent default.
 */
export function resolveFxRates(
  input: BillingDefinition,
  fxRates: Readonly<Record<string, unknown>>,
): { def: BillingDefinition; problems: string[]; exact: Record<string, string> } {
  const exact: Record<string, string> = {}
  const problems: string[] = []
  const def = normalizeManifest(input)
  const anchor = def.anchor.currency
  const fx: Record<string, string> = { ...(def.fx as Record<string, string> | undefined) }
  const used = new Set<string>()
  for (const o of def.offers ?? []) if (typeof o.price.currency === "string") used.add(o.price.currency)
  for (const c of def.conversions ?? []) if (isFiatRef(c.from)) used.add(normalizeRef(c.from))
  const seen = new Map<string, string>()
  for (const [rawKey, raw] of Object.entries(fxRates)) {
    const key = normalizeCurrency(rawKey)
    const w = `fxRates.${rawKey}`
    const prior = seen.get(key)
    if (prior !== undefined) {
      problems.push(`${w}: collides with '${prior}' after normalisation`)
      continue
    }
    seen.set(key, rawKey)
    if (key === anchor) {
      problems.push(`${w}: the anchor currency is 1 by rule 26 and is never written`)
      continue
    }
    if (!hasOwn(fx, key) && !used.has(key)) {
      problems.push(`${w}: used by no offer or fiat conversion and not a key of fx`)
      continue
    }
    const d = typeof raw === "string" ? parseDecimalString(raw) : null
    if (d === null) problems.push(`${w}: must be a decimal string (a number or any other type is refused)`)
    else if (d.int <= 0n) problems.push(`${w}: must be above 0`)
    else {
      // The canonical text is what the engine computes with; `fx` keeps the same canonical text.
      exact[key] = canonical(d)
      fx[key] = canonical(d)
    }
  }
  return { def: { ...def, fx } as BillingDefinition, problems, exact }
}

/** The canonical decimal of a currency's rate in a resolved manifest, or null. */
export function rateDecimal(def: Pick<BillingDefinition, "anchor" | "fx">, currency: string, exact: Readonly<Record<string, string>> = {}): Decimal | null {
  const code = normalizeCurrency(normalizeRef(currency))
  if (code === normalizeCurrency(def.anchor.currency)) return { int: 1n, scale: 0 }
  // A rate the host supplied as text is never read back from its float (E4).
  if (hasOwn(exact, code)) return parseDecimalString(exact[code])
  const v = Object.entries(def.fx ?? {}).find(([k]) => normalizeCurrency(k) === code)?.[1]
  return typeof v === "string" ? parseDecimalString(v) : typeof v === "number" ? decimalOfNumber(v) : null
}

const normalizeTier = <T extends { limits: Record<string, number | "unlimited"> }>(t: T): T => ({
  ...t,
  limits: Object.fromEntries(Object.entries(t.limits).map(([k, v]) => [canonicalAssetRef(k) ?? k, v])),
})

/** Rule 22: refs without `aip://49/`, currency codes upper case. Pure, returns a new object. */
export function normalizeManifest(def: BillingDefinition): BillingDefinition {
  const cur = normalizeCurrency
  // rule 22: the one normalisation of every declared ref (assets, primaryAsset, conversions); a ref that fails it is kept AS WRITTEN so manifestProblems reports the raw value.
  const ref = (r: string): string => canonicalAssetRef(r) ?? r
  const fx = def.fx ? Object.fromEntries(Object.entries(def.fx).map(([k, v]) => [cur(k), v])) : undefined
  return {
    ...def,
    assets: def.assets.map(a => ({ ...a, ref: ref(a.ref) })) as BillingDefinition["assets"],
    primaryAsset: ref(def.primaryAsset),
    anchor: { ...def.anchor, currency: cur(def.anchor.currency) },
    ...(fx ? { fx } : {}),
    conversions: def.conversions?.map(c => ({ ...c, from: ref(c.from), to: ref(c.to) })),
    ...(def.overdraft ? { overdraft: normalizeTier(def.overdraft) } : {}),
    ...(def.usage
      ? {
          usage: {
            ...def.usage,
            categories: def.usage.categories.map(c => (c.cost?.source === "fixed" ? { ...c, cost: { ...c.cost, currency: cur(c.cost.currency) } } : c)),
          },
        }
      : {}),
    offers: def.offers?.map(o => ({ ...o, ...(o.overdraft ? { overdraft: normalizeTier(o.overdraft) } : {}), price: { ...o.price, ...(typeof o.price.currency === "string" ? { currency: cur(o.price.currency) } : {}) } }) as Offer),
  }
}

const periodTokens = (g: Grant): boolean => g.trigger.kind === "cron" || g.trigger.kind === "calendar"

/** Every problem of the manifest, in one list. Rules 10 to 14 and 19 to 25 that are about the document itself. */
export function manifestProblems(input: BillingDefinition, opts: DefineBillingManifestOptions = {}): string[] {
  const def = normalizeManifest(input)
  const out: string[] = []
  const known = new Set(opts.strategies ?? [])
  const refused = (where: string, s: string) => {
    if (!known.has(s)) out.push(`${where}: unknown vendor strategy or model '${s}' (not registered by the host)`)
  }

  // assets and partitions
  const declared = new Map<string, BillingDefinition["assets"][number]>()
  const partitions = new Set<string>()
  for (const a of def.assets) {
    if (declared.has(a.ref)) out.push(`assets: '${a.ref}' is declared twice`)
    declared.set(a.ref, a)
    if (isFiatRef(a.ref)) partitions.add(fiatPartition(a.ref))
    if (canonicalAssetRef(a.ref) === null) out.push(`assets.${a.ref}: not an asset ref (rule 22: upper-case ASCII letters, digits and _, 2 to 80 characters, optional lower-case aip://49/ prefix)`)
    // rule 21: a declared asset whose `standard` is not iso4217 must not have the fiat form (`GEM`), and an iso4217 one must (`EURO`).
    if ("standard" in a) {
      const form = hasFiatForm(a.ref)
      if (a.standard !== "iso4217" && form) out.push(`assets.${a.ref}: an asset of standard ${a.standard} has the fiat form (three letters, rule 22): name it <ORIGIN>_<SYMBOL>`)
      if (a.standard === "iso4217" && !form) out.push(`assets.${a.ref}: an iso4217 asset must have the fiat form (three letters, rule 22)`)
    }
    if ("partitions" in a) {
      for (const p of a.partitions ?? []) {
        if (p.asset !== a.ref) out.push(`assets.${a.ref}: partition '${p.id}' belongs to '${p.asset}'`)
        partitions.add(p.id)
      }
    }
    if ("ruleSet" in a && a.ruleSet.convertEdges.length > 0) {
      out.push(`assets.${a.ref}: convertEdges must be empty, edges come from \`conversions\` (rule 21)`)
    }
    if ("ruleSet" in a && "peg" in a && a.peg !== undefined) {
      out.push(`assets.${a.ref}: no peg is declared, it is derived from \`anchor\` (rules 10, 26)`)
    }
  }
  const assetOk = (r: string) => declared.has(r)
  const partitionOk = (p: string, where: string) => {
    if (!partitions.has(p)) out.push(`${where}: unknown partition '${p}'`)
  }

  const primary = declared.get(def.primaryAsset)
  if (!primary) out.push(`primaryAsset: '${def.primaryAsset}' is not declared`)
  else if (isFiatRef(def.primaryAsset)) out.push("primaryAsset: must not be a fiat asset")
  const anchorCur = def.anchor.currency
  if (!declared.has(anchorCur) || !isFiatRef(anchorCur)) out.push(`anchor: currency '${anchorCur}' is not a declared fiat asset`)
  for (const k of Object.keys(def.fx ?? {})) {
    if (!declared.has(k) || !isFiatRef(k)) out.push(`fx: '${k}' is not a declared fiat asset`)
  }
  for (const p of def.spendOrder ?? []) partitionOk(p, "spendOrder")
  // usage (rules 29 to 32, 35): the checks the JSON Schema cannot express (duplicate ids, at-cost with a floor above 1, a fixed cost in a currency the manifest has no rate for).
  if (def.usage) {
    out.push(...usageProblems(def, def.usage as unknown as UsageConfig).map(p => `usage: ${p}`))
    for (const c of def.usage.categories) if (c.payer?.startsWith("x-")) refused(`usage.categories.${c.id}.payer`, c.payer)
  }
  for (const p of def.transfers?.from ?? []) partitionOk(p, "transfers.from")
  // overdraft (AIP-74 O8): a limit names a declared, non-fiat asset (rules 21, 22: the fiat form, three letters, is refused); the schema already checked the value.
  const overdraftTier = (where: string, tier: { limits: Record<string, number | "unlimited"> } | undefined) => {
    for (const a of Object.keys(tier?.limits ?? {})) {
      // rule 22: one normalisation (prefix in lower case only, ASCII upper case, full match of the AIP-49 pattern); any other ref is rejected.
      const ref = canonicalAssetRef(a)
      if (ref === null) out.push(`${where}: '${a}' is not an asset ref (rule 22: upper-case ASCII letters, digits and _, 2 to 80 characters, optional lower-case aip://49/ prefix)`)
      // rule 21: a debt exists only on an internal asset; the fiat form is a test of form, on the normalised ref.
      else if (hasFiatForm(ref)) out.push(`${where}: '${a}' is a fiat asset (three letters, rule 22), an overdraft limit is refused on it (rule 21)`)
      else if (!declared.has(ref)) out.push(`${where}: unknown asset '${a}' (rule 21)`)
    }
  }
  overdraftTier("overdraft", def.overdraft)
  for (const o of def.offers ?? []) overdraftTier(`offers.${o.id}.overdraft`, o.overdraft)
  // rule 22: two keys of one `limits` map that normalise to the same asset are a duplicate (read on the raw input: normalising merges them).
  const collisions = (where: string, tier: { limits: Record<string, unknown> } | undefined) => {
    const seen = new Set<string>()
    for (const k of Object.keys(tier?.limits ?? {})) {
      const n = canonicalAssetRef(k)
      if (n === null) continue
      if (seen.has(n)) out.push(`${where}: two limits name '${n}' (rule 22)`)
      seen.add(n)
    }
  }
  collisions("overdraft", input.overdraft)
  for (const o of input.offers ?? []) collisions(`offers.${o.id}.overdraft`, o.overdraft)

  const features = new Map((def.features ?? []).map(f => [f.id, f.type]))
  const rails = new Set<string>()
  for (const r of def.rails) {
    if (rails.has(r.id)) out.push(`rails: duplicate id '${r.id}'`)
    rails.add(r.id)
  }

  // payer
  if (def.payer.strategy.startsWith("x-")) refused("payer.strategy", def.payer.strategy)

  // conversions
  const conversions = new Map<string, NonNullable<BillingDefinition["conversions"]>[number]>()
  let anyFiat = false
  for (const c of def.conversions ?? []) {
    const w = `conversions.${c.id}`
    if (conversions.has(c.id)) out.push(`${w}: duplicate id`)
    conversions.set(c.id, c)
    if (!assetOk(c.from)) out.push(`${w}: unknown asset '${c.from}'`)
    if (!assetOk(c.to)) out.push(`${w}: unknown asset '${c.to}'`)
    const fiat = isFiatRef(c.from)
    if (isFiatRef(c.to)) out.push(`${w}: no conversion to fiat, money leaves only by a rail refund (rule 11)`)
    anyFiat ||= fiat
    if (fiat) {
      if (c.to !== def.primaryAsset) out.push(`${w}: a fiat entry must convert into the primary asset (rule 26)`)
      if (entryRatio(def, c.from) === null) out.push(`${w}: currency '${c.from}' is neither the anchor currency nor a key of fx`)
      if (!c.rail) out.push(`${w}: a fiat conversion needs a rail`)
      else if (!rails.has(c.rail)) out.push(`${w}: unknown rail '${c.rail}'`)
    } else {
      if (c.bonus) out.push(`${w}: bonus on a non-fiat conversion (rule 21)`)
    }
    if (c.mint) {
      partitionOk(c.mint.partition, `${w}.mint`)
      if (!c.mint.partition.startsWith(`${c.to}:`)) out.push(`${w}.mint: partition '${c.mint.partition}' is not a partition of '${c.to}'`)
    }
    if (c.bonus) {
      partitionOk(c.bonus.partition, `${w}.bonus`)
      if (!c.bonus.partition.startsWith(`${c.to}:`)) out.push(`${w}.bonus: partition '${c.bonus.partition}' is not a partition of '${c.to}'`)
    }
  }
  if (anyFiat && !def.taxBasis) out.push("taxBasis: required when a conversion starts from fiat (rule 13)")

  // offers
  const offers = new Map<string, Offer>()
  for (const o of def.offers ?? []) {
    const w = `offers.${o.id}`
    if (offers.has(o.id)) out.push(`${w}: duplicate id`)
    offers.set(o.id, o)
    const model = o.price.model
    if (typeof o.price.currency === "string") {
      const cur = o.price.currency
      if (entryRatio(def, cur) === null) out.push(`${w}: currency '${cur}' is neither the anchor currency nor a key of fx (rule 21)`)
    }
    if (model.startsWith("x-")) refused(w, model)
    if (model === "prepaid-pool") {
      const c = o.convert ? conversions.get(o.convert) : undefined
      if (!o.convert) out.push(`${w}: a prepaid-pool offer needs \`convert\``)
      else if (!c) out.push(`${w}: unknown conversion '${o.convert}'`)
      else if ("currency" in o.price && c.from !== o.price.currency) out.push(`${w}: price currency differs from the conversion source '${c.from}'`)
      if (o.includes) out.push(`${w}: includes on a prepaid-pool offer (rule 21)`)
    } else if (o.convert) out.push(`${w}: convert outside prepaid-pool (rule 21)`)
    if (model === "subscription") {
      if (!o.subscription) out.push(`${w}: a subscription offer needs \`subscription\``)
    } else if (o.subscription) out.push(`${w}: subscription block outside the subscription model (rule 21)`)
    for (const i of o.includes ?? []) {
      const t = features.get(i.feature)
      if (t === undefined) out.push(`${w}.includes: unknown feature '${i.feature}'`)
      if ("amountMinor" in i) {
        if (t !== undefined && t !== "credits") out.push(`${w}.includes: feature '${i.feature}' is not a credits feature`)
        partitionOk(i.partition, `${w}.includes`)
        if (primary && !i.partition.startsWith(`${def.primaryAsset}:`)) out.push(`${w}.includes: partition '${i.partition}' is not a partition of the primary asset`)
      } else if (t !== undefined && t !== "boolean") out.push(`${w}.includes: credits feature '${i.feature}' needs amountMinor and partition`)
    }
    for (const r of Object.keys(o.rail ?? {})) if (!rails.has(r)) out.push(`${w}.rail: unknown rail '${r}'`)
  }

  // grants
  const grantIds = new Set<string>()
  for (const g of def.grants ?? []) {
    const w = `grants.${g.id}`
    if (grantIds.has(g.id)) out.push(`${w}: duplicate id`)
    grantIds.add(g.id)
    partitionOk(g.partition, w)
    if (!g.key.includes("{account}")) out.push(`${w}: key '${g.key}' has no {account} (rules 15, 21)`)
    if (periodTokens(g) && !g.key.includes("{period}")) out.push(`${w}: a scheduled grant key needs {period} (rule 21)`)
    for (const p of g.eligible?.plans ?? []) if (p !== "none" && !offers.has(p)) out.push(`${w}.eligible: unknown offer '${p}'`)
    if ("strategy" in g.amount) refused(`${w}.amount`, g.amount.strategy)
  }
  return out
}

/** Build the derived data. Assumes `manifestProblems` found nothing. */
export function deriveManifest(def: BillingDefinition, opts: DefineBillingManifestOptions = {}, exactRates: Readonly<Record<string, string>> = {}): BillingDerived {
  const assets = new Map<string, AssetDeclaration>()
  const partitions = new Map<string, PartitionSpec>()
  const conversions = new Map<string, DerivedConversion>()
  const edgesBySource = new Map<string, ConvertEdge[]>()

  // first pass: raw declarations, to know decimals and partition restrictions
  const raw = new Map<string, AssetDeclaration>()
  for (const a of def.assets) {
    if (isFiatRef(a.ref) && !("name" in a)) raw.set(a.ref, fiatDeclaration(a.ref))
    else raw.set(a.ref, a as unknown as AssetDeclaration)
    for (const p of raw.get(a.ref)?.partitions ?? []) partitions.set(p.id, p)
  }
  const restrictionOf = (p: string): Restriction => partitions.get(p)?.restriction ?? []

  for (const c of def.conversions ?? []) {
    const fromDecl = raw.get(c.from)!
    const toDecl = raw.get(c.to)!
    const fiatRatio = isFiatRef(c.from) ? entryRatio(def, c.from) : null
    if (isFiatRef(c.from) && fiatRatio === null) throw new Error(`conversions.${c.id}: no rate for '${c.from}'`)
    const ratio = isFiatRef(c.from) ? fiatRatio! : c.rate && c.rate.kind === "fixed" ? c.rate.ratio : 0
    const cpu = parseDecimalString(def.anchor.creditsPerUnit)
    const rate = isFiatRef(c.from) ? rateDecimal(def, c.from, exactRates) : null
    if (isFiatRef(c.from) && (cpu === null || rate === null)) throw new Error(`conversions.${c.id}: no rate for '${c.from}'`)
    const exact = isFiatRef(c.from) ? mul(cpu!, rate!) : decimalOfNumber(ratio)
    if (exact === null) throw new Error(`conversions.${c.id}: ratio '${ratio}' is not a finite number`)
    const ratioDecimal = canonical(exact)
    const excludes = c.bonus ? [...restrictionOf(c.bonus.partition)] : []
    const edge: ConvertEdge = {
      to: c.to,
      rate: c.rate && c.rate.kind === "oracle" ? { kind: "oracle", source: c.rate.source } : { kind: "fixed", ratio },
      addsRestriction: [] as Restriction,
      ...(c.capMinor ? { cap: { amount: c.capMinor.amount, windowSec: c.capMinor.windowSec } } : {}),
    }
    conversions.set(c.id, {
      id: c.id,
      from: c.from,
      to: c.to,
      ratio,
      ratioDecimal,
      fromDecimals: fromDecl.decimals,
      toDecimals: toDecl.decimals,
      ...(c.rail ? { rail: c.rail } : {}),
      mintPartition: c.mint.partition,
      ...(c.mint.expires ? { expires: c.mint.expires } : {}),
      ...(c.bonus ? { bonus: { partition: c.bonus.partition, tiers: c.bonus.tiers as unknown as [number, number][] } } : {}),
      ...(c.capMinor ? { capMinor: c.capMinor } : {}),
      enabled: c.enabled ?? true,
      excludes,
      edge,
    })
    edgesBySource.set(c.from, [...(edgesBySource.get(c.from) ?? []), edge])
  }

  const credits = def.primaryAsset
  const cpu = parseDecimalString(def.anchor.creditsPerUnit)
  if (cpu === null || cpu.int <= 0n) throw new Error("anchor.creditsPerUnit is not a finite positive decimal")
  for (const [ref, decl] of raw) {
    const edges = edgesBySource.get(ref) ?? []
    const pegRate = ref === credits ? reciprocalText(cpu) : undefined
    const withPeg = ref === credits ? { peg: { vs: def.anchor.currency, source: `fixed:${pegRate}` } } : {}
    // defineAsset enforces the AIP-49 structural guards and freezes the result.
    assets.set(
      ref,
      defineAsset({ ...decl, ...withPeg, ruleSet: { ...decl.ruleSet, convertEdges: edges } } as AssetDeclaration),
    )
  }

  const arbitrage = verifyNoArbitrage([...assets.values()], e =>
    e.rate.kind === "fixed" ? e.rate.ratio : (opts.oracleRates?.[e.rate.source] ?? 0),
  )
  if (!arbitrage.ok) {
    throw new Error(`conversions: arbitrage cycle ${arbitrage.cycle?.join(" -> ")} (rule 14)`)
  }

  const offers = new Map<string, Offer>((def.offers ?? []).map(o => [o.id, o]))
  const features = new Map<string, "boolean" | "credits">((def.features ?? []).map(f => [f.id, f.type]))
  const rates = new Map<string, string>()
  for (const k of Object.keys(def.fx ?? {})) {
    const d = rateDecimal(def, k, exactRates)
    if (d) rates.set(normalizeCurrency(k), canonical(d))
  }
  const cpuDecimal = parseDecimalString(def.anchor.creditsPerUnit)
  if (cpuDecimal === null) throw new Error("anchor.creditsPerUnit is not a finite number")
  const creditsPerUnit = canonical(cpuDecimal)
  return { assets, partitions, conversions, offers, features, rates, creditsPerUnit }
}

/**
 * AIP-74 reference constructor `defineBillingManifest`.
 *
 * Built on `createDoctype`, like every AIP defineX. Field-level validation is
 * the zod schema derived from `BILLING.schema.json` (`./schema.ts`), the same
 * one the `BILLING.md` path runs, so a TypeScript-authored manifest fails with
 * the diagnostic of a malformed file. The cross-reference rules of AIP-74 rule
 * 21 and the arbitrage check of rule 14 then run on the normalised document.
 */
export function defineBillingManifest(input: BillingDefinition, opts: DefineBillingManifestOptions = {}): BillingHandle {
  // E4: resolve the host's rates first, so rule 21 reads the merged fx. A shape the file check refuses is left to it.
  let def = input
  let exactRates: Record<string, string> = {}
  if (opts.fxRates !== undefined) {
    if (!billingFrontmatterSchema.safeParse(input).success) {
      // fall through: the doctype validation reports the shape
    } else {
      const r = resolveFxRates(input, opts.fxRates)
      if (r.problems.length > 0) throw new Error(`defineBillingManifest (AIP-74): ${r.problems.join("; ")}`)
      def = r.def
      exactRates = r.exact
    }
  }
  return createDoctype<BillingDefinition, BillingHandle>({
    aip: 74,
    name: "billingManifest",
    readIdentity: d => d.name,
    readDescription: d => d.title,
    validate(d) {
      const shape = billingFrontmatterSchema.safeParse(d)
      if (!shape.success) {
        throw new Error(
          `defineBillingManifest (AIP-74): ${shape.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
        )
      }
      // Cross-field rules of the JSON Schema (if/then) and rule 21 are not zod-shaped.
      const problems = manifestProblems(d, opts)
      if (problems.length > 0) throw new Error(`defineBillingManifest (AIP-74): ${problems.join("; ")}`)
    },
    build(d) {
      const normalized = normalizeManifest(d)
      const frozen = normalized.fx ? { ...normalized, fx: Object.freeze({ ...normalized.fx }) } : normalized
      const derived = deriveManifest(frozen, opts, exactRates)
      // JCS of a flat object of strings: keys in code-unit order, no blanks.
      const jcs = JSON.stringify(Object.fromEntries([...derived.rates].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))))
      const ratesDigest = createHash("sha256").update(jcs).digest("hex")
      return { ...frozen, derived, ratesDigest } as BillingHandle
    },
  })(def)
}
