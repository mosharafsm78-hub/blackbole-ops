// Import of the team's existing money records (e.g. the WhatsApp accounts group) into the accounts book.
// The records' own headings are mapped to the chart of accounts before upload; every row becomes a balanced, posted
// journal. Safe to rerun: rows already imported (same importKey) are skipped. The data itself is never stored in git.
import { v, ConvexError } from "convex/values"
import { mutation } from "./functions"
import type { MutationCtx } from "./_generated/server"
import type { Id } from "./_generated/dataModel"
import { nextCounter, requirePerm } from "./lib"
import { LOAN_PARENT_CODE, SEED_ACCOUNTS } from "./ledgerRules"

const BY = "Import"
const EXTRA: Record<string, { name: string; type: string; kind: string; group: string; cf?: string; bankName?: string }> = {
  "1021": { name: "EBL bank account", type: "asset", kind: "bank", group: "Cash & bank", bankName: "Eastern Bank" },
  "1022": { name: "Prime Bank account", type: "asset", kind: "bank", group: "Cash & bank", bankName: "Prime Bank" },
  "1140": { name: "Loan given to Abbu", type: "asset", kind: "normal", group: "Receivables" },
  "1600": { name: "Investment in other businesses (Amazon, BlueHoly)", type: "asset", kind: "normal", group: "Investments", cf: "investing" },
}

async function accountMap(ctx: MutationCtx) {
  const all = await ctx.db.query("glAccounts").collect()
  if (!all.length) {
    const now = Date.now()
    for (const a of SEED_ACCOUNTS) await ctx.db.insert("glAccounts", { code: a.code, name: a.name, type: a.type, kind: a.kind ?? "normal", group: a.group, cf: a.cf, active: true, system: true, createdAt: now })
  }
  const byCode = new Map((await ctx.db.query("glAccounts").collect()).map((a) => [a.code, a._id]))
  for (const [code, a] of Object.entries(EXTRA)) {
    if (byCode.has(code)) continue
    byCode.set(code, await ctx.db.insert("glAccounts", { code, ...a, active: true, createdAt: Date.now() }))
  }
  return byCode
}

async function loanAccount(ctx: MutationCtx, lender: string): Promise<Id<"glAccounts">> {
  const loans = (await ctx.db.query("glAccounts").collect()).filter((a) => a.kind === "loan")
  const hit = loans.find((a) => a.lender === lender)
  if (hit) return hit._id
  return await ctx.db.insert("glAccounts", {
    code: String(Number(LOAN_PARENT_CODE) + loans.length + 1), name: `Loan — ${lender}`, type: "liability", kind: "loan", group: "Loans", cf: "financing",
    lender, note: "Created by the WhatsApp import", active: true, createdAt: Date.now(),
  })
}

const row = v.object({
  key: v.string(), date: v.string(), type: v.string(), dr: v.string(), cr: v.string(), amount: v.number(),
  memo: v.string(), party: v.string(), who: v.string(), flag: v.string(),
})

/** Admin-only: post a batch (max 200) of already-mapped records. Each must balance (one debit, one credit). */
export const importRecords = mutation({
  args: { rows: v.array(row), source: v.string() },
  handler: async (ctx, { rows, source }) => {
    const me = await requirePerm(ctx, "books.admin")
    if (rows.length > 200) throw new ConvexError("At most 200 rows per batch.")
    const codes = await accountMap(ctx)
    const resolve = async (ref: string) => {
      if (ref.startsWith("LOAN:")) return await loanAccount(ctx, ref.slice(5))
      const id = codes.get(ref)
      if (!id) throw new ConvexError(`Unknown account ${ref}`)
      return id
    }
    let added = 0, skipped = 0
    for (const { key, date, type, dr, cr, amount, memo, party, who, flag } of rows) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isInteger(amount) || amount <= 0 || dr === cr) throw new ConvexError(`Bad row ${key}`)
      if (!["receipt", "payment", "transfer", "opening", "journal"].includes(type)) throw new ConvexError(`Bad type in ${key}`)
      if (await ctx.db.query("journals").withIndex("by_import", (q) => q.eq("importKey", key)).first()) { skipped++; continue }
      const drId = await resolve(dr), crId = await resolve(cr)
      const loanId = dr.startsWith("LOAN:") ? drId : cr.startsWith("LOAN:") ? crId : undefined
      const lines = [
        { accountId: drId, debit: amount, credit: 0, memo: flag ? `Review: ${flag}` : undefined },
        { accountId: crId, debit: 0, credit: amount },
      ]
      const no = await nextCounter(ctx, "journal")
      const now = Date.now()
      const jid = await ctx.db.insert("journals", {
        no, date, type, status: "posted", memo, party: party || undefined,
        reference: who ? `${source} · ${who}` : `${source} (estimate)`,
        lines, total: amount, loanId, importKey: key,
        createdBy: `${BY} (${me.staff.name})`, createdAt: now, approvedBy: `${BY} — team records`, approvedAt: now,
      })
      for (const l of lines) await ctx.db.insert("glLines", { journalId: jid, accountId: l.accountId, date, debit: l.debit, credit: l.credit, memo: l.memo })
      added++
    }
    await ctx.db.insert("glAudit", { at: Date.now(), byName: me.staff.name, action: "import", detail: `${source}: ${added} added, ${skipped} already there` })
    return { added, skipped }
  },
})
