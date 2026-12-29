import { variantLabel } from "./catalog"
import { ALL_TIME, FIND_WINDOW, findInWindow, newestByCreated, newestByStatus, orderFindReady } from "./orderFind"
import { v, ConvexError } from "convex/values"
import { paginationOptsValidator } from "convex/server"
import { internal } from "./_generated/api"
import { closeCodLead } from "./checkouts"
import { internalQuery, query, type MutationCtx, type QueryCtx } from "./_generated/server"
import { internalMutation, mutation } from "./functions"
import type { Doc, Id } from "./_generated/dataModel"
import { orderItem, orderStatus } from "./schema"
import { statsForPhone } from "./customerStats"
import { raiseAccountabilityFlag, ownersConf } from "./accountability"
import { awardPoints, type KpiRuleKey } from "./kpi"
import { bdDay } from "./stats"
import {
  computePurchaseCost, currentStaff, defaultLocation, defaultPartner, emitOrderEvent, getSetting, invoiceLabel, logOrder,
  hasPreOrderItem, moveOrderStock, preOrderOrigin, nextCounter, notify, pathaoBookAt, requirePerm,
} from "./lib"
import { exchangeReturnToMain, variantPhoto } from "./lib"
import { MISSION, deltaTabFilter, missionMatch, otherPairsAtMission, readyPartner } from "./mission"
import {
  ACCOUNTABILITY_ROUTING, CSAT_FOLLOWUP_OUTCOMES, HOLD_CHIPS, holdBucket, EXCHANGE_SUBS, STATUS_BUCKET, STATUS_LABEL, STATUS_TABS, TRANSITIONS, canTransition, hasPerm, isRealReason, moveKey, returnReasonMissing, normalizePhone, orderTotals,
  type OrderStatus,
  ALL_MOVE_KEYS, PRE_ORDER_STATUS,
  buildAdvanceFields, isAdvanceReason, advanceReasonCode, type AdvanceFields,
  FEEDBACK_CALL_AFTER_DAYS, feedbackCallDue,
} from "./rules"

// ---------- status counters (cheap tab counts) ----------
export async function bumpStatusCount(ctx: MutationCtx, status: string, delta: number) {
  const name = `st:${status}`
  const row = await ctx.db.query("counters").withIndex("by_name", (q) => q.eq("name", name)).unique()
  if (row) await ctx.db.patch(row._id, { value: row.value + delta })
  else await ctx.db.insert("counters", { name, value: delta })
}

const isDelivered = (s: OrderStatus) => s === "delivered_due" || s === "delivered_paid"
const isFlagged = (s: OrderStatus) => s === "pending_returned" || s === "returned" || s === "damaged"
// Also drives "Multiple orders, same number" (same phone, more than one order still here): everything up to and
// including In Transit counts, since a second order placed while the first hasn't been delivered yet is exactly
// the double/triple-order case the flag is for. Only delivered, flagged (pending_returned/returned/damaged) and
// cancelled are closed.
const OPEN: OrderStatus[] = ["pending", "on_hold", "approved", "processing", "pre_order", "pre_order_bd", "ready_to_ship", "in_transit"]

async function updateCustomerStats(ctx: MutationCtx, order: Doc<"orders">, from: OrderStatus, to: OrderStatus) {
  const c = await ctx.db.get(order.customerId)
  if (!c) return
  const patch: Partial<Doc<"customers">> = {}
  if (!isDelivered(from) && isDelivered(to)) {
    patch.deliveredCount = c.deliveredCount + 1
    patch.totalSpent = c.totalSpent + order.total
    if (c.tag === "NEW") patch.tag = "REGULAR"
  }
  if (isDelivered(from) && isFlagged(to)) {
    patch.deliveredCount = Math.max(0, c.deliveredCount - 1)
    patch.totalSpent = Math.max(0, c.totalSpent - order.total)
  }
  if (!isFlagged(from) && isFlagged(to)) patch.returnedCount = c.returnedCount + 1
  if (to === "cancelled") patch.cancelledCount = c.cancelledCount + 1
  if (from === "cancelled") patch.cancelledCount = Math.max(0, c.cancelledCount - 1)
  if (Object.keys(patch).length) await ctx.db.patch(c._id, patch)
}

async function isBlocked(ctx: QueryCtx, phone: string, ip?: string) {
  const p = await ctx.db.query("blocks").withIndex("by_value", (q) => q.eq("kind", "phone").eq("value", phone)).first()
  if (p?.active) return `Phone ${phone} is on the block list${p.reason ? ` (${p.reason})` : ""}`
  if (ip) {
    const i = await ctx.db.query("blocks").withIndex("by_value", (q) => q.eq("kind", "ip").eq("value", ip)).first()
    if (i?.active) return `IP ${ip} is on the block list${i.reason ? ` (${i.reason})` : ""}`
  }
  return null
}

// ---------- shared create used by the UI, uploads and Shopify ----------
export type NewOrder = {
  source: string
  externalId?: string
  externalName?: string
  customerName: string
  phone: string
  email?: string
  dob?: string
  address: string
  cityName?: string
  pathaoCityId?: number
  pathaoZoneId?: number
  pathaoAreaId?: number
  zoneName?: string
  areaName?: string
  locationId?: Id<"locations">
  deliveryPartnerId?: Id<"deliveryPartners">
  deliveryType: string
  items: Doc<"orders">["items"]
  discount: number
  deliveryFee: number
  advance?: { amount: number; method: string; reference?: string; kind?: string }
  paymentMethod?: string
  customerNote?: string
  additionalInfo?: string
  status?: OrderStatus
  ipAddress?: string
  origin?: string
  campaignId?: string
  followUpAt?: number
  isExchange?: boolean
  exchangeOfId?: Id<"orders">
  recoveryOfId?: Id<"orders">
  hasUpsell?: boolean
}

export async function insertOrder(ctx: MutationCtx, o: NewOrder, byName: string, opts: { allowBlocked?: boolean } = {}) {
  const phone = normalizePhone(o.phone)
  if (!/^01\d{9}$/.test(phone)) throw new ConvexError(`Phone number looks wrong: ${o.phone}`)
  if (o.items.length === 0) throw new ConvexError("Add at least one product")
  const blocked = await isBlocked(ctx, phone, o.ipAddress)
  if (blocked && !opts.allowBlocked) throw new ConvexError(blocked)
  // Operation Delta Force: an order of only mission products ships from the mission warehouse on the mission's Pathao
  const mission = o.isExchange || o.exchangeOfId ? null : await missionMatch(ctx, o.items)
  let missionNote: string | null = null
  if (mission && o.deliveryType !== "pickup" && mission.cfg.locationId && (mission.route || (await otherPairsAtMission(ctx, mission.cfg, o.items)))) {
    const given = o.locationId ? await ctx.db.get(o.locationId) : null
    if (!given?.noCourier) {
      const mp = await readyPartner(ctx, mission.cfg)
      if (o.locationId !== mission.cfg.locationId || (mp && o.deliveryPartnerId !== mp._id)) {
        o = { ...o, locationId: mission.cfg.locationId as Id<"locations">, deliveryPartnerId: mp?._id ?? (o.locationId === mission.cfg.locationId ? o.deliveryPartnerId : undefined) }
        missionNote = mp ? `${mission.cfg.name}: ships from the mission warehouse on ${mp.name}` : `${mission.cfg.name}: ships from the mission warehouse (mission Pathao account not connected yet, so the warehouse's usual Pathao is used)`
      }
    }
  }
  const location = o.locationId ? await ctx.db.get(o.locationId) : await defaultLocation(ctx)
  if (!location) throw new ConvexError("Add a warehouse in Settings first")

  let customer = await ctx.db.query("customers").withIndex("by_phone", (q) => q.eq("phone", phone)).unique()
  const now = Date.now()
  // A plausible, real calendar date, not in the future, and not absurdly old — a bad/garbled value from the form
  // is silently dropped rather than stored and surfaced on the birthday panel as noise.
  const dob = o.dob && /^\d{4}-\d{2}-\d{2}$/.test(o.dob) && Date.parse(o.dob) < now && Date.parse(o.dob) > Date.UTC(1920, 0, 1) ? o.dob : undefined
  if (!customer) {
    const code = await nextCounter(ctx, "customer", 10001)
    const id = await ctx.db.insert("customers", {
      code, name: o.customerName.trim() || "Customer", phone, email: o.email, address: o.address, city: o.cityName, dob,
      tag: "NEW", source: o.source, orderCount: 0, deliveredCount: 0, returnedCount: 0, cancelledCount: 0, totalSpent: 0,
      customerType: "E-Commerce Customer", smsCount: 0, createdAt: now,
    })
    customer = (await ctx.db.get(id))!
  }
  await ctx.db.patch(customer._id, {
    orderCount: customer.orderCount + 1,
    lastOrderAt: now,
    address: o.address || customer.address,
    email: o.email || customer.email,
    city: o.cityName || customer.city,
    dob: dob || customer.dob,
  })

  if (location.isOutlet) throw new ConvexError(`${location.name} is an outlet — orders can't be shipped from it. Move the pair to a warehouse first (Inventory → Move stock).`)
  const noCourier = !!location.noCourier // exchange warehouse: never sent to Pathao
  const partner = noCourier ? null : o.deliveryPartnerId ? await ctx.db.get(o.deliveryPartnerId) : o.deliveryType === "pickup" ? null : await defaultPartner(ctx, location._id)
  const start = (await getSetting<number>(ctx, "invoiceStart")) ?? 20001
  const invoiceNo = await nextCounter(ctx, "invoice", start)
  const paid = o.advance?.amount ?? 0
  const t = orderTotals(o.items, o.discount, o.deliveryFee, paid)
  let status: OrderStatus = o.status ?? "pending"
  if (blocked) status = "cancelled"
  const poFrom = await preOrderOrigin(ctx, o.items)
  const preOrder = poFrom !== null
  if (poFrom && status === "approved") status = PRE_ORDER_STATUS[poFrom] // product not in hand yet: wait in Pre-Order (China / Bangladesh)
  const orderId = await ctx.db.insert("orders", {
    invoiceNo, status, source: o.source, externalId: o.externalId, externalName: o.externalName,
    customerId: customer._id, customerName: o.customerName.trim() || customer.name, phone, email: o.email,
    address: o.address, cityName: o.cityName, pathaoCityId: o.pathaoCityId, pathaoZoneId: o.pathaoZoneId,
    pathaoAreaId: o.pathaoAreaId, zoneName: o.zoneName, areaName: o.areaName, locationId: location._id,
    deliveryType: o.deliveryType, items: o.items, subtotal: t.subtotal, discount: o.discount, deliveryFee: o.deliveryFee,
    paidAmount: paid, total: t.total, due: t.due, paymentMethod: o.paymentMethod ?? (paid > 0 && t.due === 0 ? o.advance!.method : "Cash On Delivery"),
    courier: o.deliveryType === "pickup" ? "pickup" : !noCourier && partner?.provider === "pathao" ? "pathao" : "manual",
    deliveryPartnerId: partner?._id, deliveryPartnerName: noCourier ? "Exchange — not sent to Pathao" : partner?.name,
    customerNote: o.customerNote, additionalInfo: o.additionalInfo,
    callCount: 0, createdByName: byName, createdAt: now, updatedAt: now, statusChangedAt: now,
    reason: blocked ?? undefined,
    ipAddress: o.ipAddress, origin: o.origin, campaignId: o.campaignId, followUpAt: o.followUpAt,
    isExchange: o.isExchange || noCourier || undefined, exchangeOfId: o.exchangeOfId, recoveryOfId: o.recoveryOfId,
    noteCount: 0, itemCount: o.items.reduce((s, i) => s + i.qty, 0),
    hasUpsell: o.hasUpsell ?? o.source === "Up Sell",
    purchaseCost: await computePurchaseCost(ctx, o.items),
    preOrder: preOrder || undefined,
    preOrderFrom: poFrom ?? undefined,
    mission: mission ? MISSION : undefined,
  })
  await bumpStatusCount(ctx, status, 1)
  if (missionNote) await logOrder(ctx, orderId, missionNote, "System")
  if (noCourier) await logOrder(ctx, orderId, `Exchange warehouse (${location.name}) — this order is NOT sent to Pathao`, byName)
  if (!noCourier && !o.pathaoCityId && o.deliveryType !== "pickup" && partner?.provider === "pathao" && o.address.trim().length >= 10) {
    await ctx.scheduler.runAfter(0, internal.pathao.autoPlace, { orderId })
  }
  if (paid > 0) {
    await ctx.db.insert("payments", { orderId, method: o.advance!.method, amount: paid, reference: o.advance!.reference, byName, at: now })
    const kind = o.advance!.kind === "delivery" ? " (delivery charge)" : o.advance!.kind === "full" ? " (full payment)" : ""
    await logOrder(ctx, orderId, `Advance ৳${paid}${kind} received via ${o.advance!.method}${o.advance!.reference ? ` — TrxID ${o.advance!.reference}` : ""}`, byName)
  }
  await logOrder(ctx, orderId, `Order created by ${byName} from ${o.source}${o.externalName ? ` (${o.externalName})` : ""}`, byName)
  await closeCodLead(ctx, phone, orderId) // the customer's COD-form lead (if any) is now an order
  if (blocked) await logOrder(ctx, orderId, `Auto-cancelled: ${blocked}`, "System")
  if (STATUS_BUCKET[status] !== "available") {
    const order = (await ctx.db.get(orderId))!
    await moveOrderStock(ctx, order, "pending", status, byName)
  }
  await notify(ctx, "New order", `Order BB-${invoiceNo} from ${o.source} — ${o.customerName}`, orderId)
  await emitOrderEvent(ctx, orderId, status)
  return { orderId, invoiceNo }
}

const itemsInput = v.array(
  v.object({ variantId: v.id("variants"), qty: v.number(), price: v.number(), discount: v.number() }),
)

export async function buildItems(ctx: MutationCtx, items: { variantId: Id<"variants">; qty: number; price: number; discount: number }[]) {
  const out: Doc<"orders">["items"] = []
  for (const i of items) {
    if (i.qty <= 0) continue
    const vr = await ctx.db.get(i.variantId)
    if (!vr) throw new ConvexError("A product in the cart no longer exists")
    const p = await ctx.db.get(vr.productId)
    out.push({
      variantId: vr._id, sku: vr.sku, name: p?.name ?? vr.sku, attrs: variantLabel(vr), imageUrl: variantPhoto(vr, p),
      price: i.price, qty: i.qty, discount: i.discount, weightKg: vr.weightKg,
    })
  }
  return out
}

const addressFields = {
  customerName: v.string(),
  phone: v.string(),
  email: v.optional(v.string()),
  address: v.string(),
  cityName: v.optional(v.string()),
  pathaoCityId: v.optional(v.number()),
  pathaoZoneId: v.optional(v.number()),
  pathaoAreaId: v.optional(v.number()),
  zoneName: v.optional(v.string()),
  areaName: v.optional(v.string()),
}

const CHAT_SOURCES = ["Messenger", "WhatsApp", "Instagram", "TikTok", "Live Chat"]

export const create = mutation({
  args: {
    source: v.string(),
    ...addressFields,
    locationId: v.id("locations"),
    deliveryPartnerId: v.optional(v.id("deliveryPartners")),
    deliveryType: v.string(),
    items: itemsInput,
    discount: v.number(),
    deliveryFee: v.number(),
    advanceAmount: v.number(),
    advanceMethod: v.string(),
    advanceReference: v.optional(v.string()),
    advanceKind: v.optional(v.string()), // delivery | full | custom
    paymentMethod: v.optional(v.string()),
    customerNote: v.optional(v.string()),
    additionalInfo: v.optional(v.string()),
    followUpAt: v.optional(v.number()),
    approve: v.boolean(),
  },
  handler: async (ctx, a) => {
    const me = await requirePerm(ctx, "orders.create")
    if (a.approve && !hasPerm(me.perms, moveKey("pending", "approved"))) throw new ConvexError("You can't create approved orders")
    const items = await buildItems(ctx, a.items)
    const { advanceAmount, advanceMethod, advanceReference, advanceKind, approve, ...rest } = a
    const res = await insertOrder(ctx, {
      ...rest, items,
      advance: advanceAmount > 0 ? { amount: advanceAmount, method: advanceMethod, reference: advanceReference?.trim() || undefined, kind: advanceKind } : undefined,
      status: approve ? "approved" : "pending",
    }, me.staff.name)
    // whoever takes an order from a chat and keys it in earns points for it (once per order; blocked/auto-cancelled orders earn nothing)
    if (CHAT_SOURCES.includes(a.source)) {
      const made = await ctx.db.get(res.orderId)
      if (made && made.status !== "cancelled") await awardPoints(ctx, { staffName: me.staff.name, ruleKey: "cx.order_taken", label: `Took ${invoiceLabel(made)} from ${a.source}`, orderId: res.orderId })
    }
    return res
  },
})

// ---------- lists ----------
/** Just the Pending number for the sidebar badge — every signed-in person watches it all day, so it must stay tiny (no exchange scan). */
export const pendingBadge = query({
  args: {},
  handler: async (ctx) => {
    const s = await currentStaff(ctx)
    if (!s) return null
    const rows = await ctx.db.query("counters").collect()
    const get = (st: string) => rows.find((r) => r.name === `st:${st}`)?.value ?? 0
    const tab = STATUS_TABS.find((t) => t.key === "pending")
    return { pending: tab ? tab.statuses.reduce((sum, st) => sum + get(st), 0) : get("pending") }
  },
})

export const counts = query({
  args: {},
  handler: async (ctx) => {
    const s = await currentStaff(ctx)
    if (!s) return null
    const rows = await ctx.db.query("counters").collect()
    const get = (st: string) => rows.find((r) => r.name === `st:${st}`)?.value ?? 0
    const out: Record<string, number> = {}
    let all = 0
    for (const tab of STATUS_TABS) {
      out[tab.key] = tab.statuses.reduce((sum, st) => sum + get(st), 0)
      all += out[tab.key]
      for (const st of tab.statuses) out[`st:${st}`] = get(st) // sub-tabs (Payment Due / Collected, Pending Returned / Returned / Damaged)
    }
    out.all = all
    // Delta Force tab (only when the mission is set up)
    const isDelta = await deltaTabFilter(ctx)
    if (isDelta) {
      out.delta = (await ctx.db.query("orders").withIndex("by_status", (q) => q.eq("status", "approved")).take(3000)).filter(isDelta).length
      out.approved = Math.max(0, out.approved - out.delta) // they show under Delta Force, not under Approved
    }
    // Exchange tab counts are their own query (exchangeCounts): reading ~500 exchange orders here re-ran on every
    // status change anywhere (the counters change), for every person with Orders open.
    return out
  },
})

/** Exchange tab (any status): exchange orders still open + the last ones finished, and its sub-tabs. */
export const exchangeCounts = query({
  args: {},
  handler: async (ctx) => {
    const s = await currentStaff(ctx)
    if (!s) return null
    const out: Record<string, number> = {}
    const ex = (await ctx.db.query("orders").withIndex("by_exchange", (q) => q.eq("isExchange", true)).order("desc").take(1000)).filter((o) => !o.deletedAt)
    out.exchange = ex.length
    for (const sub of EXCHANGE_SUBS) out[`ex:${sub.key}`] = ex.filter((o) => sub.statuses.includes(o.status as OrderStatus)).length
    return out
  },
})

/** On Hold tab chips: how many held orders there are for each reason (every preset shown, even at 0). */
export const holdReasonCounts = query({
  args: {},
  handler: async (ctx) => {
    const s = await currentStaff(ctx)
    if (!s) return null
    const rows = (await ctx.db.query("orders").withIndex("by_status", (q) => q.eq("status", "on_hold")).take(3000)).filter((o) => !o.deletedAt)
    const out: Record<string, number> = Object.fromEntries(HOLD_CHIPS().map((r) => [r, 0]))
    for (const o of rows) out[holdBucket(o.reason)] = (out[holdBucket(o.reason)] ?? 0) + 1
    return { counts: out, total: rows.length, chips: HOLD_CHIPS() }
  },
})

/** How far back the urgency panel reaches for feedback-calls/return-reasons — calling a customer about an
 *  order from months ago isn't realistic, so old unresolved ones just age out of this count instead of
 *  piling up forever. (Older orders are still there and still visible via the Orders list filters.) */
const URGENCY_WINDOW_DAYS = 45
const DELIVERED_ST: OrderStatus[] = ["delivered_due", "delivered_paid"]
const FLAGGED_ST: OrderStatus[] = ["pending_returned", "returned", "damaged"]
/** Which statuses each action-list flag can match (so the list reads only those). */
const FLAG_STATUSES: Record<string, { statuses: OrderStatus[]; windowed: boolean }> = {
  needsReason: { statuses: FLAGGED_ST, windowed: true },
  needsFeedback: { statuses: DELIVERED_ST, windowed: true },
  csatFollowUp: { statuses: [...DELIVERED_ST, ...FLAGGED_ST], windowed: true },
  wantsCancel: { statuses: ["pending"], windowed: false },
}

/** A returned/damaged order is "handled" once a reason is logged OR a return feedback call reached the customer. */
function returnReasonDone(o: { reason?: string; returnCsat?: unknown }): boolean {
  const c = o.returnCsat as { outcome: string } | undefined
  return isRealReason(o.reason) || (!!c && !CSAT_FOLLOWUP_OUTCOMES.includes(c.outcome))
}
/** A return or recovery call is due to be repeated. */
function dueFollowUp(o: { returnCsatFollowUpAt?: number; recoveryFollowUpAt?: number }, upTo: number): boolean {
  return !!((o.returnCsatFollowUpAt && o.returnCsatFollowUpAt <= upTo) || (o.recoveryFollowUpAt && o.recoveryFollowUpAt <= upTo))
}

/** Dashboard urgency numbers — the whole point is that a supervisor feels pressure from a number, not a mood.
 *  Pending orders reuses the same counter as the queue cards above; the other three scan the relevant status
 *  buckets directly (bounded to the last URGENCY_WINDOW_DAYS by createdAt, via the by_status index) since they
 *  depend on fields (csat, reason) the precomputed counters don't track. */
export const urgency = query({
  args: {},
  handler: async (ctx) => {
    const s = await requirePerm(ctx, "dashboard.view")
    void s
    const rows = await ctx.db.query("counters").collect()
    const get = (st: string) => rows.find((r) => r.name === `st:${st}`)?.value ?? 0
    const pendingOrders = get("pending")
    const now = Date.now()
    const since = now - URGENCY_WINDOW_DAYS * 86400000

    const delivered = (
      await Promise.all(
        (["delivered_due", "delivered_paid"] as const).map((st) =>
          ctx.db.query("orders").withIndex("by_status", (q) => q.eq("status", st).gte("createdAt", since)).take(5000),
        ),
      )
    ).flat().filter((o) => !o.deletedAt)
    const feedbackPending = delivered.filter((o) => !o.csat && feedbackCallDue(o, now)).length
    const feedbackFollowUp = delivered.filter((o) => o.csatFollowUpAt && o.csatFollowUpAt <= now).length

    const returnLike = (
      await Promise.all(
        (["pending_returned", "returned", "damaged"] as const).map((st) =>
          ctx.db.query("orders").withIndex("by_status", (q) => q.eq("status", st).gte("createdAt", since)).take(5000),
        ),
      )
    ).flat().filter((o) => !o.deletedAt)
    // a return feedback call that reached the customer counts as the reason being handled
    const reasonsPending = returnLike.filter((o) => !returnReasonDone(o)).length
    // follow-ups due include "call again" times set on return and recovery calls
    const returnFollowUp = returnLike.filter((o) => dueFollowUp(o, now)).length

    return { pendingOrders, feedbackPending, feedbackFollowUp: feedbackFollowUp + returnFollowUp, reasonsPending }
  },
})

const filterArgs = v.object({
  tab: v.string(),
  sources: v.optional(v.array(v.string())),
  deliveryTypes: v.optional(v.array(v.string())),
  statuses: v.optional(v.array(v.string())),
  dateField: v.optional(v.string()), // createdAt | shippingDate | statusChangedAt
  from: v.optional(v.number()),
  to: v.optional(v.number()),
  invoiceFrom: v.optional(v.number()),
  invoiceTo: v.optional(v.number()),
  valueMin: v.optional(v.number()),
  valueMax: v.optional(v.number()),
  qtyMin: v.optional(v.number()),
  qtyMax: v.optional(v.number()),
  partnerIds: v.optional(v.array(v.string())),
  courierStatuses: v.optional(v.array(v.string())),
  locationIds: v.optional(v.array(v.string())),
  createdBy: v.optional(v.string()),
  paid: v.optional(v.boolean()),
  hasNotes: v.optional(v.boolean()),
  hasDiscount: v.optional(v.boolean()),
  hasUpsell: v.optional(v.boolean()),
  hasAdvance: v.optional(v.boolean()),
  holdReason: v.optional(v.string()), // On Hold sub-chip: only orders held for this reason
  printed: v.optional(v.boolean()),
  hasInfo: v.optional(v.boolean()),
  flag: v.optional(v.string()), // nocall | courierError | followUp | exchange
  customerTags: v.optional(v.array(v.string())),
})

type Filters = typeof filterArgs.type

function matches(o: Doc<"orders">, f: Filters, tagOf?: Map<string, string>, openByPhone?: Map<string, number>) {
  if (o.deletedAt) return false
  const tab = STATUS_TABS.find((t) => t.key === f.tab)
  if (tab && !tab.statuses.includes(o.status as OrderStatus)) return false
  if (f.statuses?.length && !f.statuses.includes(o.status)) return false
  if (f.sources?.length && !f.sources.includes(o.source)) return false
  if (f.deliveryTypes?.length && !f.deliveryTypes.includes(o.deliveryType)) return false
  const field = (f.dateField ?? "createdAt") as "createdAt" | "shippingDate" | "statusChangedAt"
  const dv = (o as any)[field] as number | undefined
  if (f.from && (!dv || dv < f.from)) return false
  if (f.to && (!dv || dv > f.to)) return false
  if (f.invoiceFrom && o.invoiceNo < f.invoiceFrom) return false
  if (f.invoiceTo && o.invoiceNo > f.invoiceTo) return false
  if (f.valueMin !== undefined && o.total < f.valueMin) return false
  if (f.valueMax !== undefined && o.total > f.valueMax) return false
  const qty = o.itemCount ?? o.items.reduce((s, i) => s + i.qty, 0)
  if (f.qtyMin !== undefined && qty < f.qtyMin) return false
  if (f.qtyMax !== undefined && qty > f.qtyMax) return false
  if (f.partnerIds?.length && !f.partnerIds.includes(o.deliveryPartnerId ?? "")) return false
  if (f.courierStatuses?.length && !f.courierStatuses.includes(o.courierStatus ?? "")) return false
  if (f.locationIds?.length && !f.locationIds.includes(o.locationId)) return false
  if (f.createdBy && o.createdByName.trim() !== f.createdBy) return false
  if (f.paid !== undefined && (o.due === 0) !== f.paid) return false
  if (f.hasNotes !== undefined && ((o.noteCount ?? 0) > 0) !== f.hasNotes) return false
  const disc = o.discount + o.items.reduce((s, i) => s + i.discount, 0)
  if (f.hasDiscount !== undefined && (disc > 0) !== f.hasDiscount) return false
  if (f.hasUpsell !== undefined && !!o.hasUpsell !== f.hasUpsell) return false
  if (f.holdReason && holdBucket(o.reason) !== f.holdReason) return false
  if (f.hasAdvance !== undefined && (o.paidAmount > 0 && !isDelivered(o.status as OrderStatus)) !== f.hasAdvance) return false
  if (f.printed !== undefined && !!o.printedAt !== f.printed) return false
  if (f.hasInfo !== undefined && !!(o.additionalInfo || o.customerNote) !== f.hasInfo) return false
  if (f.flag === "nocall" && o.callCount > 0) return false
  if (f.flag === "unprinted" && o.printedAt) return false
  // same phone has more than one open order (Nuport's "Multiple orders with the same phone number")
  if (f.flag === "duplicate" && openByPhone && !((openByPhone.get(o.phone) ?? 0) - (OPEN.includes(o.status as OrderStatus) ? 1 : 0) > 0)) return false
  if (f.flag === "courierError" && !o.courierError) return false
  // due today (Dhaka time) or overdue
  if (f.flag === "followUp" && !(o.followUpAt && o.followUpAt < Math.floor((Date.now() + 6 * 3600000) / 86400000 + 1) * 86400000 - 6 * 3600000)) return false
  if (f.flag === "exchange" && !o.isExchange) return false
  if (f.flag === "wantsCancel" && !(o.autoCall?.result === "cancel" && o.status === "pending")) return false
  // delivered, but nobody has done the post-delivery feedback call yet
  if (f.flag === "needsFeedback" && !(isDelivered(o.status as OrderStatus) && !o.csat && feedbackCallDue(o))) return false
  // feedback call due today (Dhaka time) or overdue — mirrors the "followUp" flag above
  if (f.flag === "csatFollowUp") {
    const endOfToday = Math.floor((Date.now() + 6 * 3600000) / 86400000 + 1) * 86400000 - 6 * 3600000
    if (!((o.csatFollowUpAt && o.csatFollowUpAt < endOfToday) || dueFollowUp(o, endOfToday - 1))) return false
  }
  // returned / damaged / pending-returned with no reason logged — the fulfillment-quality data point is missing
  if (f.flag === "needsReason" && !(isFlagged(o.status as OrderStatus) && !returnReasonDone(o))) return false
  if (f.customerTags?.length && tagOf && !f.customerTags.includes(tagOf.get(o.customerId) ?? "")) return false
  return true
}

/** How many open orders each phone number has right now. */
async function openOrdersByPhone(ctx: QueryCtx) {
  const map = new Map<string, number>()
  for (const st of OPEN) {
    for (const o of await ctx.db.query("orders").withIndex("by_status", (q) => q.eq("status", st)).collect()) {
      if (!o.deletedAt) map.set(o.phone, (map.get(o.phone) ?? 0) + 1)
    }
  }
  return map
}

/** Count for the "Multiple orders with the same phone number" button on a tab. */
export const sameNumberCount = query({
  args: { tab: v.string() },
  handler: async (ctx, { tab }) => {
    const s = await currentStaff(ctx)
    if (!s) return 0
    const t = STATUS_TABS.find((x) => x.key === (tab === "delta" ? "approved" : tab))
    const statuses = (t ? t.statuses : OPEN) as OrderStatus[]
    if (!statuses.every((st) => OPEN.includes(st))) return null // only for open-order tabs
    // One read of the open orders (was two: once for the phone counts, again for the tab's own orders)
    const open = new Map<string, Doc<"orders">[]>()
    const map = new Map<string, number>()
    for (const st of OPEN) {
      const rows = (await ctx.db.query("orders").withIndex("by_status", (q) => q.eq("status", st)).collect()).filter((o) => !o.deletedAt)
      open.set(st, rows)
      for (const o of rows) map.set(o.phone, (map.get(o.phone) ?? 0) + 1)
    }
    // Delta Force tab counts only its own orders; the Approved tab leaves them out (same as the lists)
    const isDelta = tab === "delta" || tab === "approved" ? await deltaTabFilter(ctx) : null
    const inTab = (o: Doc<"orders">) => !isDelta || (tab === "delta" ? isDelta(o) : !isDelta(o))
    let n = 0
    for (const st of statuses) {
      for (const o of open.get(st) ?? []) {
        if ((map.get(o.phone) ?? 0) > 1 && inTab(o)) n++
      }
    }
    return n
  },
})

async function withDupes(ctx: QueryCtx, page: Doc<"orders">[]) {
  const locs = new Map((await ctx.db.query("locations").collect()).map((l) => [l._id as string, l.name]))
  // One read of all open orders (a few hundred) instead of up to 30 full orders per row (thousands per page) —
  // that per-row read made the order list take seconds on BlackBole's own single-CPU server.
  // Only the phones on this page, through the phone index (was: every open order, thousands of rows, on each search and page)
  const openByPhone = new Map<string, number>()
  const phones = [...new Set(page.map((o) => o.phone))]
  if (phones.length > 120) for (const [k, n] of await openOrdersByPhone(ctx)) openByPhone.set(k, n)
  else {
    await Promise.all(phones.map(async (ph) => {
      const rows = await ctx.db.query("orders").withIndex("by_phone", (q) => q.eq("phone", ph)).take(200)
      openByPhone.set(ph, rows.filter((o) => !o.deletedAt && OPEN.includes(o.status as OrderStatus)).length)
    }))
  }
  return await Promise.all(
    page.map(async (o) => {
      const dupes = Math.max(0, (openByPhone.get(o.phone) ?? 0) - (!o.deletedAt && OPEN.includes(o.status as OrderStatus) ? 1 : 0))
      const c = await ctx.db.get(o.customerId)
      return { ...o, dupes, customerTag: c?.tag ?? "NEW", customerOrders: c?.orderCount ?? 1, locationName: locs.get(o.locationId) ?? "" }
    }),
  )
}

/** Adds the "other open orders from this number" count for screen-sized lists (not for big CSV exports). */
async function dupesIfSmall(ctx: QueryCtx, rows: Doc<"orders">[], limit: number): Promise<(Doc<"orders"> & { dupes?: number; locationName?: string })[]> {
  return limit <= 300 ? await withDupes(ctx, rows) : rows
}

/** Non-paginated list (up to 2000) with the same filters — used for CSV export and summary. */
export const list = query({
  args: {
    tab: v.string(),
    search: v.optional(v.string()),
    source: v.optional(v.string()),
    from: v.optional(v.number()),
    to: v.optional(v.number()),
    flag: v.optional(v.string()),
    location: v.optional(v.string()),
    status: v.optional(v.string()), // one status inside the tab (sub-tab)
    holdReason: v.optional(v.string()),
    limit: v.number(),
    filters: v.optional(filterArgs),
  },
  handler: async (ctx, a) => {
    const s = await currentStaff(ctx)
    if (!s) return null
    const f: Filters = a.filters ?? { tab: a.tab, sources: a.source ? [a.source] : undefined, from: a.from, to: a.to, flag: a.flag, locationIds: a.location ? [a.location] : undefined, statuses: a.status ? [a.status] : undefined, holdReason: a.holdReason }
    const limit = Math.min(a.limit, 2000)
    // Search box: look the order up directly (invoice, phone, consignment, name…), across every status.
    if (a.search?.trim()) {
      const found = await findOrders(ctx, a.search)
      return { rows: await dupesIfSmall(ctx, found.slice(0, limit), limit), hasMore: false }
    }
    if (f.tab === "exchange") {
      // Exchange tab: every exchange order, any status (newest first), other filters still apply
      const ex = (await ctx.db.query("orders").withIndex("by_exchange", (q) => q.eq("isExchange", true)).order("desc").take(3000))
        .filter((o) => {
          const sub = EXCHANGE_SUBS.find((x) => `ex:${x.key}` === f.statuses?.[0])
          return matches(o, { ...f, tab: "all", statuses: undefined }) && (!sub || sub.statuses.includes(o.status as OrderStatus))
        })
      return { rows: await dupesIfSmall(ctx, ex.slice(0, limit), limit), hasMore: ex.length > limit }
    }
    if (f.tab === "delta") {
      // Delta Force tab: Approved orders on the mission's Pathao account (see convex/mission.ts)
      const isDelta = await deltaTabFilter(ctx)
      const tagOfD = f.customerTags?.length ? new Map((await ctx.db.query("customers").collect()).map((c) => [c._id as string, c.tag])) : undefined
      const openByPhoneD = f.flag === "duplicate" ? await openOrdersByPhone(ctx) : undefined
      const dl = isDelta ? (await ctx.db.query("orders").withIndex("by_status", (q) => q.eq("status", "approved")).order("desc").take(3000))
        .filter((o) => isDelta(o) && matches(o, { ...f, tab: "approved" }, tagOfD, openByPhoneD)).sort((x, y) => y.createdAt - x.createdAt) : []
      if (f.flag === "duplicate") dl.sort((x, y) => x.phone.localeCompare(y.phone) || y.createdAt - x.createdAt)
      return { rows: await dupesIfSmall(ctx, dl.slice(0, limit), limit), hasMore: dl.length > limit }
    }
    // Approved tab: Delta Force orders move to their own tab (Emon, 21 Dec), so they aren't listed here too
    const deltaOut = f.tab === "approved" ? await deltaTabFilter(ctx) : null
    const notDelta = (o: Doc<"orders">) => !deltaOut || !deltaOut(o)
    const tab = STATUS_TABS.find((t) => t.key === f.tab)
    let rows: Doc<"orders">[] = []
    // Fast path: plain tab with no extra filters — read only the newest `limit` orders, not thousands.
    const { tab: _t, ...extra } = f
    const plain = Object.values(extra).every((x) => x === undefined || (Array.isArray(x) && x.length === 0))
    // Sub-tab (e.g. Delivered → Payment Due) with no other filters: newest orders of that one status from the index
    const oneStatus = f.statuses?.length === 1 && Object.entries(extra).every(([k, x]) => k === "statuses" || x === undefined || (Array.isArray(x) && x.length === 0))
    if (oneStatus) {
      rows = (await newestByStatus(ctx, f.statuses![0] as OrderStatus, limit + 25)).filter((o) => !o.deletedAt && notDelta(o)).sort((x, y) => y.createdAt - x.createdAt)
      return { rows: await dupesIfSmall(ctx, rows.slice(0, limit), limit), hasMore: rows.length > limit }
    }
    if (plain) {
      const take = limit + 25 + (deltaOut ? 3000 : 0) // a little extra to cover deleted orders (and Delta Force ones left out)
      if (tab) for (const st of tab.statuses) rows.push(...(await newestByStatus(ctx, st, take)))
      else rows = await newestByCreated(ctx, "orders", take)
      rows = rows.filter((o) => !o.deletedAt && notDelta(o)).sort((x, y) => y.createdAt - x.createdAt)
      return { rows: await dupesIfSmall(ctx, rows.slice(0, limit), limit), hasMore: rows.length > limit }
    }
    // Action-list flags only ever match a few statuses: read just those (last 45 days, the same window as the
    // dashboard numbers) instead of scanning 3000 full orders — that scan timed out on BlackBole's own server.
    const flagStatuses = FLAG_STATUSES[f.flag ?? ""]
    if (flagStatuses && !f.from) {
      const since = flagStatuses.windowed ? Date.now() - URGENCY_WINDOW_DAYS * 86400000 : 0
      const sts = flagStatuses.statuses.filter((st) => !tab || tab.statuses.includes(st))
      for (const st of sts) rows.push(...(await ctx.db.query("orders").withIndex("by_status", (q) => q.eq("status", st).gte("createdAt", since)).order("desc").take(3000)))
    } else if (f.from && (f.dateField ?? "createdAt") === "createdAt") {
      rows = await ctx.db.query("orders").withIndex("by_created", (q) => q.gte("createdAt", f.from!).lte("createdAt", f.to ?? Date.now() + 86400000)).order("desc").take(6000)
    } else if (tab) {
      for (const st of tab.statuses) rows.push(...(await ctx.db.query("orders").withIndex("by_status", (q) => q.eq("status", st)).order("desc").take(3000)))
    } else {
      rows = await newestByCreated(ctx, "orders", 3000)
    }
    const tagOf = f.customerTags?.length ? new Map((await ctx.db.query("customers").collect()).map((c) => [c._id as string, c.tag])) : undefined
    const openByPhone = f.flag === "duplicate" ? await openOrdersByPhone(ctx) : undefined
    rows = rows.filter((o) => matches(o, f, tagOf, openByPhone) && notDelta(o)).sort((x, y) => y.createdAt - x.createdAt)
    if (f.flag === "duplicate") rows.sort((x, y) => x.phone.localeCompare(y.phone) || y.createdAt - x.createdAt) // same numbers next to each other
    return { rows: await dupesIfSmall(ctx, rows.slice(0, limit), limit), hasMore: rows.length > limit }
  },
})

/** Paginated order queue with Nuport's full filter set. */
export const queue = query({
  args: { filters: filterArgs, paginationOpts: paginationOptsValidator },
  handler: async (ctx, { filters, paginationOpts }) => {
    const s = await currentStaff(ctx)
    if (!s) return { page: [], isDone: true, continueCursor: "" }
    const tab = STATUS_TABS.find((t) => t.key === filters.tab)
    const base =
      tab && tab.statuses.length === 1
        ? ctx.db.query("orders").withIndex("by_status", (q) => q.eq("status", tab.statuses[0]))
        : ctx.db.query("orders").withIndex("by_created", (q) => q.gte("createdAt", 0).lt("createdAt", ALL_TIME))
    const tagOf = filters.customerTags?.length ? new Map<string, string>() : undefined
    if (tagOf) {
      for (const c of await ctx.db.query("customers").collect()) tagOf.set(c._id, c.tag)
    }
    // Cheap index-side filters; the rest run per document.
    const result = await base
      .order("desc")
      .filter((q) => q.eq(q.field("deletedAt"), undefined))
      .paginate(paginationOpts)
    const page = result.page.filter((o) => matches(o, filters, tagOf))
    return { ...result, page: await withDupes(ctx, page) }
  },
})

/** Direct lookup: invoice, phone, name, consignment, website order no, SKU. */
async function findOrders(ctx: QueryCtx, term: string) {
  const t = term.trim()
  if (!t) return []
  let rows: Doc<"orders">[] = []
  const phone = normalizePhone(t)
  const num = Number(t.replace(/^bb-?/i, "").replace(/^#/, ""))
  if (/^01\d{9}$/.test(phone)) rows = await ctx.db.query("orders").withIndex("by_phone", (q) => q.eq("phone", phone)).collect()
  else if (/^so-?\d+$/i.test(t)) rows = await ctx.db.query("orders").withIndex("by_invoice_code", (q) => q.eq("invoiceCode", t.toUpperCase().replace(/^SO-?/, "SO-"))).collect()
  else if (Number.isFinite(num) && num > 0) {
    rows = await ctx.db.query("orders").withIndex("by_invoice", (q) => q.eq("invoiceNo", num)).collect()
    // website order number ("#31197" or "31197"): straight from its index (was: reading the newest 4,000 orders, ~6 s)
    if (!rows.length) {
      for (const name of [`#${num}`, String(num)]) rows.push(...(await ctx.db.query("orders").withIndex("by_external_name", (q) => q.eq("externalName", name)).collect()))
    }
  }
  if (!rows.length) {
    const byConsignment = await ctx.db.query("orders").withIndex("by_consignment", (q) => q.eq("consignmentId", t)).collect()
    if (byConsignment.length) rows = byConsignment
  }
  if (!rows.length && /\p{L}/u.test(t)) {
    // names: the search index answers at once (matching whole words, the last one as a prefix: "Shop" finds "Shopon")
    rows = await ctx.db.query("orders").withSearchIndex("search_customer", (q) => q.search("customerName", t)).take(100)
  }
  if (!rows.length && !/\s/.test(t)) {
    const low = t.toLowerCase()
    // name contains / SKU equals / consignment contains, over the newest 1,500 orders: read from the tiny search rows
    // (convex/orderFind.ts) — same matches, ~0.2 s instead of ~2.5 s. Until they are filled, the old full read.
    if (await orderFindReady(ctx)) return await findInWindow(ctx, low, 100)
    rows = (await newestByCreated(ctx, "orders", FIND_WINDOW)).filter(
      (o) => o.customerName.toLowerCase().includes(low) || o.items.some((i) => i.sku.toLowerCase() === low) || (o.consignmentId ?? "").toLowerCase().includes(low),
    )
  }
  return rows.filter((o) => !o.deletedAt).sort((a, b) => b.createdAt - a.createdAt).slice(0, 100)
}

export const search = query({
  args: { term: v.string() },
  handler: async (ctx, { term }) => {
    const s = await currentStaff(ctx)
    if (!s) return []
    return await withDupes(ctx, await findOrders(ctx, term))
  },
})

export const get = query({
  args: { id: v.id("orders") },
  handler: async (ctx, { id }) => {
    const s = await currentStaff(ctx)
    if (!s) return null
    const order = await ctx.db.get(id)
    if (!order) return { missing: true as const }
    const events = await ctx.db.query("orderEvents").withIndex("by_order", (q) => q.eq("orderId", id)).order("desc").collect()
    const payments = await ctx.db.query("payments").withIndex("by_order", (q) => q.eq("orderId", id)).collect()
    const customer = await ctx.db.get(order.customerId)
    const location = await ctx.db.get(order.locationId)
    const partner = order.deliveryPartnerId ? await ctx.db.get(order.deliveryPartnerId) : null
    const history = await ctx.db.query("orders").withIndex("by_customer", (q) => q.eq("customerId", order.customerId)).order("desc").take(30)
    const next = TRANSITIONS[order.status as OrderStatus].filter((t) => hasPerm(s.perms, moveKey(order.status as OrderStatus, t)))
    const newer = await ctx.db.query("orders").withIndex("by_status", (q) => q.eq("status", order.status).gt("createdAt", order.createdAt)).order("asc").first()
    const older = await ctx.db.query("orders").withIndex("by_status", (q) => q.eq("status", order.status).lt("createdAt", order.createdAt)).order("desc").first()
    const exchangeOf = order.exchangeOfId ? await ctx.db.get(order.exchangeOfId) : null
    const recoveryOf = order.recoveryOfId ? await ctx.db.get(order.recoveryOfId) : null
    const recoveredOrder = order.recoveredOrderId ? await ctx.db.get(order.recoveredOrderId) : null
    const accountabilityFlag = await ctx.db.query("opsFlags").withIndex("by_order", (q) => q.eq("orderId", id)).filter((q) => q.eq(q.field("status"), "open")).first()
    const customerStats = await statsForPhone(ctx, order.phone, customer)
    const partReturns = (await ctx.db.query("orders").withIndex("by_part_return", (q) => q.eq("partReturnOfId", id)).collect())
      .filter((c) => !c.deletedAt).map((c) => ({
        _id: c._id, label: invoiceLabel(c), status: c.status, exchange: !!c.isExchange,
        items: c.items.map((i) => `${i.name}${i.attrs ? ` ${i.attrs}` : ""}${i.qty > 1 ? ` ×${i.qty}` : ""}`).join(", "),
      }))
    const exchanges = history.filter((h) => h.exchangeOfId === id && !h.deletedAt && h.status !== "cancelled").map((h) => ({ _id: h._id, label: invoiceLabel(h) }))
    const partReturnOf = order.partReturnOfId ? await ctx.db.get(order.partReturnOfId) : null
    return {
      partReturns, exchanges, partReturnOf: partReturnOf ? { _id: partReturnOf._id, label: invoiceLabel(partReturnOf) } : null,
      missing: false as const,
      order, events, payments, customer, customerStats, locationName: location?.name ?? "",
      partner: partner ? { _id: partner._id, name: partner.name, provider: partner.provider } : null,
      history: history.filter((h) => h._id !== id && !h.deletedAt).map((h) => ({ _id: h._id, invoiceNo: h.invoiceNo, invoiceCode: h.invoiceCode, status: h.status, total: h.total, createdAt: h.createdAt })),
      next, newerId: newer?._id ?? null, olderId: older?._id ?? null,
      exchangeOf: exchangeOf ? { _id: exchangeOf._id, label: invoiceLabel(exchangeOf) } : null,
      recoveryOf: recoveryOf ? { _id: recoveryOf._id, label: invoiceLabel(recoveryOf) } : null,
      recoveredOrder: recoveredOrder ? { _id: recoveredOrder._id, label: invoiceLabel(recoveredOrder) } : null,
      accountabilityFlag,
      canCosts: hasPerm(s.perms, "orders.costs"),
      canAccountability: hasPerm(s.perms, "orders.accountability"),
    }
  },
})

// ---------- status changes ----------
export async function applyStatus(ctx: MutationCtx, order: Doc<"orders">, to: OrderStatus, byName: string, reason?: string, opts: { force?: boolean; quiet?: boolean; systemReason?: boolean; advance?: AdvanceFields; autoApproveAt?: number } = {}) {
  const from = order.status as OrderStatus
  /**
   * Staying in the same status is normally a no-op (a sync re-sending "already approved"), but it is a real
   * edit when the caller re-records the reason — an agent switching a hold from "Awaiting Advance Payment" to
   * "Stock not ready" is correcting the record, not asking for a status move. Without this, the reason kept
   * its old value and the stale advance amount stayed on the order. There is no transition to validate for a
   * same-status edit either (on_hold → on_hold isn't in TRANSITIONS at all), so it skips that check too.
   */
  const sameStatusEdit = from === to && !!reason && reason !== order.reason
  if (from === to && !sameStatusEdit) return
  // a parcel Pathao delivered only in part is never returned as a whole: pick the pairs that came back (Return one item)
  if ((to === "pending_returned" || to === "returned") && !opts.force && (await partialNeedsSplit(ctx, order))) throw new ConvexError(PARTIAL_MSG(invoiceLabel(order)))
  if (!opts.force && !sameStatusEdit && !canTransition(from, to)) throw new ConvexError(`${invoiceLabel(order)}: can't move ${STATUS_LABEL[from]} → ${STATUS_LABEL[to]}`)
  // Approving an order with a pre-order product sends it to Pre-Order (it waits there until the product arrives)
  const poFrom = to === "approved" && !opts.quiet && ["pending", "on_hold", "cancelled"].includes(from) ? await preOrderOrigin(ctx, order.items) : null
  if (poFrom) {
    to = PRE_ORDER_STATUS[poFrom]
    await ctx.db.patch(order._id, { preOrder: true, preOrderFrom: poFrom })
    await logOrder(ctx, order._id, `Has a pre-order product (${poFrom === "china" ? "China" : "Bangladesh"}) — moved to Pre-Order instead of Approved`, byName)
  }
  // (a returned exchange parcel's pairs go back into the main warehouse's stock: moveOrderStock does it, Emon 27 Dec)
  await moveOrderStock(ctx, order, from, to, byName)
  await updateCustomerStats(ctx, order, from, to)
  const now = Date.now()
  const patch: Partial<Doc<"orders">> = { status: to, statusChangedAt: now, updatedAt: now }
  // A system-sync note (Pathao status text, Nuport migration text) still goes in the order log below, but it
  // is never a real customer-given reason — never let it land in `reason`/`lastNote`, which the UI reads as
  // "someone found out and recorded why."
  if (reason && !opts.systemReason) { patch.reason = reason; patch.lastNote = `${STATUS_LABEL[to]}: ${reason}`; patch.lastNoteBy = byName }
  // ---- Advance-payment hold ----
  /**
   * Validate here, not only in `changeStatus`. This is the single choke point every caller passes through, so
   * a new entry point (a scan screen, a sync, an auto-approve) can't smuggle in an advance reason with no
   * amount and store a promise nobody can chase — which is exactly the state an agent would then have to
   * unpick by hand. Throwing before any write also means a bad batch leaves no half-applied orders.
   */
  if (isAdvanceReason(reason) && !opts.systemReason) {
    const checked = buildAdvanceFields({
      reason,
      expectedAdvanceAmount: opts.advance?.expectedAdvanceAmount,
      promisedPaymentDate: opts.advance?.promisedPaymentDate,
    })
    if (!checked.ok) throw new ConvexError(`${invoiceLabel(order)}: ${checked.error}`)
  }
  // Three distinct cases, deliberately not a single truthiness check:
  //  1. the reason IS an advance reason  → store the validated amount + date
  //  2. an ordinary reason on a hold/cancel → CLEAR both, so a re-held order can never show a previous promise
  //  3. a plain status move with no reason (approve, ship…) → leave the amount alone as history
  // Case 3 is why this can't key off `opts.advance` alone: buildAdvanceFields returns an EMPTY (but truthy)
  // object for an ordinary reason, so a truthiness test cleared the amount on every approve.
  if (isAdvanceReason(reason)) {
    patch.expectedAdvanceAmount = opts.advance?.expectedAdvanceAmount
    patch.promisedPaymentDate = opts.advance?.promisedPaymentDate
    patch.advanceClearedAt = undefined
  } else if (reason && !opts.systemReason && (to === "on_hold" || to === "cancelled")) {
    patch.expectedAdvanceAmount = undefined
    patch.promisedPaymentDate = undefined
  }
  /**
   * Machine-readable cancel code. Set only for the two advance-driven cancels, and CLEARED on any other
   * recoded cancel/hold reason so an order can never keep a stale `refused_advance` after its reason is
   * corrected to something ordinary. Left alone on a move that isn't a hold/cancel, so the history survives
   * a later approve exactly like expectedAdvanceAmount does.
   *
   * This lives inside applyStatus (not changeStatus) on purpose: every entry point — the status dialog, the
   * bulk action, the scan screen, a sync, an auto-approve — funnels through here, so the ledger stays in one
   * place and a new caller can't forget to record why the order died.
   */
  const cancelCode = advanceReasonCode(reason)
  if (cancelCode) patch.cancelReason = cancelCode
  else if (reason && !opts.systemReason && (to === "on_hold" || to === "cancelled")) patch.cancelReason = undefined
  // A confirmed order (someone already earned cx.order_confirmed for it, back when it first went Pending →
  // Approved) that turns out to be fake or a duplicate is a screening miss on that confirmation call itself —
  // not Fulfillment's or Marketing's doing. Gated on order.approvedAt so this only fires once the order was
  // actually confirmed: catching a fake/duplicate order BEFORE ever confirming it (straight from Pending) is
  // Customer Care doing its job right, not a mistake to flag.
  if (to === "cancelled" && reason && !opts.systemReason && order.approvedAt && ACCOUNTABILITY_ROUTING[reason] === "Customer Care") {
    // Route this to the agent who actually ran the confirmation call, not just the CX lead by default — it's
    // their screening miss specifically. Found via the cx.order_confirmed point they earned for this very
    // order; falls back to the department lead (inside raiseAccountabilityFlag) if that can't be found, e.g.
    // a migrated order confirmed before this system existed.
    const confirmedBy = await ctx.db
      .query("kpiEvents")
      .withIndex("by_rule_order", (q) => q.eq("ruleKey", "cx.order_confirmed").eq("orderId", order._id))
      .first()
    await raiseAccountabilityFlag(ctx, order, reason, undefined, byName, { ruleKey: "cx.bad_confirmation", assigneeName: confirmedBy?.staffName })
  }
  // Leaving hold/cancel for a live status means the advance question is settled (paid, waived, or the order
  // died) — stamp it so reporting can tell a live promise from an abandoned one, without erasing the amount
  // that was actually asked for.
  if (to !== "on_hold" && to !== "cancelled" && order.expectedAdvanceAmount !== undefined) {
    patch.advanceClearedAt = now
    // awardPoints resolves byName against the active staff list and no-ops otherwise, so a system actor
    // (Pathao sync, Auto-approve, Nuport sync…) moving this order never gets credited for a human's work; it
    // also refuses to award the same rule on the same order twice, which matters here since a later, ordinary
    // move of an already-cleared order would otherwise re-enter this branch and re-fire.
    await awardPoints(ctx, { staffName: byName, ruleKey: "cx.advance_secured", label: `Advance cleared — ${invoiceLabel(order)}`, orderId: order._id })
  }
  // ---- Ship-on-a-date hold ----
  // "Customer asked us to ship after <date>": the team puts the order on hold with that date, and the order
  // should come back to Approved by itself that day — nobody should have to remember to go find it. Only ever
  // meaningful while sitting on hold, so a move to any other status (including a manual, earlier approve)
  // clears it — the scheduled wake is spent either way. A same-status reason edit with no new date given also
  // clears it, for the same reason the advance fields do: a re-recorded hold can't silently keep an old promise.
  if (!opts.systemReason) patch.autoApproveAt = to === "on_hold" ? opts.autoApproveAt : undefined
  if (to === "approved" && !order.approvedAt) {
    patch.approvedAt = now
    // A plain confirmation call — "pending" is a brand-new order nobody has spoken to the customer about yet.
    // Doesn't overlap cx.advance_secured (a different trigger entirely) or cx.recovered_checkout (that order
    // is created already-approved from checkouts.convert, so it never passes through "pending" at all).
    if (from === "pending") {
      await awardPoints(ctx, { staffName: byName, ruleKey: "cx.order_confirmed", label: `Confirmed ${invoiceLabel(order)} over the phone`, orderId: order._id })
    }
  }
  if (to === "in_transit" && !order.shippedAt) {
    patch.shippedAt = now
    // Same Bangladesh calendar day it was approved — not "within 24 hours", since an order approved at 11pm and
    // dispatched at 7am the next morning is a normal, good turnaround, not a miss.
    if (order.approvedAt && bdDay(order.approvedAt) === bdDay(now)) {
      await awardPoints(ctx, { staffName: byName, ruleKey: "fulfillment.same_day_dispatch", label: `Dispatched ${invoiceLabel(order)} same day as approval`, orderId: order._id })
    } else if (order.approvedAt) {
      // Mirrors same_day_dispatch above: approved on one calendar day, not actually handed to the courier
      // until a later one. Only fires when we know the order WAS approved (so this is a real miss, not a
      // dispatch with no approval timestamp to compare against).
      await awardPoints(ctx, { staffName: byName, ruleKey: "fulfillment.late_dispatch", label: `${invoiceLabel(order)} wasn't dispatched the same day it was approved`, orderId: order._id })
    }
    // An exchange parcel is real extra work on top of an ordinary dispatch — packing the replacement, special
    // courier instructions, usually collecting the old item back — so it earns its own credit regardless of
    // how the same-day/fast timing above landed.
    if (order.isExchange) {
      await awardPoints(ctx, { staffName: byName, ruleKey: "fulfillment.exchange_dispatched", label: `Dispatched exchange replacement for ${invoiceLabel(order)}`, orderId: order._id })
    }
  }
  if (isDelivered(to) && !order.deliveredAt) {
    patch.deliveredAt = now
    const codRate = (await getSetting<number>(ctx, "codRate")) ?? 1
    const collected = to === "delivered_paid" || to === "delivered_due" ? order.due : 0
    if (order.courier !== "pickup") patch.codCost = Math.round(collected * codRate) / 100
    if (order.courierFee !== undefined && order.courierCost === undefined) patch.courierCost = order.courierFee
    // Credits Marketing only for the channels they actually paid to drive (Facebook/Instagram are the ad
    // channels Meta Ads runs on) — a delivered, paid order is the one outcome that proves the ad spend
    // turned into real money, not just a click or an abandoned checkout.
    if (order.source === "Facebook" || order.source === "Instagram") {
      const owners = await ownersConf(ctx)
      const lead = owners.byTeam["Marketing"]
      if (lead?.name) await awardPoints(ctx, { staffName: lead.name, ruleKey: "marketing.delivered_order", label: `${invoiceLabel(order)} (${order.source}) completed delivery`, orderId: order._id })
    }
  }
  if (to === "delivered_paid" && order.due > 0) {
    await ctx.db.insert("payments", { orderId: order._id, method: "Cash On Delivery", amount: order.due, reference: order.consignmentId, byName, at: now })
    patch.paidAmount = order.total
    patch.due = 0
  }
  await ctx.db.patch(order._id, patch)
  /**
   * The ledger line carries the money, not just the reason. "Status changed X → Cancelled — Refused advance
   * payment" tells a reader nothing about what was asked for; the timeline is the only place a support lead
   * can reconstruct a dispute months later, so the amount and the promised date belong in the text too.
   */
  const advanceNote = isAdvanceReason(reason) && opts.advance?.expectedAdvanceAmount !== undefined
    ? ` — advance ৳${opts.advance.expectedAdvanceAmount}` +
      (opts.advance.promisedPaymentDate ? ` due ${new Date(opts.advance.promisedPaymentDate).toISOString().slice(0, 10)}` : "")
    : ""
  // A same-status reason edit isn't a move — decrementing and re-incrementing the same counter would be a
  // no-op at best and a drift at worst, so counters and the "Status changed" log only fire on a real move.
  if (from !== to) {
    await bumpStatusCount(ctx, from, -1)
    await bumpStatusCount(ctx, to, 1)
    await logOrder(ctx, order._id, `Status changed ${STATUS_LABEL[from]} → ${STATUS_LABEL[to]}${reason ? ` — ${reason}` : ""}${advanceNote}`, byName)
  } else {
    await logOrder(ctx, order._id, `${STATUS_LABEL[to]} reason set to "${reason}"${advanceNote}`, byName)
  }
  if (opts.quiet) return // sync from Nuport: no notifications, webhooks or courier booking (Nuport already did those)
  await notify(ctx, "Order Status Updated.", `Sales Order ${invoiceLabel(order)} was set to ${STATUS_LABEL[to]}.`, order._id)
  await emitOrderEvent(ctx, order._id, to)

  // Send to Pathao at the step chosen in Settings (default In Transit, like Nuport; or Ready To Ship; or only by button)
  if (order.courier === "pathao" && !order.consignmentId && to === (await pathaoBookAt(ctx))) {
    await ctx.scheduler.runAfter(0, internal.pathao.bookOrder, { orderId: order._id })
  }
}

export const changeStatus = mutation({
  args: {
    ids: v.array(v.id("orders")),
    to: orderStatus,
    reason: v.optional(v.string()),
    // Only meaningful with one of the three ADVANCE_REASONS; validated in buildAdvanceFields.
    expectedAdvanceAmount: v.optional(v.number()),
    promisedPaymentDate: v.optional(v.number()),
    // Only meaningful with to: "on_hold" — the date the customer asked us to ship on; the order auto-approves
    // itself that day (see runAutoApprove).
    autoApproveAt: v.optional(v.number()),
  },
  handler: async (ctx, { ids, to, reason, expectedAdvanceAmount, promisedPaymentDate, autoApproveAt }) => {
    const me = await requirePerm(ctx, "orders.view")
    // Validate once, up front: a bad amount must not produce a half-applied batch.
    const advance = buildAdvanceFields({ reason, expectedAdvanceAmount, promisedPaymentDate })
    if (!advance.ok) throw new ConvexError(advance.error)
    const errors: string[] = []
    let done = 0
    for (const id of ids) {
      const order = await ctx.db.get(id)
      if (!order || order.deletedAt) continue
      if (!hasPerm(me.perms, moveKey(order.status as OrderStatus, to))) {
        errors.push(`${invoiceLabel(order)}: you can't move ${STATUS_LABEL[order.status as OrderStatus]} → ${STATUS_LABEL[to]}`)
        continue
      }
      // marking a parcel Returned (received back) never needs a reason: customer care and Pathao give it (Emon, 27 Dec)
      if (to !== "returned" && returnReasonMissing(to, order.reason, reason)) {
        errors.push(`${invoiceLabel(order)}: pick a return reason first`)
        continue
      }
      try {
        await applyStatus(ctx, order, to, me.staff.name, reason, { advance: advance.fields, autoApproveAt })
        done++
      } catch (e) {
        errors.push(e instanceof Error ? e.message : String(e))
      }
    }
    return { done, errors }
  },
})

/** "Fast action": scan or type invoice numbers / consignment IDs and move them all in one go. */
export const fastAction = mutation({
  args: { codes: v.array(v.string()), to: orderStatus, reason: v.optional(v.string()), exchangeOnly: v.optional(v.boolean()) },
  handler: async (ctx, { codes, to, reason, exchangeOnly }) => {
    const me = await requirePerm(ctx, "orders.view")
    const ids: Id<"orders">[] = []
    const notFound: string[] = []
    const partDone: string[] = []
    for (const raw of codes.map((c) => c.trim()).filter(Boolean)) {
      const num = Number(raw.replace(/^bb-?/i, ""))
      let o = Number.isFinite(num) && num > 0 ? await ctx.db.query("orders").withIndex("by_invoice", (q) => q.eq("invoiceNo", num)).first() : null
      if (!o) o = await ctx.db.query("orders").withIndex("by_consignment", (q) => q.eq("consignmentId", raw)).first()
      if (!o) o = await ctx.db.query("orders").withIndex("by_invoice_code", (q) => q.eq("invoiceCode", raw.toUpperCase())).first()
      if (!o) { notFound.push(raw); continue }
      // a part-returned parcel: the pairs that come back are their own Pending Return order, so scanning the parcel
      // (its invoice or Pathao ID) marks THAT order, never the pairs the customer kept
      if ((to === "returned" || to === "damaged") && isDelivered(o.status as OrderStatus)) {
        const parts = (await ctx.db.query("orders").withIndex("by_part_return", (q) => q.eq("partReturnOfId", o!._id)).collect()).filter((c) => !c.deletedAt)
        const open = parts.filter((c) => c.status === "pending_returned")
        if (open.length) { for (const c of open) ids.push(c._id); continue }
        if (parts.length) { partDone.push(`${invoiceLabel(o)}: the pair(s) that came back are already on ${parts.map((c) => `${invoiceLabel(c)} (${STATUS_LABEL[c.status as OrderStatus]})`).join(", ")}; the rest was delivered`); continue }
      }
      ids.push(o._id)
    }
    const errors: string[] = [...notFound.map((n) => `${n}: not found`), ...partDone]
    const moved: string[] = []
    // what the scan screen shows for each parcel: status, when it was last scanned, and look-alike parcels
    const details: {
      label: string; customer: string; items: string; from: string; status: string; moved: boolean; error?: string
      already?: { at: number; by: string }; same: { label: string; status: string; at: number }[]
    }[] = []
    let done = 0
    for (const id of ids) {
      const order = (await ctx.db.get(id))!
      const label = invoiceLabel(order)
      const from = order.status
      let error: string | undefined
      let already: { at: number; by: string } | undefined
      if (exchangeOnly !== undefined && !!order.isExchange !== exchangeOnly) {
        error = exchangeOnly ? `${label}: NOT an exchange order — use “Handed over → In Transit”` : `${label}: this is an EXCHANGE order — use “Exchange handed over”`
      } else if (order.status === to) {
        // scanned twice: when and by whom it got this status
        const ev = (await ctx.db.query("orderEvents").withIndex("by_order", (q) => q.eq("orderId", id)).order("desc").take(30))
          .find((e) => e.type === "log" && e.text.includes(`→ ${STATUS_LABEL[to]}`))
        already = { at: ev?.at ?? order.statusChangedAt ?? order.updatedAt, by: ev?.byName ?? "" }
        error = `${label}: ALREADY ${STATUS_LABEL[to]}`
      } else if (!hasPerm(me.perms, moveKey(order.status as OrderStatus, to))) error = `${label}: not allowed`
      // Return scan never asks for a reason: reasons come from customer care and Pathao (Emon, 27 Dec)
      else {
        // a reason the call team already logged is kept; the scan's one-tap reason only fills a missing one
        const r = (to === "returned" || to === "damaged") && isRealReason(order.reason) ? undefined : reason
        try { await applyStatus(ctx, order, to, me.staff.name, r); done++; moved.push(label) } catch (e) { error = e instanceof Error ? e.message : String(e) }
      }
      if (error) errors.push(error)
      // same customer + same products in another live order = maybe packed twice
      const key = (o: Doc<"orders">) => o.items.map((i) => `${i.sku}x${i.qty}`).sort().join("|")
      const same = (await ctx.db.query("orders").withIndex("by_phone", (q) => q.eq("phone", order.phone)).order("desc").take(20))
        .filter((o) => o._id !== order._id && !o.deletedAt && o.status !== "cancelled" && Math.abs(o.createdAt - order.createdAt) < 30 * 86400000 && key(o) === key(order))
        .map((o) => ({ label: invoiceLabel(o), status: STATUS_LABEL[o.status as OrderStatus] ?? o.status, at: o.createdAt }))
      const now = (await ctx.db.get(id))!
      details.push({
        label, customer: order.customerName, items: order.items.map((i) => `${i.qty} × ${i.name}${i.attrs ? ` · ${i.attrs}` : ""}`).join(", "),
        from: STATUS_LABEL[from as OrderStatus] ?? from, status: STATUS_LABEL[now.status as OrderStatus] ?? now.status,
        moved: !error, error, already, same,
      })
    }
    return { done, errors, moved, details, notFound }
  },
})

/** Used by the Pathao sync job and auto-approve. */
export const systemStatus = internalMutation({
  args: { id: v.id("orders"), to: orderStatus, note: v.string(), byName: v.optional(v.string()) },
  handler: async (ctx, { id, to, note, byName }) => {
    const order = await ctx.db.get(id)
    if (!order || order.deletedAt || order.status === to) return false
    // Pathao briefly reported a return and then delivered the parcel (a rider's wrong scan, then re-assigned).
    // Undo the return, but ONLY when Pathao itself moved it to Pending Return — a return marked by a person
    // (customer sent it back after delivery) is never undone by the courier status.
    let undoReturn = false
    if (order.status === "pending_returned" && to === "delivered_due") {
      const events = await ctx.db.query("orderEvents").withIndex("by_order", (q) => q.eq("orderId", id)).order("desc").take(60)
      const last = events.find((e) => e.text.startsWith("Status changed") && e.text.includes("→ Pending Return"))
      undoReturn = !!last && /^pathao/i.test(last.byName)
    }
    if (!undoReturn && !canTransition(order.status as OrderStatus, to)) return false
    // Pathao "Partial Delivery": the customer kept some pairs and the rest come back. The order is Delivered for what
    // was kept; the team picks the pairs coming back (Return one item) and scans them in when they arrive.
    const partial = /partial/i.test(note) && (to === "delivered_due" || to === "delivered_paid")
    if ((to === "pending_returned" || to === "returned") && (await partialNeedsSplit(ctx, order))) return false
    await applyStatus(ctx, order, to, byName ?? "Pathao sync", note, { systemReason: true, force: undoReturn })
    if (partial && !order.partialDeliveryAt) {
      await ctx.db.patch(id, { partialDeliveryAt: Date.now() })
      await logOrder(ctx, id, "Pathao delivered only part of this parcel: open Return one item and pick the pair(s) coming back", byName ?? "Pathao sync")
    }
    if (undoReturn) {
      // the "return call overdue" case no longer applies — the parcel was delivered
      for (const f of await ctx.db.query("opsFlags").withIndex("by_order", (q) => q.eq("orderId", id)).collect()) {
        if (f.status === "open" && f.reason === "Return call overdue") await ctx.db.patch(f._id, { status: "archived", archivedAt: Date.now(), archivedBy: "BlackBole Ops (automatic)", archiveReason: "Parcel was delivered — return undone", closedAt: Date.now() })
      }
    }
    return true
  },
})

export const runAutoApprove = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now()
    // On Hold is the common case now: a customer asked to ship on a specific date, the team put the order on
    // hold and gave that date, and it should come back to Approved by itself without anyone having to remember
    // it. Pending is kept too for any order scheduled before it was ever held.
    const due = (await ctx.db.query("orders").withIndex("by_auto_approve", (q) => q.gt("autoApproveAt", 0).lte("autoApproveAt", now)).take(200))
      .filter((o) => (o.status === "pending" || o.status === "on_hold") && !o.deletedAt)
    for (const o of due) {
      try { await applyStatus(ctx, o, "approved", "Auto-approve", "Scheduled auto-approve") } catch (e) {
        await ctx.db.patch(o._id, { autoApproveAt: undefined })
        await logOrder(ctx, o._id, `Auto-approve skipped: ${e instanceof Error ? e.message : e}`, "System")
      }
    }
  },
})

// ---------- edits ----------
async function partnerForLocation(ctx: QueryCtx, locationId: Id<"locations">, exchange: boolean) {
  const all = (await ctx.db.query("deliveryPartners").collect()).filter((p) => p.active && !p.deletedAt && !p.missionOnly && p.locationId === locationId)
  return all.find((p) => p.provider === "pathao" && !!p.isExchange === exchange) ?? (await defaultPartner(ctx, locationId))
}

export const update = mutation({
  args: {
    id: v.id("orders"),
    ...addressFields,
    locationId: v.id("locations"),
    deliveryPartnerId: v.optional(v.id("deliveryPartners")),
    deliveryType: v.string(),
    source: v.string(),
    items: itemsInput,
    keepUnmatched: v.array(v.string()),
    discount: v.number(),
    deliveryFee: v.number(),
    customerNote: v.optional(v.string()),
    additionalInfo: v.optional(v.string()),
  },
  handler: async (ctx, a) => {
    const me = await requirePerm(ctx, "orders.edit")
    const order = await ctx.db.get(a.id)
    if (!order) throw new ConvexError("Order not found")
    const editable = ["pending", "on_hold", "approved", "processing", "pre_order", "pre_order_bd"]
    if (!editable.includes(order.status)) throw new ConvexError("Only Pending, On Hold, Approved, Processing or Pre-Order orders can be edited")
    if (order.consignmentId) throw new ConvexError("This order is already booked with the courier")
    const phone = normalizePhone(a.phone)
    if (!/^01\d{9}$/.test(phone)) throw new ConvexError("Phone number looks wrong")

    const items = [...order.items.filter((i) => !i.variantId && a.keepUnmatched.includes(i.sku)), ...(await buildItems(ctx, a.items))]
    if (items.length === 0) throw new ConvexError("An order needs at least one product")
    const reserved = STATUS_BUCKET[order.status as OrderStatus] !== "available"
    // Operation Delta Force: an edit that leaves only mission products (e.g. a won-back cart once its colour and size
    // are picked) ships from the mission warehouse, whatever warehouse the form still shows (Emon, 27 Dec)
    let missionMoved: string | null = null
    if (!order.isExchange && !order.exchangeOfId && a.deliveryType !== "pickup") {
      const m = await missionMatch(ctx, items, order.createdAt)
      const formLoc = await ctx.db.get(a.locationId)
      if (m?.route && m.cfg.locationId && a.locationId !== m.cfg.locationId && !formLoc?.noCourier) {
        a = { ...a, locationId: m.cfg.locationId as Id<"locations">, deliveryPartnerId: undefined }
        missionMoved = m.cfg.name
      }
    }
    const locationChanged = a.locationId !== order.locationId
    if (reserved) await moveOrderStock(ctx, order, order.status as OrderStatus, "pending", me.staff.name)

    const newLoc = await ctx.db.get(a.locationId)
    if (newLoc?.isOutlet) throw new ConvexError(`${newLoc.name} is an outlet — orders can't be shipped from it. Move the pair to a warehouse first.`)
    const noCourier = !!newLoc?.noCourier // exchange warehouse: never Pathao
    // Warehouse changed and no courier picked: use the courier linked to the new warehouse (was: kept the old warehouse's Pathao store)
    // Operation Delta Force: a mission order moved to the mission warehouse goes on the mission's Pathao account
    const mission = order.isExchange || order.exchangeOfId ? null : await missionMatch(ctx, items, order.createdAt)
    const missionPartner = mission && a.locationId === mission.cfg.locationId ? await readyPartner(ctx, mission.cfg) : null
    const partner = noCourier ? null : a.deliveryPartnerId ? await ctx.db.get(a.deliveryPartnerId)
      : locationChanged ? (missionPartner ?? await partnerForLocation(ctx, a.locationId, !!order.isExchange)) : null
    const t = orderTotals(items, a.discount, a.deliveryFee, order.paidAmount)
    await ctx.db.patch(order._id, {
      customerName: a.customerName, phone, email: a.email, address: a.address, cityName: a.cityName,
      pathaoCityId: a.pathaoCityId, pathaoZoneId: a.pathaoZoneId, pathaoAreaId: a.pathaoAreaId,
      zoneName: a.zoneName, areaName: a.areaName, locationId: a.locationId, deliveryType: a.deliveryType,
      deliveryPartnerId: a.deliveryType === "pickup" || noCourier ? undefined : partner?._id ?? order.deliveryPartnerId,
      deliveryPartnerName: a.deliveryType === "pickup" ? undefined : noCourier ? "Exchange — not sent to Pathao" : partner?.name ?? order.deliveryPartnerName,
      courier: a.deliveryType === "pickup" ? "pickup" : noCourier ? "manual" : (partner?.provider ?? "pathao") === "pathao" ? "pathao" : "manual",
      ...(noCourier ? { isExchange: true } : {}),
      source: a.source, items, discount: a.discount, deliveryFee: a.deliveryFee, subtotal: t.subtotal, total: t.total, due: t.due,
      customerNote: a.customerNote, additionalInfo: a.additionalInfo, updatedAt: Date.now(),
      itemCount: items.reduce((s, i) => s + i.qty, 0), purchaseCost: await computePurchaseCost(ctx, items),
      hasUpsell: order.hasUpsell || a.source === "Up Sell",
      mission: mission ? MISSION : undefined,
      ...(await (async () => { const f = await preOrderOrigin(ctx, items); return { preOrder: f !== null || undefined, preOrderFrom: f ?? undefined } })()),
    })
    if (reserved) {
      const fresh = (await ctx.db.get(order._id))!
      await moveOrderStock(ctx, fresh, "pending", order.status as OrderStatus, me.staff.name)
    }
    await logOrder(ctx, order._id, `Order edited${locationChanged ? " (warehouse changed)" : ""}. Total now ৳${t.total}`, me.staff.name)
    if (missionMoved) await logOrder(ctx, order._id, `${missionMoved}: only mission products now, so it ships from the mission warehouse`, "System")
  },
})

export const setDates = mutation({
  args: {
    ids: v.array(v.id("orders")),
    shippingDate: v.optional(v.number()),
    followUpAt: v.optional(v.union(v.number(), v.null())),
    autoApproveAt: v.optional(v.union(v.number(), v.null())),
  },
  handler: async (ctx, a) => {
    const me = await requirePerm(ctx, "orders.edit")
    for (const id of a.ids) {
      const patch: Partial<Doc<"orders">> = { updatedAt: Date.now() }
      const bits: string[] = []
      if (a.shippingDate !== undefined) { patch.shippingDate = a.shippingDate; bits.push("shipping date") }
      if (a.followUpAt !== undefined) { patch.followUpAt = a.followUpAt ?? undefined; bits.push("follow-up date") }
      if (a.autoApproveAt !== undefined) { patch.autoApproveAt = a.autoApproveAt ?? undefined; bits.push("auto-approve date") }
      await ctx.db.patch(id, patch)
      await logOrder(ctx, id, `Updated ${bits.join(", ")}`, me.staff.name)
    }
  },
})

export const setCosts = mutation({
  args: { id: v.id("orders"), purchaseCost: v.number(), codCost: v.number(), courierCost: v.number(), otherCost: v.number() },
  handler: async (ctx, a) => {
    const me = await requirePerm(ctx, "orders.costs")
    const { id, ...costs } = a
    await ctx.db.patch(id, { ...costs, updatedAt: Date.now() })
    await logOrder(ctx, id, `Costs updated — purchase ৳${a.purchaseCost}, COD ৳${a.codCost}, courier ৳${a.courierCost}, other ৳${a.otherCost}`, me.staff.name)
  },
})

export const addNote = mutation({
  args: { id: v.id("orders"), text: v.string() },
  handler: async (ctx, { id, text }) => {
    const me = await requirePerm(ctx, "orders.view")
    if (!text.trim()) return
    const o = await ctx.db.get(id)
    await logOrder(ctx, id, text.trim(), me.staff.name, "note")
    if (o) await ctx.db.patch(id, { noteCount: (o.noteCount ?? 0) + 1, lastNote: text.trim(), lastNoteBy: me.staff.name })
  },
})

export const logCall = mutation({
  args: { id: v.id("orders"), outcome: v.string(), note: v.optional(v.string()), followUpAt: v.optional(v.number()) },
  handler: async (ctx, { id, outcome, note, followUpAt }) => {
    const me = await requirePerm(ctx, "orders.view")
    const order = await ctx.db.get(id)
    if (!order) throw new ConvexError("Order not found")
    await ctx.db.patch(id, {
      callCount: order.callCount + 1, lastCallOutcome: outcome, updatedAt: Date.now(),
      followUpAt: followUpAt || undefined, // a new call without a follow-up time clears the old one
    })
    const when = followUpAt ? ` · follow up ${new Date(followUpAt + 6 * 3600000).toISOString().slice(0, 16).replace("T", " ")}` : ""
    await logOrder(ctx, id, `${note?.trim() ? `${outcome} — ${note.trim()}` : outcome}${when}`, me.staff.name, "call", outcome)
  },
})

/** Set or correct the reason on an order after the fact — e.g. a migrated order whose reason is just a
 *  placeholder, or a return logged without one. Doesn't touch status, just the record. */
/** reason = short category (a preset, or free text typed as "Other") — never raw courier/migration text.
 *  note = the customer's own words, Bangla or English, exactly as they said it — real data for later analysis
 *  (return-reason patterns, fulfillment mistakes, AI processing), kept separate from the category on purpose. */
export const setReason = mutation({
  args: {
    id: v.id("orders"), reason: v.string(), note: v.optional(v.string()),
    // Same advance block the status dialog sends. The post-hoc "Edit reason" path can record an advance
    // reason too (a Super Admin correcting a cancel the next morning), so it must write the exact same
    // fields — otherwise the same reason would carry the money in one dialog and not the other.
    expectedAdvanceAmount: v.optional(v.number()),
    promisedPaymentDate: v.optional(v.number()),
  },
  handler: async (ctx, { id, reason, note, expectedAdvanceAmount, promisedPaymentDate }) => {
    const me = await requirePerm(ctx, "orders.edit")
    const order = await ctx.db.get(id)
    if (!order) throw new ConvexError("Order not found")
    const clean = reason.trim()
    if (!clean) throw new ConvexError("Enter a reason")
    const cleanNote = note?.trim() || undefined
    if (!cleanNote) throw new ConvexError("Write what the customer actually said before saving — that's the real data this is for.")
    // Once a real, human-logged reason is on file, lock it — only a Super Admin can change it, so the record
    // can't quietly get edited after the fact. A system-sync placeholder doesn't count as "already logged";
    // the first real human entry always goes through.
    if (isRealReason(order.reason) && order.reasonAt && !hasPerm(me.perms, "*")) {
      throw new ConvexError("This reason has already been logged — ask a Super Admin to change it.")
    }
    const advance = buildAdvanceFields({ reason: clean, expectedAdvanceAmount, promisedPaymentDate })
    if (!advance.ok) throw new ConvexError(advance.error)
    await ctx.db.patch(id, {
      reason: clean,
      reasonNote: cleanNote,
      reasonBy: me.staff.name,
      reasonAt: Date.now(),
      lastNote: `${STATUS_LABEL[order.status as OrderStatus]}: ${clean}`,
      lastNoteBy: me.staff.name,
      updatedAt: Date.now(),
      // advance fields travel with the reason here too, so the two dialogs can't disagree
      ...(isAdvanceReason(clean)
        ? { expectedAdvanceAmount: advance.fields.expectedAdvanceAmount, promisedPaymentDate: advance.fields.promisedPaymentDate, advanceClearedAt: undefined }
        : {}),
      cancelReason: advanceReasonCode(clean),
    })
    const advanceNote = isAdvanceReason(clean) && advance.fields.expectedAdvanceAmount !== undefined
      ? ` — advance ৳${advance.fields.expectedAdvanceAmount}` +
        (advance.fields.promisedPaymentDate ? ` due ${new Date(advance.fields.promisedPaymentDate).toISOString().slice(0, 10)}` : "")
      : ""
    await logOrder(ctx, id, `Reason set: ${clean}${advanceNote}${cleanNote ? ` — "${cleanNote}"` : ""}`, me.staff.name)
  },
})

/** Post-delivery feedback call — how did it actually go. Its own field (`csat`) and its own log type so it
 *  never touches callCount/lastCallOutcome, which the pre-delivery confirmation-call cron reads. */
export const logCsat = mutation({
  args: { id: v.id("orders"), outcome: v.string(), note: v.optional(v.string()), followUpAt: v.optional(v.number()) },
  handler: async (ctx, { id, outcome, note, followUpAt }) => {
    const me = await requirePerm(ctx, "orders.view")
    const order = await ctx.db.get(id)
    if (!order) throw new ConvexError("Order not found")
    const cleanNote = note?.trim() || undefined
    // No note needed when nothing was actually said (couldn't reach them, or they declined) — otherwise this
    // is the real customer-given data the call exists to capture, so it's required.
    if (!cleanNote && !CSAT_FOLLOWUP_OUTCOMES.includes(outcome) && outcome !== "Declined to answer") {
      throw new ConvexError("Write what the customer actually said before saving.")
    }
    // A finished outcome is locked once logged — only a Super Admin can correct it. "Could not reach" stays
    // open, since that's not a finished call, it's a signal to try again.
    const existing = order.csat as { outcome: string } | undefined
    if (existing && !CSAT_FOLLOWUP_OUTCOMES.includes(existing.outcome) && !hasPerm(me.perms, "*")) {
      throw new ConvexError("This feedback call has already been logged — ask a Super Admin to change it.")
    }
    const csat = { outcome, note: cleanNote, byName: me.staff.name, at: Date.now() }
    // a new log without a follow-up time clears any old one — same pattern as the confirmation-call follow-up
    await ctx.db.patch(id, { csat, csatFollowUpAt: followUpAt, updatedAt: Date.now() })
    await logOrder(ctx, id, `Feedback call: ${outcome}${csat.note ? ` — ${csat.note}` : ""}`, me.staff.name, "call", outcome)
    // Only a call that actually reached a real outcome — "Could not reach" is a call that didn't happen yet,
    // not a completed feedback call, so it earns nothing (and the agent can simply try again later).
    if (!CSAT_FOLLOWUP_OUTCOMES.includes(outcome)) {
      await awardPoints(ctx, { staffName: me.staff.name, ruleKey: "cx.feedback_logged", label: `Post-delivery feedback call: ${outcome}`, orderId: id })
    }
  },
})

// Each real return reason gets its own named rule key (instead of the generic ops.flag_raised every reason used
// to share) so the rule book and the kpiEvents ledger show exactly what went wrong, not just that "a flag was
// raised" — a wrong-size pick and a late courier run look identical under the generic key but are completely
// different misses to fix. Three reasons aren't anyone's packing/listing mistake (RETURN_AT_FAULT_REASONS in
// rules.ts leaves them out) but still route to Customer Care by elimination — see the comment on
// ACCOUNTABILITY_ROUTING in rules.ts for why that's a screening-outcome signal, not a fault claim.
const RETURN_REASON_RULE_KEY: Record<string, KpiRuleKey> = {
  "Wrong product sent": "fulfillment.wrong_item_sent",
  "Wrong size sent": "fulfillment.wrong_size_sent",
  "Damaged / defective": "fulfillment.damaged_sent",
  "Late delivery": "fulfillment.late_delivery_return",
  "Doesn't match description": "marketing.listing_mismatch",
  "Customer changed mind": "cx.return_after_confirm",
  "Size didn't fit": "cx.return_after_confirm",
  "Other": "cx.return_after_confirm",
}

/** Post-return feedback call — same idea as logCsat, but for a returned/damaged order: an actual call to the
 *  customer confirming why it came back, not the category logged by setReason when the return was first
 *  raised. Its own field (`returnCsat`) so it never collides with `reason`/`reasonNote`. */
export const logReturnCsat = mutation({
  args: { id: v.id("orders"), outcome: v.string(), note: v.optional(v.string()), followUpAt: v.optional(v.number()) },
  handler: async (ctx, { id, outcome, note, followUpAt }) => {
    const me = await requirePerm(ctx, "orders.view")
    const order = await ctx.db.get(id)
    if (!order) throw new ConvexError("Order not found")
    const cleanNote = note?.trim() || undefined
    if (!cleanNote && !CSAT_FOLLOWUP_OUTCOMES.includes(outcome) && outcome !== "Declined to answer") {
      throw new ConvexError("Write what the customer actually said before saving.")
    }
    const existing = order.returnCsat as { outcome: string } | undefined
    if (existing && !CSAT_FOLLOWUP_OUTCOMES.includes(existing.outcome) && !hasPerm(me.perms, "*")) {
      throw new ConvexError("This return feedback call has already been logged — ask a Super Admin to change it.")
    }
    const returnCsat = { outcome, note: cleanNote, byName: me.staff.name, at: Date.now() }
    await ctx.db.patch(id, { returnCsat, returnCsatFollowUpAt: followUpAt, updatedAt: Date.now() })
    await logOrder(ctx, id, `Return feedback call: ${outcome}${returnCsat.note ? ` — ${returnCsat.note}` : ""}`, me.staff.name, "call", outcome)
    // Confirmed at-fault reason — the department that caused it owes a real answer, inside this system.
    await raiseAccountabilityFlag(ctx, order, outcome, cleanNote, me.staff.name, { ruleKey: RETURN_REASON_RULE_KEY[outcome] })
  },
})

/** Recovery call — after an at-fault return, did we win the customer back with a fresh order. Same shape and
 *  rules as logReturnCsat, its own field so it never collides with the return call that triggered it. */
export const logRecovery = mutation({
  args: { id: v.id("orders"), outcome: v.string(), note: v.optional(v.string()), followUpAt: v.optional(v.number()) },
  handler: async (ctx, { id, outcome, note, followUpAt }) => {
    const me = await requirePerm(ctx, "orders.view")
    const order = await ctx.db.get(id)
    if (!order) throw new ConvexError("Order not found")
    const cleanNote = note?.trim() || undefined
    if (!cleanNote && !CSAT_FOLLOWUP_OUTCOMES.includes(outcome) && outcome !== "Declined to answer") {
      throw new ConvexError("Write what the customer actually said before saving.")
    }
    const existing = order.recovery as { outcome: string } | undefined
    if (existing && !CSAT_FOLLOWUP_OUTCOMES.includes(existing.outcome) && !hasPerm(me.perms, "*")) {
      throw new ConvexError("This recovery call has already been logged — ask a Super Admin to change it.")
    }
    const recovery = { outcome, note: cleanNote, byName: me.staff.name, at: Date.now() }
    await ctx.db.patch(id, { recovery, recoveryFollowUpAt: followUpAt, updatedAt: Date.now() })
    await logOrder(ctx, id, `Recovery call: ${outcome}${recovery.note ? ` — ${recovery.note}` : ""}`, me.staff.name, "call", outcome)
  },
})

export const addPayment = mutation({
  args: { id: v.id("orders"), amount: v.number(), method: v.string(), reference: v.optional(v.string()) },
  handler: async (ctx, a) => {
    // Customer Care (can edit orders) records the advance a customer sends; Fulfillment keeps its own "Add payments" right.
    const me = await requirePerm(ctx)
    if (!hasPerm(me.perms, "orders.payments") && !hasPerm(me.perms, "orders.edit")) throw new ConvexError("You don't have permission for this action.")
    const order = await ctx.db.get(a.id)
    if (!order) throw new ConvexError("Order not found")
    if (a.amount <= 0) throw new ConvexError("Amount must be more than 0")
    await ctx.db.insert("payments", { orderId: a.id, method: a.method, amount: a.amount, reference: a.reference, byName: me.staff.name, at: Date.now() })
    const paid = order.paidAmount + a.amount
    await ctx.db.patch(a.id, { paidAmount: paid, due: Math.max(0, order.total - paid), paymentMethod: paid >= order.total && (!order.paymentMethod || order.paymentMethod === "Cash On Delivery") ? a.method : order.paymentMethod ?? "Cash On Delivery", updatedAt: Date.now() })
    await logOrder(ctx, a.id, `Payment ৳${a.amount} via ${a.method}${a.reference ? ` (${a.reference})` : ""}`, me.staff.name, "payment")
  },
})

/** Exchange: a new order linked to the original, sent via an exchange delivery partner. */
export const createExchange = mutation({
  args: {
    id: v.id("orders"), items: itemsInput, deliveryFee: v.number(), note: v.optional(v.string()),
    oldItemCredit: v.optional(v.number()), // price of the old item, taken off the exchange order (the customer already paid for it)
    advanceAmount: v.optional(v.number()), advanceMethod: v.optional(v.string()), advanceReference: v.optional(v.string()), advanceKind: v.optional(v.string()),
  },
  handler: async (ctx, a) => {
    const me = await requirePerm(ctx, "orders.create")
    const o = await ctx.db.get(a.id)
    if (!o) throw new ConvexError("Order not found")
    // Exchange parcels go out of an exchange warehouse (same city) and are never booked on Pathao as a new order
    const locs = await ctx.db.query("locations").collect()
    const origLoc = locs.find((l) => l._id === o.locationId)
    const dhaka = /dhaka/i.test(origLoc?.name ?? "")
    const exWh = locs.find((l) => l.noCourier && !l.isOutlet && l.active && /dhaka/i.test(l.name) === dhaka) ?? locs.find((l) => l.noCourier && !l.isOutlet && l.active)
    const partners = (await ctx.db.query("deliveryPartners").collect()).filter((p) => p.active && p.isExchange && !p.deletedAt)
    const partner = exWh ? null : partners.find((p) => p.locationId === o.locationId) ?? partners[0]
    const items = await buildItems(ctx, a.items)
    const res = await insertOrder(ctx, {
      source: o.source, customerName: o.customerName, phone: o.phone, email: o.email, address: o.address, cityName: o.cityName,
      pathaoCityId: o.pathaoCityId, pathaoZoneId: o.pathaoZoneId, pathaoAreaId: o.pathaoAreaId, zoneName: o.zoneName, areaName: o.areaName,
      locationId: exWh?._id ?? o.locationId, deliveryPartnerId: exWh ? undefined : partner?._id ?? o.deliveryPartnerId, deliveryType: o.deliveryType,
      items, discount: Math.max(0, a.oldItemCredit ?? 0), deliveryFee: a.deliveryFee, customerNote: a.note, isExchange: true, exchangeOfId: o._id,
      advance: (a.advanceAmount ?? 0) > 0 ? { amount: a.advanceAmount!, method: a.advanceMethod ?? "bKash", reference: a.advanceReference?.trim() || undefined, kind: a.advanceKind } : undefined,
      additionalInfo: `EXCHANGE parcel of ${invoiceLabel(o)}${o.consignmentId ? ` — Pathao ID ${o.consignmentId}` : ""}${a.oldItemCredit ? ` — old item credit ৳${a.oldItemCredit}` : ""}`,
    }, me.staff.name)
    await logOrder(ctx, o._id, `Exchange order BB-${res.invoiceNo} created`, me.staff.name)
    return res
  },
})

/** Return ONE item (or some units) of a delivered / partially delivered order. The returned units are split off into
 *  their own "Pending Return" order (so the warehouse and the customer's record see a real return); the original keeps
 *  only what the customer kept and stays Delivered. Never returns the whole order — that is the normal Pending Return move. */
export const splitReturn = mutation({
  args: {
    id: v.id("orders"),
    lines: v.array(v.object({ index: v.number(), qty: v.number() })),
    reason: v.optional(v.string()),
    // the old pair(s) coming back from an exchange of this order (the customer kept the new pair from that exchange)
    exchangeId: v.optional(v.id("orders")),
  },
  handler: async (ctx, a) => {
    const me = await requirePerm(ctx, "orders.edit")
    const o = await ctx.db.get(a.id)
    if (!o || o.deletedAt) throw new ConvexError("Order not found")
    if (a.exchangeId) {
      const ex = await ctx.db.get(a.exchangeId)
      if (!ex || ex.deletedAt || ex.exchangeOfId !== o._id) throw new ConvexError("That exchange order does not belong to this order")
      return await exchangeReturnCore(ctx, o, ex, a.lines, a.reason, me.staff.name)
    }
    return await splitReturnCore(ctx, o, a.lines, a.reason, me.staff.name)
  },
})

/** The old pair(s) of an exchange coming back (Pathao's "RE…" parcel, or handed back at the outlet). The customer paid
 *  for the pair on this order and kept the new pair from the exchange order, so the money stays where it is: this order
 *  keeps its items, total and payment, and the customer's record shows no return. The pairs coming back become their
 *  own ৳0 Pending Return order (partReturnOfId, isExchange), so this order shows which pair came back and scanning this
 *  order or its Pathao ID marks that return order Returned, which puts the pair back on the shelf (BB-12883, 29 Dec). */
export async function exchangeReturnCore(ctx: MutationCtx, o: Doc<"orders">, ex: Doc<"orders">, lines: { index: number; qty: number }[], reasonIn: string | undefined, byName: string) {
  if (!isDelivered(o.status)) throw new ConvexError("Only a delivered order can take back the old pair of an exchange")
  const want = new Map<number, number>()
  for (const l of lines) {
    if (!Number.isInteger(l.qty) || l.qty <= 0) continue
    want.set(l.index, (want.get(l.index) ?? 0) + l.qty)
  }
  if (want.size === 0) throw new ConvexError("Pick the pair that came back")
  // pairs already taken back on an earlier old-pair return of this order can't come back twice
  const earlier = (await ctx.db.query("orders").withIndex("by_part_return", (q) => q.eq("partReturnOfId", o._id)).collect())
    .filter((c) => !c.deletedAt && c.isExchange && c.status !== "cancelled")
  const backBefore = (it: Doc<"orders">["items"][number]) => earlier.reduce((s, c) => s + c.items.filter((x) => x.sku === it.sku).reduce((t, x) => t + x.qty, 0), 0)
  const back: Doc<"orders">["items"] = []
  for (const [idx, q] of want) {
    const it = o.items[idx]
    if (!it) throw new ConvexError("That item is not on this order")
    const left = it.qty - backBefore(it)
    if (q > left) throw new ConvexError(left <= 0 ? `${it.name}${it.attrs ? ` / ${it.attrs}` : ""} is already marked as come back` : `Only ${left} of ${it.name} left on this order`)
    back.push({ ...it, qty: q, discount: it.price * q }) // ৳0: the customer already paid for it on this order
  }
  const now = Date.now()
  const label = invoiceLabel(o)
  const exLabel = invoiceLabel(ex)
  const reason = reasonIn?.trim()
  const what = back.map((i) => `${i.name}${i.attrs ? ` / ${i.attrs}` : ""} ×${i.qty}`).join(", ")
  const rt = orderTotals(back, 0, 0, 0)
  const invoiceNo = await nextCounter(ctx, "invoice", (await getSetting<number>(ctx, "invoiceStart")) ?? 20001)
  const childId = await ctx.db.insert("orders", {
    invoiceNo, status: "pending_returned", source: o.source, customerId: o.customerId, customerName: o.customerName, phone: o.phone, email: o.email,
    address: o.address, cityName: o.cityName, zoneName: o.zoneName, areaName: o.areaName, locationId: o.locationId, deliveryType: o.deliveryType,
    items: back, subtotal: rt.subtotal, discount: 0, deliveryFee: 0, paidAmount: 0, total: 0, due: 0,
    paymentMethod: o.paymentMethod, courier: "manual", callCount: 0, createdByName: byName, createdAt: now, updatedAt: now, statusChangedAt: now,
    noteCount: 0, itemCount: back.reduce((s, i) => s + i.qty, 0), hasUpsell: false, partReturnOfId: o._id, isExchange: true,
    reason: reason || "Exchange — old pair",
    additionalInfo: `OLD PAIR of exchange ${exLabel} (order ${label})${ex.returnConsignmentId ? ` — Pathao return ${ex.returnConsignmentId}` : ""}`,
    purchaseCost: 0,
  })
  await bumpStatusCount(ctx, "pending_returned", 1)
  const child = (await ctx.db.get(childId))!
  await moveOrderStock(ctx, child, o.status, "pending_returned", byName) // sold → returning
  await logOrder(ctx, childId, `Old pair of exchange ${exLabel} — ${what}. Scan ${label} or its Pathao ID when it is back in the warehouse: the scan marks this order Returned`, byName)
  await logOrder(ctx, o._id, `Old pair from exchange ${exLabel} coming back: ${what} → return order BB-${invoiceNo}. Order total and payment unchanged`, byName)
  return { orderId: childId, invoiceNo }
}

/** Pathao delivered only part of a parcel (the customer kept some pairs, the rest come back), or a customer returns one
 *  item later: the returned units become their own Pending Return order (partReturnOfId), the original keeps what the
 *  customer kept and stays Delivered. Shared by splitReturn and the partial-delivery repair. */
export async function splitReturnCore(ctx: MutationCtx, o: Doc<"orders">, lines: { index: number; qty: number }[], reasonIn: string | undefined, byName: string) {
    if (!isDelivered(o.status)) throw new ConvexError("Only a delivered (or partly delivered) order can return one item")
    const want = new Map<number, number>()
    for (const l of lines) {
      if (!Number.isInteger(l.qty) || l.qty <= 0) continue
      want.set(l.index, (want.get(l.index) ?? 0) + l.qty)
    }
    if (want.size === 0) throw new ConvexError("Pick the item to return")
    for (const [idx, q] of want) {
      const it = o.items[idx]
      if (!it) throw new ConvexError("That item is not on this order")
      if (q > it.qty) throw new ConvexError(`Only ${it.qty} of ${it.name} on this order`)
    }
    const kept: Doc<"orders">["items"] = []
    const back: Doc<"orders">["items"] = []
    o.items.forEach((it, idx) => {
      const q = want.get(idx) ?? 0
      if (q <= 0) { kept.push(it); return }
      const share = it.qty > 0 ? (it.discount ?? 0) * (q / it.qty) : 0
      back.push({ ...it, qty: q, discount: share })
      if (q < it.qty) kept.push({ ...it, qty: it.qty - q, discount: Math.max(0, (it.discount ?? 0) - share) })
    })
    if (kept.length === 0) throw new ConvexError("That is every item — use Change status → Pending Return for the whole order")
    const now = Date.now()
    const label = invoiceLabel(o)
    const reason = reasonIn?.trim()
    const what = back.map((i) => `${i.name}${i.attrs ? ` / ${i.attrs}` : ""} ×${i.qty}`).join(", ")

    // the returned part, as its own order waiting to come back
    const rt = orderTotals(back, 0, 0, 0)
    const invoiceNo = await nextCounter(ctx, "invoice", (await getSetting<number>(ctx, "invoiceStart")) ?? 20001)
    const childId = await ctx.db.insert("orders", {
      invoiceNo, status: "pending_returned", source: o.source, customerId: o.customerId, customerName: o.customerName, phone: o.phone, email: o.email,
      address: o.address, cityName: o.cityName, zoneName: o.zoneName, areaName: o.areaName, locationId: o.locationId, deliveryType: o.deliveryType,
      items: back, subtotal: rt.subtotal, discount: 0, deliveryFee: 0, paidAmount: 0, total: rt.total, due: 0,
      paymentMethod: o.paymentMethod, courier: "manual", callCount: 0, createdByName: byName, createdAt: now, updatedAt: now, statusChangedAt: now,
      noteCount: 0, itemCount: back.reduce((s, i) => s + i.qty, 0), hasUpsell: false, partReturnOfId: o._id,
      reason: reason || undefined,
      additionalInfo: `PART-RETURN of ${label}${o.consignmentId ? ` — Pathao ID ${o.consignmentId}` : ""}`,
      purchaseCost: await computePurchaseCost(ctx, back),
    })
    await bumpStatusCount(ctx, "pending_returned", 1)
    const child = (await ctx.db.get(childId))!
    await moveOrderStock(ctx, child, o.status, "pending_returned", byName) // sold → returning
    await logOrder(ctx, childId, `Part-return of ${label} — ${what}${reason ? ` — ${reason}` : ""}. Scan ${label} or its Pathao ID when it comes back: the scan marks this order Returned`, byName)

    // the original keeps only what the customer kept
    const t = orderTotals(kept, o.discount, o.deliveryFee, 0)
    const paidAmount = Math.min(o.paidAmount ?? 0, t.total)
    await ctx.db.patch(o._id, {
      items: kept, subtotal: t.subtotal, total: t.total, paidAmount, due: Math.max(0, t.total - paidAmount),
      itemCount: kept.reduce((s, i) => s + i.qty, 0), purchaseCost: await computePurchaseCost(ctx, kept), updatedAt: now,
    })
    await logOrder(ctx, o._id, `Part-return: ${what} sent to return order BB-${invoiceNo}${reason ? ` — ${reason}` : ""}. Total ৳${o.total} → ৳${t.total}`, byName)

    const c = await ctx.db.get(o.customerId)
    if (c) await ctx.db.patch(c._id, { returnedCount: c.returnedCount + 1, totalSpent: Math.max(0, c.totalSpent - (o.total - t.total)) })
    return { orderId: childId, invoiceNo }
}

/** Open part-return orders of an order (the pairs still on their way back). */
export async function openPartReturns(ctx: QueryCtx, orderId: Id<"orders">) {
  return (await ctx.db.query("orders").withIndex("by_part_return", (q) => q.eq("partReturnOfId", orderId)).collect())
    .filter((c) => !c.deletedAt && c.status === "pending_returned")
}

/** A parcel Pathao delivered only in part, with no part-return made yet: a whole-order return would put the pairs the
 *  customer kept back on the shelf and wipe the money they paid (BB-13072, BB-12847 in Dec). */
async function partialNeedsSplit(ctx: QueryCtx, o: Doc<"orders">) {
  if (!o.partialDeliveryAt || !isDelivered(o.status)) return false
  return !(await ctx.db.query("orders").withIndex("by_part_return", (q) => q.eq("partReturnOfId", o._id)).first())
}
const PARTIAL_MSG = (label: string) => `${label}: Pathao delivered only part of this parcel. Open the order, tap “Return one item” and pick the pair(s) that came back (a whole return would put the kept pairs back in stock)`

/** One-time repair of a partial delivery handled before 28 Dec. `back` = the pairs that came back (by SKU). If the
 *  order was marked Returned as a whole, it goes back to Delivered · Paid first (no messages to the customer) and the
 *  part that came back is marked Returned; if it is still Delivered, the part becomes Pending Return. */
export const repairPartialDelivery = internalMutation({
  args: { invoiceNo: v.number(), back: v.array(v.object({ sku: v.string(), qty: v.number() })), note: v.string() },
  handler: async (ctx, a) => {
    let o = await ctx.db.query("orders").withIndex("by_invoice", (q) => q.eq("invoiceNo", a.invoiceNo)).first()
    if (!o || o.deletedAt) return { done: false, why: "not found" }
    if (await ctx.db.query("orders").withIndex("by_part_return", (q) => q.eq("partReturnOfId", o!._id)).first()) return { done: false, why: "already split" }
    const by = "System (partial delivery repair)"
    const wasReturned = o.status === "returned"
    if (!wasReturned && !isDelivered(o.status)) return { done: false, why: `status ${o.status}` }
    const lines: { index: number; qty: number }[] = []
    for (const b of a.back) {
      const idx = o.items.findIndex((i) => i.sku.trim().toUpperCase() === b.sku.trim().toUpperCase())
      if (idx < 0 || o.items[idx].qty < b.qty) return { done: false, why: `${b.sku} ×${b.qty} not on the order` }
      lines.push({ index: idx, qty: b.qty })
    }
    await ctx.db.patch(o._id, { partialDeliveryAt: o.partialDeliveryAt ?? o.deliveredAt ?? Date.now() })
    if (wasReturned) {
      await applyStatus(ctx, o, "delivered_paid", by, undefined, { force: true, quiet: true })
      const c = await ctx.db.get(o.customerId)
      if (c) await ctx.db.patch(c._id, { returnedCount: Math.max(0, c.returnedCount - 1) }) // the split below counts the return once
    }
    o = (await ctx.db.get(o._id))!
    const res = await splitReturnCore(ctx, o, lines, a.note, by)
    if (wasReturned) {
      const child = (await ctx.db.get(res.orderId))!
      await applyStatus(ctx, child, "returned", by, undefined, { quiet: true }) // the pair is already back on the shelf
    }
    return { done: true, child: `BB-${res.invoiceNo}`, wasReturned }
  },
})

/** Recovery: an at-fault return (wrong/damaged item etc.) where the customer agreed to order again. Unlike an
 *  exchange, the old item is already back in our hands — courier isn't collecting anything — so this ships as a
 *  normal fresh sale (its own Pathao booking), not an exchange parcel. Logs the recovery call and creates the
 *  linked order in one shot. */
export const createRecoveryOrder = mutation({
  args: { id: v.id("orders"), items: itemsInput, deliveryFee: v.number(), note: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const me = await requirePerm(ctx, "orders.create")
    const o = await ctx.db.get(a.id)
    if (!o) throw new ConvexError("Order not found")
    const items = await buildItems(ctx, a.items)
    const res = await insertOrder(ctx, {
      source: o.source, customerName: o.customerName, phone: o.phone, email: o.email, address: o.address, cityName: o.cityName,
      pathaoCityId: o.pathaoCityId, pathaoZoneId: o.pathaoZoneId, pathaoAreaId: o.pathaoAreaId, zoneName: o.zoneName, areaName: o.areaName,
      locationId: o.locationId, deliveryType: o.deliveryType, items, discount: 0, deliveryFee: a.deliveryFee,
      customerNote: a.note, recoveryOfId: o._id,
      additionalInfo: `RECOVERY order — replaces ${invoiceLabel(o)} (${o.reason ?? "at-fault return"})`,
    }, me.staff.name)
    await ctx.db.patch(o._id, {
      recoveredOrderId: res.orderId,
      recovery: { outcome: "Recovered — placed a new order", note: a.note, byName: me.staff.name, at: Date.now() },
      recoveryFollowUpAt: undefined,
    })
    await logOrder(ctx, o._id, `Recovery order BB-${res.invoiceNo} created`, me.staff.name)
    // Deliberately only here, never on logRecovery's self-reported outcome string — a real, newly-created
    // order (res.orderId) has to exist behind the claim before anyone earns points for "winning them back".
    await awardPoints(ctx, { staffName: me.staff.name, ruleKey: "cx.recovery_win", label: `Won back ${invoiceLabel(o)} with a new order (BB-${res.invoiceNo})`, orderId: o._id })
    return res
  },
})

// ---------- print, pick list, summary ----------
export const printData = query({
  args: { ids: v.array(v.id("orders")) },
  handler: async (ctx, { ids }) => {
    const s = await currentStaff(ctx)
    if (!s) return null
    const out: (Doc<"orders"> & { locationName: string; locationAddress: string; locationPhone: string })[] = []
    for (const id of ids) {
      const o = await ctx.db.get(id)
      if (!o) continue
      const l = await ctx.db.get(o.locationId)
      out.push({ ...o, locationName: l?.name ?? "", locationAddress: l?.address ?? "", locationPhone: l?.phone ?? "" })
    }
    return out
  },
})

export const markPrinted = mutation({
  args: { ids: v.array(v.id("orders")) },
  handler: async (ctx, { ids }) => {
    const me = await requirePerm(ctx, "orders.print")
    for (const id of ids) {
      const o = await ctx.db.get(id)
      if (!o) continue
      await ctx.db.patch(id, { printedAt: Date.now() })
      if (!o.printedAt) await logOrder(ctx, id, "Invoice printed", me.staff.name)
      // Same as Nuport: printing an approved order's invoice starts processing it.
      if (o.status === "approved" && hasPerm(me.perms, moveKey("approved", "processing"))) {
        await applyStatus(ctx, (await ctx.db.get(id))!, "processing", me.staff.name)
      }
    }
  },
})

/**
 * What Nuport calls the "Product and Stock Checklist": select a batch of orders (usually the day's Approved
 * orders, right before picking), and see every product they need in one summed list — picking qty, what's
 * actually available, and the shortage. This is what lets the fulfillment team catch "the system shows this
 * as available, why hasn't it shipped" before it turns into a missed order, instead of after it's too late.
 */
export const pickList = query({
  args: { ids: v.array(v.id("orders")) },
  handler: async (ctx, { ids }) => {
    const s = await currentStaff(ctx)
    if (!s) return null
    const map = new Map<string, { sku: string; name: string; attrs?: string; imageUrl?: string; variantId?: string; qty: number; orders: string[] }>()
    for (const id of ids) {
      const o = await ctx.db.get(id)
      if (!o) continue
      for (const i of o.items) {
        const row = map.get(i.sku) ?? { sku: i.sku, name: i.name, attrs: i.attrs, imageUrl: i.imageUrl, variantId: i.variantId as string | undefined, qty: 0, orders: [] }
        row.qty += i.qty
        row.orders.push(invoiceLabel(o))
        map.set(i.sku, row)
      }
    }
    // Physical stock per variant, summed across every warehouse for the headline number, but also broken down
    // by warehouse so the team can see WHERE to actually go pick it — "it's available" is no help by itself
    // when it's sitting in a warehouse nobody on this run is standing in.
    //
    // This checklist is normally run on an already-Approved batch, right before printing invoices — but once
    // an order is approved its units move OUT of the `available` bucket and INTO `processing` (that's exactly
    // what "approved" means: reserved for this order). Counting `available` alone made every approved batch
    // look short, even when the pairs were sitting right there, just earmarked. So this sums `available +
    // processing`: free stock plus whatever's already reserved for orders — i.e. everything still physically
    // in the warehouse that hasn't shipped out yet. A real shortage (oversold at approval time, or lost since)
    // still shows up, because that total genuinely won't cover what the batch needs.
    const neededVariants = new Set([...map.values()].map((r) => r.variantId).filter((x): x is string => !!x))
    const available = new Map<string, number>()
    const byWarehouse = new Map<string, Map<string, number>>() // variantId -> locationId -> available
    if (neededVariants.size) {
      for (const r of await ctx.db.query("stock").collect()) {
        if (!neededVariants.has(r.variantId as string)) continue
        const onHand = r.available + r.processing
        if (onHand <= 0) continue
        available.set(r.variantId as string, (available.get(r.variantId as string) ?? 0) + onHand)
        const perLoc = byWarehouse.get(r.variantId as string) ?? new Map<string, number>()
        perLoc.set(r.locationId as string, (perLoc.get(r.locationId as string) ?? 0) + onHand)
        byWarehouse.set(r.variantId as string, perLoc)
      }
    }
    const locationName = new Map((await ctx.db.query("locations").collect()).map((l) => [l._id as string, l.name]))
    return [...map.values()]
      .map((r) => {
        const availableQty = r.variantId ? (available.get(r.variantId) ?? 0) : 0
        const warehouses = r.variantId
          ? [...(byWarehouse.get(r.variantId) ?? new Map())].map(([locId, qty]) => ({ name: locationName.get(locId) ?? "—", qty })).sort((a, b) => b.qty - a.qty)
          : []
        return { ...r, availableQty, shortageQty: Math.max(0, r.qty - availableQty), warehouses }
      })
      .sort((a, b) => b.shortageQty - a.shortageQty || a.sku.localeCompare(b.sku))
  },
})

// ---------- recycle bin ----------
export const softDelete = mutation({
  args: { ids: v.array(v.id("orders")) },
  handler: async (ctx, { ids }) => {
    const me = await requirePerm(ctx, "orders.delete")
    for (const id of ids) {
      const o = await ctx.db.get(id)
      if (!o || o.deletedAt) continue
      if (STATUS_BUCKET[o.status as OrderStatus] !== "available" && STATUS_BUCKET[o.status as OrderStatus] !== "sold") {
        await moveOrderStock(ctx, o, o.status as OrderStatus, "cancelled", me.staff.name)
      }
      await ctx.db.patch(id, { deletedAt: Date.now() })
      await bumpStatusCount(ctx, o.status, -1)
      await logOrder(ctx, id, "Moved to recycle bin", me.staff.name)
    }
  },
})

export const restore = mutation({
  args: { ids: v.array(v.id("orders")) },
  handler: async (ctx, { ids }) => {
    const me = await requirePerm(ctx, "orders.delete")
    for (const id of ids) {
      const o = await ctx.db.get(id)
      if (!o || !o.deletedAt) continue
      await ctx.db.patch(id, { deletedAt: undefined })
      if (STATUS_BUCKET[o.status as OrderStatus] !== "available" && STATUS_BUCKET[o.status as OrderStatus] !== "sold") {
        await moveOrderStock(ctx, o, "cancelled", o.status as OrderStatus, me.staff.name)
      }
      await bumpStatusCount(ctx, o.status, 1)
      await logOrder(ctx, id, "Restored from recycle bin", me.staff.name)
    }
  },
})

export const listDeleted = query({
  args: {},
  handler: async (ctx) => {
    const s = await currentStaff(ctx)
    if (!s) return null
    return (await ctx.db.query("orders").withIndex("by_deleted", (q) => q.gt("deletedAt", 0)).order("desc").take(300))
  },
})

// ---------- upload ----------
export const upload = mutation({
  args: {
    rows: v.array(v.object({
      customerName: v.string(), phone: v.string(), address: v.string(), cityName: v.optional(v.string()),
      source: v.optional(v.string()), sku: v.string(), qty: v.number(), price: v.optional(v.number()),
      deliveryFee: v.optional(v.number()), discount: v.optional(v.number()), advance: v.optional(v.number()), note: v.optional(v.string()),
      ref: v.optional(v.string()),
    })),
    locationId: v.id("locations"),
  },
  handler: async (ctx, { rows, locationId }) => {
    const me = await requirePerm(ctx, "orders.upload")
    // Rows with the same ref (or same phone when no ref) become one order.
    const groups = new Map<string, typeof rows>()
    for (const r of rows) {
      const key = r.ref?.trim() || normalizePhone(r.phone)
      groups.set(key, [...(groups.get(key) ?? []), r])
    }
    const created: number[] = []
    const errors: string[] = []
    for (const [key, g] of groups) {
      try {
        const items: Doc<"orders">["items"] = []
        for (const r of g) {
          const vr = await ctx.db.query("variants").withIndex("by_sku", (q) => q.eq("sku", r.sku.trim().toUpperCase())).first()
          if (!vr) throw new ConvexError(`SKU ${r.sku} not found`)
          const p = await ctx.db.get(vr.productId)
          items.push({ variantId: vr._id, sku: vr.sku, name: p?.name ?? vr.sku, attrs: variantLabel(vr), imageUrl: variantPhoto(vr, p), price: r.price ?? vr.price, qty: r.qty || 1, discount: 0, weightKg: vr.weightKg })
        }
        const f = g[0]
        const res = await insertOrder(ctx, {
          source: f.source || "Offline", customerName: f.customerName, phone: f.phone, address: f.address, cityName: f.cityName,
          locationId, deliveryType: "regular", items, discount: f.discount ?? 0, deliveryFee: f.deliveryFee ?? 0,
          advance: f.advance ? { amount: f.advance, method: "Cash" } : undefined, customerNote: f.note,
        }, me.staff.name)
        created.push(res.invoiceNo)
      } catch (e) {
        errors.push(`${key}: ${e instanceof Error ? e.message : e}`)
      }
    }
    return { created, errors }
  },
})

// ---------- internals used by Shopify, Pathao ----------
export const ingest = internalMutation({
  args: {
    source: v.string(),
    externalId: v.string(),
    externalName: v.string(),
    customerName: v.string(),
    phone: v.string(),
    email: v.optional(v.string()),
    dob: v.optional(v.string()),
    address: v.string(),
    cityName: v.optional(v.string()),
    items: v.array(orderItem),
    unmatchedSkus: v.array(v.string()),
    discount: v.number(),
    deliveryFee: v.number(),
    paid: v.number(),
    paidMethod: v.string(),
    customerNote: v.optional(v.string()),
    ipAddress: v.optional(v.string()),
    origin: v.optional(v.string()),
    campaignId: v.optional(v.string()),
  },
  handler: async (ctx, a) => {
    const dupe = await ctx.db.query("orders").withIndex("by_external", (q) => q.eq("externalId", a.externalId)).first()
    if (dupe) return { skipped: true, invoiceNo: dupe.invoiceNo }
    const { unmatchedSkus, paid, paidMethod, ...rest } = a
    const res = await insertOrder(ctx, {
      ...rest,
      deliveryType: "regular",
      advance: paid > 0 ? { amount: paid, method: paidMethod, reference: a.externalName } : undefined,
    }, "Website", { allowBlocked: true })
    if (unmatchedSkus.length) {
      await logOrder(ctx, res.orderId, `SKU not found in products, stock not tracked: ${unmatchedSkus.join(", ")}`, "Shopify")
    }
    return { skipped: false, invoiceNo: res.invoiceNo }
  },
})

export const cancelExternal = internalMutation({
  args: { externalId: v.string(), reason: v.string() },
  handler: async (ctx, { externalId, reason }) => {
    const order = await ctx.db.query("orders").withIndex("by_external", (q) => q.eq("externalId", externalId)).first()
    if (!order) return
    if (canTransition(order.status as OrderStatus, "cancelled") && ["pending", "on_hold", "approved", "processing"].includes(order.status)) {
      await applyStatus(ctx, order, "cancelled", "Shopify", reason)
    } else {
      await logOrder(ctx, order._id, `Cancelled on Shopify (${reason}) — status left as is, check manually`, "Shopify")
    }
  },
})

export const internalGet = internalMutation({
  args: { id: v.id("orders") },
  handler: async (ctx, { id }) => {
    const order = await ctx.db.get(id)
    if (!order) return null
    const location = await ctx.db.get(order.locationId)
    const partner = order.deliveryPartnerId ? await ctx.db.get(order.deliveryPartnerId) : null
    return {
      order,
      pathaoStoreId: partner?.pathaoStoreId ?? location?.pathaoStoreId ?? null,
      partnerCreds: partner?.useOwnCredentials ? partner.credentials ?? null : null,
      partnerId: partner?._id ?? null,
      noCourier: !!location?.noCourier,
      locationName: location?.name ?? "",
    }
  },
})

export const setPlace = internalMutation({
  args: { id: v.id("orders"), cityId: v.number(), cityName: v.string(), zoneId: v.optional(v.number()), zoneName: v.optional(v.string()), areaId: v.optional(v.number()), areaName: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const o = await ctx.db.get(a.id)
    if (!o || o.pathaoCityId) return false
    await ctx.db.patch(a.id, {
      pathaoCityId: a.cityId, cityName: o.cityName || a.cityName, pathaoZoneId: a.zoneId, zoneName: a.zoneName,
      pathaoAreaId: a.areaId, areaName: a.areaName, updatedAt: Date.now(),
    })
    await logOrder(ctx, a.id, `Pathao detected: ${[a.areaName, a.zoneName, a.cityName].filter(Boolean).join(", ")}`, "Pathao")
    return true
  },
})

export const needingPlace = internalQuery({
  args: {},
  handler: async (ctx) => {
    const out: Id<"orders">[] = []
    for (const st of ["pending", "on_hold", "approved", "processing", "pre_order", "pre_order_bd", "ready_to_ship"] as const) {
      const rows = await ctx.db.query("orders").withIndex("by_status", (q) => q.eq("status", st)).collect()
      for (const o of rows) if (!o.deletedAt && !o.pathaoCityId && o.courier === "pathao") out.push(o._id)
    }
    return out
  },
})

/** After a parcel is cancelled on Pathao: the order is no longer linked to it (it can be pushed again later). */
export const clearParcel = internalMutation({
  args: { id: v.id("orders"), cid: v.string(), by: v.string() },
  handler: async (ctx, { id, cid, by }) => {
    const o = await ctx.db.get(id)
    if (!o || o.consignmentId !== cid) return
    await ctx.db.patch(id, { consignmentId: undefined, courierStatus: undefined, courierError: undefined, courierFee: undefined, courierLinkedBy: undefined, updatedAt: Date.now() })
    await logOrder(ctx, id, `Pathao parcel ${cid} cancelled on Pathao`, by)
  },
})

export const setCourier = internalMutation({
  args: {
    id: v.id("orders"),
    consignmentId: v.optional(v.string()),
    courierStatus: v.optional(v.string()),
    courierFee: v.optional(v.number()),
    courierError: v.optional(v.string()),
    log: v.optional(v.string()),
    rider: v.optional(v.string()), riderPhone: v.optional(v.string()), // delivery man Pathao assigned
    reason: v.optional(v.string()), // Pathao's failed / hold reason, passed on to the customer's WhatsApp
  },
  handler: async (ctx, a) => {
    const cur = await ctx.db.get(a.id)
    if (!cur) return
    // Skip writes that change nothing — the 30-minute Pathao sync checks hundreds of orders,
    // and every needless write makes every open screen reload.
    const same = (a.consignmentId === undefined || a.consignmentId === cur.consignmentId)
      && (a.courierStatus === undefined || a.courierStatus === cur.courierStatus)
      && (a.courierFee === undefined || a.courierFee === cur.courierFee)
      && (a.courierError ?? undefined) === (cur.courierError ?? undefined)
    if (same && !a.log) return
    const patch: Partial<Doc<"orders">> = { updatedAt: Date.now() }
    if (a.consignmentId !== undefined) patch.consignmentId = a.consignmentId
    if (a.courierStatus !== undefined) patch.courierStatus = a.courierStatus
    if (a.courierFee !== undefined) { patch.courierFee = a.courierFee; patch.courierCost = a.courierFee }
    patch.courierError = a.courierError
    await ctx.db.patch(a.id, patch)
    if (a.log) await logOrder(ctx, a.id, a.log, "Pathao")
    // Customer WhatsApp: a failed delivery attempt (with Pathao's reason) or the parcel going out for delivery.
    if (a.courierStatus !== undefined && a.courierStatus !== cur.courierStatus) {
      const s = a.courierStatus.toLowerCase().replace(/[\s.-]+/g, "_")
      if (s.includes("delivery_failed") || s === "on_hold" || s === "hold") {
        await ctx.scheduler.runAfter(0, internal.outbound.sendOrderSms, { orderId: a.id, status: "failed_delivery" })
        if (a.reason && s.includes("delivery_failed")) await logOrder(ctx, a.id, `Pathao: delivery attempt failed — ${a.reason}`, "Pathao")
        await ctx.scheduler.runAfter(0, internal.waNotify.send, { orderId: a.id, kind: "failed", reason: a.reason, hold: !s.includes("delivery_failed") })
      } else if (s.includes("assigned_for_delivery")) {
        await ctx.scheduler.runAfter(0, internal.outbound.sendOrderSms, { orderId: a.id, status: "out_for_delivery" })
        await ctx.scheduler.runAfter(0, internal.waNotify.send, { orderId: a.id, kind: "out_for_delivery", rider: a.rider, riderPhone: a.riderPhone })
      }
    }
  },
})

export const shippedForSync = internalMutation({
  args: {},
  handler: async (ctx) => {
    const out: { _id: Id<"orders">; invoice: string; consignmentId: string; status: string; partnerCreds: any; partnerId: Id<"deliveryPartners"> | null }[] = []
    const partners = await ctx.db.query("deliveryPartners").collect()
    for (const st of ["ready_to_ship", "in_transit", "delivered_due", "pending_returned"] as const) {
      const rows = await ctx.db.query("orders").withIndex("by_status", (q) => q.eq("status", st)).take(400)
      for (const r of rows) {
        if (!r.consignmentId || r.courier !== "pathao" || r.deletedAt) continue
        if (/^R[BE]/i.test(r.consignmentId)) continue // Pathao return parcels (RB/RE) — Pathao's order lookup doesn't know them
        const p = partners.find((x) => x._id === r.deliveryPartnerId)
        out.push({ _id: r._id, invoice: invoiceLabel(r), consignmentId: r.consignmentId, status: r.status, partnerCreds: p?.useOwnCredentials ? p.credentials ?? null : null, partnerId: p?.useOwnCredentials && p.credentials ? p._id : null })
      }
    }
    return out
  },
})

// ---------- manual consignment for custom (non-API) couriers ----------
export const setConsignment = mutation({
  args: { id: v.id("orders"), consignmentId: v.string(), courierStatus: v.optional(v.string()), courierFee: v.optional(v.number()) },
  handler: async (ctx, a) => {
    const me = await requirePerm(ctx, "courier.book")
    await ctx.db.patch(a.id, {
      consignmentId: a.consignmentId.trim() || undefined, courierStatus: a.courierStatus, courierError: undefined,
      ...(a.courierFee !== undefined ? { courierFee: a.courierFee, courierCost: a.courierFee } : {}), updatedAt: Date.now(),
    })
    await logOrder(ctx, a.id, `Courier ID set to ${a.consignmentId}${a.courierStatus ? ` (${a.courierStatus})` : ""}`, me.staff.name)
  },
})

// ---------- Nuport → this app status sync (while the team still works in Nuport) ----------
export const nuportIndexPage = internalQuery({
  args: { from: v.number(), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, { from, cursor }) => {
    const res = await ctx.db.query("orders").withIndex("by_created", (q) => q.gte("createdAt", from)).paginate({ cursor, numItems: 1000 })
    return {
      isDone: res.isDone, cursor: res.continueCursor,
      rows: res.page.filter((o) => !o.deletedAt).map((o) => ({ id: o._id, no: o.invoiceNo, code: o.invoiceCode ?? null, ext: o.externalName ?? null, phone: o.phone, status: o.status, cid: o.consignmentId ?? null })),
    }
  },
})

export const nuportApply = internalMutation({
  args: { rows: v.array(v.object({ id: v.id("orders"), to: orderStatus, cid: v.optional(v.string()), nuport: v.string() })) },
  handler: async (ctx, { rows }) => {
    let changed = 0, linked = 0
    const errors: string[] = []
    for (const r of rows) {
      const o = await ctx.db.get(r.id)
      if (!o || o.deletedAt) continue
      const loc = await ctx.db.get(o.locationId)
      if (r.cid && !o.consignmentId && !loc?.noCourier) {
        const other = await ctx.db.query("orders").withIndex("by_consignment", (q) => q.eq("consignmentId", r.cid)).first()
        if (!other) { await ctx.db.patch(o._id, { consignmentId: r.cid, courier: "pathao", courierLinkedBy: "nuport" }); linked++ }
      }
      if (o.status !== r.to) {
        try {
          await applyStatus(ctx, (await ctx.db.get(o._id))!, r.to, "Nuport sync", `Same as Nuport (${r.nuport})`, { force: true, quiet: true, systemReason: true })
          changed++
        } catch (e) { errors.push(`${invoiceLabel(o)}: ${e instanceof Error ? e.message : String(e)}`) }
      }
    }
    return { changed, linked, errors }
  },
})

/** Gives orders Nuport's invoice numbers (see migrate.nuportSync) and keeps the invoice counter above all of them. */
export const nuportRenumber = internalMutation({
  args: { rows: v.array(v.object({ id: v.id("orders"), from: v.number(), to: v.number() })), top: v.number() },
  handler: async (ctx, { rows, top }) => {
    for (const r of rows) {
      const o = await ctx.db.get(r.id)
      if (!o || o.invoiceNo === r.to) continue
      await ctx.db.patch(o._id, { invoiceNo: r.to })
      await logOrder(ctx, o._id, `Invoice number changed BB-${o.invoiceNo} → BB-${r.to} (same number as in Nuport)`, "Nuport sync")
    }
    const inv = await ctx.db.query("counters").withIndex("by_name", (q) => q.eq("name", "invoice")).unique()
    if (!inv) await ctx.db.insert("counters", { name: "invoice", value: top })
    else if (inv.value < top) await ctx.db.patch(inv._id, { value: top })
  },
})

/** One-time: mark pre-order products and orders. Open orders with a pre-order product get the flag; Approved ones move to Pre-Order. */
export const markPreOrders = internalMutation({
  args: { productNames: v.optional(v.array(v.string())) },
  handler: async (ctx, a) => {
    let products = 0
    if (a.productNames?.length) {
      const want = new Set(a.productNames.map((n) => n.trim().toLowerCase()))
      for (const p of await ctx.db.query("products").collect()) {
        if (want.has(p.name.trim().toLowerCase()) && !p.preOrder) { await ctx.db.patch(p._id, { preOrder: true }); products++ }
      }
    }
    let flagged = 0, moved = 0
    for (const st of ["pending", "on_hold", "approved", "processing", "ready_to_ship"] as const) {
      const rows = await ctx.db.query("orders").withIndex("by_status", (q) => q.eq("status", st)).collect()
      for (const o of rows) {
        if (o.deletedAt || !(await hasPreOrderItem(ctx, o.items))) continue
        if (!o.preOrder) { await ctx.db.patch(o._id, { preOrder: true }); flagged++ }
        if (st === "approved") { await applyStatus(ctx, { ...o, preOrder: true }, PRE_ORDER_STATUS[(await preOrderOrigin(ctx, o.items)) ?? "china"], "System", "Pre-order product — waiting for stock", { quiet: true }); moved++ }
      }
    }
    // Roles that can move Approved → Processing also get the new Pre-Order moves
    const newKeys = ALL_MOVE_KEYS.filter((k) => k.includes("pre_order"))
    let roles = 0
    for (const r of await ctx.db.query("roles").collect()) {
      if (!r.permissions.includes("move:approved>processing")) continue
      const add = newKeys.filter((k) => !r.permissions.includes(k))
      if (add.length) { await ctx.db.patch(r._id, { permissions: [...r.permissions, ...add] }); roles++ }
    }
    return { products, flagged, moved, roles }
  },
})

/** One-time: pre-order lines were saved at the advance price only. Put the full price back so the rest shows as due on delivery. */
export const fixPreOrderPrices = internalMutation({
  args: { rows: v.array(v.object({ invoice: v.string(), sku: v.string(), fullPrice: v.number() })) },
  handler: async (ctx, { rows }) => {
    const done: string[] = []
    for (const r of rows) {
      const no = Number(r.invoice.replace(/\D/g, ""))
      const o = await ctx.db.query("orders").withIndex("by_invoice", (q) => q.eq("invoiceNo", no)).filter((q) => q.eq(q.field("deletedAt"), undefined)).first()
      if (!o || o.consignmentId) continue
      let changed = false
      const items = o.items.map((i) => (i.sku.toUpperCase() === r.sku.toUpperCase() && i.price < r.fullPrice ? ((changed = true), { ...i, price: r.fullPrice }) : i))
      if (!changed) continue
      const t = orderTotals(items, o.discount, o.deliveryFee, o.paidAmount)
      await ctx.db.patch(o._id, { items, subtotal: t.subtotal, total: t.total, due: t.due, preOrder: true, updatedAt: Date.now() })
      await logOrder(ctx, o._id, `Pre-order advance: ${r.sku} full price ৳${r.fullPrice}. Total now ৳${t.total}, paid ৳${o.paidAmount}, due on delivery ৳${t.due}`, "System")
      done.push(`${r.invoice} ${r.sku} → due ৳${t.due}`)
    }
    return done
  },
})

/** One-time: roles that already move orders through Pre-Order also get the new Bangladesh moves; existing pre-orders get their origin. */
export const addPreOrderBd = internalMutation({
  args: {},
  handler: async (ctx) => {
    const newKeys = ALL_MOVE_KEYS.filter((k) => k.includes("pre_order"))
    let roles = 0
    for (const r of await ctx.db.query("roles").collect()) {
      if (!r.permissions.includes("move:approved>processing")) continue
      const add = newKeys.filter((k) => !r.permissions.includes(k))
      if (add.length) { await ctx.db.patch(r._id, { permissions: [...r.permissions, ...add] }); roles++ }
    }
    let marked = 0
    for (const o of await ctx.db.query("orders").withIndex("by_status", (q) => q.eq("status", "pre_order")).collect()) {
      if (!o.preOrderFrom) { await ctx.db.patch(o._id, { preOrderFrom: (await preOrderOrigin(ctx, o.items)) ?? "china" }); marked++ }
    }
    return { roles, marked }
  },
})

/** One-time: recent orders showing the wrong colour photo. Re-points each line's photo at its own colour variant.
 *  Walks the orders newest first, 60 at a time, until it is past `days` days back. */
export const fixItemPhotos = internalMutation({
  args: { days: v.number(), cursor: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const since = Date.now() - a.days * 86400000
    const page = await ctx.db.query("orders").withIndex("by_created").order("desc").paginate({ numItems: 60, cursor: a.cursor ?? null })
    let orders = 0, lines = 0, past = false
    for (const o of page.page) {
      if (o.createdAt < since) { past = true; break }
      if (o.deletedAt) continue
      let changed = false
      const items: typeof o.items = []
      for (const i of o.items) {
        const vr = i.variantId ? await ctx.db.get(i.variantId) : null
        const p = vr ? await ctx.db.get(vr.productId) : null
        const img = vr ? variantPhoto(vr, p) : undefined
        if (img && img !== i.imageUrl) { items.push({ ...i, imageUrl: img }); changed = true; lines++ } else items.push(i)
      }
      if (changed) { await ctx.db.patch(o._id, { items }); orders++ }
    }
    if (!page.isDone && !past) await ctx.scheduler.runAfter(0, internal.orders.fixItemPhotos, { days: a.days, cursor: page.continueCursor })
    return { orders, lines }
  },
})


/** One-time: returned orders that show the WHOLE amount as paid. Pathao's settled-return status once flipped them to Delivered · Paid and the
 *  automatic "Pathao sync" Cash On Delivery payment stayed on the order after the return came back. Takes that payment back; the customer
 *  only paid the delivery charge on the return (what Pathao collected), so Paid now shows just that. */
/** Repair for orders my earlier "undo return" rule wrongly flipped back to Delivered: Pathao's settled status ("paid") on a RETURNED parcel
 *  was read as "delivered". Puts them back to Pending Return (the team marks Returned when the parcel is received), then takes back the
 *  wrong full payment. Pages through recent delivered orders and re-schedules itself. */
export const repairWrongUndo = internalMutation({
  args: { days: v.number(), cursor: v.optional(v.string()), fixed: v.optional(v.number()) },
  handler: async (ctx, a) => {
    const since = Date.now() - a.days * 86400000
    const page = await ctx.db.query("orders").withIndex("by_created").order("desc").paginate({ numItems: 80, cursor: a.cursor ?? null })
    let fixed = a.fixed ?? 0
    let reachedOld = false
    for (const o of page.page) {
      if (o.createdAt < since) { reachedOld = true; continue }
      if (o.deletedAt || (o.status !== "delivered_due" && o.status !== "delivered_paid")) continue
      const events = await ctx.db.query("orderEvents").withIndex("by_order", (q) => q.eq("orderId", o._id)).order("desc").take(40)
      const bad = events.find((e) => /return undone: Pathao shows it delivered/.test(e.text) && /Pathao: (paid|payment|invoice)/i.test(e.text))
      if (!bad) continue
      // only if nobody has changed the status by hand since the wrong flip
      const later = events.filter((e) => e.at > bad.at && e.text.startsWith("Status changed") && !/^pathao/i.test(e.byName))
      if (later.length) continue
      await applyStatus(ctx, o, "pending_returned", "Pathao sync", "Put back to Pending Return — Pathao's \"paid\" status on a returned parcel was wrongly read as delivered", { systemReason: true, force: true })
      fixed++
    }
    if (!page.isDone && !reachedOld) await ctx.scheduler.runAfter(0, internal.orders.repairWrongUndo, { days: a.days, cursor: page.continueCursor, fixed })
    else {
      console.log(`repairWrongUndo: ${fixed} orders put back to Pending Return`)
      if (fixed) await ctx.scheduler.runAfter(0, internal.orders.fixReturnPayments, { days: a.days })
    }
    return { fixed, done: page.isDone || reachedOld }
  },
})

export const fixReturnPayments = internalMutation({
  args: { days: v.number() },
  handler: async (ctx, a) => {
    const since = Date.now() - a.days * 86400000
    let fixed = 0
    for (const st of ["pending_returned", "returned", "damaged"] as const) {
      const rows = await ctx.db.query("orders").withIndex("by_status_changed", (q) => q.eq("status", st).gte("statusChangedAt", since)).order("desc").take(300)
      for (const o of rows) {
        if (o.deletedAt || !o.paidAmount) continue
        const auto = (await ctx.db.query("payments").withIndex("by_order", (q) => q.eq("orderId", o._id)).collect())
          .filter((p) => p.byName === "Pathao sync" && p.method === "Cash On Delivery" && (!o.consignmentId || p.reference === o.consignmentId))
        if (!auto.length) continue
        const taken = auto.reduce((s, p) => s + p.amount, 0)
        for (const p of auto) await ctx.db.delete(p._id)
        const returnPaid = Math.max(0, Math.round(o.courierCollected ?? 0))
        if (returnPaid > 0) await ctx.db.insert("payments", { orderId: o._id, method: "Cash On Delivery", amount: returnPaid, reference: o.consignmentId, byName: "Pathao sync", at: Date.now() })
        const paid = Math.max(0, o.paidAmount - taken) + returnPaid
        await ctx.db.patch(o._id, { paidAmount: paid, due: Math.max(0, o.total - paid), updatedAt: Date.now() })
        await logOrder(ctx, o._id, `Payment of ৳${taken} taken back: this order came back as a return, so the customer did not pay the full amount${returnPaid ? ` — Pathao collected only ৳${returnPaid} (delivery charge) on the return` : ""}`, "System")
        fixed++
      }
    }
    return { fixed }
  },
})

/** One-time: an exchange return already scanned before the main-stock rule (BB-13238, 27 Dec) — move its pairs. */
export const exchangeReturnToMainFor = internalMutation({
  args: { invoiceNo: v.number() },
  handler: async (ctx, { invoiceNo }) => {
    const o = await ctx.db.query("orders").withIndex("by_invoice", (q) => q.eq("invoiceNo", invoiceNo)).first()
    if (!o || o.status !== "returned") return { done: false, why: o ? `status ${o.status}` : "not found" }
    return { done: true, to: await exchangeReturnToMain(ctx, o, "System") }
  },
})
