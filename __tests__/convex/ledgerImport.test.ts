import { convexTest } from "convex-test"
import { describe, expect, it } from "vitest"
import schema from "../../convex/schema"
import { api } from "../../convex/_generated/api"

const r = (key: string, date: string, type: string, dr: string, cr: string, amount: number, flag = "") => ({ key, date, type, dr, cr, amount, memo: key, party: "", who: "Tester", flag })

describe("records import", () => {
  it("posts mapped rows once, creates bank and loan accounts, keeps the books balanced", async () => {
    const t = convexTest(schema, import.meta.glob("../../convex/**/*.*s"))
    const userId = await t.run((ctx) => ctx.db.insert("users", { email: "emon@blackbole.com" }))
    const admin = t.withIdentity({ subject: `${userId}|s1` })
    await admin.mutation(api.team.claim, { name: "Emon" })
    const rows = [
      r("a", "2026-01-01", "opening", "1021", "3900", 6422000, "Estimated"),
      r("b", "2026-01-02", "receipt", "1021", "LOAN:Nasir Uddin (Mama)", 7000000),
      r("c", "2026-01-03", "receipt", "1021", "4010", 1300000),
      r("d", "2026-01-04", "payment", "6010", "1021", 1500000),
      r("e", "2026-01-05", "payment", "LOAN:Nasir Uddin (Mama)", "1021", 2000000),
      r("f", "2026-01-06", "transfer", "1022", "1021", 1000000, "Estimated transfer"),
    ]
    expect((await admin.mutation(api.ledgerImport.importRecords, { rows, source: "WhatsApp" })).added).toBe(6)
    expect((await admin.mutation(api.ledgerImport.importRecords, { rows, source: "WhatsApp" })).added).toBe(0)
    const tb = (await admin.query(api.ledger.trialBalance, { asOf: "2026-12-31" }))!
    expect(tb.balanced).toBe(true)
    const accs = (await admin.query(api.ledger.accounts, {}))!.accounts
    expect(accs.find((a) => a.code === "1021")!.balance).toBe(6422000 + 7000000 + 1300000 - 1500000 - 2000000 - 1000000)
    expect(accs.find((a) => a.code === "1022")!.balance).toBe(1000000)
    const [loan] = (await admin.query(api.ledger.loans, {}))!
    expect(loan.owed).toBe(5000000)
    const ins = (await admin.query(api.ledger.insights, { from: "2026-01-01", to: "2026-12-31" }))!
    if (ins.empty) throw new Error("empty")
    expect(ins.totals.sales).toBe(1300000)
    expect(ins.totals.ads).toBe(1500000)
    expect(ins.totals.loanIn).toBe(7000000)
    expect(ins.totals.loanOut).toBe(2000000)
    expect(ins.bankNow).toBe(6422000 + 7000000 + 1300000 - 1500000 - 2000000)
    await expect(admin.mutation(api.ledgerImport.importRecords, { rows: [r("x", "2026-01-01", "payment", "1021", "1021", 1)], source: "WhatsApp" })).rejects.toThrow(/Bad row/)
  })

  it("a voided entry and its reversal drop out of the period figures; money back from a cost nets against it", async () => {
    const t = convexTest(schema, import.meta.glob("../../convex/**/*.*s"))
    const userId = await t.run((ctx) => ctx.db.insert("users", { email: "emon@blackbole.com" }))
    const admin = t.withIdentity({ subject: `${userId}|s1` })
    await admin.mutation(api.team.claim, { name: "Emon" })
    await admin.mutation(api.ledgerImport.importRecords, { source: "WhatsApp", rows: [
      r("a", "2026-11-01", "opening", "1021", "3900", 10000000),
      r("ads-wrong", "2026-11-02", "payment", "6010", "1021", 772000),
      r("ads-right", "2026-11-02", "payment", "6010", "1021", 1500000),
      r("loan-wrong", "2026-11-03", "receipt", "1021", "LOAN:Alamin vai", 10000000),
      r("ads-back", "2026-11-04", "receipt", "1021", "6010", 500000),
    ] })
    const js = (await admin.query(api.ledger.journals, { from: "2026-11-01", to: "2026-11-30" }))!
    const rows = (js as any).rows ?? js
    for (const k of ["ads-wrong", "loan-wrong"]) {
      const j = rows.find((x: any) => x.memo === k)
      await admin.mutation(api.ledger.voidEntry, { id: j._id, reason: "wrong" })
    }
    const ins = (await admin.query(api.ledger.insights, { from: "2026-11-01", to: "2026-11-30" }))!
    if (ins.empty) throw new Error("empty")
    expect(ins.totals.ads).toBe(1000000)
    expect(ins.totals.loanIn ?? 0).toBe(0)
    expect(ins.totals.loanOut ?? 0).toBe(0)
    expect(ins.totals.otherIn ?? 0).toBe(0)
    const cf = (await admin.query(api.ledger.cashFlow, { from: "2026-11-01", to: "2026-11-30" }))!
    expect(cf.balanced).toBe(true)
    expect(cf.financing.rows.some((x: any) => x.name.startsWith("Loan"))).toBe(false)
    const [loan] = (await admin.query(api.ledger.loans, {}))!
    expect(loan.received).toBe(0)
  })
})
