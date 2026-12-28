import { ConvexError } from "convex/values"
import { getAuthUserId } from "@convex-dev/auth/server"
import type { MutationCtx, QueryCtx } from "./_generated/server"
import type { Doc, Id } from "./_generated/dataModel"
import { internal } from "./_generated/api"
import type { CapiEvent } from "./metaCapi"
import { SMS_KEY_OF, STATUS_BUCKET, STATUS_EVENT, STATUS_LABEL, hasPerm, isPreOrderSku, type PreOrderFrom, type Bucket, type OrderStatus } from "./rules"
import { marketingChanged } from "./marketingPush"

export type StaffCtx = { staff: Doc<"staff">; perms: string[] }

export async function currentStaff(ctx: QueryCtx): Promise<StaffCtx | null> {
  const userId = await getAuthUserId(ctx)
  if (!userId) return null
  const staff = await ctx.db
    .query("staff")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .unique()
  if (!staff || !staff.active) return null
  const role = await ctx.db.get(staff.roleId)
  return { staff, perms: effectivePerms(role?.permissions ?? [], staff) }
}

/** Role permissions, plus this person's extra switches, minus the ones switched off. Super Admin ("*") stays full. */
export function effectivePerms(rolePerms: string[], staff: { extraPerms?: string[]; deniedPerms?: string[] }) {
  if (rolePerms.includes("*")) return ["*"]
  const set = new Set([...rolePerms, ...(staff.extraPerms ?? [])])
  for (const d of staff.deniedPerms ?? []) set.delete(d)
  return [...set]
}


/** For mutations/queries that must have a permission. Throws a readable error. */
export async function requirePerm(ctx: QueryCtx, perm?: string): Promise<StaffCtx> {
  const s = await currentStaff(ctx)
  if (!s) throw new ConvexError("You are not signed in or your access was removed.")
  if (perm && !hasPerm(s.perms, perm)) throw new ConvexError("You don't have permission for this action.")
  return s
}

export async function nextCounter(ctx: MutationCtx, name: string, start = 1): Promise<number> {
  const row = await ctx.db.query("counters").withIndex("by_name", (q) => q.eq("name", name)).unique()
  if (!row) {
    await ctx.db.insert("counters", { name, value: start })
    return start
  }
  const value = row.value + 1
  await ctx.db.patch(row._id, { value })
  return value
}

export async function setCounter(ctx: MutationCtx, name: string, value: number) {
  const row = await ctx.db.query("counters").withIndex("by_name", (q) => q.eq("name", name)).unique()
  if (row) await ctx.db.patch(row._id, { value })
  else await ctx.db.insert("counters", { name, value })
}

export async function getSetting<T = any>(ctx: QueryCtx, key: string): Promise<T | undefined> {
  const row = await ctx.db.query("settings").withIndex("by_key", (q) => q.eq("key", key)).unique()
  return row?.value as T | undefined
}

/** When orders are sent to Pathao: "in_transit" (default, like Nuport), "ready_to_ship", or "manual" (only by button). */
export async function pathaoBookAt(ctx: QueryCtx): Promise<"in_transit" | "ready_to_ship" | "manual"> {
  const v = await getSetting<string>(ctx, "pathaoBookAt")
  if (v === "in_transit" || v === "ready_to_ship" || v === "manual") return v
  return (await getSetting<boolean>(ctx, "pathaoAutoBook")) === false ? "manual" : "in_transit"
}

export async function setSetting(ctx: MutationCtx, key: string, value: any) {
  const row = await ctx.db.query("settings").withIndex("by_key", (q) => q.eq("key", key)).unique()
  if (row) await ctx.db.patch(row._id, { value })
  else await ctx.db.insert("settings", { key, value })
}

export async function getStockRow(ctx: MutationCtx, variantId: Id<"variants">, locationId: Id<"locations">) {
  const row = await ctx.db
    .query("stock")
    .withIndex("by_variant_location", (q) => q.eq("variantId", variantId).eq("locationId", locationId))
    .unique()
  if (row) return row
  const id = await ctx.db.insert("stock", {
    variantId, locationId, available: 0, processing: 0, inTransit: 0, returning: 0, damaged: 0, wastage: 0, expired: 0,
  })
  return (await ctx.db.get(id))!
}

export type StockBucket = Bucket | "wastage" | "expired"

/** Add `change` to one stock bucket and write a stock log. "sold" is outside stock. */
export async function bumpStock(
  ctx: MutationCtx,
  args: {
    variantId: Id<"variants">
    locationId: Id<"locations">
    bucket: StockBucket
    change: number
    reason: string
    byName: string
    orderId?: Id<"orders">
    receiptId?: Id<"receipts">
    note?: string
  },
) {
  if (args.bucket === "sold" || args.change === 0) return
  const row = await getStockRow(ctx, args.variantId, args.locationId)
  const current = ((row as any)[args.bucket] as number | undefined) ?? 0
  await ctx.db.patch(row._id, { [args.bucket]: current + args.change })
  if (args.bucket === "available") await marketingChanged(ctx, { variantId: args.variantId })
  await ctx.db.insert("stockLogs", {
    variantId: args.variantId,
    locationId: args.locationId,
    bucket: args.bucket,
    change: args.change,
    reason: args.reason,
    orderId: args.orderId,
    receiptId: args.receiptId,
    note: args.note,
    byName: args.byName,
    at: Date.now(),
  })
}

/** Real pairs arriving (a received purchase or a stock-in). They are added to Available as real stock. Fake pairs are
 *  never touched here: Emon's rule (13 Dec 2026) is that only the team removes fake pairs, by hand, when they choose.
 *  (Before that, each received pair first replaced a fake pair, which made purchases look like they added nothing.) */
export async function receiveAvailable(
  ctx: MutationCtx,
  args: { variantId: Id<"variants">; locationId: Id<"locations">; qty: number; reason: string; byName: string; receiptId?: Id<"receipts"> },
) {
  if (args.qty <= 0) return { replaced: 0, added: 0 }
  await bumpStock(ctx, { variantId: args.variantId, locationId: args.locationId, bucket: "available", change: args.qty, reason: args.reason, byName: args.byName, receiptId: args.receiptId })
  return { replaced: 0, added: args.qty }
}

export const invoiceLabel = (o: { invoiceNo: number; invoiceCode?: string }) => o.invoiceCode ?? `BB-${o.invoiceNo}`

/** Move an order's units between stock buckets when its status changes. */
export async function moveOrderStock(
  ctx: MutationCtx,
  order: Doc<"orders">,
  from: OrderStatus,
  to: OrderStatus,
  byName: string,
) {
  const a = STATUS_BUCKET[from]
  const b = STATUS_BUCKET[to]
  if (a === b) return
  const reason = `Order ${invoiceLabel(order)}: ${STATUS_LABEL[from]} → ${STATUS_LABEL[to]}`
  // An exchange warehouse has no shelf of its own: an exchange parcel's pair is packed from the main warehouse of the
  // same city, and a returned one goes back there (Emon, 27-28 Dec). So the Available side of an exchange order's move
  // is the main warehouse; Committed / In transit / Returning stay on the exchange warehouse with the order. Before
  // this, exchange orders took their pairs out of the exchange warehouse, which then read below zero (-3 on a size)
  // while the main warehouse still counted pairs that had left.
  const home = a === "available" || b === "available" ? await availableHome(ctx, order.locationId) : order.locationId
  const at = (bucket: Bucket) => (bucket === "available" ? home : order.locationId)
  for (const item of order.items) {
    if (!item.variantId) continue
    await bumpStock(ctx, { variantId: item.variantId, locationId: at(a), bucket: a, change: -item.qty, reason, byName, orderId: order._id })
    await bumpStock(ctx, { variantId: item.variantId, locationId: at(b), bucket: b, change: item.qty, reason, byName, orderId: order._id })
  }
}

/** Where an order's free (Available) pairs live: its own warehouse, or for an exchange warehouse (no courier, not an
 *  outlet) the main warehouse of the same city. */
export async function availableHome(ctx: QueryCtx, locationId: Id<"locations">): Promise<Id<"locations">> {
  const loc = await ctx.db.get(locationId)
  if (!loc || !loc.noCourier || loc.isOutlet) return locationId
  const main = await mainWarehouseFor(ctx, loc)
  return main?._id ?? locationId
}

/** The main warehouse an exchange warehouse belongs to: same city (Dhaka with Dhaka, CTG/Chattogram with CTG), else
 *  the default warehouse. Never another exchange warehouse or an outlet. */
export async function mainWarehouseFor(ctx: QueryCtx, ex: Doc<"locations">) {
  const city = (n: string) => (/dhaka/i.test(n) ? "dhaka" : /ctg|chitt|chatt/i.test(n) ? "ctg" : null)
  const all = (await ctx.db.query("locations").collect()).filter((l) => l.active && !l.noCourier && !l.isOutlet)
  const c = city(ex.name)
  // the warehouse that sells online first (linked to Shopify), then one Pathao picks up from, then one named a warehouse
  const rank = (l: Doc<"locations">) => (l.shopifyLocationId ? 4 : 0) + (l.pathaoStoreId ? 2 : 0) + (/warehouse/i.test(l.name) ? 1 : 0)
  const same = c ? all.filter((l) => city(l.name) === c).sort((a, b) => rank(b) - rank(a)) : []
  return same[0] || all.find((l) => l.isDefault) || null
}

/** A returned exchange parcel was received back: its pairs go into the main warehouse's stock (Emon, 27 Dec), not the
 *  exchange warehouse, so they can be sold again online. Runs once per order (marked in the order's log). */
export async function exchangeReturnToMain(ctx: MutationCtx, order: Doc<"orders">, byName: string) {
  const ex = await ctx.db.get(order.locationId)
  if (!ex || !ex.noCourier || ex.isOutlet) return null
  const main = await mainWarehouseFor(ctx, ex)
  if (!main) return null
  const tag = "Returned pairs moved to main stock"
  const done = (await ctx.db.query("orderEvents").withIndex("by_order", (q) => q.eq("orderId", order._id)).collect()).some((e) => e.text.startsWith(tag))
  if (done) return null
  const reason = `Order ${invoiceLabel(order)}: exchange return received, moved from ${ex.name} to ${main.name}`
  let pairs = 0
  for (const item of order.items) {
    if (!item.variantId || item.qty <= 0) continue
    await bumpStock(ctx, { variantId: item.variantId, locationId: ex._id, bucket: "available", change: -item.qty, reason, byName, orderId: order._id })
    await bumpStock(ctx, { variantId: item.variantId, locationId: main._id, bucket: "available", change: item.qty, reason, byName, orderId: order._id })
    pairs += item.qty
  }
  if (pairs) await logOrder(ctx, order._id, `${tag}: ${pairs} pair${pairs === 1 ? "" : "s"} from ${ex.name} to ${main.name}`, byName)
  return pairs ? main.name : null
}

export async function logOrder(
  ctx: MutationCtx,
  orderId: Id<"orders">,
  text: string,
  byName: string,
  type: "log" | "note" | "call" | "payment" = "log",
  outcome?: string,
) {
  await ctx.db.insert("orderEvents", { orderId, type, text, outcome, byName, at: Date.now() })
}

export async function defaultLocation(ctx: QueryCtx) {
  const all = await ctx.db.query("locations").collect()
  return all.find((l) => l.isDefault && l.active) ?? all.find((l) => l.active) ?? null
}

/** Default delivery partner for a warehouse (first active Pathao partner linked to it). */
export async function defaultPartner(ctx: QueryCtx, locationId: Id<"locations">) {
  const loc = await ctx.db.get(locationId)
  if (loc?.noCourier) return null // exchange warehouse: no courier, never Pathao
  // a mission-only partner (e.g. the Delta Force Pathao account) is never a warehouse's default courier
  const all = (await ctx.db.query("deliveryPartners").collect()).filter((p) => p.active && !p.deletedAt && !p.missionOnly)
  return (
    all.find((p) => p.locationId === locationId && p.provider === "pathao" && !p.isExchange) ??
    all.find((p) => p.locationId === locationId) ??
    all.find((p) => p.provider === "pathao" && !p.isExchange) ??
    null
  )
}

export async function notify(ctx: MutationCtx, title: string, body: string, orderId?: Id<"orders">, kind = "info") {
  await ctx.db.insert("notifications", { kind, title, body, orderId, readBy: [], at: Date.now() })
}

/** Fire outgoing integrations for an order status: webhook + customer SMS + customer email. */
export async function emitOrderEvent(ctx: MutationCtx, orderId: Id<"orders">, status: OrderStatus) {
  const hook = await getSetting<any>(ctx, "webhook")
  if (hook?.url && (hook.events ?? []).includes(STATUS_EVENT[status])) {
    await ctx.scheduler.runAfter(0, internal.outbound.sendOrderWebhook, { orderId, event: STATUS_EVENT[status] })
  }
  const sms = await getSetting<any>(ctx, "sms")
  const smsKey = SMS_KEY_OF[status] ?? status
  if (sms?.enabled && ((sms.statuses ?? []).includes(smsKey) || (smsKey !== status && (sms.statuses ?? []).includes(status)))) {
    await ctx.scheduler.runAfter(0, internal.outbound.sendOrderSms, { orderId, status: (sms.statuses ?? []).includes(smsKey) ? smsKey : status })
  }
  // Automatic confirmation call for a new Pending order (checks its own on/off switch)
  if (status === "pending") await ctx.scheduler.runAfter(0, internal.autoCalls.queue, { orderId })
  // Automatic WhatsApp confirmation (Settings → WhatsApp verify; off unless switched on, and test mode sends nothing)
  if (status === "pending") await ctx.scheduler.runAfter(20_000, internal.whatsappVerify.sendConfirmation, { orderId })
  // WhatsApp parcel updates (Settings → WhatsApp verify → "Send parcel updates"; off by default, new orders only)
  const waKind = status === "in_transit" ? "shipped" : status === "delivered_due" || status === "delivered_paid" ? "delivered" : status === "pending_returned" ? "returned" : null
  if (waKind) await ctx.scheduler.runAfter(0, internal.waNotify.send, { orderId, kind: waKind })
  // Website orders: keep the Shopify order in step (fulfilled at Processing, delivered, paid) - queued and retried in convex/shopifyOrders.ts
  if (["processing", "ready_to_ship", "in_transit", "delivered_due", "delivered_paid"].includes(status)) await ctx.scheduler.runAfter(0, internal.shopifyOrders.enqueue, { orderId })
  // Meta Conversions API: a confirmed order is the Purchase Meta should learn from; delivery and returns follow (needs the pixel ID in Settings → Meta ads)
  const capi: CapiEvent | null = status === "approved" ? "Purchase" : status === "delivered_paid" || status === "delivered_due" ? "Delivered" : status === "returned" ? "Returned" : null
  if (capi) await ctx.scheduler.runAfter(0, internal.metaCapi.send, { orderId, event: capi })
  // Same message by email when the customer gave an email address (checked in the action)
  const email = await getSetting<any>(ctx, "email")
  // A returned parcel gets one comeback email (free-delivery code + pairs to try); it checks its own conditions
  if (status === "pending_returned") {
    await ctx.scheduler.runAfter(0, internal.emailNode.sendReturnComeback, { orderId })
    await ctx.scheduler.runAfter(0, internal.waQueue.enqueueReturn, { orderId }) // ready-to-send WhatsApp message for the team (WhatsApp page)
  }
  if (email?.enabled && (sms?.statuses ?? []).includes(status)) {
    await ctx.scheduler.runAfter(0, internal.emailNode.sendOrderEmail, { orderId, status })
  }
}

/** Purchase cost of an order's items from current variant costs. */
export async function computePurchaseCost(ctx: QueryCtx, items: Doc<"orders">["items"]) {
  let total = 0
  for (const i of items) {
    if (!i.variantId) continue
    const vr = await ctx.db.get(i.variantId)
    total += (vr?.purchasePrice ?? 0) * i.qty
  }
  return total
}

export function bdNow() {
  return new Date(Date.now() + 6 * 3600000)
}

/** Where an order's pre-order products come from, or null when it has none. China wins when mixed (longer wait).
 *  SKU "PO-…" (Shopify/Nuport naming) or a product switched to pre-order; origin from the product (default China). */
export async function preOrderOrigin(ctx: QueryCtx, items: Doc<"orders">["items"]): Promise<PreOrderFrom | null> {
  let found: PreOrderFrom | null = null
  for (const i of items) {
    const vr = i.variantId ? await ctx.db.get(i.variantId) : null
    const p = vr ? await ctx.db.get(vr.productId) : null
    if (!(isPreOrderSku(i.sku) || isPreOrderSku(vr?.sku) || p?.preOrder)) continue
    const from = p?.preOrderFrom ?? "china"
    if (from === "china") return "china"
    found = from
  }
  return found
}

export async function hasPreOrderItem(ctx: QueryCtx, items: Doc<"orders">["items"]) {
  return (await preOrderOrigin(ctx, items)) !== null
}

/** The photo to show for an order line: the colour variant's own photo first, then the product's main photo. */
export function variantPhoto(vr: any, p?: any): string | undefined {
  const w = vr?.web?.image
  const fromWeb = typeof w === "string" ? w : typeof w?.url === "string" ? w.url : undefined
  return vr?.imageUrl || fromWeb || p?.imageUrl || undefined
}
