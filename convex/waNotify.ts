// WhatsApp parcel updates for the customer: shipped, out for delivery, failed attempt (with Pathao's reason),
// delivered, returned (with a "Yes, order again" button that becomes a lead for the team).
// Off unless Settings → WhatsApp verify → "Send parcel updates" is on. Only orders placed AFTER it was switched on are
// messaged, so turning it on never sends anything about old parcels. Test mode only records what would be sent.
import { v, ConvexError } from "convex/values"
import { action, internalAction } from "./_generated/server"
import { internalMutation } from "./functions"
import { internal } from "./_generated/api"
import { getSetting, invoiceLabel, logOrder } from "./lib"

export type Kind = "shipped" | "out_for_delivery" | "failed" | "delivered" | "returned"
type Params = { first: string; invoice: string; amount: string; reason: string; rider: string; riderPhone: string; tracking: string }
/** Template names as created in Meta. Variables are numbered in the order of `params`. */
export const TEMPLATES: Record<Kind, { name: string; params: (m: Params) => string[]; buttons?: "reorder" }> = {
  // order_shipped in Meta: "Hi {{1}}, … order {{2}} has been handed to our courier (tracking ID {{3}}). You pay {{4}} on delivery…"
  shipped: { name: "order_shipped", params: (m) => [m.first, m.invoice, m.tracking, m.amount] },
  out_for_delivery: { name: "out_for_delivery", params: (m) => [m.first, m.invoice, m.amount] },
  failed: { name: "delivery_failed_v3", params: (m) => [m.first, m.invoice, m.reason] },
  delivered: { name: "order_delivered_v2", params: (m) => [m.first, m.invoice] },
  returned: { name: "order_returned_v3", params: (m) => [m.first, m.invoice] }, // plain Utility notice, no re-order button
}
/** Out for delivery with the rider's name and phone (from Pathao) when we have them; otherwise the plain version. */
const OUT_WITH_RIDER = { name: "out_for_delivery_v2", params: (m: Params) => [m.first, m.invoice, m.rider, m.riderPhone, m.amount] }
// Messages listed here are switched off (none right now). returned is back on: order_returned_v3 is an approved Utility template (about Tk 0.45).
const OFF = new Set<string>([])
const KINDS = new Set<string>(Object.keys(TEMPLATES).filter((k) => !OFF.has(k)))

/** Newer wording (Dec 2026): be available on the first day, pick up the courier's call, reply with a time. Sent first; if Meta has not approved it yet
 *  (or it fails) the older template below goes out instead, so nothing is ever skipped. Submit them with submitNewTemplates. */
export const NEWER: Partial<Record<Kind, { name: string }>> = { shipped: { name: "order_shipped_v2" }, failed: { name: "delivery_failed_v4" } }
const WABA_ID = "1289488499618886"
const NEW_BODIES: { name: string; text: string; example: string[] }[] = [
  { name: "order_shipped_v2", example: ["Faisal", "BB-12423", "A1B2C3", "Tk 1,910"],
    text: "Hi {{1}}, good news! Your BlackBole order {{2}} has been handed to our courier (tracking ID {{3}}). It reaches you within 2–3 days. The courier will call you, often from an unknown number, so please keep your phone on and pick up the first time. Please keep {{4}} ready and check your pair before you pay. Not free to receive it? Reply here with a time or another phone number." },
  { name: "delivery_failed_v4", example: ["Faisal", "BB-12423", "Customer is not available at the delivery address"],
    text: "Hi {{1}}, our courier tried to deliver your BlackBole order {{2}} today but could not complete it. Reason: {{3}}. Please reply here now with a time you can receive it, or send another phone number, and we will arrange the delivery. Please keep your phone on and pick up the courier's call." },
]
/** Submit the two newer parcel templates to Meta for review (Utility). Safe to call again: it reports any that already exist. */
export const submitNewTemplates = action({
  args: {},
  handler: async (ctx): Promise<{ name: string; ok: boolean; message: string }[]> => {
    if (!(await ctx.auth.getUserIdentity())) throw new ConvexError("Sign in first")
    const { sec } = await ctx.runQuery(internal.whatsappVerify.liveConf, {})
    if (!sec.token) throw new ConvexError("Save the WhatsApp access token first")
    const out: { name: string; ok: boolean; message: string }[] = []
    for (const t of NEW_BODIES) {
      try {
        const r = await fetch(`https://graph.facebook.com/v21.0/${WABA_ID}/message_templates`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${sec.token}` },
          body: JSON.stringify({ name: t.name, language: "en", category: "UTILITY", components: [{ type: "BODY", text: t.text, example: { body_text: [t.example] } }] }) })
        const txt = (await r.text()).slice(0, 300)
        out.push({ name: t.name, ok: r.ok, message: r.ok ? "Submitted to Meta" : `Meta said ${r.status}: ${txt}` })
      } catch (e: any) { out.push({ name: t.name, ok: false, message: String(e?.message ?? e).slice(0, 200) }) }
    }
    return out
  },
})
/** Review status of the newer parcel templates. */
export const newTemplateStatus = action({
  args: {},
  handler: async (ctx): Promise<{ name: string; status: string; detail?: string }[]> => {
    if (!(await ctx.auth.getUserIdentity())) throw new ConvexError("Sign in first")
    const { sec } = await ctx.runQuery(internal.whatsappVerify.liveConf, {})
    if (!sec.token) throw new ConvexError("Save the WhatsApp access token first")
    const out: { name: string; status: string; detail?: string }[] = []
    for (const t of NEW_BODIES) {
      try {
        const r = await fetch(`https://graph.facebook.com/v21.0/${WABA_ID}/message_templates?name=${t.name}&fields=name,status,category,rejected_reason`, { headers: { Authorization: `Bearer ${sec.token}` } })
        const j: any = await r.json().catch(() => ({}))
        const row = (j?.data ?? [])[0]
        out.push({ name: t.name, status: row ? String(row.status).toLowerCase() : "not_submitted", detail: [row?.rejected_reason && row.rejected_reason !== "NONE" ? row.rejected_reason : null, row?.category].filter(Boolean).join(" · ") || undefined })
      } catch (e: any) { out.push({ name: t.name, status: "unknown", detail: String(e?.message ?? e).slice(0, 120) }) }
    }
    return out
  },
})

const first = (name: string) => (name || "").trim().split(/\s+/)[0] || "there"
/** WhatsApp variables can't hold line breaks or long runs of spaces. */
export const cleanReason = (r?: string) => {
  const t = String(r ?? "").replace(/[_]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 140)
  return t || "we could not reach you on the phone"
}

/** Decide whether this order should get this message now. Returns what to send, or null. Once per order for
 *  shipped / delivered / returned; failed and out-for-delivery can repeat but not within 4 hours. */
export const claim = internalMutation({
  args: { orderId: v.id("orders"), kind: v.string(), reason: v.optional(v.string()), rider: v.optional(v.string()), riderPhone: v.optional(v.string()) },
  handler: async (ctx, { orderId, kind, reason, rider, riderPhone }) => {
    const c: any = (await getSetting<any>(ctx, "waVerify")) ?? {}
    if (!c.enabled || !c.lifecycle || !KINDS.has(kind)) return null
    const o = await ctx.db.get(orderId)
    if (!o || o.deletedAt) return null
    if (o.isExchange) return null // exchange parcels go by the exchange partner; their messages are handled by the team
    if (!c.lifecycleSince || o.createdAt < c.lifecycleSince) return null // old parcels are never messaged
    const digits = (o.phone ?? "").replace(/\D/g, "").replace(/^88/, "")
    if (!/^01[3-9]\d{8}$/.test(digits)) return null
    const repeat = kind === "failed" || kind === "out_for_delivery"
    const wamid = repeat ? `n-${kind}-${orderId}-${Math.floor(Date.now() / (4 * 3600_000))}` : `n-${kind}-${orderId}`
    if (await ctx.db.query("waVerifyEvents").withIndex("by_wamid", (q) => q.eq("wamid", wamid)).first()) return null
    const waId = `88${digits}`
    const amountNum = o.due > 0 ? o.due : 0
    if ((kind === "out_for_delivery" || kind === "shipped") && amountNum <= 0) return null // nothing to collect: "you pay Tk 0" would be wrong
    if ((kind === "failed" || kind === "out_for_delivery") && o.status !== "in_transit") return null // only while the parcel is with the courier
    if (kind === "shipped" && (o.status !== "in_transit" || !o.consignmentId)) return null // already delivered/returned by the time we run, or no tracking ID yet // nothing to collect: skip the "keep Tk … ready" message
    await ctx.db.insert("waVerifyEvents", { wamid, waId, orderId, result: "life_pending", out: [`${kind}: ${TEMPLATES[kind as Kind].name}`], at: Date.now() })
    return {
      wamid, waId, id: o._id, mode: c.mode as string, phoneNumberId: String(c.phoneNumberId ?? ""), lang: String(c.templateLang || "en"),
      params: { first: first(o.customerName), invoice: invoiceLabel(o), amount: `Tk ${Math.round(amountNum).toLocaleString("en-IN")}`, reason: cleanReason(reason), tracking: String(o.consignmentId ?? ""), rider: cleanReason(rider).replace(/^we could not reach you on the phone$/, ""), riderPhone: String(riderPhone ?? "").replace(/[^\d+]/g, "") } as Params,
    }
  },
})

/** True the first time a key is seen, false afterwards (one-time sends). */
export const claimOnce = internalMutation({
  args: { key: v.string(), orderId: v.id("orders") },
  handler: async (ctx, { key, orderId }) => {
    if (await ctx.db.query("waVerifyEvents").withIndex("by_wamid", (q) => q.eq("wamid", key)).first()) return false
    await ctx.db.insert("waVerifyEvents", { wamid: key, waId: "", orderId, result: "once", at: Date.now() })
    return true
  },
})

export const finish = internalMutation({
  args: { wamid: v.string(), orderId: v.id("orders"), result: v.string(), note: v.optional(v.string()), kind: v.string() },
  handler: async (ctx, { wamid, orderId, result, note, kind }) => {
    const ev = await ctx.db.query("waVerifyEvents").withIndex("by_wamid", (q) => q.eq("wamid", wamid)).first()
    if (ev) await ctx.db.patch(ev._id, { result, ...(note ? { out: [...(ev.out ?? []), note] } : {}) })
    if (result === "life_sent") await logOrder(ctx, orderId, `WhatsApp parcel update sent to the customer (${kind.replace(/_/g, " ")})`, "WhatsApp")
    if (result === "life_failed") await logOrder(ctx, orderId, `WhatsApp parcel update (${kind.replace(/_/g, " ")}) could not be sent`, "WhatsApp")
  },
})

export const send = internalAction({
  args: { orderId: v.id("orders"), kind: v.string(), reason: v.optional(v.string()), rider: v.optional(v.string()), riderPhone: v.optional(v.string()), hold: v.optional(v.boolean()), attempt: v.optional(v.number()) },
  handler: async (ctx, { orderId, kind, reason, rider, riderPhone, hold, attempt }) => {
    // The Pathao status feed rarely carries the rider or the reason; the tracking log does.
    if ((kind === "out_for_delivery" && !(rider && riderPhone)) || (kind === "failed" && (!reason || hold))) {
      const live = await ctx.runAction(internal.pathao.liveDetails, { orderId })
      // Pathao also puts parcels "on hold" at pickup or for other reasons: only a hold AT DELIVERY is a failed attempt
      if (kind === "failed" && hold && !live.heldAtDelivery) return
      if (kind === "out_for_delivery") {
        rider = rider || live.rider; riderPhone = riderPhone || live.riderPhone
        // Pathao flips the status a moment BEFORE it writes "Assigned to <rider> (phone) for delivery" in the tracking log. Sending now would
        // go out without the rider (the plain version). Wait and look again (up to 3 times, ~90 s apart); only then send the plain version.
        if (!(rider && riderPhone) && (attempt ?? 0) < 3) {
          await ctx.scheduler.runAfter(90_000, internal.waNotify.send, { orderId, kind, hold, attempt: (attempt ?? 0) + 1 })
          return
        }
      }
      else reason = reason || live.reason
    }
    const m = await ctx.runMutation(internal.waNotify.claim, { orderId, kind, reason, rider, riderPhone })
    if (!m) return
    const t: { name: string; params: (m: Params) => string[]; buttons?: "reorder" } = kind === "out_for_delivery" && m.params.rider && m.params.riderPhone ? OUT_WITH_RIDER : TEMPLATES[kind as Kind]
    const { sec } = await ctx.runQuery(internal.whatsappVerify.liveConf, {})
    if (m.mode !== "live" || !m.phoneNumberId || !sec.token) {
      await ctx.runMutation(internal.waNotify.finish, { wamid: m.wamid, orderId, kind, result: "life_test", note: `Would send ${t.name} to ${m.waId}: ${t.params(m.params).join(" | ")}` })
      return
    }
    const components: any[] = [{ type: "body", parameters: t.params(m.params).map((text) => ({ type: "text", text })) }]
    if (t.buttons === "reorder") {
      components.push({ type: "button", sub_type: "quick_reply", index: "0", parameters: [{ type: "payload", payload: `wv:r:${m.id}` }] })
      components.push({ type: "button", sub_type: "quick_reply", index: "1", parameters: [{ type: "payload", payload: `wv:n:${m.id}` }] })
    }
    const payloadFor = (name: string) => ({ messaging_product: "whatsapp", to: m.waId, type: "template", template: { name, language: { code: m.lang }, components } })
    const names = [NEWER[kind as Kind]?.name, t.name].filter(Boolean) as string[]
    try {
      let r: Response | null = null
      for (const nm of names) {
        r = await fetch(`https://graph.facebook.com/v21.0/${m.phoneNumberId}/messages`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${sec.token}` }, body: JSON.stringify(payloadFor(nm)) })
        if (r.ok) break // the newer wording is used once Meta approves it; until then the older one goes out
      }
      if (r && r.ok) await ctx.runMutation(internal.waNotify.finish, { wamid: m.wamid, orderId, kind, result: "life_sent" })
      else { const body = r ? (await r.text()).slice(0, 200) : ""; console.error("WhatsApp parcel update failed", r?.status, body); await ctx.runMutation(internal.waNotify.finish, { wamid: m.wamid, orderId, kind, result: "life_failed", note: `${r?.status} ${body}` }) }
    } catch (e: any) {
      await ctx.runMutation(internal.waNotify.finish, { wamid: m.wamid, orderId, kind, result: "life_failed", note: String(e?.message ?? e).slice(0, 200) })
    }
  },
})
