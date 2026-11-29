import { convexTest } from "convex-test"
import { describe, expect, it } from "vitest"
import schema from "../../convex/schema"
import { api } from "../../convex/_generated/api"
import { bdToday } from "../../convex/ledgerRules"

const TODAY = bdToday()
const MONTH_START = TODAY.slice(0, 8) + "01"

async function setup() {
  const t = convexTest(schema, import.meta.glob("../../convex/**/*.*s"))
  const userId = await t.run((ctx) => ctx.db.insert("users", { email: "emon@blackbole.com" }))
  const admin = t.withIdentity({ subject: `${userId}|s1` })
  await admin.mutation(api.team.claim, { name: "Emon" })
  await admin.mutation(api.ledger.setup, {})
  // an accountant who can enter but not approve
  const u2 = await t.run((ctx) => ctx.db.insert("users", { email: "acc@blackbole.com" }))
  await t.run(async (ctx) => {
    const roleId = await ctx.db.insert("roles", { name: "Accountant", permissions: ["books.view", "books.enter"] })
    await ctx.db.insert("staff", { email: "acc@blackbole.com", name: "Accountant", roleId, userId: u2, active: true, createdAt: Date.now() })
  })
  const acc = t.withIdentity({ subject: `${u2}|s2` })
  // a second approver (e.g. the CEO): maker-checker needs someone other than the maker to approve
  const u3 = await t.run((ctx) => ctx.db.insert("users", { email: "ceo@blackbole.com" }))
  await t.run(async (ctx) => {
    const roleId = await ctx.db.insert("roles", { name: "CEO", permissions: ["*"] })
    await ctx.db.insert("staff", { email: "ceo@blackbole.com", name: "CEO", roleId, userId: u3, active: true, createdAt: Date.now() })
  })
  const ceo = t.withIdentity({ subject: `${u3}|s3` })
  const bankId = await admin.mutation(api.ledger.saveAccount, { code: "1021", name: "EBL current", type: "asset", group: "Cash & bank", kind: "bank", active: true })
  const bkashId = await admin.mutation(api.ledger.saveAccount, { code: "1031", name: "bKash merchant", type: "asset", group: "Cash & bank", kind: "mobile", active: true })
  const list = (await admin.query(api.ledger.accounts, {}))!.accounts
  const id = (code: string) => list.find((a) => a.code === code)!._id
  // admin enters, CEO approves
  const book = async (args: any) => { const jid = await admin.mutation(api.ledger.saveEntry, args); await ceo.mutation(api.ledger.approve, { id: jid }); return jid }
  const loan = async (args: any) => {
    const loanId = await admin.mutation(api.ledger.createLoan, args)
    const j = (await admin.query(api.ledger.journals, { from: "2000-01-01", to: TODAY, status: "pending", type: "loan" }))!.rows.find((r) => r.loanId === loanId)!
    await ceo.mutation(api.ledger.approve, { id: j._id })
    return loanId
  }
  return { t, admin, acc, ceo, bankId, bkashId, id, book, loan }
}

const money = (accountId: any, debit: number, credit: number) => ({ accountId, debit, credit })

describe("accounts book (double entry)", () => {
  it("maker-checker: even an admin can't approve or void their own entry", async () => {
    const { admin, ceo, bankId, id } = await setup()
    const jid = await admin.mutation(api.ledger.saveEntry, { type: "receipt", date: TODAY, memo: "Pathao payout", lines: [money(bankId, 5000, 0), money(id("1110"), 0, 5000)] })
    expect((await admin.query(api.ledger.journal, { id: jid }))!.status).toBe("pending")
    await expect(admin.mutation(api.ledger.approve, { id: jid })).rejects.toThrow(/someone else/)
    await ceo.mutation(api.ledger.approve, { id: jid })
    await expect(ceo.mutation(api.ledger.voidEntry, { id: jid, reason: "x" })).resolves.toBeTruthy()
    // a correction makes the corrector a maker too
    const j2 = await admin.mutation(api.ledger.saveEntry, { type: "receipt", date: TODAY, memo: "sale one", lines: [money(bankId, 100, 0), money(id("4010"), 0, 100)] })
    await ceo.mutation(api.ledger.saveEntry, { id: j2, type: "receipt", date: TODAY, memo: "sale one fixed", lines: [money(bankId, 200, 0), money(id("4010"), 0, 200)] })
    await expect(ceo.mutation(api.ledger.approve, { id: j2 })).rejects.toThrow(/someone else/)
  })

  it("seeds a standard chart of accounts once", async () => {
    const { admin } = await setup()
    expect(await admin.mutation(api.ledger.setup, {})).toBe(0)
    const accs = (await admin.query(api.ledger.accounts, {}))!.accounts
    expect(accs.some((a) => a.code === "6010" && a.name.includes("Meta"))).toBe(true)
  })

  it("refuses unbalanced or one-sided entries", async () => {
    const { admin, ceo, bankId, id, book, loan } = await setup()
    await expect(admin.mutation(api.ledger.saveEntry, { type: "journal", date: TODAY, memo: "bad", lines: [money(bankId, 100, 0), money(id("4010"), 0, 90)] })).rejects.toThrow(/equal/)
    await expect(admin.mutation(api.ledger.saveEntry, { type: "payment", date: TODAY, memo: "rent", lines: [money(id("6210"), 100, 0), money(id("2030"), 0, 100)] })).rejects.toThrow(/cash, bank or bKash/)
  })

  it("accountant entries wait for approval and only count once posted", async () => {
    const { admin, acc, ceo, bankId, id, book } = await setup()
    await book({ type: "opening", date: TODAY, memo: "Opening bank balance", lines: [money(bankId, 50000000, 0), money(id("3900"), 0, 50000000)] })
    const jid = await acc.mutation(api.ledger.saveEntry, { type: "payment", date: TODAY, memo: "Office rent November", party: "Landlord", lines: [money(id("6210"), 2500000, 0), money(bankId, 0, 2500000)] })
    let bal = (await admin.query(api.ledger.accounts, {}))!.accounts.find((a) => a._id === bankId)!.balance
    expect(bal).toBe(50000000)
    await expect(acc.mutation(api.ledger.approve, { id: jid })).rejects.toThrow(/permission/)
    await admin.mutation(api.ledger.approve, { id: jid })
    bal = (await admin.query(api.ledger.accounts, {}))!.accounts.find((a) => a._id === bankId)!.balance
    expect(bal).toBe(47500000)
    // posted entries can't be edited
    await expect(acc.mutation(api.ledger.saveEntry, { id: jid, type: "payment", date: TODAY, memo: "changed", lines: [money(id("6210"), 1, 0), money(bankId, 0, 1)] })).rejects.toThrow(/can't be edited/)
  })

  it("void posts a reversal and keeps both on record", async () => {
    const { admin, ceo, bankId, id, book, loan } = await setup()
    const jid = await book({ type: "receipt", date: TODAY, memo: "Pathao payout", lines: [money(bankId, 1000000, 0), money(id("1110"), 0, 1000000)] })
    const rid = await ceo.mutation(api.ledger.voidEntry, { id: jid, reason: "wrong account" })
    const bal = (await admin.query(api.ledger.accounts, {}))!.accounts.find((a) => a._id === bankId)!.balance
    expect(bal).toBe(0)
    const j = await admin.query(api.ledger.journal, { id: jid })
    expect(j!.status).toBe("void")
    expect(j!.reversal!.id).toBe(rid)
    const led = await admin.query(api.ledger.ledger, { accountId: bankId, from: MONTH_START, to: TODAY })
    expect(led!.lines.length).toBe(2)
    expect(led!.closing).toBe(0)
  })

  it("closed months block posting", async () => {
    const { admin, ceo, bankId, id, book, loan } = await setup()
    await admin.mutation(api.ledger.setLock, { until: TODAY })
    await expect(admin.mutation(api.ledger.saveEntry, { type: "receipt", date: TODAY, memo: "sale", lines: [money(bankId, 100, 0), money(id("4010"), 0, 100)] })).rejects.toThrow(/closed/)
    await admin.mutation(api.ledger.setLock, {})
    await admin.mutation(api.ledger.saveEntry, { type: "receipt", date: TODAY, memo: "sale", lines: [money(bankId, 100, 0), money(id("4010"), 0, 100)] })
  })

  it("tracks a loan: received, where it went, repaid, and what is not accounted for", async () => {
    const { admin, ceo, bankId, id, book, loan } = await setup()
    const loanId = await loan( { lender: "EBL SME", amount: 80000000, date: TODAY, depositTo: bankId, terms: "12% · 24 months" })
    await book({ type: "payment", date: TODAY, memo: "Leather for production", loanId, lines: [money(id("5010"), 30000000, 0), money(bankId, 0, 30000000)] })
    await book({ type: "payment", date: TODAY, memo: "Meta ads top-up", loanId, lines: [money(id("6010"), 20000000, 0), money(bankId, 0, 20000000)] })
    await book({ type: "payment", date: TODAY, memo: "First instalment", loanId, lines: [money(loanId, 5000000, 0), money(id("6420"), 800000, 0), money(bankId, 0, 5800000)] })
    const [lo] = (await admin.query(api.ledger.loans, {}))!
    expect(lo.received).toBe(80000000)
    expect(lo.repaid).toBe(5000000)
    expect(lo.owed).toBe(75000000)
    expect(lo.spent).toBe(50800000) // production + ads + interest (repayment itself is not "spending")
    expect(lo.unaccounted).toBe(80000000 - 50800000)
  })

  it("trial balance, balance sheet and cash flow all agree", async () => {
    const { admin, bankId, bkashId, id, book, loan } = await setup()
    await book({ type: "opening", date: MONTH_START, memo: "Opening", lines: [money(bankId, 10000000, 0), money(id("3900"), 0, 10000000)] })
    await loan( { lender: "Bank", amount: 80000000, date: TODAY, depositTo: bankId })
    await book({ type: "receipt", date: TODAY, memo: "Outlet sales", lines: [money(bkashId, 3000000, 0), money(id("4020"), 0, 3000000)] })
    await book({ type: "transfer", date: TODAY, memo: "bKash to bank", lines: [money(bankId, 2000000, 0), money(bkashId, 0, 2000000)] })
    await book({ type: "payment", date: TODAY, memo: "Salaries", lines: [money(id("6110"), 4500000, 0), money(bankId, 0, 4500000)] })
    await book({ type: "payment", date: TODAY, memo: "Laptop", lines: [money(id("1530"), 6000000, 0), money(bankId, 0, 6000000)] })
    const tb = (await admin.query(api.ledger.trialBalance, { asOf: TODAY }))!
    expect(tb.balanced).toBe(true)
    const bs = (await admin.query(api.ledger.balanceSheet, { asOf: TODAY }))!
    expect(bs.balanced).toBe(true)
    const pl = (await admin.query(api.ledger.profitLoss, { from: MONTH_START, to: TODAY }))!
    expect(pl.net).toBe(3000000 - 4500000)
    const cf = (await admin.query(api.ledger.cashFlow, { from: MONTH_START, to: TODAY }))!
    expect(cf.balanced).toBe(true)
    expect(cf.financing.inflow).toBe(80000000 + 10000000) // loan + opening equity
    expect(cf.investing.outflow).toBe(6000000)
    expect(cf.operating.net).toBe(3000000 - 4500000)
    const ov = (await admin.query(api.ledger.overview, { from: MONTH_START, to: TODAY }))!
    if (ov.empty) throw new Error("empty")
    expect(ov.cashIn).toBe(10000000 + 80000000 + 3000000) // the transfer is neither in nor out
    expect(ov.cashOut).toBe(4500000 + 6000000)
    expect(ov.totalCash).toBe(cf.closing)
  })
})
