// Inventory page summary (Dec 2026).
// Every stock change rebuilds the Inventory page once per person viewing it. Each rebuild used to read every product
// and size (with their big website data, ~4 s) and every stock row, so a few viewers at once overloaded the server.
// invMeta keeps one small row per product: its name and on/off, and per size the SKU, label, prices, on/off and the
// stock at each location that holds any. Rows are updated in the same transaction as every product, size or stock
// change (triggers in convex/functions.ts and convex/metaWrap.ts), so they are never behind; the page then reads only
// these ~900 rows. An hourly check (convex/invMetaJobs.ts) rebuilds rows from the real tables and logs any fix.
// Kill switch: delete the cache row with key INV_META_READY and the page goes back to reading the tables directly.
import type { GenericMutationCtx } from "convex/server"
import type { DataModel, Doc, Id } from "./_generated/dataModel"
import { variantLabel } from "./variantLabel"

export const INV_META_READY = "invMeta:ready:v2"
export const INV_META_CHECK = "invMeta:lastCheck"

type Ctx = Pick<GenericMutationCtx<DataModel>, "db">
export type InvMetaVariant = Doc<"invMeta">["v"][number]
export type InvMetaStock = NonNullable<InvMetaVariant["s"]>[number]

// fake pairs inside Available (same rule as fakeOf in convex/stockCheck.ts, copied to avoid an import loop)
const fakeOf = (s: { available: number; virtual?: number }) => Math.min(Math.max(0, s.available), Math.max(0, s.virtual ?? 0))

export function metaStock(rows: Doc<"stock">[]): InvMetaStock[] {
  return rows
    .filter((r) => r.available || r.processing || r.inTransit || r.returning || r.damaged)
    .map((r) => ({ l: r.locationId, a: r.available, p: r.processing, t: r.inTransit, r: r.returning, d: r.damaged, f: fakeOf(r) }))
    .sort((x, y) => (x.l < y.l ? -1 : x.l > y.l ? 1 : 0))
}

export function metaVariant(vr: Doc<"variants">, stock: Doc<"stock">[]): InvMetaVariant {
  return { id: vr._id, ct: vr._creationTime, sku: vr.sku, label: variantLabel(vr), price: vr.price, cost: vr.purchasePrice, active: vr.active, s: metaStock(stock) }
}

const sameStock = (a: InvMetaStock, b: InvMetaStock) => a.l === b.l && a.a === b.a && a.p === b.p && a.t === b.t && a.r === b.r && a.d === b.d && a.f === b.f

// Field-by-field, so key order (which storage may change) never counts as a difference.
export function sameMetaVariant(a: InvMetaVariant, b: InvMetaVariant): boolean {
  const sa = a.s ?? [], sb = b.s ?? []
  return a.id === b.id && a.ct === b.ct && a.sku === b.sku && a.label === b.label && a.price === b.price && a.cost === b.cost && a.active === b.active
    && !!a.s === !!b.s && sa.length === sb.length && sa.every((x, i) => sameStock(x, sb[i]))
}

export function metaGone(p: Doc<"products"> | null): boolean {
  return !p || !!p.deletedAt || p.active === false
}

const stockOf = (ctx: Ctx, variantId: Id<"variants">) => ctx.db.query("stock").withIndex("by_variant", (q) => q.eq("variantId", variantId)).collect()

// Rebuild one product's summary row from the real tables. Writes only when something changed. Returns true if it wrote.
export async function syncInvMeta(ctx: Ctx, productId: Id<"products">): Promise<boolean> {
  const p = await ctx.db.get(productId)
  const vars = await ctx.db.query("variants").withIndex("by_product", (q) => q.eq("productId", productId)).collect()
  const existing = await ctx.db.query("invMeta").withIndex("by_product", (q) => q.eq("productId", productId)).unique()
  if (!p && vars.length === 0) {
    if (existing) { await ctx.db.delete(existing._id); return true }
    return false
  }
  const v: InvMetaVariant[] = []
  for (const vr of vars) v.push(metaVariant(vr, await stockOf(ctx, vr._id)))
  v.sort((a, b) => a.ct - b.ct)
  const next = { productId, name: p?.name ?? "", gone: metaGone(p), v }
  if (existing) {
    const same = existing.name === next.name && existing.gone === next.gone && existing.v.length === v.length && existing.v.every((x, i) => sameMetaVariant(x, v[i]))
    if (same) return false
    await ctx.db.replace(existing._id, next)
    return true
  }
  await ctx.db.insert("invMeta", next)
  return true
}

type Change<T> = { oldDoc: T | null; newDoc: T | null }

export async function invMetaProductTrigger(ctx: Ctx, ch: Change<Doc<"products">> & { id: Id<"products"> }) {
  const a = ch.oldDoc, b = ch.newDoc
  if (a && b && a.name === b.name && metaGone(a) === metaGone(b)) return
  await syncInvMeta(ctx, ch.id)
}

export async function invMetaVariantTrigger(ctx: Ctx, ch: Change<Doc<"variants">>) {
  const a = ch.oldDoc, b = ch.newDoc
  if (a && b && a.productId === b.productId && sameMetaVariant(metaVariant(a, []), metaVariant(b, []))) return
  const ids = new Set<Id<"products">>()
  if (a) ids.add(a.productId)
  if (b) ids.add(b.productId)
  for (const id of ids) await syncInvMeta(ctx, id)
}

// A stock row changed: refresh just that size's stock in its product's row (a full rebuild if the row is missing).
export async function invMetaStockTrigger(ctx: Ctx, ch: Change<Doc<"stock">>) {
  const a = ch.oldDoc, b = ch.newDoc
  if (a && b && a.variantId === b.variantId && sameStock(metaStock([a])[0] ?? ZERO(a.locationId), metaStock([b])[0] ?? ZERO(b.locationId))) return
  const ids = new Set<Id<"variants">>()
  if (a) ids.add(a.variantId)
  if (b) ids.add(b.variantId)
  for (const variantId of ids) {
    const vr = await ctx.db.get(variantId)
    if (!vr) continue // stock of a deleted size is never listed
    const row = await ctx.db.query("invMeta").withIndex("by_product", (q) => q.eq("productId", vr.productId)).unique()
    const i = row ? row.v.findIndex((x) => x.id === variantId) : -1
    if (!row || i < 0) { await syncInvMeta(ctx, vr.productId); continue }
    const entry = metaVariant(vr, await stockOf(ctx, variantId))
    if (sameMetaVariant(row.v[i], entry)) continue
    const v = row.v.slice()
    v[i] = entry
    await ctx.db.patch(row._id, { v })
  }
}
const ZERO = (l: Id<"locations">): InvMetaStock => ({ l, a: 0, p: 0, t: 0, r: 0, d: 0, f: 0 })

// Register the triggers on a convex-helpers Triggers instance.
export function registerInvMeta(triggers: { register: (table: any, fn: any) => void }) {
  triggers.register("products", invMetaProductTrigger)
  triggers.register("variants", invMetaVariantTrigger)
  triggers.register("stock", invMetaStockTrigger)
}
