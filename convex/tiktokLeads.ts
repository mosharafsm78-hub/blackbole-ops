// TikTok Instant Form (COD form) leads → Pending orders in Ops (Emon, 1 Jan 2027: "every day check new lead then
// place the order on ops", "note all order for future success rate checking", "tagged as order coming from tiktok").
//
// Every 15 minutes the pull reads every Instant Form on the TikTok ad account, downloads its leads and turns each new
// lead into a Pending order: source "TikTok Lead Form" (the tag the team sees on the order), the form's product in
// the lead's size, the normal delivery fee, cash on delivery, and a note to call before approving. It never
// approves, messages or calls anyone itself; Ops' own Pending-order rules (SMS, auto calls…) apply as for any order.
//
// Skipped: a lead already handled (table tiktokLeads), a phone that already has an order from the last 5 days.
// Problems (no product for the form, size missing / not stocked, bad phone) are listed in Settings → TikTok leads.
// Success rate: every lead order has externalId "tiktok:<lead id>" (index by_external), counted by stats below.
import { v, ConvexError } from "convex/values"
import { action, internalAction, internalQuery, query } from "./_generated/server"
import { internal } from "./_generated/api"
import type { Doc, Id } from "./_generated/dataModel"
import { internalMutation, mutation } from "./functions"
import { currentStaff, getSetting, requirePerm, setSetting } from "./lib"
import { buildItems, insertOrder } from "./orders"
import { normalizePhone, type OrderStatus } from "./rules"

export const TIKTOK_LEAD_SOURCE = "TikTok" // the same source tag as chat orders from TikTok (Emon: "like whatsapp msnger facebook website tag")
export const EXT_PREFIX = "tiktok:"
const API = "https://business-api.tiktok.com/open_api/v1.3"
const SKIP_IF_ORDERED_DAYS = 5
const LOOKBACK_DAYS = 14 // leads older than this are never turned into orders (first switch-on, old test leads)
const DAY = 86400000

export type FormRule = { name: string; skuPattern: string }
export type LeadConf = { token?: string; advertiserId?: string; enabled?: boolean; locationName?: string; forms?: Record<string, FormRule> }
export type Lead = {
  leadId: string; createdAt: number; formId: string; formName: string; campaignId: string; campaignName: string; adName: string
  name: string; phone: string; address: string; city: string; size: string
}

// Both current forms sell Fly-Knit Olive (BB-SN-ZFKM-OLIVE-42 …); a new form waits in Settings for its product.
const DEFAULT_FORMS: Record<string, FormRule> = {
  "7724651645497262354": { name: "Olive Fly-Knit COD Order Form Copy", skuPattern: "BB-SN-ZFKM-OLIVE-{size}" },
  "7724651169225785607": { name: "Olive Fly-Knit COD Order Form", skuPattern: "BB-SN-ZFKM-OLIVE-{size}" },
}
const DEFAULT_ADVERTISER = "7583077887918473224" // TikTok ad account "BlackBole BD"

async function conf(ctx: any): Promise<LeadConf> {
  const c = ((await getSetting<LeadConf>(ctx, "tiktokLeads")) ?? {}) as LeadConf
  return { advertiserId: DEFAULT_ADVERTISER, enabled: true, locationName: "BlackBole Dhaka Warehouse", ...c, forms: { ...DEFAULT_FORMS, ...(c.forms ?? {}) } }
}

// ---------------- CSV (TikTok's lead file) ----------------
export function parseCsv(text: string): string[][] {
  const s = text.replace(/^\uFEFF/, "")
  const rows: string[][] = []
  let row: string[] = [], cell = "", q = false
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (q) {
      if (ch === '"') { if (s[i + 1] === '"') { cell += '"'; i++ } else q = false }
      else cell += ch
    } else if (ch === '"') q = true
    else if (ch === ",") { row.push(cell); cell = "" }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && s[i + 1] === "\n") i++
      row.push(cell); cell = ""
      if (row.some((c) => c !== "")) rows.push(row)
      row = []
    } else cell += ch
  }
  row.push(cell)
  if (row.some((c) => c !== "")) rows.push(row)
  return rows
}

/** "2027-01-01 11:35:39(UTC+00:00)" → ms */
export function leadTime(s: string): number {
  const m = /(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\(UTC([+-]\d{2}):?(\d{2})\))?/.exec(s || "")
  if (!m) return NaN
  const off = m[3] ? `${m[3]}:${m[4]}` : "+00:00"
  return Date.parse(`${m[1]}T${m[2]}${off}`)
}

/** Rows of a lead file → leads. Form question columns are found by their wording (name / phone / address / city / size). */
export function leadsFromCsv(text: string): Lead[] {
  const rows = parseCsv(text)
  if (rows.length < 2) return []
  const h = rows[0].map((x) => x.trim().toLowerCase())
  const col = (re: RegExp, not?: RegExp) => h.findIndex((x) => re.test(x) && !(not && not.test(x)))
  const at = {
    id: h.indexOf("lead_id"), time: h.indexOf("created_time"), form: h.indexOf("form_id"), formName: h.indexOf("form_name"),
    camp: h.indexOf("campaign_id"), campName: h.indexOf("campaign_name"), ad: h.indexOf("ad_name"),
    name: col(/name/, /_name|form|campaign|ad ?group|ad_/), phone: col(/phone|mobile|number/, /_id/), address: col(/address/),
    city: col(/city|district/), size: col(/size/),
  }
  const get = (r: string[], i: number) => (i >= 0 ? (r[i] ?? "").trim() : "")
  return rows.slice(1).map((r) => ({
    leadId: get(r, at.id), createdAt: leadTime(get(r, at.time)), formId: get(r, at.form), formName: get(r, at.formName),
    campaignId: get(r, at.camp), campaignName: get(r, at.campName), adName: get(r, at.ad),
    name: get(r, at.name), phone: get(r, at.phone), address: get(r, at.address), city: get(r, at.city), size: get(r, at.size),
  })).filter((l) => l.leadId)
}

/** "42", "Size 42", "৪২" → "42" */
export function cleanSize(s: string): string {
  const d = (s || "").replace(/[০-৯]/g, (c) => String("০১২৩৪৫৬৭৮৯".indexOf(c)))
  return /\d{2}/.exec(d)?.[0] ?? ""
}

// ---------------- TikTok API ----------------
async function tt(token: string, path: string, params: Record<string, string>, raw = false): Promise<any> {
  const url = `${API}${path}?${new URLSearchParams(params)}`
  const r = await fetch(url, { headers: { "Access-Token": token } })
  const text = await r.text()
  if (raw && !text.trimStart().startsWith("{")) return text
  let j: any
  try { j = JSON.parse(text) } catch { throw new Error(`TikTok ${path}: HTTP ${r.status} ${text.slice(0, 120)}`) }
  if (raw && j?.code === undefined) return text
  if (j.code !== 0) throw new Error(`TikTok ${path}: ${j.message ?? "error"} (code ${j.code})`)
  return j.data
}

async function downloadForm(token: string, advertiserId: string, pageId: string): Promise<string> {
  const made = await tt(token, "/page/lead/task/", { advertiser_id: advertiserId, page_id: pageId })
  const taskId = String(made.task_id)
  let status = made.status
  for (let i = 0; i < 30 && status !== "SUCCEED"; i++) {
    if (status === "FAILED") throw new Error(`TikTok lead download failed for form ${pageId}`)
    await new Promise((res) => setTimeout(res, 2000))
    status = (await tt(token, "/page/lead/task/", { advertiser_id: advertiserId, task_id: taskId })).status
  }
  if (status !== "SUCCEED") throw new Error(`TikTok lead download for form ${pageId} did not finish`)
  return await tt(token, "/page/lead/task/download/", { advertiser_id: advertiserId, task_id: taskId }, true)
}

export const confForPull = internalQuery({ args: {}, handler: async (ctx) => await conf(ctx) })

/** Every 15 minutes (crons.ts). Does nothing until a token is saved and the switch is on. */
export const pull = internalAction({
  args: {},
  handler: async (ctx): Promise<{ ran: boolean; found?: number; created?: number; error?: string }> => {
    const c = await ctx.runQuery(internal.tiktokLeads.confForPull, {})
    if (!c.enabled || !c.token || !c.advertiserId) return { ran: false }
    let found = 0, created = 0
    const newForms: Record<string, string> = {}
    try {
      const pages = await tt(c.token, "/page/get/", { advertiser_id: c.advertiserId, business_type: "LEAD_GEN", page_size: "100" })
      for (const p of pages?.list ?? []) {
        if (!c.forms?.[p.page_id]) newForms[p.page_id] = p.title
        const csv = await downloadForm(c.token, c.advertiserId, String(p.page_id))
        const since = Date.now() - LOOKBACK_DAYS * DAY
        const leads = leadsFromCsv(csv).filter((l) => !(l.createdAt < since))
        found += leads.length
        for (const l of leads) {
          const r = await ctx.runMutation(internal.tiktokLeads.placeLead, { lead: { ...l, formName: l.formName || p.title } })
          if (r === "ordered") created++
        }
      }
      await ctx.runMutation(internal.tiktokLeads.saveRun, { ok: true, found, created, newForms })
      return { ran: true, found, created }
    } catch (e: any) {
      const error = String(e?.message ?? e).slice(0, 300)
      await ctx.runMutation(internal.tiktokLeads.saveRun, { ok: false, found, created, error, newForms })
      return { ran: true, found, created, error }
    }
  },
})

export const saveRun = internalMutation({
  args: { ok: v.boolean(), found: v.number(), created: v.number(), error: v.optional(v.string()), newForms: v.any() },
  handler: async (ctx, a) => {
    await setSetting(ctx, "tiktokLeadsRun", { at: Date.now(), ok: a.ok, found: a.found, created: a.created, error: a.error })
    const names = Object.entries(a.newForms as Record<string, string>)
    if (names.length) {
      const c = ((await getSetting<LeadConf>(ctx, "tiktokLeads")) ?? {}) as LeadConf
      const forms = { ...(c.forms ?? {}) }
      for (const [id, name] of names) if (!forms[id] && !DEFAULT_FORMS[id]) forms[id] = { name, skuPattern: "" }
      await setSetting(ctx, "tiktokLeads", { ...c, forms })
    }
  },
})

const leadArg = v.object({
  leadId: v.string(), createdAt: v.number(), formId: v.string(), formName: v.string(), campaignId: v.string(), campaignName: v.string(),
  adName: v.string(), name: v.string(), phone: v.string(), address: v.string(), city: v.string(), size: v.string(),
})

/** One lead → one Pending order (or a skip / problem row). Returns what happened. Safe to run twice. */
export const placeLead = internalMutation({
  args: { lead: leadArg },
  handler: async (ctx, { lead: l }): Promise<"ordered" | "skipped" | "problem" | "known"> => {
    const old = await ctx.db.query("tiktokLeads").withIndex("by_lead", (q) => q.eq("leadId", l.leadId)).unique()
    if (old && old.result !== "problem") return "known"
    if (await ctx.db.query("orders").withIndex("by_external", (q) => q.eq("externalId", EXT_PREFIX + l.leadId)).first()) return "known"
    const c = await conf(ctx)
    const phone = normalizePhone(l.phone)
    const size = cleanSize(l.size)
    const base = {
      leadId: l.leadId, leadAt: Number.isFinite(l.createdAt) ? l.createdAt : Date.now(), formId: l.formId, formName: l.formName,
      campaignName: l.campaignName, name: l.name, phone: phone || l.phone, size: size || l.size, processedAt: Date.now(),
    }
    const record = async (result: "ordered" | "skipped" | "problem", reason?: string, order?: { _id: Id<"orders">; invoiceNo: number }) => {
      const row = { ...base, result, reason, orderId: order?._id, invoiceNo: order?.invoiceNo }
      if (old) await ctx.db.patch(old._id, row)
      else await ctx.db.insert("tiktokLeads", row)
      return result
    }
    if (!/^01[3-9]\d{8}$/.test(phone)) return await record("problem", `Phone number looks wrong (${l.phone || "empty"})`)
    const byPhone = (await ctx.db.query("orders").withIndex("by_phone", (q) => q.eq("phone", phone)).collect()).filter((o) => !o.deletedAt)
    // placed by hand from this lead (TikTok tag, after the lead came in): link it, so it counts as a lead order
    const hand = byPhone.filter((o) => o.source === TIKTOK_LEAD_SOURCE && !o.externalId && o.createdAt >= base.leadAt - 3600000)
      .sort((x, y) => x.createdAt - y.createdAt)[0]
    if (hand) {
      await ctx.db.patch(hand._id, { externalId: EXT_PREFIX + l.leadId, origin: hand.origin ?? `TikTok: ${l.campaignName || l.formName}` })
      return await record("ordered", "Placed by hand", hand)
    }
    // customer care may already have keyed it in from a call or chat
    const recent = byPhone.filter((o) => o.createdAt > Date.now() - SKIP_IF_ORDERED_DAYS * DAY).sort((x, y) => y.createdAt - x.createdAt)[0]
    if (recent) return await record("skipped", `Already has order BB-${recent.invoiceNo} from the last ${SKIP_IF_ORDERED_DAYS} days`, recent)
    const rule = c.forms?.[l.formId]
    if (!rule?.skuPattern) return await record("problem", `No product set for form "${l.formName}" (Settings → TikTok leads)`)
    if (!size) return await record("problem", "Size missing in the form")
    const sku = rule.skuPattern.replace("{size}", size)
    const variant = await ctx.db.query("variants").withIndex("by_sku", (q) => q.eq("sku", sku)).unique()
    if (!variant) return await record("problem", `No product with SKU ${sku}`)
    if (!variant.active) return await record("problem", `Product ${sku} is switched off`)
    const locations = await ctx.db.query("locations").collect()
    const location = locations.find((x) => x.active && x.name === c.locationName) ?? locations.find((x) => x.active && x.isDefault)
    if (!location) return await record("problem", "No warehouse to ship from")
    const address = [l.address, l.city && !l.address.toLowerCase().includes(l.city.toLowerCase()) ? l.city : ""].filter(Boolean).join(", ")
    const weak = address.replace(/\s/g, "").length < 12
    const inside = (await getSetting<number>(ctx, "feeInsideDhaka")) ?? 90
    const outside = (await getSetting<number>(ctx, "feeOutsideDhaka")) ?? inside
    const fee = /dhaka|ঢাকা/i.test(address) ? inside : outside
    const when = new Date(base.leadAt + 6 * 3600000).toISOString().slice(0, 10)
    const note = `TikTok COD form lead (${when}, ${l.campaignName || l.formName}). Please call to confirm order before approving.${weak ? " Address looks incomplete - get full address and zone on the call." : ""}`
    try {
      const res = await insertOrder(ctx, {
        source: TIKTOK_LEAD_SOURCE, externalId: EXT_PREFIX + l.leadId, customerName: l.name || "TikTok customer", phone,
        address: address || l.city || "-", cityName: undefined, locationId: location._id, deliveryType: "regular",
        items: await buildItems(ctx, [{ variantId: variant._id, qty: 1, price: variant.price, discount: 0 }]),
        discount: 0, deliveryFee: fee, paymentMethod: "Cash On Delivery", customerNote: note, status: "pending",
        origin: `TikTok: ${l.campaignName || l.formName}`, campaignId: l.campaignId || undefined,
      }, "TikTok lead form")
      return await record("ordered", undefined, { _id: res.orderId, invoiceNo: res.invoiceNo })
    } catch (e: any) {
      return await record("problem", String(e?.data ?? e?.message ?? e).slice(0, 200))
    }
  },
})

// ---------------- tagging orders made by hand before the pull existed ----------------
/** One-time: mark orders that came from TikTok leads (made by hand) so they count and show the tag. */
export const tagExisting = internalMutation({
  args: { items: v.array(v.object({ invoiceNo: v.number(), leadId: v.string(), leadAt: v.number(), formId: v.string(), formName: v.string(), campaignName: v.string(), size: v.string() })) },
  handler: async (ctx, { items }) => {
    let tagged = 0
    for (const it of items) {
      const o = await ctx.db.query("orders").withIndex("by_invoice", (q) => q.eq("invoiceNo", it.invoiceNo)).first()
      if (!o) continue
      await ctx.db.patch(o._id, { source: TIKTOK_LEAD_SOURCE, externalId: EXT_PREFIX + it.leadId, origin: o.origin ?? `TikTok: ${it.campaignName}` })
      if (!(await ctx.db.query("tiktokLeads").withIndex("by_lead", (q) => q.eq("leadId", it.leadId)).unique())) {
        await ctx.db.insert("tiktokLeads", {
          leadId: it.leadId, leadAt: it.leadAt, formId: it.formId, formName: it.formName, campaignName: it.campaignName, name: o.customerName,
          phone: o.phone, size: it.size, processedAt: Date.now(), result: "ordered", reason: "Placed by hand", orderId: o._id, invoiceNo: o.invoiceNo,
        })
      }
      tagged++
    }
    return { tagged }
  },
})

// ---------------- success rate ----------------
const DELIVERED: OrderStatus[] = ["delivered_due", "delivered_paid"]
const RETURNED: OrderStatus[] = ["pending_returned", "returned", "damaged"]
const WAITING: OrderStatus[] = ["pending", "on_hold"]

export function successCounts(orders: Pick<Doc<"orders">, "status">[]) {
  const n = (sts: OrderStatus[]) => orders.filter((o) => sts.includes(o.status as OrderStatus)).length
  const total = orders.length, waiting = n(WAITING), cancelled = n(["cancelled"])
  const delivered = n(DELIVERED), returned = n(RETURNED)
  const confirmed = total - waiting - cancelled
  return { total, waiting, cancelled, confirmed, onTheWay: confirmed - delivered - returned, delivered, returned }
}

async function leadOrders(ctx: any) {
  return (await ctx.db.query("orders").withIndex("by_external", (q: any) => q.gte("externalId", EXT_PREFIX).lt("externalId", "tiktok;")).collect())
    .filter((o: Doc<"orders">) => !o.deletedAt)
}

/** Settings → TikTok leads: switch, token state, forms, last run, success numbers, recent leads. */
export const overview = query({
  args: {},
  handler: async (ctx) => {
    const s = await currentStaff(ctx)
    if (!s) return null
    const c = await conf(ctx)
    const orders: Doc<"orders">[] = await leadOrders(ctx)
    const byCampaign: Record<string, Doc<"orders">[]> = {}
    for (const o of orders) (byCampaign[(o.origin ?? "TikTok").replace(/^TikTok: /, "")] ??= []).push(o)
    const recent = await ctx.db.query("tiktokLeads").withIndex("by_processed").order("desc").take(25)
    return {
      enabled: !!c.enabled, hasToken: !!c.token, advertiserId: c.advertiserId ?? "", locationName: c.locationName ?? "",
      forms: Object.entries(c.forms ?? {}).map(([id, f]) => ({ id, ...f })),
      run: (await getSetting<any>(ctx, "tiktokLeadsRun")) ?? null,
      totals: successCounts(orders),
      campaigns: Object.entries(byCampaign).map(([name, os]) => ({ name, ...successCounts(os) })).sort((a, b) => b.total - a.total),
      recent: recent.map((r) => ({ leadId: r.leadId, leadAt: r.leadAt, name: r.name, phone: r.phone, size: r.size, result: r.result, reason: r.reason, invoiceNo: r.invoiceNo, orderId: r.orderId })),
    }
  },
})

export const save = mutation({
  args: {
    enabled: v.boolean(), token: v.optional(v.string()), advertiserId: v.string(), locationName: v.string(),
    forms: v.array(v.object({ id: v.string(), name: v.string(), skuPattern: v.string() })),
  },
  handler: async (ctx, a) => {
    await requirePerm(ctx, "settings.manage")
    const old = ((await getSetting<LeadConf>(ctx, "tiktokLeads")) ?? {}) as LeadConf
    for (const f of a.forms) if (f.skuPattern && !f.skuPattern.includes("{size}")) throw new ConvexError(`Put {size} in the SKU for "${f.name}", e.g. BB-SN-ZFKM-OLIVE-{size}`)
    await setSetting(ctx, "tiktokLeads", {
      ...old, enabled: a.enabled, token: a.token?.trim() || old.token, advertiserId: a.advertiserId.replace(/\D/g, ""), locationName: a.locationName,
      forms: Object.fromEntries(a.forms.map((f) => [f.id, { name: f.name, skuPattern: f.skuPattern.trim() }])),
    })
  },
})

/** Settings → TikTok leads → "Check now". Problem leads are tried again. */
export const runNow = action({
  args: {},
  handler: async (ctx): Promise<{ ran: boolean; found?: number; created?: number; error?: string }> => {
    await ctx.runQuery(internal.tiktokLeads.checkPerm, {})
    return await ctx.runAction(internal.tiktokLeads.pull, {})
  },
})

export const checkPerm = internalQuery({ args: {}, handler: async (ctx) => { await requirePerm(ctx, "settings.manage") } })
