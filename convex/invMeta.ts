// Inventory page summary (Dec 2026).
// The Inventory page needs only a few fields from products and sizes (name, SKU, size label, prices, on/off), but
// the full product rows carry big website data, so reading them all took ~4 s on every rebuild. Every stock change
// rebuilds the page once per person viewing it, so a few viewers at once overloaded the server.
// invMeta keeps one small row per product with just those fields. It is updated in the same transaction as every
// product or size change (triggers in convex/functions.ts and convex/metaWrap.ts), so it is never behind.
// An hourly check (convex/invMetaJobs.ts) rebuilds rows from the real tables and logs anything it had to fix.
// Kill switch: delete the cache row with key INV_META_READY and the page goes back to reading products directly.
import type { GenericMutationCtx } from "convex/server"
import type { DataModel, Doc, Id } from "./_generated/dataModel"
import { variantLabel } from "./variantLabel"

export const INV_META_READY = "invMeta:ready"
export const INV_META_CHECK = "invMeta:lastCheck"

type Ctx = Pick<GenericMutationCtx<DataModel>, "db">
export type InvMetaVariant = Doc<"invMeta">["v"][number]

export function metaVariant(vr: Doc<"variants">): InvMetaVariant {
  return { id: vr._id, ct: vr._creationTime, sku: vr.sku, label: variantLabel(vr), price: vr.price, cost: vr.purchasePrice, active: vr.active }
}

// Field-by-field, so key order (which storage may change) never counts as a difference.
export function sameMetaVariant(a: InvMetaVariant, b: InvMetaVariant): boolean {
  return a.id === b.id && a.ct === b.ct && a.sku === b.sku && a.label === b.label && a.price === b.price && a.cost === b.cost && a.active === b.active
}

export function metaGone(p: Doc<"products"> | null): boolean {
  return !p || !!p.deletedAt || p.active === false
}

// Rebuild one product's summary row from the real tables. Writes only when something changed. Returns true if it wrote.
export async function syncInvMeta(ctx: Ctx, productId: Id<"products">): Promise<boolean> {
  const p = await ctx.db.get(productId)
  const vars = await ctx.db.query("variants").withIndex("by_product", (q) => q.eq("productId", productId)).collect()
  const existing = await ctx.db.query("invMeta").withIndex("by_product", (q) => q.eq("productId", productId)).unique()
  if (!p && vars.length === 0) {
    if (existing) { await ctx.db.delete(existing._id); return true }
    return false
  }
  const next = { productId, name: p?.name ?? "", gone: metaGone(p), v: vars.map(metaVariant).sort((a, b) => a.ct - b.ct) }
  if (existing) {
    const same = existing.name === next.name && existing.gone === next.gone && existing.v.length === next.v.length && existing.v.every((x, i) => sameMetaVariant(x, next.v[i]))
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
  if (a && b && a.productId === b.productId && sameMetaVariant(metaVariant(a), metaVariant(b))) return
  const ids = new Set<Id<"products">>()
  if (a) ids.add(a.productId)
  if (b) ids.add(b.productId)
  for (const id of ids) await syncInvMeta(ctx, id)
}

// Register both triggers on a convex-helpers Triggers instance.
export function registerInvMeta(triggers: { register: (table: any, fn: any) => void }) {
  triggers.register("products", invMetaProductTrigger)
  triggers.register("variants", invMetaVariantTrigger)
}
