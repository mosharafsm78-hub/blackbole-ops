// Operation Delta Force — a sales mission (the Fly-Knit sneaker winter push).
//
//  • Mission orders: any order that has one of the mission's products, created on/after the mission's start day.
//    They are tagged `mission: "delta"` when created (and by "Re-check orders" on the page), so the page reads
//    only them.
//  • Shipping: an order made only of mission products ships from the mission warehouse (Dhaka) and is booked on
//    the mission's own Pathao account (a delivery partner marked "mission only", with its own Pathao login).
//    Until that account has its login and pickup store saved, such orders keep the warehouse's usual Pathao.
//    Exchange parcels, pickups and mixed orders (mission + other products) are never re-routed.
//  • Numbers on the page are read live from the orders, so they always match the order list.
//  • Profit uses the Profit page's own calculation (real Meta spend from Ops, Pathao invoices, product cost),
//    and only finished orders count; orders still in progress are shown apart.
import { v, ConvexError } from "convex/values"
import { action, internalAction, internalQuery, query, type MutationCtx, type QueryCtx } from "./_generated/server"
import { internalMutation, mutation } from "./functions"
import { internal } from "./_generated/api"
import type { Doc, Id } from "./_generated/dataModel"
import { bumpStock, currentStaff, defaultPartner, getSetting, getStockRow, moveOrderStock, nextCounter, requirePerm, setSetting } from "./lib"
import { hasPerm, STATUS_BUCKET, type OrderStatus } from "./rules"
import { variantLabel } from "./variantLabel"
import { buildProfit } from "./profit"
import { cached } from "./dashboard"

export const MISSION = "delta"
const KEY = "mission:delta"
const BD = 6 * 3600000
const MIN = 60000
export const bdDay = (t: number) => new Date(t + BD).toISOString().slice(0, 10)
export const dayStart = (day: string) => Date.parse(`${day}T00:00:00+06:00`)
const bdHour = (t: number) => new Date(t + BD).getUTCHours()

/** Money paid before delivery (online, bKash…): every payment except the "Cash On Delivery" one Pathao's sync adds
 *  when the parcel is delivered. What Pathao collects at the door = order total − this (same as the Profit page). */
async function paidBefore(ctx: QueryCtx, orderId: Id<"orders">) {
  return (await ctx.db.query("payments").withIndex("by_order", (q) => q.eq("orderId", orderId)).collect())
    .filter((p) => p.method !== "Cash On Delivery").reduce((t, p) => t + p.amount, 0)
}
/** Cash Pathao collected at the door for a delivered parcel: Pathao's own invoice figure when it has paid us for it,
 *  otherwise the amount it was booked to collect. */
async function doorCash(ctx: QueryCtx, o: Doc<"orders">) {
  if (o.courierCollected != null) return o.courierCollected
  return Math.max(0, o.total - (await paidBefore(ctx, o._id)))
}

export type MissionCfg = {
  name: string
  active: boolean
  productIds: string[]
  locationId?: string
  partnerId?: string
  startDay: string // YYYY-MM-DD, Bangladesh
  endDay?: string
  /** parcels the mission has to send out in its days (Emon: 251) */
  target?: number
}

export async function missionCfg(ctx: QueryCtx): Promise<MissionCfg | null> {
  return (await getSetting<MissionCfg>(ctx, KEY)) ?? null
}

/** The mission's Pathao partner, only when it can really book (active, own login saved, pickup store chosen). */
export async function readyPartner(ctx: QueryCtx, cfg: MissionCfg | null) {
  if (!cfg?.partnerId) return null
  const p = await ctx.db.get(cfg.partnerId as Id<"deliveryPartners">)
  if (!p || p.deletedAt || !p.active || p.provider !== "pathao" || !p.pathaoStoreId) return null
  if (!p.useOwnCredentials || !p.credentials) return null
  return p
}

/** Is this order a mission order, and should it be routed (only mission products in it)? */
export async function missionMatch(ctx: QueryCtx, items: { variantId?: Id<"variants"> }[], at = Date.now()) {
  const cfg = await missionCfg(ctx)
  if (!cfg?.active || !cfg.productIds.length || at < dayStart(cfg.startDay)) return null
  // After the last counted day the mission's products still ship from the mission warehouse on its own Pathao
  // account (the ads can run longer than the counting window); the page counts only the window.
  const ids = new Set(cfg.productIds)
  let any = false, all = items.length > 0
  for (const i of items) {
    const vr = i.variantId ? await ctx.db.get(i.variantId) : null
    const hit = !!vr && ids.has(vr.productId as string)
    any ||= hit
    all &&= hit
  }
  if (!any) return null
  return { cfg, route: all }
}

/** A mixed order (mission + other products) also ships from the mission warehouse when that warehouse has
 *  every other pair free; otherwise it keeps its usual route, so no order waits for pairs that aren't there. */
export async function otherPairsAtMission(ctx: QueryCtx, cfg: MissionCfg, items: { variantId?: Id<"variants">; qty: number }[]) {
  if (!cfg.locationId) return false
  const ids = new Set(cfg.productIds)
  for (const i of items) {
    if (!i.variantId) return false // an unlinked line: can't tell where it is
    const vr = await ctx.db.get(i.variantId)
    if (vr && ids.has(vr.productId as string)) continue
    const st = await ctx.db.query("stock").withIndex("by_variant_location", (q) => q.eq("variantId", i.variantId!).eq("locationId", cfg.locationId as Id<"locations">)).unique()
    if (!st || st.available < i.qty) return false
  }
  return true
}

/** Just before a parcel is booked (scan to In Transit, Push to Pathao, retry): a mission order shipping from the
 *  mission warehouse always goes on the mission's own Pathao account, whatever courier it was given when it came in. */
export const accountForBooking = internalMutation({
  args: { orderId: v.id("orders") },
  handler: async (ctx, { orderId }) => {
    const o = await ctx.db.get(orderId)
    if (!o || o.consignmentId || o.mission !== MISSION || o.isExchange || o.exchangeOfId || o.deliveryType === "pickup") return false
    const cfg = await missionCfg(ctx)
    if (!cfg?.active || !cfg.locationId || o.locationId !== cfg.locationId) return false
    const mp = await readyPartner(ctx, cfg)
    if (!mp || o.deliveryPartnerId === mp._id) return false
    await ctx.db.patch(orderId, { deliveryPartnerId: mp._id, deliveryPartnerName: mp.name, courier: "pathao", updatedAt: Date.now() })
    await ctx.db.insert("orderEvents", { orderId, type: "log", text: `${cfg.name}: booked on ${mp.name} (the mission's Pathao account)${o.deliveryPartnerName ? ` instead of ${o.deliveryPartnerName}` : ""}`, byName: "System", at: Date.now() })
    return true
  },
})

/** Orders tab "Delta Force": the Approved orders that ship on the mission's Pathao account, so the team can print
 *  their invoices together without other products mixed in. */
export async function deltaTabFilter(ctx: QueryCtx) {
  const cfg = await missionCfg(ctx)
  if (!cfg?.partnerId) return null
  return (o: Doc<"orders">) =>
    o.status === "approved" && !o.deletedAt && !o.isExchange &&
    (o.deliveryPartnerId === cfg.partnerId || (o.mission === MISSION && !!cfg.locationId && o.locationId === cfg.locationId))
}

// ---------------- setup ----------------
const cfgArgs = {
  name: v.optional(v.string()),
  active: v.boolean(),
  productIds: v.array(v.id("products")),
  locationId: v.id("locations"),
  startDay: v.string(),
  endDay: v.optional(v.string()),
}

/** Re-tags the orders in the mission's period (after the product list or dates change). */
async function retag(ctx: MutationCtx, cfg: MissionCfg) {
  const from = dayStart(cfg.startDay)
  const to = cfg.endDay ? dayStart(cfg.endDay) + 86400000 : Date.now() + 86400000
  const ids = new Set(cfg.productIds)
  let tagged = 0, cleared = 0
  const rows = await ctx.db.query("orders").withIndex("by_created", (q) => q.gte("createdAt", from).lt("createdAt", to)).collect()
  const prodOf = new Map<string, string>()
  for (const o of rows) {
    let hit = false
    if (cfg.active && !o.deletedAt) {
      for (const i of o.items) {
        if (!i.variantId) continue
        let p = prodOf.get(i.variantId as string)
        if (p === undefined) { p = ((await ctx.db.get(i.variantId))?.productId as string) ?? ""; prodOf.set(i.variantId as string, p) }
        if (ids.has(p)) { hit = true; break }
      }
    }
    if (hit && o.mission !== MISSION) { await ctx.db.patch(o._id, { mission: MISSION }); tagged++ }
    if (!hit && o.mission === MISSION) { await ctx.db.patch(o._id, { mission: undefined }); cleared++ }
  }
  // orders tagged outside the period (dates moved): cleared too
  for (const o of await ctx.db.query("orders").withIndex("by_mission", (q) => q.eq("mission", MISSION)).collect()) {
    if (o.createdAt < from) { await ctx.db.patch(o._id, { mission: undefined }); cleared++ }
  }
  return { tagged, cleared, checked: rows.length }
}

export const saveConfig = mutation({
  args: cfgArgs,
  handler: async (ctx, a) => {
    await requirePerm(ctx, "settings.manage")
    if (!/^\d{4}-\d{2}-\d{2}$/.test(a.startDay)) throw new ConvexError("Start day looks wrong")
    if (a.endDay && (!/^\d{4}-\d{2}-\d{2}$/.test(a.endDay) || a.endDay < a.startDay)) throw new ConvexError("End day looks wrong")
    const loc = await ctx.db.get(a.locationId)
    if (!loc || loc.isOutlet || loc.noCourier) throw new ConvexError("Pick a shipping warehouse")
    const old = await missionCfg(ctx)
    const cfg: MissionCfg = {
      name: a.name?.trim() || old?.name || "Operation Delta Force",
      active: a.active, productIds: a.productIds as string[], locationId: a.locationId, partnerId: old?.partnerId,
      startDay: a.startDay, endDay: a.endDay || undefined, target: old?.target,
    }
    // the mission's Pathao partner follows the mission warehouse
    if (cfg.partnerId) {
      const p = await ctx.db.get(cfg.partnerId as Id<"deliveryPartners">)
      if (p && p.locationId !== a.locationId) await ctx.db.patch(p._id, { locationId: a.locationId })
    }
    await setSetting(ctx, KEY, cfg)
    return await retag(ctx, cfg)
  },
})

/** Sets the mission's counting window (used by a one-time job when the owner gives new dates). Shipping of orders
 *  already on the mission's Pathao account is not changed; only what the page counts. */
export const setWindow = internalMutation({
  args: { startDay: v.string(), endDay: v.optional(v.string()) },
  handler: async (ctx, { startDay, endDay }) => {
    const cfg = await missionCfg(ctx)
    if (!cfg) throw new ConvexError("Set up the mission first")
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDay) || (endDay && (!/^\d{4}-\d{2}-\d{2}$/.test(endDay) || endDay < startDay))) throw new ConvexError("Dates look wrong")
    const next = { ...cfg, startDay, endDay: endDay || undefined }
    await setSetting(ctx, KEY, next)
    return await retag(ctx, next)
  },
})

export const setTarget = internalMutation({
  args: { target: v.number() },
  handler: async (ctx, { target }) => {
    const cfg = await missionCfg(ctx)
    if (!cfg) throw new ConvexError("Set up the mission first")
    await setSetting(ctx, KEY, { ...cfg, target: Math.max(0, Math.round(target)) })
    return { target }
  },
})

/** Dispatch log: parcels sent out on the mission's own Pathao account each mission day (by the day they went to
 *  In Transit) — the same parcels as the Dispatch report's Delta Force option and Pathao's BlackBole 2.0 list. */
async function dispatchLog(ctx: QueryCtx, cfg: MissionCfg, today: string) {
  const end = cfg.endDay ?? today
  const days: string[] = []
  for (let t = Date.parse(`${cfg.startDay}T00:00:00Z`); t <= Date.parse(`${end}T00:00:00Z`); t += 86400000) days.push(new Date(t).toISOString().slice(0, 10))
  const per = new Map<string, { parcels: number; pairs: number; cod: number }>(days.map((d) => [d, { parcels: 0, pairs: 0, cod: 0 }]))
  let earlier = 0 // parcels of Fly-Knit orders placed before the mission's first day (sent on its account)
  if (cfg.partnerId) {
    const shipped = await ctx.db.query("orders").withIndex("by_shipped", (q) => q.gte("shippedAt", dayStart(cfg.startDay)).lte("shippedAt", dayStart(end) + 86400000 - 1)).collect()
    for (const o of shipped) {
      if (o.deletedAt || o.status === "cancelled" || o.isExchange || o.deliveryPartnerId !== cfg.partnerId || !o.shippedAt) continue
      const x = per.get(bdDay(o.shippedAt))
      if (!x) continue
      x.parcels++; x.pairs += o.itemCount ?? o.items.reduce((t, i) => t + i.qty, 0)
      // what Pathao was asked to collect when the parcel went out (not today's due, which drops to 0 once delivered)
      x.cod += Math.max(0, o.total - (await paidBefore(ctx, o._id)))
      if (o.createdAt < dayStart(cfg.startDay)) earlier++
    }
  }
  const rows = days.map((day) => ({ day, ...per.get(day)!, cod: Math.round(per.get(day)!.cod) }))
  const sent = rows.reduce((t, r) => t + r.parcels, 0)
  const target = cfg.target ?? null
  // days still to come: tomorrow to the last day, plus today while nothing has gone out yet today
  const todaySent = per.get(today)?.parcels ?? 0
  const daysLeft = days.filter((d) => d > today || (d === today && todaySent === 0)).length
  const left = target == null ? null : Math.max(0, target - sent)
  return { rows, sent, earlier, target, left, daysLeft, perDay: left != null && daysLeft ? Math.ceil(left / daysLeft) : null }
}

export const recheck = mutation({
  args: {},
  handler: async (ctx) => {
    await requirePerm(ctx, "settings.manage")
    const cfg = await missionCfg(ctx)
    if (!cfg) throw new ConvexError("Set up the mission first")
    return await retag(ctx, cfg)
  },
})

/** Creates the mission's own Pathao delivery partner (mission only, own login), once. The login is added on the page. */
export const ensurePartner = mutation({
  args: {},
  handler: async (ctx) => {
    await requirePerm(ctx, "settings.manage")
    const cfg = await missionCfg(ctx)
    if (!cfg?.locationId) throw new ConvexError("Set up the mission first")
    if (cfg.partnerId) {
      const p = await ctx.db.get(cfg.partnerId as Id<"deliveryPartners">)
      if (p && !p.deletedAt) return p._id
    }
    const code = await nextCounter(ctx, "partner", 2001)
    const id = await ctx.db.insert("deliveryPartners", {
      code, name: "Pathao Delta Force", provider: "pathao", locationId: cfg.locationId as Id<"locations">,
      useOwnCredentials: true, missionOnly: true, isExchange: false, active: true, createdAt: Date.now(),
    })
    await setSetting(ctx, KEY, { ...cfg, partnerId: id })
    return id
  },
})

/** Saves the mission Pathao account's login (typed by the owner on the page) and/or its pickup store. */
export const savePartnerLogin = mutation({
  args: {
    env: v.optional(v.union(v.literal("sandbox"), v.literal("production"))),
    clientId: v.optional(v.string()), clientSecret: v.optional(v.string()), username: v.optional(v.string()), password: v.optional(v.string()),
    pathaoStoreId: v.optional(v.number()),
  },
  handler: async (ctx, a) => {
    await requirePerm(ctx, "partners.manage")
    const cfg = await missionCfg(ctx)
    const p = cfg?.partnerId ? await ctx.db.get(cfg.partnerId as Id<"deliveryPartners">) : null
    if (!p || p.deletedAt) throw new ConvexError("The mission's Pathao account isn't set up yet")
    const old = p.credentials ?? {}
    const pick = (x: string | undefined, o: string | undefined) => (x && x.trim() ? x.trim() : o)
    const credentials = {
      env: a.env ?? old.env ?? "production",
      clientId: pick(a.clientId, old.clientId), clientSecret: pick(a.clientSecret, old.clientSecret),
      username: pick(a.username, old.username), password: a.password ? a.password : old.password,
    }
    const complete = !!(credentials.clientId && credentials.clientSecret && credentials.username && credentials.password)
    const typed = [a.clientId, a.clientSecret, a.username, a.password].some((x) => x && x.trim())
    if (typed && !complete) throw new ConvexError("Fill in all four boxes: Client ID, Client secret, login email and password")
    const loginChanged = ["clientId", "clientSecret", "username", "password", "env"].some((k) => (credentials as any)[k] !== (old as any)[k])
    await ctx.db.patch(p._id, {
      useOwnCredentials: true, ...(complete ? { credentials } : {}),
      ...(a.pathaoStoreId !== undefined ? { pathaoStoreId: a.pathaoStoreId } : {}),
    })
    // a new login must get a fresh Pathao token
    if (loginChanged) await setSetting(ctx, `pathaoToken:${p._id}`, null)
    return { complete }
  },
})

/** "Ship from Dhaka" on the page: the team moves mission orders that aren't booked yet to the mission warehouse and
 *  the mission's Pathao account. Their pairs move with them (reserved at the new warehouse instead of the old one). */
export const moveToMission = mutation({
  args: { ids: v.array(v.id("orders")) },
  handler: async (ctx, { ids }) => {
    const me = await requirePerm(ctx, "orders.edit")
    const cfg = await missionCfg(ctx)
    if (!cfg?.locationId) throw new ConvexError("Set up the mission first")
    const loc = await ctx.db.get(cfg.locationId as Id<"locations">)
    const mp = await readyPartner(ctx, cfg)
    const editable = ["pending", "on_hold", "approved", "processing", "pre_order", "pre_order_bd", "ready_to_ship"]
    const moved: string[] = [], skipped: string[] = []
    for (const id of ids) {
      const o = await ctx.db.get(id)
      if (!o) continue
      const label = o.invoiceCode ?? `BB-${o.invoiceNo}`
      if (o.mission !== MISSION || o.consignmentId || o.isExchange || o.deliveryType === "pickup" || !editable.includes(o.status)) { skipped.push(label); continue }
      if (o.locationId === cfg.locationId && (!mp || o.deliveryPartnerId === mp._id)) continue
      const reserved = STATUS_BUCKET[o.status as OrderStatus] !== "available"
      if (reserved) await moveOrderStock(ctx, o, o.status as OrderStatus, "pending", me.staff.name)
      const partner = mp ?? (await defaultPartner(ctx, cfg.locationId as Id<"locations">))
      await ctx.db.patch(id, {
        locationId: cfg.locationId as Id<"locations">, deliveryPartnerId: partner?._id, deliveryPartnerName: partner?.name,
        courier: partner?.provider === "pathao" ? "pathao" : o.courier, updatedAt: Date.now(),
      })
      if (reserved) await moveOrderStock(ctx, (await ctx.db.get(id))!, "pending", o.status as OrderStatus, me.staff.name)
      await ctx.db.insert("orderEvents", { orderId: id, type: "log", text: `${cfg.name}: moved to ${loc?.name ?? "the mission warehouse"}${partner ? ` on ${partner.name}` : ""}`, byName: me.staff.name, at: Date.now() })
      moved.push(label)
    }
    return { moved, skipped }
  },
})

/** Emon's "change this product location to Dhaka" (20 Dec): every warehouse's stock of the mission products moves to
 *  the mission warehouse as it is (available and fake pairs together, nothing turned real), and the open mission orders
 *  that aren't booked yet move with it. Outlets and exchange warehouses are left alone. */
export const relocateToMission = mutation({
  args: {},
  handler: async (ctx) => {
    const me = await requirePerm(ctx, "inventory.receive")
    const cfg = await missionCfg(ctx)
    if (!cfg?.locationId) throw new ConvexError("Set up the mission first")
    const dest = cfg.locationId as Id<"locations">
    const destLoc = await ctx.db.get(dest)
    const mp = await readyPartner(ctx, cfg)
    // 1. orders (their reserved pairs come along)
    const editable = ["pending", "on_hold", "approved", "processing", "pre_order", "pre_order_bd", "ready_to_ship"]
    const orders: string[] = []
    for (const o of await ctx.db.query("orders").withIndex("by_mission", (q) => q.eq("mission", MISSION)).collect()) {
      if (o.deletedAt || o.consignmentId || o.isExchange || o.deliveryType === "pickup" || !editable.includes(o.status)) continue
      if (o.locationId === dest && (!mp || o.deliveryPartnerId === mp._id)) continue
      const from = await ctx.db.get(o.locationId)
      if (from?.isOutlet || from?.noCourier) continue
      const reserved = STATUS_BUCKET[o.status as OrderStatus] !== "available"
      if (reserved) await moveOrderStock(ctx, o, o.status as OrderStatus, "pending", me.staff.name)
      const partner = mp ?? (await defaultPartner(ctx, dest))
      await ctx.db.patch(o._id, { locationId: dest, deliveryPartnerId: partner?._id, deliveryPartnerName: partner?.name, courier: partner?.provider === "pathao" ? "pathao" : o.courier, updatedAt: Date.now() })
      if (reserved) await moveOrderStock(ctx, (await ctx.db.get(o._id))!, "pending", o.status as OrderStatus, me.staff.name)
      await ctx.db.insert("orderEvents", { orderId: o._id, type: "log", text: `${cfg.name}: moved to ${destLoc?.name ?? "the mission warehouse"}${partner ? ` on ${partner.name}` : ""}`, byName: me.staff.name, at: Date.now() })
      orders.push(o.invoiceCode ?? `BB-${o.invoiceNo}`)
    }
    // 2. stock: available and fake pairs move together
    const moved: { sku: string; from: string; available: number; fake: number }[] = []
    for (const pid of cfg.productIds) {
      for (const vr of await ctx.db.query("variants").withIndex("by_product", (q) => q.eq("productId", pid as Id<"products">)).collect()) {
        for (const row of await ctx.db.query("stock").withIndex("by_variant", (q) => q.eq("variantId", vr._id)).collect()) {
          if (row.locationId === dest) continue
          const loc = await ctx.db.get(row.locationId)
          if (!loc || loc.isOutlet || loc.noCourier) continue
          const avail = row.available, fake = row.virtual ?? 0
          if (!avail && !fake) continue
          const reason = `${cfg.name}: moved to ${destLoc?.name ?? "the mission warehouse"}`
          await bumpStock(ctx, { variantId: vr._id, locationId: row.locationId, bucket: "available", change: -avail, reason, byName: me.staff.name, note: fake ? `${fake} fake` : undefined })
          await bumpStock(ctx, { variantId: vr._id, locationId: dest, bucket: "available", change: avail, reason: `${cfg.name}: moved from ${loc.name}`, byName: me.staff.name, note: fake ? `${fake} fake` : undefined })
          if (fake) {
            await ctx.db.patch(row._id, { virtual: 0 })
            const d = await getStockRow(ctx, vr._id, dest)
            await ctx.db.patch(d._id, { virtual: (d.virtual ?? 0) + fake })
          }
          moved.push({ sku: vr.sku, from: loc.name, available: avail, fake })
        }
      }
    }
    return { orders, moved }
  },
})

// ---------------- the page ----------------
export const config = query({
  args: {},
  handler: async (ctx) => {
    const s = await currentStaff(ctx)
    if (!s) return null
    const cfg = await missionCfg(ctx)
    const p = cfg?.partnerId ? await ctx.db.get(cfg.partnerId as Id<"deliveryPartners">) : null
    const ready = await readyPartner(ctx, cfg)
    const products: { id: Id<"products">; name: string }[] = []
    for (const id of cfg?.productIds ?? []) {
      const pr = await ctx.db.get(id as Id<"products">)
      if (pr) products.push({ id: pr._id, name: pr.name })
    }
    const loc = cfg?.locationId ? await ctx.db.get(cfg.locationId as Id<"locations">) : null
    return {
      cfg, products, locationName: loc?.name ?? null,
      canEdit: hasPerm(s.perms, "settings.manage"), canLogin: hasPerm(s.perms, "partners.manage"), canProfit: hasPerm(s.perms, "reports.view"),
      partner: p && !p.deletedAt ? {
        id: p._id, name: p.name, active: p.active, storeId: p.pathaoStoreId ?? null,
        login: p.credentials?.clientId && p.credentials?.clientSecret && p.credentials?.username && p.credentials?.password
          ? `${p.credentials.env === "sandbox" ? "Sandbox" : "Live"} · ${p.credentials.username}` : null,
        ready: !!ready,
      } : null,
    }
  },
})

/** Products to pick from (name search), for the mission's product list. */
export const findProducts = query({
  args: { q: v.string() },
  handler: async (ctx, { q }) => {
    if (!(await currentStaff(ctx))) return []
    const t = q.trim().toLowerCase()
    if (t.length < 2) return []
    const out: { id: Id<"products">; name: string }[] = []
    for (const p of await ctx.db.query("products").collect()) {
      if ((p as any).deletedAt) continue
      if (p.name.toLowerCase().includes(t)) out.push({ id: p._id, name: p.name })
      if (out.length >= 12) break
    }
    return out
  },
})

const DELIVERED = new Set(["delivered_due", "delivered_paid"])
const RETURNED = new Set(["pending_returned", "returned", "damaged"])
const WAITING = new Set(["pending", "on_hold"])
const TO_PACK = new Set(["approved", "processing"])

type DayRow = { day: string; orders: number; pairs: number; value: number; confirmed: number; cancelled: number; waiting: number; packed: number; shipped: number; delivered: number; returned: number }

/** Everything on the mission page except profit. Live: re-runs whenever a mission order changes. */
export const overview = query({
  args: {},
  handler: async (ctx) => {
    const s = await currentStaff(ctx)
    if (!s || !hasPerm(s.perms, "orders.view")) return null
    const cfg = await missionCfg(ctx)
    if (!cfg) return { setUp: false as const }
    const now = Date.now()
    const today = bdDay(now)
    const from = dayStart(cfg.startDay)
    const until = cfg.endDay ? dayStart(cfg.endDay) + 86400000 : Infinity
    const orders = (await ctx.db.query("orders").withIndex("by_mission", (q) => q.eq("mission", MISSION).gte("createdAt", from)).collect())
      .filter((o) => !o.deletedAt && o.createdAt < until)

    const days = new Map<string, DayRow>()
    const day = (d: string) => { let r = days.get(d); if (!r) { r = { day: d, orders: 0, pairs: 0, value: 0, confirmed: 0, cancelled: 0, waiting: 0, packed: 0, shipped: 0, delivered: 0, returned: 0 }; days.set(d, r) } return r }
    const pairsOf = (o: Doc<"orders">) => o.items.reduce((t, i) => t + i.qty, 0)
    let waitingNow = 0, toPack = 0, packed = 0, inTransit = 0, delivered = 0, returned = 0, cancelled = 0, bookFailed = 0, preOrder = 0
    let shippedToday = 0, codCollected = 0, payout = 0, pathaoFee = 0, deliveredValue = 0, paidParcels = 0
    // the 5-minute rule: orders made 10 AM – midnight, confirmed (or cancelled) within 5 minutes
    const rule = { orders: 0, within5: 0, late: 0, open: 0, minutesSum: 0, handled: 0 }
    const overdue: { id: Id<"orders">; invoice: string; customer: string; waitingMin: number }[] = []
    // confirmed = the team approved it (an order typed in already approved never passes Pending, so it has no approvedAt)
    // Counted by where the order is now, so orders = confirmed + waiting + cancelled (an order put back on hold
    // after approval is waiting, not confirmed).
    const isConfirmed = (o: Doc<"orders">) => !(WAITING.has(o.status) || o.status === "cancelled")
    // the 5-minute rule still times the first approval
    const handledAt = (o: Doc<"orders">) => o.approvedAt ?? (o.status === "cancelled" ? o.statusChangedAt : isConfirmed(o) ? o.createdAt : undefined)

    // per product, per size (pairs), cancel reasons, today hour by hour
    const prodOfVar = new Map<string, string>()
    for (const pid of cfg.productIds) for (const vr of await ctx.db.query("variants").withIndex("by_product", (q) => q.eq("productId", pid as Id<"products">)).collect()) prodOfVar.set(vr._id as string, pid)
    type Cnt = { orders: number; pairs: number; value: number; confirmed: number; waiting: number; cancelled: number; toPack: number; packed: number; shipped: number; inTransit: number; delivered: number; returned: number; codCollected: number }
    const cnt = (): Cnt => ({ orders: 0, pairs: 0, value: 0, confirmed: 0, waiting: 0, cancelled: 0, toPack: 0, packed: 0, shipped: 0, inTransit: 0, delivered: 0, returned: 0, codCollected: 0 })
    const perProd = new Map<string, Cnt & { today: Cnt; sizes: Map<string, { ordered: number; open: number; delivered: number; returned: number; cancelled: number }> }>()
    const reasons = new Map<string, number>()
    const hours = Array.from({ length: 24 }, (_, h) => ({ hour: h, orders: 0, confirmed: 0, within5: 0, cancelled: 0 }))
    const addTo = (c: Cnt, o: Doc<"orders">, pairs: number, value: number) => {
      c.orders++; c.pairs += pairs; c.value += value
      if (isConfirmed(o)) c.confirmed++
      if (WAITING.has(o.status)) c.waiting++
      if (o.status === "cancelled") c.cancelled++
      if (TO_PACK.has(o.status)) c.toPack++
      if (o.status === "ready_to_ship") c.packed++
      if (o.shippedAt || o.consignmentId) c.shipped++
      if (o.status === "in_transit") c.inTransit++
      if (DELIVERED.has(o.status)) { c.delivered++; c.codCollected += o.total ? Math.round((door.get(o._id as string) ?? 0) * (value / o.total)) : 0 }
      if (RETURNED.has(o.status)) c.returned++
    }

    // cash Pathao collected at the door, per delivered order (and what it took from refusing customers on returns)
    const door = new Map<string, number>()
    for (const o of orders) {
      if (DELIVERED.has(o.status)) door.set(o._id as string, await doorCash(ctx, o))
      else if (RETURNED.has(o.status) && o.courierCollected) door.set(o._id as string, o.courierCollected)
    }
    let unpaidParcels = 0, unpaidCash = 0, returnCash = 0
    for (const o of orders) {
      const isToday = bdDay(o.createdAt) === today
      const lines = new Map<string, { pairs: number; value: number }>()
      for (const i of o.items) {
        const pid = i.variantId ? prodOfVar.get(i.variantId as string) : undefined
        if (!pid) continue
        const l = lines.get(pid) ?? { pairs: 0, value: 0 }
        l.pairs += i.qty; l.value += i.price * i.qty - i.discount
        lines.set(pid, l)
        let pp = perProd.get(pid)
        if (!pp) { pp = { ...cnt(), today: cnt(), sizes: new Map() }; perProd.set(pid, pp) }
        const sz = pp.sizes.get(i.variantId as string) ?? { ordered: 0, open: 0, delivered: 0, returned: 0, cancelled: 0 }
        sz.ordered += i.qty
        if (DELIVERED.has(o.status)) sz.delivered += i.qty
        else if (RETURNED.has(o.status)) sz.returned += i.qty
        else if (o.status === "cancelled") sz.cancelled += i.qty
        else sz.open += i.qty
        pp.sizes.set(i.variantId as string, sz)
      }
      for (const [pid, l] of lines) { const pp = perProd.get(pid)!; addTo(pp, o, l.pairs, l.value); if (isToday) addTo(pp.today, o, l.pairs, l.value) }
      if (o.status === "cancelled") { const k = o.reason?.trim() || "No reason given"; reasons.set(k, (reasons.get(k) ?? 0) + 1) }
      if (isToday) {
        const hr = hours[bdHour(o.createdAt)]
        hr.orders++
        if (isConfirmed(o)) hr.confirmed++
        if (o.status === "cancelled") hr.cancelled++
        const h = handledAt(o)
        if (h && h - o.createdAt <= 5 * MIN) hr.within5++
      }
      const d = day(bdDay(o.createdAt))
      d.orders++; d.pairs += pairsOf(o); d.value += o.total
      if (isConfirmed(o)) d.confirmed++
      if (o.status === "cancelled") { d.cancelled++; cancelled++ }
      if (WAITING.has(o.status)) { d.waiting++; waitingNow++ }
      if (o.shippedAt || o.consignmentId) d.shipped++
      if (o.status === "ready_to_ship") d.packed++
      if (DELIVERED.has(o.status)) {
        d.delivered++; delivered++; deliveredValue += o.total
        const cash = door.get(o._id as string) ?? 0
        codCollected += cash
        if (!o.courierPaid) { unpaidParcels++; unpaidCash += cash }
      }
      if (RETURNED.has(o.status)) { d.returned++; returned++; returnCash += o.courierCollected ?? 0 }
      if (o.courierPaid) { payout += o.courierPayout ?? 0; paidParcels++ }
      if (o.courierCost != null) pathaoFee += o.courierCost
      if (TO_PACK.has(o.status)) toPack++
      if (o.status === "pre_order" || o.status === "pre_order_bd") preOrder++
      if (o.status === "ready_to_ship") packed++
      if (o.status === "in_transit") inTransit++
      if (o.courierError && !o.consignmentId && o.status !== "cancelled") bookFailed++
      if (o.shippedAt && bdDay(o.shippedAt) === today) shippedToday++
      if (bdDay(o.createdAt) === today && bdHour(o.createdAt) >= 10) {
        rule.orders++
        const h = handledAt(o)
        if (h) {
          rule.handled++
          rule.minutesSum += (h - o.createdAt) / MIN
          if (h - o.createdAt <= 5 * MIN) rule.within5++; else rule.late++
        } else {
          rule.open++
        }
      }
      if (WAITING.has(o.status) && now - o.createdAt > 5 * MIN) {
        overdue.push({ id: o._id, invoice: o.invoiceCode ?? `BB-${o.invoiceNo}`, customer: o.customerName, waitingMin: Math.round((now - o.createdAt) / MIN) })
      }
    }
    overdue.sort((a, b) => b.waitingMin - a.waitingMin)
    // mission orders that are not going (or did not go) on the mission's Pathao account
    const offAccount: { id: Id<"orders">; invoice: string; why: string }[] = []
    if (cfg.partnerId) {
      for (const o of orders) {
        if (o.status === "cancelled" || o.deliveryType === "pickup" || o.isExchange) continue
        const label = o.invoiceCode ?? `BB-${o.invoiceNo}`
        if (o.consignmentId && o.deliveryPartnerId !== cfg.partnerId) offAccount.push({ id: o._id, invoice: label, why: `booked on ${o.deliveryPartnerName ?? "another account"}` })
        else if (!o.consignmentId && o.locationId !== cfg.locationId) offAccount.push({ id: o._id, invoice: label, why: "set to ship from another warehouse" })
      }
    }
    // open orders with a mission product line that has no colour/size picked (e.g. a won-back cart): not on the
    // mission yet, so they'd ship from the wrong warehouse
    const baseNames: string[] = []
    for (const pid of cfg.productIds) {
      const pr = await ctx.db.get(pid as Id<"products">)
      if (pr) baseNames.push(pr.name.replace(/^BlackBole\s+/i, "").replace(/\s+-\s+[^-]+$/, "").toLowerCase())
    }
    if (cfg.partnerId && baseNames.length) {
      for (const st of ["pending", "on_hold", "approved", "processing"] as const) {
        for (const o of await ctx.db.query("orders").withIndex("by_status", (q) => q.eq("status", st).gte("createdAt", from)).collect()) {
          if (o.deletedAt || o.mission === MISSION || o.isExchange) continue
          const loose = o.items.some((i) => !i.variantId && baseNames.some((b) => i.name.toLowerCase().includes(b)))
          if (loose) offAccount.push({ id: o._id, invoice: o.invoiceCode ?? `BB-${o.invoiceNo}`, why: "colour and size not picked, so it isn't on Delta Force yet" })
        }
      }
    }
    const t = days.get(today) ?? day(today)

    // stock of the mission's products at the mission warehouse
    const stock: { productId: string; product: string; price: number; sizes: { label: string; sku: string; available: number; fake: number; real: number; reserved: number; ordered: number; open: number; delivered: number; returned: number; cancelled: number }[]; all: Cnt; today: Cnt }[] = []
    for (const pid of cfg.productIds) {
      const pr = await ctx.db.get(pid as Id<"products">)
      if (!pr) continue
      const vars = (await ctx.db.query("variants").withIndex("by_product", (q) => q.eq("productId", pr._id)).collect()).filter((x) => x.active)
      const sizes: (typeof stock)[number]["sizes"] = []
      const pp = perProd.get(pid)
      let price = 0
      for (const vr of vars) {
        price = Math.max(price, vr.price)
        const st = cfg.locationId ? await ctx.db.query("stock").withIndex("by_variant_location", (q) => q.eq("variantId", vr._id).eq("locationId", cfg.locationId as Id<"locations">)).unique() : null
        const available = st?.available ?? 0, fake = Math.max(0, Math.min(st?.virtual ?? 0, available))
        const sz = pp?.sizes.get(vr._id as string) ?? { ordered: 0, open: 0, delivered: 0, returned: 0, cancelled: 0 }
        sizes.push({ label: variantLabel(vr), sku: vr.sku, available, fake, real: available - fake, reserved: st?.processing ?? 0, ...sz })
      }
      sizes.sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }))
      const { sizes: _s, today: tdy, ...all } = pp ?? { ...cnt(), today: cnt(), sizes: null }
      void _s
      stock.push({ productId: pid, product: pr.name, price: Math.round(price), sizes, all, today: tdy })
    }

    // the mission Pathao account's own invoices (payouts)
    let acct: { paid: number; paidAmount: number; owed: number; owedAmount: number; fees: number; lastPaidAt: number | null; fromParcels: number } | null = null
    if (cfg.partnerId) {
      const inv = (await ctx.db.query("pathaoInvoices").withIndex("by_created", (q) => q.gte("createdAt", from)).collect()).filter((i) => i.partnerId === cfg.partnerId)
      const paid = inv.filter((i) => i.status.toLowerCase() === "paid")
      const owed = inv.filter((i) => i.status.toLowerCase() !== "paid")
      // Pathao marks a parcel paid and names its payout sheet on the parcel list, but since 24 Dec its system refuses
      // Ops the newest sheets themselves (403). For those, each paid parcel's payout = cash collected − Pathao's fee.
      const stored = new Set(inv.map((i) => i.invoiceId))
      const extraIds = new Set<string>()
      let extraAmount = 0, extraLast = 0
      const onAccount = await ctx.db.query("orders").withIndex("by_shipped", (q) => q.gte("shippedAt", from)).collect()
      for (const o of onAccount) {
        if (o.deletedAt || o.deliveryPartnerId !== cfg.partnerId || !o.courierPaid || !o.courierInvoiceId || stored.has(o.courierInvoiceId)) continue
        const collected = DELIVERED.has(o.status) ? await doorCash(ctx, o) : RETURNED.has(o.status) ? (o.courierCollected ?? 0) : null
        if (collected == null) continue
        extraIds.add(o.courierInvoiceId)
        extraAmount += collected - (o.courierCost ?? 0)
        extraLast = Math.max(extraLast, o.courierPaidAt ?? 0)
      }
      const lastStored = paid.reduce<number>((x, i) => Math.max(x, i.createdAt), 0)
      acct = {
        paid: paid.length + extraIds.size, paidAmount: paid.reduce((x, i) => x + i.receivable, 0) + Math.round(extraAmount * 100) / 100, fromParcels: extraIds.size,
        owed: owed.length, owedAmount: owed.reduce((x, i) => x + i.receivable, 0),
        fees: inv.reduce((x, i) => x + i.totalFee, 0),
        lastPaidAt: Math.max(lastStored, extraLast) || null,
      }
    }

    const finished = delivered + returned
    return {
      setUp: true as const,
      name: cfg.name, active: cfg.active, startDay: cfg.startDay, endDay: cfg.endDay ?? null, today,
      todayRow: t,
      dispatch: await dispatchLog(ctx, cfg, today),
      now: {
        waiting: waitingNow, toPack, packed, inTransit, preOrder, bookFailed, shippedToday,
      },
      rule: { ...rule, avgMinutes: rule.handled ? Math.round((rule.minutesSum / rule.handled) * 10) / 10 : null },
      overdue: overdue.slice(0, 8), overdueCount: overdue.length,
      offAccount: offAccount.slice(0, 30), offAccountCount: offAccount.length,
      movable: offAccount.filter((x) => x.why.startsWith("set to ship from")).map((x) => x.id),
      totals: {
        orders: orders.length, pairs: orders.reduce((x, o) => x + pairsOf(o), 0), value: orders.reduce((x, o) => x + o.total, 0),
        confirmed: orders.filter(isConfirmed).length, cancelled, delivered, returned, inTransit,
        deliveryRate: finished ? Math.round((delivered / finished) * 1000) / 10 : null,
        deliveredValue, codCollected: Math.round(codCollected), returnCash: Math.round(returnCash), payout, paidParcels, pathaoFee,
        unpaidParcels, unpaidCash: Math.round(unpaidCash),
      },
      account: acct,
      days: [...days.values()].sort((a, b) => b.day.localeCompare(a.day)),
      stock,
      reasons: [...reasons.entries()].map(([reason, n]) => ({ reason, n })).sort((a, b) => b.n - a.n),
      hours: hours.filter((h) => h.orders > 0),
    }
  },
})

// ---------------- profit (same rules as the Profit page) ----------------
export const missionIds = internalQuery({
  args: { from: v.number() },
  handler: async (ctx, { from }) =>
    (await ctx.db.query("orders").withIndex("by_mission", (q) => q.eq("mission", MISSION).gte("createdAt", from)).collect()).map((o) => o._id as string),
})
/** Each mission order's lines: product and value (to split an order's profit between its products). */
export const missionLines = internalQuery({
  args: { from: v.number() },
  handler: async (ctx, { from }) => {
    const cfg = await missionCfg(ctx)
    const pOf = new Map<string, string>()
    for (const pid of cfg?.productIds ?? []) for (const vr of await ctx.db.query("variants").withIndex("by_product", (q) => q.eq("productId", pid as Id<"products">)).collect()) pOf.set(vr._id as string, pid)
    const out: { id: string; lines: { p: string; value: number; qty: number }[] }[] = []
    for (const o of await ctx.db.query("orders").withIndex("by_mission", (q) => q.eq("mission", MISSION).gte("createdAt", from)).collect()) {
      out.push({ id: o._id as string, lines: o.items.map((i) => ({ p: (i.variantId && pOf.get(i.variantId as string)) || "other", value: i.price * i.qty - i.discount, qty: i.qty })) })
    }
    return out
  },
})
/** Meta's own daily spend for the campaigns that brought mission orders (whole campaigns, from the metaSpend table). */
export const campaignSpend = internalQuery({
  args: { fromDay: v.string(), toDay: v.string() },
  handler: async (ctx, { fromDay, toDay }) => {
    const out: { day: string; campaignId: string; campaignName: string; spend: number }[] = []
    for (let t = Date.parse(`${fromDay}T00:00:00Z`); t <= Date.parse(`${toDay}T00:00:00Z`); t += 86400000) {
      const d = new Date(t).toISOString().slice(0, 10)
      for (const r of await ctx.db.query("metaSpend").withIndex("by_day", (q) => q.eq("day", d)).collect()) out.push({ day: r.day, campaignId: r.campaignId, campaignName: r.campaignName, spend: r.spend })
    }
    return out
  },
})
export const cfgInternal = internalQuery({ args: {}, handler: async (ctx) => await missionCfg(ctx) })
export const profitViewer = internalQuery({
  args: {},
  handler: async (ctx) => { const s = await currentStaff(ctx); return !!s && hasPerm(s.perms, "reports.view") },
})

export function sumMission(report: any, ids: Set<string>) {
  const rows = (report.orders as any[]).filter((r) => ids.has(r.id))
  const r2 = (n: number) => Math.round(n * 100) / 100
  const by = (oc: string) => rows.filter((r) => r.outcome === oc)
  const sum = (rs: any[], k: string) => rs.reduce((t, r) => t + (r[k] ?? 0), 0)
  const fin = rows.filter((r) => r.outcome !== "open")
  const open = by("open")
  return {
    orders: rows.length,
    delivered: by("delivered").length, returned: by("returned").length, cancelled: by("cancelled").length, inProgress: open.length,
    revenue: r2(sum(fin, "revenue")), productCost: r2(sum(fin, "cogs")), pathao: r2(sum(fin, "courier")), packaging: r2(sum(fin, "packaging")), meta: r2(sum(fin, "meta")),
    profit: r2(sum(fin, "profit")),
    perDelivered: by("delivered").length ? r2(sum(fin, "profit") / by("delivered").length) : null,
    held: { orders: open.length, value: r2(sum(open, "value")), productCost: r2(sum(open, "productCost")), meta: r2(sum(open, "meta")) },
    costMissing: rows.filter((r) => r.costMissing && r.outcome === "delivered").length,
    metaSync: report.sync ?? null,
  }
}

/** Meta spend on the mission's orders, the Profit page's way: the spend of the campaign in an order's link, shared by
 *  that campaign's orders that day, plus a share of the day's spend that no order could be traced to. */
export function missionMeta(report: any, ids: Set<string>, lines: { id: string; lines: { p: string; value: number; qty?: number }[] }[]) {
  const rows = (report.orders as any[]).filter((r) => ids.has(r.id))
  const r2 = (n: number) => Math.round(n * 100) / 100
  const total = rows.reduce((t, r) => t + (r.meta ?? 0), 0)
  const onCampaign = rows.reduce((t, r) => t + (r.campaignMeta ?? 0), 0)
  const days = new Map<string, { orders: number; meta: number }>()
  const camps = new Map<string, { orders: number; meta: number }>()
  for (const r of rows) {
    const d = bdDay(r.createdAt)
    const x = days.get(d) ?? { orders: 0, meta: 0 }; x.orders++; x.meta += r.meta ?? 0; days.set(d, x)
    const k = r.campaign ?? "Not traced to a campaign (share of the day's untraced spend)"
    const c = camps.get(k) ?? { orders: 0, meta: 0 }; c.orders++; c.meta += k === r.campaign ? (r.campaignMeta ?? 0) : (r.meta ?? 0); camps.set(k, c)
    if (r.campaign && (r.meta ?? 0) - (r.campaignMeta ?? 0) > 0.005) {
      const u = "Not traced to a campaign (share of the day's untraced spend)"
      const cu = camps.get(u) ?? { orders: 0, meta: 0 }; cu.meta += r.meta - r.campaignMeta; camps.set(u, cu)
    }
  }
  const delivered = new Set(rows.filter((r) => r.outcome === "delivered").map((r) => r.id))
  const deliveredPairs = lines.filter((l) => delivered.has(l.id)).reduce((t, l) => t + l.lines.reduce((x, y) => x + (y.p !== "other" ? y.qty ?? 0 : 0), 0), 0)
  const accounts = ((report.sync?.accounts ?? []) as any[]).map((a) => ({ name: a.name, currency: a.currency, rate: a.rate, rateAssumed: !!a.rateAssumed, error: a.error ?? null }))
  return {
    total: r2(total), onCampaign: r2(onCampaign), shared: r2(total - onCampaign), orders: rows.length,
    perOrder: rows.length ? r2(total / rows.length) : null,
    deliveredPairs, perDeliveredPair: deliveredPairs ? r2(total / deliveredPairs) : null,
    days: [...days.entries()].map(([day, x]) => ({ day, orders: x.orders, meta: r2(x.meta) })).sort((a, b) => b.day.localeCompare(a.day)),
    campaigns: [...camps.entries()].map(([name, x]) => ({ name, orders: x.orders, meta: r2(x.meta) })).sort((a, b) => b.meta - a.meta),
    syncedAt: report.sync?.at ?? null, accounts,
  }
}

/** Profit split by product: each finished order's money shared between its products by value (as the Profit page does). */
export function byProduct(report: any, lines: { id: string; lines: { p: string; value: number; qty?: number }[] }[]) {
  const rowOf = new Map((report.orders as any[]).map((r) => [r.id, r]))
  const out: Record<string, { delivered: number; returned: number; cancelled: number; revenue: number; productCost: number; pathao: number; packaging: number; meta: number; profit: number; heldMeta: number; metaAll: number; orders: number; deliveredPairs: number }> = {}
  for (const o of lines) {
    const r = rowOf.get(o.id)
    if (!r) continue
    const total = o.lines.reduce((t, l) => t + l.value, 0) || 1
    const seen = new Set<string>()
    for (const l of o.lines) {
      const share = l.value / total
      const x = (out[l.p] ??= { delivered: 0, returned: 0, cancelled: 0, revenue: 0, productCost: 0, pathao: 0, packaging: 0, meta: 0, profit: 0, heldMeta: 0, metaAll: 0, orders: 0, deliveredPairs: 0 })
      x.metaAll += r.meta * share
      const first = !seen.has(l.p)
      if (first) { seen.add(l.p); x.orders++ }
      if (r.outcome === "delivered") x.deliveredPairs += l.qty ?? 0
      if (r.outcome === "open") { x.heldMeta += r.meta * share; continue }
      if (first && r.outcome in x) (x as any)[r.outcome]++
      x.revenue += r.revenue * share; x.productCost += r.cogs * share; x.pathao += r.courier * share; x.packaging += r.packaging * share
      x.meta += r.meta * share; x.profit += (r.profit ?? 0) * share
    }
  }
  for (const k of Object.keys(out)) for (const f of ["revenue", "productCost", "pathao", "packaging", "meta", "profit", "heldMeta", "metaAll"] as const) out[k][f] = Math.round(out[k][f])
  return out
}

/** What the page needs to find the mission's own Meta campaigns: each product's name and colour words. */
export const productKeys = internalQuery({
  args: {},
  handler: async (ctx) => {
    const cfg = await missionCfg(ctx)
    if (!cfg) return []
    const out: { id: string; name: string; skus: string[] }[] = []
    for (const raw of cfg.productIds) {
      const id = raw as Id<"products">
      const p = await ctx.db.get(id)
      if (!p) continue
      const vs = await ctx.db.query("variants").withIndex("by_product", (q) => q.eq("productId", id)).collect()
      out.push({ id, name: p.name, skus: vs.filter((x: any) => !x.deletedAt).map((x) => x.sku) })
    }
    return out
  },
})
export const lastSpendSync = internalQuery({ args: {}, handler: async (ctx) => ((await getSetting<any>(ctx, "metaSpendSync")) ?? null) })

const norm = (t: string) => t.toLowerCase().replace(/[\u2010-\u2015\-_]+/g, " ").replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim()

/** Which mission campaigns spent what. A campaign is the mission's when its name holds a mission product's name
 *  ("Zapatillas Fly-Knit Mesh Sneaker"); it belongs to the product whose colour it names (from the product name's
 *  "- Black" ending or the SKU colour code, so an old "Blue" campaign counts for the product now called Black).
 *  A campaign naming no colour is shared by the products in proportion to their orders. */
/** The mission products' base names, normalised ("zapatillas fly knit mesh sneaker"). */
export function missionBases(keys: { name: string }[]) {
  const base = new Set<string>()
  for (const k of keys) {
    const stripped = k.name.replace(/^BlackBole\s+/i, "")
    const m = stripped.match(/^(.*?)\s+[-\u2013\u2014]\s*([A-Za-z ]+)$/)
    base.add(norm(m ? m[1] : stripped))
  }
  return base
}

/** True when a campaign's ads point at a mission product: any ad's name, link or text holds the product's
 *  base name (the product page link ".../products/blackbole-zapatillas-fly-knit-mesh-sneaker" does). */
export function adsMatchMission(bases: Set<string>, ads: any[]) {
  const t = norm(JSON.stringify(ads ?? []))
  return [...bases].some((b) => b && t.includes(b))
}

export function missionCampaigns(
  keys: { id: string; name: string; skus: string[] }[],
  rows: { day: string; accountId?: string; campaignId: string; campaignName: string; spend: number }[],
  /** campaigns whose name doesn't say the product, but whose ads link to it (e.g. "Delta Force – Heroes") */
  linked: Set<string> = new Set(),
) {
  const base = new Set<string>()
  const colours = new Map<string, Set<string>>()
  for (const k of keys) {
    const stripped = k.name.replace(/^BlackBole\s+/i, "")
    const m = stripped.match(/^(.*?)\s+[-\u2013\u2014]\s*([A-Za-z ]+)$/)
    base.add(norm(m ? m[1] : stripped))
    const c = new Set<string>()
    if (m) c.add(norm(m[2]))
    for (const sku of k.skus) { const parts = sku.split("-"); if (parts.length >= 5) c.add(norm(parts[parts.length - 2])) }
    colours.set(k.id, c)
  }
  const camps = new Map<string, { id: string; name: string; product: string | null; spend: number; days: Record<string, number> }>()
  for (const r of rows) {
    const n = norm(r.campaignName)
    if (![...base].some((b) => b && n.includes(b)) && !linked.has(r.campaignId)) continue
    // the colour the name says; a name with both colours ("Olive + Black") is shared like a name with none
    const hits = [...colours].filter(([, cs]) => [...cs].some((c) => c && new RegExp(`(^| )${c}( |$)`).test(n))).map(([pid]) => pid)
    const product: string | null = hits.length === 1 ? hits[0] : null
    const c = camps.get(r.campaignId) ?? { id: r.campaignId, name: r.campaignName, product, spend: 0, days: {} }
    c.spend += r.spend; c.days[r.day] = (c.days[r.day] ?? 0) + r.spend
    camps.set(r.campaignId, c)
  }
  return [...camps.values()]
}

export const profit = action({
  args: {},
  handler: async (ctx): Promise<any> => {
    if (!(await ctx.runQuery(internal.mission.profitViewer, {}))) throw new ConvexError("You don't have permission to see profit.")
    const cfg: MissionCfg | null = await ctx.runQuery(internal.mission.cfgInternal, {})
    if (!cfg) return null
    const from = dayStart(cfg.startDay)
    const to = cfg.endDay ? Math.min(Date.now(), dayStart(cfg.endDay) + 86400000 - 1) : Date.now()
    return await cached(ctx, `mission:profit2:${cfg.startDay}:${cfg.endDay ?? ""}:${cfg.productIds.join(",")}`, 3 * MIN, async () => {
      // Meta spend read fresh: if Ops last read Meta more than 10 minutes ago, read the mission's days again now
      const last: any = await ctx.runQuery(internal.mission.lastSpendSync, {})
      let syncError: string | null = null
      if (!last?.at || Date.now() - last.at > 10 * MIN) {
        try { await ctx.runAction(internal.profit.syncSpend, { from: cfg.startDay, to: bdDay(to) }) } catch (e: any) { syncError = String(e?.message ?? e).slice(0, 200) }
      }
      const sync: any = await ctx.runQuery(internal.mission.lastSpendSync, {})
      const ids = new Set<string>(await ctx.runQuery(internal.mission.missionIds, { from }))
      const lines = await ctx.runQuery(internal.mission.missionLines, { from })
      const report = await buildProfit(ctx, from, to, { allRows: true })
      const products = byProduct(report, lines)
      const zero = { delivered: 0, returned: 0, cancelled: 0, revenue: 0, productCost: 0, pathao: 0, packaging: 0, meta: 0, profit: 0, heldMeta: 0, metaAll: 0, orders: 0, deliveredPairs: 0 }
      const ordered: Record<string, typeof zero> = {}
      for (const pid of cfg.productIds) ordered[pid] = products[pid] ?? { ...zero }
      if (products.other) ordered.other = products.other

      // The mission's Meta spend = everything its own campaigns spent in the mission's days, exactly as Meta reports it
      const keys = await ctx.runQuery(internal.mission.productKeys, {})
      const spendRows: { day: string; campaignId: string; campaignName: string; spend: number }[] = await ctx.runQuery(internal.mission.campaignSpend, { fromDay: cfg.startDay, toDay: bdDay(to) })
      // Campaigns named otherwise count too when their ads link to a mission product (checked once on Meta, kept)
      const bases = missionBases(keys)
      const unnamed = [...new Set(spendRows.filter((r) => ![...bases].some((b) => b && norm(r.campaignName).includes(b))).map((r) => r.campaignId))]
      let linked = new Set<string>()
      try { linked = new Set<string>(await ctx.runAction(internal.mission.linkedCampaigns, { campaignIds: unnamed, bases: [...bases] })) } catch { /* Meta not reachable: name match only */ }
      const camps = missionCampaigns(keys, spendRows, linked)
      const r2 = (n: number) => Math.round(n * 100) / 100
      const total = r2(camps.reduce((t, c) => t + c.spend, 0))
      const orderCount = (pid: string) => ordered[pid]?.orders ?? 0
      const allOrders = cfg.productIds.reduce((t, pid) => t + orderCount(pid as string), 0)
      const metaOf: Record<string, number> = {}
      for (const pid of cfg.productIds) metaOf[pid] = 0
      for (const c of camps) {
        if (c.product && c.product in metaOf) metaOf[c.product] += c.spend
        else for (const pid of cfg.productIds) metaOf[pid] += allOrders ? c.spend * orderCount(pid as string) / allOrders : c.spend / cfg.productIds.length
      }
      // Profit: money from finished orders, minus every taka the mission's campaigns have spent so far
      for (const pid of Object.keys(ordered)) {
        const x = ordered[pid]
        const before = x.profit + x.meta // finished orders' profit before Meta
        x.metaAll = Math.round(metaOf[pid] ?? 0)
        x.meta = x.metaAll
        x.profit = Math.round(before - x.metaAll)
      }
      const base = sumMission(report, ids)
      const beforeMeta = base.profit + base.meta
      const profit = r2(beforeMeta - total)
      const delivered = new Set((report.orders as any[]).filter((r) => ids.has(r.id) && r.outcome === "delivered").map((r) => r.id))
      const deliveredPairs = lines.filter((l) => delivered.has(l.id)).reduce((t, l) => t + l.lines.reduce((x, y) => x + (y.p !== "other" ? y.qty ?? 0 : 0), 0), 0)
      const days = new Map<string, { orders: number; meta: number }>()
      for (const r of report.orders as any[]) if (ids.has(r.id)) { const d = bdDay(r.createdAt); const x = days.get(d) ?? { orders: 0, meta: 0 }; x.orders++; days.set(d, x) }
      for (const c of camps) for (const [d, v] of Object.entries(c.days)) { const x = days.get(d) ?? { orders: 0, meta: 0 }; x.meta += v; days.set(d, x) }
      const nameCount = new Map<string, number>()
      for (const c of camps) nameCount.set(c.name, (nameCount.get(c.name) ?? 0) + 1)
      const accounts = ((sync?.accounts ?? []) as any[]).map((a) => ({ name: a.name, currency: a.currency, rate: a.rate, rateAssumed: !!a.rateAssumed, error: a.error ?? null }))
      const metaSpend = {
        total, orders: ids.size,
        perOrder: ids.size ? r2(total / ids.size) : null,
        deliveredPairs, perDeliveredPair: deliveredPairs ? r2(total / deliveredPairs) : null,
        days: [...days.entries()].map(([day, x]) => ({ day, orders: x.orders, meta: r2(x.meta) })).sort((a, b) => b.day.localeCompare(a.day)),
        campaigns: camps.map((c) => ({
          name: (nameCount.get(c.name) ?? 0) > 1 ? `${c.name} (…${c.id.slice(-4)})` : c.name,
          product: c.product, spend: r2(c.spend),
          days: Object.entries(c.days).map(([day, x]) => ({ day, spend: r2(x) })).sort((a, b) => b.day.localeCompare(a.day)),
        })).sort((a, b) => b.spend - a.spend),
        syncedAt: sync?.at ?? null, syncError, accounts,
      }
      return { ...base, meta: total, profit, profitBeforeMeta: r2(beforeMeta), products: ordered, metaSpend, builtAt: Date.now() }
    })
  },
})


// ---------------- campaigns linked to the mission by their ads ----------------
const LINK_KEY = "mission:linkedCampaigns"
export const linkCache = internalQuery({ args: {}, handler: async (ctx) => ((await getSetting<any>(ctx, LINK_KEY)) ?? {}) as Record<string, { yes: boolean; at: number }> })
export const saveLinkCache = internalMutation({
  args: { add: v.any() },
  handler: async (ctx, { add }) => {
    const cur = ((await getSetting<any>(ctx, LINK_KEY)) ?? {}) as Record<string, any>
    await setSetting(ctx, LINK_KEY, { ...cur, ...add })
  },
})
/** Of the given campaigns, the ones whose ads link to a mission product. A "yes" is kept for good; a "no" is
 *  checked again after 6 hours, in case ads for the product were added to that campaign. */
export const linkedCampaigns = internalAction({
  args: { campaignIds: v.array(v.string()), bases: v.array(v.string()) },
  handler: async (ctx, { campaignIds, bases }): Promise<string[]> => {
    const cache: Record<string, { yes: boolean; at: number }> = await ctx.runQuery(internal.mission.linkCache, {})
    const conf: any = await ctx.runQuery(internal.ads.cfgForFeed, {})
    const out: string[] = []
    const add: Record<string, { yes: boolean; at: number }> = {}
    const b = new Set(bases)
    for (const id of campaignIds) {
      const c = cache[id]
      if (c?.yes) { out.push(id); continue }
      if (c && Date.now() - c.at < 6 * 60 * MIN) continue
      if (!conf?.token) continue
      try {
        const fields = "name,creative{name,object_story_spec{link_data{link,name,message,call_to_action},video_data{title,message,call_to_action}},asset_feed_spec{link_urls,titles,bodies}}"
        const j: any = await (await fetch(`https://graph.facebook.com/v21.0/${id}/ads?fields=${encodeURIComponent(fields)}&limit=50&access_token=${encodeURIComponent(conf.token)}`)).json()
        if (j.error) continue
        const yes = adsMatchMission(b, j.data ?? [])
        add[id] = { yes, at: Date.now() }
        if (yes) out.push(id)
      } catch { /* try again next time */ }
    }
    if (Object.keys(add).length) await ctx.runMutation(internal.mission.saveLinkCache, { add })
    return out
  },
})

/** An exchange that the team turned into a paid parcel from the mission warehouse (Emon, 30 Dec: "move that order",
 *  BB-14139): it ships on the mission's Pathao account and counts on the mission page like any mission parcel.
 *  Keeps its link to the order it replaces. */
export const exchangeToMission = internalMutation({
  args: { invoiceNo: v.number() },
  handler: async (ctx, { invoiceNo }) => {
    const o = await ctx.db.query("orders").withIndex("by_invoice", (q) => q.eq("invoiceNo", invoiceNo)).first()
    if (!o || o.deletedAt) return { done: false, why: "not found" }
    if (o.consignmentId) return { done: false, why: "already booked with Pathao" }
    const cfg = await missionCfg(ctx)
    const mp = await readyPartner(ctx, cfg)
    if (!cfg || !mp || !cfg.locationId) return { done: false, why: "mission Pathao account not ready" }
    if (o.locationId !== cfg.locationId) return { done: false, why: "not in the mission warehouse" }
    await ctx.db.patch(o._id, {
      isExchange: false, mission: MISSION, deliveryPartnerId: mp._id, deliveryPartnerName: mp.name, courier: "pathao", updatedAt: Date.now(),
    })
    await ctx.db.insert("orderEvents", { orderId: o._id, type: "log", text: `${cfg.name}: paid parcel from the mission warehouse, ships on ${mp.name}${o.deliveryPartnerName ? ` instead of ${o.deliveryPartnerName}` : ""}`, byName: "System", at: Date.now() })
    return { done: true, partner: mp.name }
  },
})
