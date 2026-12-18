// Public order-status lookup for the website's "Track your order" page (like Shopify's order status page).
// GET /website/order-status?invoice=BB-12345&phone=01XXXXXXXXX
// No key needed, but: the mobile number must match the order, every miss gets the same "not found",
// only safe fields are returned, and each IP gets a few tries per minute.
import { v } from "convex/values"
import { httpAction, internalQuery } from "./_generated/server"
import { internalMutation } from "./metaWrap"
import { internal } from "./_generated/api"
import type { Doc } from "./_generated/dataModel"
import { STATUS_LABEL } from "./rules"

const LIMIT = 10 // lookups per IP per minute
const WINDOW = 60_000

/** What the shopper sees for each Ops status. `step` places it on the 6-step tracker (0 = stopped: returned / cancelled). */
export const CUSTOMER_STATUS: Record<string, { step: number; label: string; note: string }> = {
  pending: { step: 1, label: "Order received", note: "We've got your order. We'll confirm it with you on WhatsApp or a quick call." },
  on_hold: { step: 1, label: "Waiting for your confirmation", note: "We tried to reach you to confirm. Please call or WhatsApp 01805-070650 so we can send it." },
  approved: { step: 2, label: "Confirmed", note: "Your order is confirmed and going to our packing team." },
  processing: { step: 3, label: "Packed", note: "Your pair is packed and waiting for the courier to pick it up." },
  pre_order: { step: 2, label: "Pre-order confirmed", note: "Your pair is being made and shipped to us. We'll pack and send it as soon as it arrives." },
  pre_order_bd: { step: 2, label: "Pre-order confirmed", note: "Your pair is being made. We'll pack and send it as soon as it's ready." },
  ready_to_ship: { step: 4, label: "Ready to ship", note: "Booked with the courier. They'll pick it up from us shortly." },
  in_transit: { step: 5, label: "On the way", note: "Your parcel is with the courier and on its way to you. Keep your phone on: the rider will call before delivery." },
  delivered_due: { step: 6, label: "Delivered", note: "Delivered. Thank you for shopping with BlackBole." },
  delivered_paid: { step: 6, label: "Delivered", note: "Delivered. Thank you for shopping with BlackBole." },
  pending_returned: { step: 0, label: "Returned", note: "This order is being returned to us. Questions? Call 01805-070650." },
  returned: { step: 0, label: "Returned", note: "This order was returned to us." },
  damaged: { step: 0, label: "Returned", note: "This order was returned to us." },
  cancelled: { step: 0, label: "Cancelled", note: "This order was cancelled. Want it again? Call or WhatsApp 01805-070650." },
}
/** The tracker's steps, in order. */
export const STEPS = [
  { step: 1, label: "Order placed", hint: "We received your order" },
  { step: 2, label: "Confirmed", hint: "Confirmed and sent to packing" },
  { step: 3, label: "Packed", hint: "Packed, waiting for the courier" },
  { step: 4, label: "Ready to ship", hint: "Booked with the courier" },
  { step: 5, label: "On the way", hint: "With the courier" },
  { step: 6, label: "Delivered", hint: "In your hands" },
]
// Ops log text "Status changed Pending → Approved" → which status it moved to
const LABEL_TO_STATUS: Record<string, string> = Object.fromEntries(Object.entries(STATUS_LABEL).map(([k, l]) => [l, k]))

const digits = (s: string) => s.replace(/\D/g, "")
/** Bangladeshi mobile in its 11-digit 01XXXXXXXXX form ("+8801…" / "8801…" accepted). */
export const normPhone = (s: string) => { const d = digits(s); return d.length === 13 && d.startsWith("880") ? d.slice(2) : d }
/** "BB-12345", "bb 12345", "#12345" or "12345" → 12345 */
export const parseInvoice = (s: string) => { const m = /^\s*(?:BB)?[-\s#]*(\d{1,9})\s*$/i.exec(s); return m ? Number(m[1]) : null }
/** "#30079" is the website (Shopify) order number; "BB-12527" the Ops invoice; a bare number may be either. */
export const looksShopify = (s: string) => /^\s*#/.test(s)

/** Only what the shopper may see. `events` = the order's log, used for the time each step was reached. */
export function publicOrder(o: Doc<"orders">, events: { text: string; at: number }[] = []) {
  const st = CUSTOMER_STATUS[o.status] ?? { step: 1, label: "Order received", note: "" }
  const total = Math.round(o.total)
  const paid = Math.max(0, Math.round(o.paidAmount ?? 0))
  const cid = o.consignmentId || null
  const pathao = !!cid && (o.courier ?? "pathao") === "pathao"
  // when each step was reached: the latest move into a status on that step
  const reached: Record<number, number> = { 1: o.createdAt }
  for (const e of [...events].sort((a, b) => a.at - b.at)) {
    const m = /^Status changed .+? → (.+?)(?: — .*)?$/.exec(e.text)
    const to = m ? LABEL_TO_STATUS[m[1].trim()] : undefined
    const sp = to ? CUSTOMER_STATUS[to]?.step : undefined
    if (sp) reached[sp] = e.at
  }
  const steps = STEPS.map((x) => ({
    ...x,
    done: st.step > 0 && x.step <= st.step,
    current: x.step === st.step,
    at: st.step > 0 && x.step <= st.step ? (reached[x.step] ?? null) : null,
  }))
  const pre = o.status === "pre_order" || o.status === "pre_order_bd" || !!(o as any).preOrder
  return {
    invoice: `BB-${o.invoiceNo}`,
    websiteOrder: o.externalName || null,
    status: st.label,
    note: st.note,
    step: st.step,
    stopped: st.step === 0,
    preOrder: pre,
    createdAt: o.createdAt,
    updatedAt: o.statusChangedAt ?? o.createdAt,
    steps,
    items: o.items.map((i) => ({ name: i.name, size: i.attrs ?? "", qty: i.qty })),
    lines: o.items.map((i) => ({ name: i.name, size: i.attrs ?? "", qty: i.qty, price: Math.round(i.price * i.qty - i.discount), image: i.imageUrl ?? null })),
    subtotal: Math.round(o.subtotal ?? 0), discount: Math.round(o.discount ?? 0), deliveryFee: Math.round(o.deliveryFee ?? 0),
    total, paid, due: Math.max(0, total - paid),
    payment: o.paymentMethod || "Cash on delivery",
    courier: cid ? (pathao ? "Pathao" : "Courier") : null,
    courierUpdate: cid && o.courierStatus ? String(o.courierStatus).replace(/[_-]+/g, " ").slice(0, 60) : null,
    tracking: cid,
    trackingUrl: pathao ? `https://merchant.pathao.com/tracking?consignment_id=${encodeURIComponent(cid!)}&phone=${encodeURIComponent(normPhone(o.phone))}` : null,
  }
}

export const lookup = internalQuery({
  args: { invoiceNo: v.number(), phone: v.string(), shopifyFirst: v.optional(v.boolean()) },
  handler: async (ctx, { invoiceNo, phone, shopifyFirst }) => {
    const mine = (rows: Doc<"orders">[]) => rows.find((r) => !r.deletedAt && normPhone(r.phone) === normPhone(phone))
    const byInvoice = async () => mine(await ctx.db.query("orders").withIndex("by_invoice", (q) => q.eq("invoiceNo", invoiceNo)).collect())
    const byWebsite = async () => mine(await ctx.db.query("orders").withIndex("by_external_name", (q) => q.eq("externalName", `#${invoiceNo}`)).collect())
    const o = shopifyFirst ? ((await byWebsite()) ?? (await byInvoice())) : ((await byInvoice()) ?? (await byWebsite()))
    if (!o) return null
    const events = await ctx.db.query("orderEvents").withIndex("by_order", (q) => q.eq("orderId", o._id)).collect()
    return publicOrder(o, events.filter((e) => e.text.startsWith("Status changed")).map((e) => ({ text: e.text, at: e.at })))
  },
})

/** Counts a hit; false once the key is over the limit for this minute. */
export const hit = internalMutation({
  args: { key: v.string() },
  handler: async (ctx, { key }) => {
    const now = Date.now()
    const row = await ctx.db.query("rateLimits").withIndex("by_key", (q) => q.eq("key", key)).first()
    if (!row || now - row.windowStart > WINDOW) {
      if (row) await ctx.db.patch(row._id, { windowStart: now, count: 1 })
      else await ctx.db.insert("rateLimits", { key, windowStart: now, count: 1 })
      return true
    }
    await ctx.db.patch(row._id, { count: row.count + 1 })
    return row.count + 1 <= LIMIT
  },
})

// blackbole.top / .com (and subdomains), the Cloudflare order pages and Shopify previews may call this from the browser
const ORIGINS = [/^https:\/\/([a-z0-9-]+\.)?blackbole\.(top|com)$/, /^https:\/\/([a-z0-9-]+\.)?blackbole-(order|site)\.pages\.dev$/, /^https:\/\/[a-z0-9-]+\.myshopify\.com$/, /^https:\/\/[a-z0-9-]+\.shopifypreview\.com$/]
const cors = (origin: string | null): Record<string, string> => origin && ORIGINS.some((r) => r.test(origin))
  ? { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "content-type", Vary: "Origin" }
  : {}
const json = (data: unknown, status = 200, origin: string | null = null) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...cors(origin) } })

export const statusHttp = httpAction(async (ctx, req) => {
  const origin = req.headers.get("Origin")
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(origin) })
  const url = new URL(req.url)
  let rawInvoice = url.searchParams.get("invoice") ?? "", rawPhone = url.searchParams.get("phone") ?? ""
  if (req.method === "POST") { try { const b = await req.json(); rawInvoice = String(b?.invoice ?? ""); rawPhone = String(b?.phone ?? "") } catch { /* empty body */ } }
  const invoiceNo = parseInvoice(rawInvoice)
  const phone = normPhone(rawPhone)
  // the website's proxy passes the shopper's IP; direct callers are limited by their own address
  const ip = (req.headers.get("X-Client-IP") || req.headers.get("CF-Connecting-IP") || req.headers.get("X-Forwarded-For") || "unknown").split(",")[0].trim().slice(0, 64)
  if (!(await ctx.runMutation(internal.orderStatus.hit, { key: `order-status:${ip}` }))) return json({ error: "Too many tries. Please wait a minute and try again." }, 429, origin)
  if (!invoiceNo || !/^01[3-9]\d{8}$/.test(phone)) return json({ error: "Enter your order number (like #30079 or BB-12345) and the mobile number you ordered with." }, 400, origin)
  const order = await ctx.runQuery(internal.orderStatus.lookup, { invoiceNo, phone, shopifyFirst: looksShopify(rawInvoice) })
  if (!order) return json({ error: "We couldn't find an order with that number and mobile. Check both and try again." }, 404, origin)
  return json({ order }, 200, origin)
})
