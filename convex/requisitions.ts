// Product requisitions. The fulfillment team lists the products, sizes and number of pairs they need. The buyers
// (Saju and Mofazzal) see it, order from the supplier, and mark it ordered, then received. Everything is saved with who
// did what and when, so a request never gets lost in a chat.
import { v, ConvexError } from "convex/values"
import { query } from "./_generated/server"
import { mutation } from "./functions"
import type { Doc } from "./_generated/dataModel"
import { internal } from "./_generated/api"
import { currentStaff, nextCounter, requirePerm } from "./lib"
import { hasPerm } from "./rules"

const OPS_URL = "https://blackbole-ops.vercel.app/requisitions"
const MAX_LINES = 60
const BUYER_NAMES = /saju|mofazzal/i
const okEmail = (e?: string) => !!e && /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(e)
export const reqCode = (n: number) => `REQ-${String(n).padStart(4, "0")}`

async function mail(ctx: any, to: Doc<"staff">, subject: string, lines: string[]) {
  if (!okEmail(to.email)) return
  const first = (to.name || "").trim().split(/\s+/)[0] || "there"
  await ctx.scheduler.runAfter(0, internal.emailNode.sendAccountabilityEmail, { to: to.email, subject, text: `Hi ${first},\n\n${lines.join("\n")}\n\nOpen it in Ops: ${OPS_URL}` })
}

/** The buyers: Saju and Mofazzal (matched by name), plus anyone holding the Create purchase orders permission. */
async function isBuyer(ctx: any, s: { staff: Doc<"staff">; perms: string[] }) {
  return BUYER_NAMES.test(s.staff.name) || hasPerm(s.perms, "purchases.manage")
}
async function buyers(ctx: any): Promise<Doc<"staff">[]> {
  return (await ctx.db.query("staff").collect()).filter((x: Doc<"staff">) => x.active && BUYER_NAMES.test(x.name))
}

const lineView = (r: Doc<"requisitions">) => ({ pairs: r.lines.reduce((t, l) => t + l.qty, 0), products: new Set(r.lines.map((l) => l.productId as string)).size })

export const list = query({
  args: { status: v.optional(v.string()) },
  handler: async (ctx, { status }) => {
    const s = await currentStaff(ctx)
    if (!s || !(hasPerm(s.perms, "inventory.receive") || (await isBuyer(ctx, s)))) return []
    const rows = status && status !== "all"
      ? await ctx.db.query("requisitions").withIndex("by_status", (q) => q.eq("status", status)).order("desc").take(200)
      : await ctx.db.query("requisitions").withIndex("by_number").order("desc").take(200)
    return rows.map((r) => ({ ...r, code: reqCode(r.number), ...lineView(r) }))
  },
})

/** What the page needs to know about the viewer and the counts on its tabs. */
export const overview = query({
  args: {},
  handler: async (ctx) => {
    const s = await currentStaff(ctx)
    if (!s) return null
    const counts: Record<string, number> = {}
    for (const st of ["requested", "ordered", "received", "cancelled"]) counts[st] = (await ctx.db.query("requisitions").withIndex("by_status", (q) => q.eq("status", st)).take(500)).length
    return { isBuyer: await isBuyer(ctx, s), meId: s.staff._id, counts }
  },
})

export const create = mutation({
  args: {
    lines: v.array(v.object({ variantId: v.id("variants"), qty: v.number() })),
    note: v.optional(v.string()),
    urgency: v.optional(v.string()),
  },
  handler: async (ctx, a) => {
    const s = await requirePerm(ctx)
    if (!(hasPerm(s.perms, "inventory.receive") || (await isBuyer(ctx, s)))) throw new ConvexError("You don't have permission to send a requisition.")
    if (a.lines.length === 0) throw new ConvexError("Add at least one product and the number of pairs you need.")
    if (a.lines.length > MAX_LINES) throw new ConvexError(`Please keep one requisition under ${MAX_LINES} lines.`)
    const seen = new Set<string>()
    const lines: Doc<"requisitions">["lines"] = []
    for (const l of a.lines) {
      if (!Number.isInteger(l.qty) || l.qty <= 0 || l.qty > 100000) throw new ConvexError("Pairs must be a whole number above zero.")
      if (seen.has(l.variantId as string)) throw new ConvexError("The same size is listed twice. Add its pairs on one line.")
      seen.add(l.variantId as string)
      const vr = await ctx.db.get(l.variantId)
      const p = vr ? await ctx.db.get(vr.productId) : null
      if (!vr || !p) throw new ConvexError("A product in the list no longer exists. Remove it and try again.")
      let stock = 0
      for (const r of await ctx.db.query("stock").withIndex("by_variant", (q) => q.eq("variantId", vr._id)).collect()) stock += Math.max(0, r.available - (r.virtual ?? 0))
      lines.push({ variantId: vr._id, productId: p._id, sku: vr.sku, name: p.name, size: vr.title, qty: l.qty, imageUrl: ((vr.web?.image as string | undefined) || vr.imageUrl || p.imageUrl) as string | undefined, stockAtRequest: stock })
    }
    const note = a.note?.trim().slice(0, 1000) || undefined
    const urgency = a.urgency === "urgent" ? "urgent" : "normal"
    const now = Date.now()
    const number = await nextCounter(ctx, "requisition", 1)
    const id = await ctx.db.insert("requisitions", { number, fromStaffId: s.staff._id, fromName: s.staff.name, urgency, note, lines, status: "requested", notes: [], createdAt: now, updatedAt: now })
    const pairs = lines.reduce((t, l) => t + l.qty, 0)
    for (const b of await buyers(ctx)) {
      if (b._id === s.staff._id) continue
      await mail(ctx, b, `${urgency === "urgent" ? "URGENT: " : ""}Product requisition ${reqCode(number)} from ${s.staff.name}`, [
        `${s.staff.name} needs ${pairs} pairs (${lines.length} line${lines.length === 1 ? "" : "s"}):`, "",
        ...lines.map((l) => `- ${l.name} · size ${l.size} · ${l.qty} pairs`), ...(note ? ["", `Note: ${note}`] : []),
      ])
    }
    return { id, code: reqCode(number) }
  },
})

async function load(ctx: any, id: any) {
  const r = await ctx.db.get(id)
  if (!r) throw new ConvexError("Requisition not found.")
  return r as Doc<"requisitions">
}

/** Buyer: "I have ordered this from the supplier". */
export const markOrdered = mutation({
  args: { id: v.id("requisitions"), supplierNote: v.optional(v.string()), eta: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const s = await requirePerm(ctx)
    if (!(await isBuyer(ctx, s))) throw new ConvexError("Only the buyers (Saju, Mofazzal) can mark a requisition ordered.")
    const r = await load(ctx, a.id)
    if (r.status !== "requested") throw new ConvexError(`This requisition is already ${r.status}.`)
    const now = Date.now()
    await ctx.db.patch(r._id, { status: "ordered", orderedByName: s.staff.name, orderedAt: now, supplierNote: a.supplierNote?.trim().slice(0, 500) || undefined, eta: a.eta?.trim().slice(0, 60) || undefined, updatedAt: now })
    const from = await ctx.db.get(r.fromStaffId)
    if (from && from._id !== s.staff._id) await mail(ctx, from, `${reqCode(r.number)} is ordered`, [`${s.staff.name} has ordered the products you asked for (${reqCode(r.number)}).`, ...(a.supplierNote?.trim() ? ["", `Supplier: ${a.supplierNote.trim()}`] : []), ...(a.eta?.trim() ? [`Expected: ${a.eta.trim()}`] : [])])
  },
})

/** Fulfillment or a buyer: the pairs have arrived. */
export const markReceived = mutation({
  args: { id: v.id("requisitions") },
  handler: async (ctx, a) => {
    const s = await requirePerm(ctx)
    const r = await load(ctx, a.id)
    if (r.status !== "ordered") throw new ConvexError("Only an ordered requisition can be marked received.")
    if (!(await isBuyer(ctx, s)) && r.fromStaffId !== s.staff._id && !hasPerm(s.perms, "inventory.receive")) throw new ConvexError("You don't have permission for this action.")
    const now = Date.now()
    await ctx.db.patch(r._id, { status: "received", receivedAt: now, updatedAt: now, notes: [...r.notes, { byName: s.staff.name, text: "Marked received", at: now }] })
  },
})

export const cancel = mutation({
  args: { id: v.id("requisitions"), reason: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const s = await requirePerm(ctx)
    const r = await load(ctx, a.id)
    if (r.status === "received" || r.status === "cancelled") throw new ConvexError(`This requisition is already ${r.status}.`)
    if (!(await isBuyer(ctx, s)) && r.fromStaffId !== s.staff._id) throw new ConvexError("Only the person who sent it, or a buyer, can cancel it.")
    if (r.status === "ordered" && !(await isBuyer(ctx, s))) throw new ConvexError("It is already ordered from the supplier. Ask a buyer to cancel it.")
    const now = Date.now()
    await ctx.db.patch(r._id, { status: "cancelled", cancelledNote: a.reason?.trim().slice(0, 300) || undefined, updatedAt: now, notes: [...r.notes, { byName: s.staff.name, text: `Cancelled${a.reason?.trim() ? `: ${a.reason.trim()}` : ""}`, at: now }] })
  },
})

export const addNote = mutation({
  args: { id: v.id("requisitions"), text: v.string() },
  handler: async (ctx, a) => {
    const s = await requirePerm(ctx)
    const r = await load(ctx, a.id)
    const text = a.text.trim().slice(0, 500)
    if (!text) throw new ConvexError("Write a note first.")
    if (!(await isBuyer(ctx, s)) && r.fromStaffId !== s.staff._id && !hasPerm(s.perms, "inventory.receive")) throw new ConvexError("You don't have permission for this action.")
    await ctx.db.patch(r._id, { notes: [...r.notes, { byName: s.staff.name, text, at: Date.now() }], updatedAt: Date.now() })
  },
})
