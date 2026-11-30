// Pathao payouts go straight into the accounts book from the Pathao sync — exact to the poisha, with sales and
// Pathao's fees split out — instead of being typed into WhatsApp. One journal per paid Pathao invoice:
//   Dr Bank (what Pathao paid)  ·  Dr 5020 Courier & delivery charges  ·  Dr 5030 COD charges  ·  Cr 4010 Online sales (collected)
import { v, ConvexError } from "convex/values"
import { internalMutation, mutation } from "./functions"
import type { MutationCtx } from "./_generated/server"
import type { Doc, Id } from "./_generated/dataModel"
import { getSetting, nextCounter, requirePerm } from "./lib"

const BY = "Pathao sync"
const P = (n: number) => Math.round((n || 0) * 100)
const bdDay = (ms: number) => new Date(ms + 6 * 3600000).toISOString().slice(0, 10)

/** Bank the payout landed in: EBL until Prime took over (27 Sep 2026), then Prime — overridable by setting. */
async function bankFor(ctx: MutationCtx, date: string, byCode: Map<string, Id<"glAccounts">>) {
  const set = await getSetting<string>(ctx, "books.pathaoBankCode")
  const code = set || (date < "2026-09-27" ? "1021" : "1022")
  return byCode.get(code) ?? byCode.get("1022") ?? byCode.get("1021")
}

/** Post one paid Pathao invoice to the books (idempotent). Returns true if a journal was added. */
export async function postPathaoInvoice(ctx: MutationCtx, inv: Pick<Doc<"pathaoInvoices">, "invoiceId" | "createdAt" | "collected" | "totalFee" | "codFee" | "status" | "parcels">) {
  if (String(inv.status).toLowerCase() !== "paid") return false
  const key = `pathao:${inv.invoiceId}`
  if (await ctx.db.query("journals").withIndex("by_import", (q) => q.eq("importKey", key)).first()) return false
  const accs = await ctx.db.query("glAccounts").collect()
  if (!accs.length) return false // books not started
  const byCode = new Map(accs.map((a) => [a.code, a._id]))
  const date = bdDay(inv.createdAt)
  const lockRow = await ctx.db.query("settings").withIndex("by_key", (q) => q.eq("key", "books.lockedUntil")).unique()
  if (typeof lockRow?.value === "string" && date <= lockRow.value) return false
  const bank = await bankFor(ctx, date, byCode)
  const sales = byCode.get("4010"), courier = byCode.get("5020"), cod = byCode.get("5030")
  if (!bank || !sales || !courier || !cod) return false
  const collected = P(inv.collected), fee = P(inv.totalFee), codFee = P(inv.codFee)
  const delivery = fee - codFee
  const paid = collected - fee
  const lines: { accountId: Id<"glAccounts">; debit: number; credit: number }[] = []
  const add = (accountId: Id<"glAccounts">, amt: number) => { if (amt > 0) lines.push({ accountId, debit: amt, credit: 0 }); else if (amt < 0) lines.push({ accountId, debit: 0, credit: -amt }) }
  add(bank, paid)
  add(courier, delivery)
  add(cod, codFee)
  add(sales, -collected)
  if (lines.length < 2) return false
  const total = lines.reduce((x, l) => x + l.debit, 0)
  const no = await nextCounter(ctx, "journal")
  const now = Date.now()
  const tk = (p: number) => (p / 100).toLocaleString("en-IN")
  const jid = await ctx.db.insert("journals", {
    no, date, type: paid >= 0 ? "receipt" : "payment", status: "posted",
    memo: `Pathao payout ${inv.invoiceId}: collected ৳${tk(collected)} − Pathao fees ৳${tk(fee)} = paid ৳${tk(paid)}${inv.parcels ? ` (${inv.parcels} parcels)` : ""}`,
    party: "Pathao", reference: `Pathao invoice ${inv.invoiceId}`, lines, total, importKey: key,
    createdBy: BY, createdAt: now, approvedBy: BY, approvedAt: now,
  })
  for (const l of lines) await ctx.db.insert("glLines", { journalId: jid, accountId: l.accountId, date, debit: l.debit, credit: l.credit })
  return true
}

/** Admin: post every paid Pathao invoice Ops has (from a date) to the books. Safe to rerun. */
export const backfill = mutation({
  args: { from: v.optional(v.string()) },
  handler: async (ctx, { from }) => {
    const me = await requirePerm(ctx, "books.admin")
    const since = from ? Date.parse(from + "T00:00:00+06:00") : 0
    const all = await ctx.db.query("pathaoInvoices").withIndex("by_created", (q) => q.gte("createdAt", since)).collect()
    let added = 0
    for (const inv of all) if (await postPathaoInvoice(ctx, inv)) added++
    await ctx.db.insert("glAudit", { at: Date.now(), byName: me.staff.name, action: "pathao.backfill", detail: `Pathao payouts posted from ${from ?? "start"}: ${added} of ${all.length}` })
    return { added, invoices: all.length }
  },
})

/** Admin: take out WhatsApp-typed Pathao receipts from a date on, because Pathao now posts itself (exactly). */
export const removeWhatsAppPathao = mutation({
  args: { since: v.string() },
  handler: async (ctx, { since }) => {
    const me = await requirePerm(ctx, "books.admin")
    const lock = await ctx.db.query("settings").withIndex("by_key", (q) => q.eq("key", "books.lockedUntil")).unique()
    if (typeof lock?.value === "string" && since <= lock.value) throw new ConvexError(`Books are closed up to ${lock.value}.`)
    const rows = (await ctx.db.query("journals").withIndex("by_date", (q) => q.gte("date", since)).collect())
      .filter((j) => (j.importKey ?? "").startsWith("wa:") && j.party === "Pathao" && j.type === "receipt" && j.status === "posted")
    let total = 0
    for (const j of rows) {
      for (const l of await ctx.db.query("glLines").withIndex("by_journal", (q) => q.eq("journalId", j._id)).collect()) await ctx.db.delete(l._id)
      await ctx.db.delete(j._id)
      total += j.total
    }
    await ctx.db.insert("glAudit", { at: Date.now(), byName: me.staff.name, action: "pathao.replace", detail: `Removed ${rows.length} WhatsApp-typed Pathao receipts from ${since} (৳${total / 100}); Pathao payouts now come from the Pathao sync` })
    return { removed: rows.length, total }
  },
})

/** Called by the Pathao sync for each invoice it stores. */
export const postOne = internalMutation({
  args: { invoiceId: v.string() },
  handler: async (ctx, { invoiceId }) => {
    const inv = await ctx.db.query("pathaoInvoices").withIndex("by_invoice", (q) => q.eq("invoiceId", invoiceId)).first()
    return inv ? await postPathaoInvoice(ctx, inv) : false
  },
})
