import { convexTest } from "convex-test"
import { describe, expect, it } from "vitest"
import schema from "../../convex/schema"
import { api } from "../../convex/_generated/api"

describe("Pathao payouts in the books", () => {
  it("posts each paid invoice once with sales and fees split, and replaces WhatsApp-typed Pathao receipts", async () => {
    const t = convexTest(schema, import.meta.glob("../../convex/**/*.*s"))
    const userId = await t.run((ctx) => ctx.db.insert("users", { email: "emon@blackbole.com" }))
    const admin = t.withIdentity({ subject: `${userId}|s1` })
    await admin.mutation(api.team.claim, { name: "Emon" })
    // books with bank accounts (via an import row) + one WhatsApp Pathao receipt
    await admin.mutation(api.ledgerImport.importRecords, { source: "WhatsApp", rows: [
      { key: "wa:1", date: "2026-11-30", type: "receipt", dr: "1022", cr: "4010", amount: 360000, memo: "(Blackbole) received from pathao: 3,600/-", party: "Pathao", who: "Rumon", flag: "" },
      { key: "wa:2", date: "2026-11-30", type: "payment", dr: "6010", cr: "1022", amount: 100000, memo: "card", party: "", who: "Saju", flag: "" },
    ] })
    const at = Date.parse("2026-11-30T12:00:00+06:00")
    await t.run(async (ctx) => {
      await ctx.db.insert("pathaoInvoices", { invoiceId: "INV1", createdAt: at, collected: 4090, deliveryFee: 393, codFee: 40.82, discount: 0, totalFee: 433.82, receivable: 3656.18, status: "paid", parcels: 1, matched: 1, syncedAt: at })
      await ctx.db.insert("pathaoInvoices", { invoiceId: "INV2", createdAt: at, collected: 0, deliveryFee: 60, codFee: 0, discount: 0, totalFee: 60, receivable: -60, status: "paid", parcels: 1, matched: 1, syncedAt: at })
      await ctx.db.insert("pathaoInvoices", { invoiceId: "INV3", createdAt: at, collected: 1000, deliveryFee: 60, codFee: 10, discount: 0, totalFee: 70, receivable: 930, status: "unpaid", parcels: 1, matched: 1, syncedAt: at })
    })
    expect((await admin.mutation(api.ledgerPathao.removeWhatsAppPathao, { since: "2026-07-03" })).removed).toBe(1)
    expect((await admin.mutation(api.ledgerPathao.backfill, {})).added).toBe(2)
    expect((await admin.mutation(api.ledgerPathao.backfill, {})).added).toBe(0)
    const accs = (await admin.query(api.ledger.accounts, {}))!.accounts
    const bal = (c: string) => accs.find((a) => a.code === c)!.balance
    expect(bal("1022")).toBe(365618 - 6000 - 100000)
    expect(bal("4010")).toBe(409000)
    expect(bal("5020")).toBe(39300 + 6000)
    expect(bal("5030")).toBe(4082)
    expect((await admin.query(api.ledger.trialBalance, { asOf: "2026-12-31" }))!.balanced).toBe(true)
  })
})
