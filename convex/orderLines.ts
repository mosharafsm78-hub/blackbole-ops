// Orders of one size, all time (Dec 28 2026).
// The product page lists the orders that hold one size. It used to read the newest 500 orders and keep those with that
// size: at ~100 orders a day that is only the last 4-5 days, so older orders dropped off the page (the team: "it used
// to show all orders, now it doesn't"). orderLines keeps one tiny row per size per order, written in the same
// transaction as every order change (same triggers as convex/orderFind.ts), so the page reads exactly that size's
// orders through an index, however old. Backfill: orderLinesJobs (one-time job), then cache key ORDER_LINES_READY
// switches the page over. Until then the page reads as before.
import type { GenericMutationCtx, GenericQueryCtx } from "convex/server"
import type { DataModel, Doc, Id } from "./_generated/dataModel"

export const ORDER_LINES_READY = "orderLines:ready:v1"

type MCtx = Pick<GenericMutationCtx<DataModel>, "db">
type QCtx = Pick<GenericQueryCtx<DataModel>, "db">

type Line = { variantId?: Id<"variants">; sku: string; qty: number }

/** One line per size (variant, or upper-case SKU when the item has no variant), quantities added up. */
export function linesOf(o: Doc<"orders">): Line[] {
  const m = new Map<string, Line>()
  for (const i of o.items ?? []) {
    const sku = (i.sku ?? "").trim().toUpperCase()
    const key = i.variantId ? `v:${i.variantId}` : `s:${sku}`
    const cur = m.get(key)
    if (cur) cur.qty += i.qty
    else m.set(key, { variantId: i.variantId, sku, qty: i.qty })
  }
  return [...m.values()].sort((a, b) => `${a.variantId ?? ""}|${a.sku}`.localeCompare(`${b.variantId ?? ""}|${b.sku}`))
}

const keyOf = (r: { variantId?: Id<"variants">; sku: string; qty: number; createdAt: number; d?: boolean }) =>
  `${r.variantId ?? ""}|${r.sku}|${r.qty}|${r.createdAt}|${r.d ? 1 : 0}`

/** Bring one order's rows in step with the order. Writes only when something changed. Returns true if it wrote. */
export async function syncOrderLines(ctx: MCtx, orderId: Id<"orders">, order?: Doc<"orders"> | null): Promise<boolean> {
  const o = order === undefined ? await ctx.db.get(orderId) : order
  const rows = await ctx.db.query("orderLines").withIndex("by_order", (q) => q.eq("orderId", orderId)).collect()
  const want = o ? linesOf(o).map((l) => ({ ...l, createdAt: o.createdAt, d: o.deletedAt ? true : undefined })) : []
  const have = rows.map(keyOf).sort()
  const next = want.map(keyOf).sort()
  if (have.length === next.length && have.every((k, i) => k === next[i])) return false
  for (const r of rows) await ctx.db.delete(r._id)
  for (const l of want) {
    const row: { orderId: Id<"orders">; sku: string; qty: number; createdAt: number; variantId?: Id<"variants">; d?: boolean } = { orderId, sku: l.sku, qty: l.qty, createdAt: l.createdAt }
    if (l.variantId) row.variantId = l.variantId
    if (l.d) row.d = true
    await ctx.db.insert("orderLines", row)
  }
  return true
}

type Change<T> = { id: Id<"orders">; oldDoc: T | null; newDoc: T | null }

export async function orderLinesTrigger(ctx: MCtx, ch: Change<Doc<"orders">>) {
  const a = ch.oldDoc, b = ch.newDoc
  if (a && b && a.createdAt === b.createdAt && !!a.deletedAt === !!b.deletedAt && JSON.stringify(linesOf(a)) === JSON.stringify(linesOf(b))) return
  await syncOrderLines(ctx, ch.id, b)
}

export async function orderLinesReady(ctx: QCtx): Promise<boolean> {
  return !!(await ctx.db.query("cache").withIndex("by_key", (q) => q.eq("key", ORDER_LINES_READY)).unique())
}

/** Every order that holds this size (by variant, or by SKU for old lines with no variant), newest first, up to `max`.
 *  `more` is true when there are more than `max`. */
export async function ordersOfVariant(ctx: QCtx, variantId: Id<"variants">, sku: string, max: number) {
  const byVar = await ctx.db.query("orderLines").withIndex("by_variant", (q) => q.eq("variantId", variantId)).order("desc").take(max + 1)
  const bySku = sku ? await ctx.db.query("orderLines").withIndex("by_sku", (q) => q.eq("sku", sku.trim().toUpperCase())).order("desc").take(max + 1) : []
  const seen = new Map<string, { orderId: Id<"orders">; createdAt: number; qty: number }>()
  for (const r of [...byVar, ...bySku.filter((r) => !r.variantId)]) {
    if (r.d) continue
    const k = r.orderId as string
    const cur = seen.get(k)
    if (cur) cur.qty += r.qty
    else seen.set(k, { orderId: r.orderId, createdAt: r.createdAt, qty: r.qty })
  }
  const all = [...seen.values()].sort((a, b) => b.createdAt - a.createdAt)
  return { rows: all.slice(0, max), more: all.length > max || byVar.length > max || bySku.length > max }
}
