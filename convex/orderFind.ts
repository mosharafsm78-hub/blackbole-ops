// Order search helper (Dec 2026).
// The search box looks an order up by phone, invoice, website number and consignment through indexes. When none of
// those match and the term has no space, it falls back to "contains" matching over the newest 1,500 orders: customer
// name contains the term, an item SKU equals it, or the consignment contains it. Reading 1,500 full orders took ~2.5 s
// on the Ops server (and every keystroke of a phone number ran it), so search felt like it took a minute.
// orderFind keeps one tiny row per order with just those fields, written in the same transaction as every order
// change (triggers in convex/functions.ts and convex/metaWrap.ts), so it is never behind. The fallback reads these
// rows instead: same orders, same order, same matches. A nightly check (orderFindJobs) rebuilds rows from the orders
// table and logs any fix. Kill switch: delete the cache row with key ORDER_FIND_READY and search goes back to
// reading the orders table directly.
import type { GenericMutationCtx, GenericQueryCtx } from "convex/server"
import type { DataModel, Doc, Id } from "./_generated/dataModel"
import { orderLinesTrigger } from "./orderLines"

export const ORDER_FIND_READY = "orderFind:ready:v1"
export const ORDER_FIND_CHECK = "orderFind:lastCheck"
export const FIND_WINDOW = 1500
/**
 * Upper end for "every order, newest first" reads on a createdAt index (the year 33658: every real time is below it).
 */
export const ALL_TIME = 1e15
// On the Ops server a newest-first read on an index costs time by the size of its range, not by the rows taken:
// the newest 26 orders over all time take ~0.6 s, over the last hour ~0.1 s. So for small reads, look at the last
// few days first and widen only if they hold fewer rows than wanted. The rows returned are exactly the newest `n`,
// whatever window answers. Big reads (over WINDOW_MAX rows) go straight to the full range, since failed windows
// would cost more than they save.
const WINDOWS_DAYS = [3, 15, 60, 240]
const WINDOW_MAX = 1500

async function newestWindowed<D>(n: number, read: (from: number) => Promise<D[]>): Promise<D[]> {
  if (n <= WINDOW_MAX) {
    const now = Date.now()
    for (const days of WINDOWS_DAYS) {
      const rows = await read(now - days * 86400000)
      if (rows.length >= n) return rows
    }
  }
  return await read(-ALL_TIME)
}

type ByCreatedTable = "orders" | "orderFind" | "customers"
/** The newest `n` rows of a table with a by_created index on createdAt, newest first. */
export async function newestByCreated<T extends ByCreatedTable>(ctx: QCtx, table: T, n: number): Promise<Doc<T>[]> {
  return await newestWindowed(n, (from) => (ctx.db.query(table) as any).withIndex("by_created", (q: any) => q.gte("createdAt", from).lt("createdAt", ALL_TIME)).order("desc").take(n))
}

/** The newest `n` orders with one status (by_status index: status, createdAt), newest first. */
export async function newestByStatus(ctx: QCtx, status: Doc<"orders">["status"], n: number): Promise<Doc<"orders">[]> {
  return await newestWindowed(n, (from) => ctx.db.query("orders").withIndex("by_status", (q) => q.eq("status", status).gte("createdAt", from).lt("createdAt", ALL_TIME)).order("desc").take(n))
}

type MCtx = Pick<GenericMutationCtx<DataModel>, "db">
type QCtx = Pick<GenericQueryCtx<DataModel>, "db">

type FindFields = { createdAt: number; oct: number; n: string; c?: string; k: string[]; d?: boolean }

export function findFields(o: Doc<"orders">): FindFields {
  const f: FindFields = {
    createdAt: o.createdAt,
    oct: o._creationTime,
    n: (o.customerName ?? "").toLowerCase(),
    k: (o.items ?? []).map((i) => (i.sku ?? "").toLowerCase()),
  }
  if (o.consignmentId) f.c = o.consignmentId.toLowerCase()
  if (o.deletedAt) f.d = true
  return f
}

const sameFields = (a: FindFields, b: FindFields) =>
  a.createdAt === b.createdAt && a.oct === b.oct && a.n === b.n && (a.c ?? "") === (b.c ?? "") && !!a.d === !!b.d
  && a.k.length === b.k.length && a.k.every((x, i) => x === b.k[i])

/** The same test the old search ran on full orders: name contains, SKU equals, consignment contains. */
export function findMatches(r: { n: string; c?: string; k: string[] }, low: string): boolean {
  return r.n.includes(low) || r.k.includes(low) || (r.c ?? "").includes(low)
}

/** Bring one order's row in step with the order. Writes only when something changed. Returns true if it wrote. */
export async function syncOrderFind(ctx: MCtx, orderId: Id<"orders">, order?: Doc<"orders"> | null): Promise<boolean> {
  const o = order === undefined ? await ctx.db.get(orderId) : order
  const rows = await ctx.db.query("orderFind").withIndex("by_order", (q) => q.eq("orderId", orderId)).collect()
  if (!o) {
    for (const r of rows) await ctx.db.delete(r._id)
    return rows.length > 0
  }
  const next = findFields(o)
  const [first, ...extra] = rows
  for (const r of extra) await ctx.db.delete(r._id) // never more than one row per order
  if (first) {
    if (sameFields(first, next) && extra.length === 0) return false
    await ctx.db.replace(first._id, { orderId, ...next })
    return true
  }
  await ctx.db.insert("orderFind", { orderId, ...next })
  return true
}

type Change<T> = { id: Id<"orders">; oldDoc: T | null; newDoc: T | null }

export async function orderFindTrigger(ctx: MCtx, ch: Change<Doc<"orders">>) {
  const a = ch.oldDoc, b = ch.newDoc
  if (a && b && sameFields(findFields(a), findFields(b))) return
  await syncOrderFind(ctx, ch.id, b)
}

export function registerOrderFind(triggers: { register: (table: any, fn: any) => void }) {
  triggers.register("orders", orderFindTrigger)
  // orders of one size for the product page (convex/orderLines.ts): same triggers, so it is never behind either
  triggers.register("orders", orderLinesTrigger)
}

export async function orderFindReady(ctx: QCtx): Promise<boolean> {
  const row = await ctx.db.query("cache").withIndex("by_key", (q) => q.eq("key", ORDER_FIND_READY)).unique()
  return !!row
}

/**
 * Up to `max` non-deleted orders among the newest FIND_WINDOW whose name contains / SKU equals / consignment
 * contains `low`, newest first — exactly what the old full-order scan returned.
 */
export async function findInWindow(ctx: QCtx, low: string, max: number): Promise<Doc<"orders">[]> {
  const window = await newestByCreated(ctx, "orderFind", FIND_WINDOW)
  const hits = window.filter((r) => !r.d && findMatches(r, low)).slice(0, max)
  const docs = await Promise.all(hits.map((h) => ctx.db.get(h.orderId)))
  return docs.filter((o): o is Doc<"orders"> => !!o)
}
