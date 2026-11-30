// Accounts book — double-entry bookkeeping for BlackBole. Rules in plain words: convex/ledgerRules.ts.
//
// journals  = every voucher (pending, posted, rejected, void) with its debit/credit lines
// glLines   = ONLY posted lines; ledgers, trial balance and the three statements read from here
// glAudit   = who did what, when — never edited
//
// Posted journals are immutable. A mistake is corrected with void(), which posts the exact reverse entry,
// so balances return to what they were while both entries stay visible in the books.
import { v, ConvexError } from "convex/values"
import { query, type MutationCtx, type QueryCtx } from "./_generated/server"
import { internalMutation, mutation } from "./functions"
import type { Doc, Id } from "./_generated/dataModel"
import { currentStaff, nextCounter, requirePerm } from "./lib"
import { hasPerm } from "./rules"
import {
  BUCKETS, LOAN_PARENT_CODE, SEED_ACCOUNTS, bdToday, bucketOf, cfSectionOf, debitNormal, isCashKind, isDay,
  type BucketKey,
  type AccType, type CfSection,
} from "./ledgerRules"

const LOCK_KEY = "books.lockedUntil"
const TYPES = ["receipt", "payment", "transfer", "journal", "loan", "opening"] as const
const ACC_TYPES: AccType[] = ["asset", "liability", "equity", "income", "expense"]

type Line = { accountId: Id<"glAccounts">; debit: number; credit: number; memo?: string }

// ---------------------------------------------------------------- helpers

async function viewer(ctx: QueryCtx) {
  const s = await currentStaff(ctx)
  if (!s || !(hasPerm(s.perms, "books.view") || hasPerm(s.perms, "books.enter") || hasPerm(s.perms, "books.approve"))) return null
  return s
}

async function lockedUntil(ctx: QueryCtx): Promise<string | null> {
  const row = await ctx.db.query("settings").withIndex("by_key", (q) => q.eq("key", LOCK_KEY)).unique()
  return typeof row?.value === "string" ? row.value : null
}

async function assertOpen(ctx: QueryCtx, date: string) {
  const lock = await lockedUntil(ctx)
  if (lock && date <= lock) throw new ConvexError(`The books are closed up to ${lock}. Use a later date, or ask an admin to reopen that month.`)
}

async function audit(ctx: MutationCtx, byName: string, action: string, detail: string, ids: { journalId?: Id<"journals">; accountId?: Id<"glAccounts"> } = {}) {
  await ctx.db.insert("glAudit", { at: Date.now(), byName, action, detail, ...ids })
}

async function seedChart(ctx: MutationCtx) {
  const any = await ctx.db.query("glAccounts").first()
  if (any) return 0
  const now = Date.now()
  for (const a of SEED_ACCOUNTS) {
    await ctx.db.insert("glAccounts", { code: a.code, name: a.name, type: a.type, kind: a.kind ?? "normal", group: a.group, cf: a.cf, active: true, system: true, createdAt: now })
  }
  return SEED_ACCOUNTS.length
}

/** Maker-checker: whoever created or last corrected an entry is its maker and can't approve or void it. */
function isMaker(j: { createdBy: string; createdById?: Id<"staff">; editedBy?: string; editedById?: Id<"staff"> }, staff: Doc<"staff">) {
  if (j.createdById ? j.createdById === staff._id : j.createdBy === staff.name) return true
  if (j.editedById ? j.editedById === staff._id : j.editedBy === staff.name) return true
  return false
}

const jvNo = (n: number) => `JV-${String(n).padStart(6, "0")}`

function cleanLines(lines: Line[]): Line[] {
  const out: Line[] = []
  for (const l of lines) {
    const debit = Math.round(l.debit), credit = Math.round(l.credit)
    if (debit !== l.debit || credit !== l.credit) throw new ConvexError("Amounts must be whole poisha.")
    if (debit < 0 || credit < 0) throw new ConvexError("Amounts can't be negative.")
    if (debit > 0 && credit > 0) throw new ConvexError("A line is either a debit or a credit, not both.")
    if (debit === 0 && credit === 0) continue
    out.push({ accountId: l.accountId, debit, credit, memo: l.memo?.trim() || undefined })
  }
  return out
}

async function validate(ctx: QueryCtx, type: string, date: string, lines: Line[]) {
  if (!(TYPES as readonly string[]).includes(type)) throw new ConvexError("Unknown entry type.")
  if (!isDay(date)) throw new ConvexError("Pick a valid date.")
  if (date > bdToday(Date.now() + 86400000)) throw new ConvexError("The date can't be in the future.")
  if (lines.length < 2) throw new ConvexError("An entry needs at least two lines (one debit, one credit).")
  const dr = lines.reduce((s, l) => s + l.debit, 0), cr = lines.reduce((s, l) => s + l.credit, 0)
  if (dr !== cr) throw new ConvexError(`Debits (${dr / 100}) and credits (${cr / 100}) must be equal.`)
  if (dr <= 0) throw new ConvexError("The amount must be more than zero.")
  const accs = new Map<string, Doc<"glAccounts">>()
  for (const l of lines) {
    const a = await ctx.db.get(l.accountId)
    if (!a) throw new ConvexError("An account in this entry no longer exists.")
    if (!a.active) throw new ConvexError(`Account ${a.code} ${a.name} is inactive.`)
    accs.set(a._id, a)
  }
  const cashLines = lines.filter((l) => isCashKind(accs.get(l.accountId)!.kind))
  if (type === "receipt" && !cashLines.some((l) => l.debit > 0)) throw new ConvexError("Money in must go into a cash, bank or bKash account.")
  if (type === "payment" && !cashLines.some((l) => l.credit > 0)) throw new ConvexError("Money out must come from a cash, bank or bKash account.")
  if (type === "transfer" && (cashLines.length !== lines.length)) throw new ConvexError("A transfer moves money between cash, bank and bKash accounts only.")
  return { total: dr, accs }
}

async function post(ctx: MutationCtx, j: Doc<"journals">) {
  for (const l of j.lines) await ctx.db.insert("glLines", { journalId: j._id, accountId: l.accountId, date: j.date, debit: l.debit, credit: l.credit, memo: l.memo })
}

/** Balance of each account from posted lines up to (and including) `upTo`; debit − credit. */
async function sums(ctx: QueryCtx, upTo?: string, from?: string) {
  const rows = upTo || from
    ? await ctx.db.query("glLines").withIndex("by_date", (q) => (from ? (upTo ? q.gte("date", from).lte("date", upTo) : q.gte("date", from)) : q.lte("date", upTo!))).collect()
    : await ctx.db.query("glLines").collect()
  const m = new Map<string, { dr: number; cr: number }>()
  for (const r of rows) {
    const x = m.get(r.accountId) ?? { dr: 0, cr: 0 }
    x.dr += r.debit; x.cr += r.credit
    m.set(r.accountId, x)
  }
  return m
}

const natural = (a: Doc<"glAccounts">, dr: number, cr: number) => (debitNormal(a.type as AccType) ? dr - cr : cr - dr)

// ---------------------------------------------------------------- setup & chart of accounts

/** One-time setup on the live server: the standard chart of accounts and an "Accountant" role (enter, not approve). */
export const seed = internalMutation({
  args: {},
  handler: async (ctx) => {
    const created = await seedChart(ctx)
    const roles = await ctx.db.query("roles").collect()
    let role = false
    if (!roles.some((r) => r.name === "Accountant")) {
      await ctx.db.insert("roles", { name: "Accountant", permissions: ["dashboard.view", "books.view", "books.enter"] })
      role = true
    }
    return { created, role }
  },
})

export const setup = mutation({
  args: {},
  handler: async (ctx) => {
    const me = await requirePerm(ctx)
    if (!hasPerm(me.perms, "books.enter") && !hasPerm(me.perms, "books.admin")) throw new ConvexError("You don't have permission for this action.")
    const n = await seedChart(ctx)
    if (n) await audit(ctx, me.staff.name, "setup", `Created the standard chart of accounts (${n} accounts)`)
    return n
  },
})

export const accounts = query({
  args: {},
  handler: async (ctx) => {
    const s = await viewer(ctx)
    if (!s) return null
    const accs = await ctx.db.query("glAccounts").collect()
    const bal = await sums(ctx)
    return {
      lockedUntil: await lockedUntil(ctx),
      can: { enter: hasPerm(s.perms, "books.enter"), approve: hasPerm(s.perms, "books.approve"), admin: hasPerm(s.perms, "books.admin") },
      accounts: accs
        .map((a) => { const b = bal.get(a._id) ?? { dr: 0, cr: 0 }; return { ...a, balance: natural(a, b.dr, b.cr), debits: b.dr, credits: b.cr } })
        .sort((a, b) => a.code.localeCompare(b.code, undefined, { numeric: true })),
    }
  },
})

export const saveAccount = mutation({
  args: {
    id: v.optional(v.id("glAccounts")),
    code: v.string(), name: v.string(), type: v.string(), group: v.string(),
    kind: v.optional(v.string()), cf: v.optional(v.string()),
    bankName: v.optional(v.string()), accountNo: v.optional(v.string()), note: v.optional(v.string()),
    active: v.boolean(),
  },
  handler: async (ctx, a) => {
    const me = await requirePerm(ctx, "books.admin")
    await seedChart(ctx)
    const code = a.code.trim(), name = a.name.trim()
    if (!/^\d{3,6}$/.test(code)) throw new ConvexError("Account code must be 3–6 digits (e.g. 1030).")
    if (!name) throw new ConvexError("Give the account a name.")
    if (!ACC_TYPES.includes(a.type as AccType)) throw new ConvexError("Pick the account type.")
    const kind = a.kind && ["cash", "bank", "mobile", "fixed", "normal"].includes(a.kind) ? a.kind : "normal"
    if ((isCashKind(kind) || kind === "fixed") && a.type !== "asset") throw new ConvexError("Cash, bank, bKash and fixed-asset accounts are Assets.")
    const clash = await ctx.db.query("glAccounts").withIndex("by_code", (q) => q.eq("code", code)).first()
    if (clash && clash._id !== a.id) throw new ConvexError(`Code ${code} is already used by ${clash.name}.`)
    const row = {
      code, name, type: a.type, group: a.group.trim() || "Other", kind,
      cf: a.cf && ["operating", "investing", "financing"].includes(a.cf) ? a.cf : undefined,
      bankName: a.bankName?.trim() || undefined, accountNo: a.accountNo?.trim() || undefined, note: a.note?.trim() || undefined,
      active: a.active,
    }
    if (a.id) {
      const old = await ctx.db.get(a.id)
      if (!old) throw new ConvexError("Account not found.")
      if (old.kind === "loan") throw new ConvexError("Edit loans from the Loans tab.")
      const used = await ctx.db.query("glLines").withIndex("by_account_date", (q) => q.eq("accountId", a.id!)).first()
      if (used && (old.type !== row.type || (old.kind ?? "normal") !== kind)) throw new ConvexError("This account already has entries, so its type can't change. Make a new account instead.")
      await ctx.db.patch(a.id, row)
      await audit(ctx, me.staff.name, "account.edit", `${old.code} ${old.name} → ${code} ${name}${old.active !== row.active ? (row.active ? " (re-activated)" : " (deactivated)") : ""}`, { accountId: a.id })
      return a.id
    }
    const id = await ctx.db.insert("glAccounts", { ...row, createdAt: Date.now() })
    await audit(ctx, me.staff.name, "account.create", `${code} ${name} (${a.type})`, { accountId: id })
    return id
  },
})

// ---------------------------------------------------------------- entries

export const uploadUrl = mutation({
  args: {},
  handler: async (ctx) => {
    await requirePerm(ctx, "books.enter")
    return await ctx.storage.generateUploadUrl()
  },
})

const lineArg = v.object({ accountId: v.id("glAccounts"), debit: v.number(), credit: v.number(), memo: v.optional(v.string()) })

/** Create (or, while still pending / rejected, correct) an entry. Approvers' entries post at once. */
export const saveEntry = mutation({
  args: {
    id: v.optional(v.id("journals")),
    type: v.string(), date: v.string(), memo: v.string(),
    party: v.optional(v.string()), reference: v.optional(v.string()),
    lines: v.array(lineArg),
    loanId: v.optional(v.id("glAccounts")),
    files: v.optional(v.array(v.object({ id: v.id("_storage"), name: v.string() }))),
  },
  handler: async (ctx, a) => {
    const me = await requirePerm(ctx, "books.enter")
    if (a.type === "loan") throw new ConvexError("Use “New loan” to record a loan.")
    const memo = a.memo.trim()
    if (memo.length < 3) throw new ConvexError("Write what this money was for (narration).")
    const lines = cleanLines(a.lines)
    const { total } = await validate(ctx, a.type, a.date, lines)
    if (a.loanId) {
      const loan = await ctx.db.get(a.loanId)
      if (!loan || loan.kind !== "loan") throw new ConvexError("That loan was not found.")
    }
    // Maker-checker: every entry waits for a DIFFERENT person with approval rights, even if its maker is an admin
    const canPost = false
    const isApprover = hasPerm(me.perms, "books.approve")
    await assertOpen(ctx, a.date)
    const body = {
      date: a.date, type: a.type, memo, party: a.party?.trim() || undefined, reference: a.reference?.trim() || undefined,
      lines, total, loanId: a.loanId, files: a.files?.length ? a.files : undefined,
    }
    if (a.id) {
      const old = await ctx.db.get(a.id)
      if (!old) throw new ConvexError("Entry not found.")
      if (old.status !== "pending" && old.status !== "rejected") throw new ConvexError("Posted entries can't be edited. Void it and enter it again.")
      if (!isMaker(old, me.staff) && !isApprover) throw new ConvexError("Only the person who made this entry or an approver can correct it.")
      const status = canPost ? "posted" : "pending"
      await ctx.db.patch(a.id, {
        ...body, status, editedBy: me.staff.name, editedById: me.staff._id, editedAt: Date.now(),
        rejectedBy: undefined, rejectReason: undefined,
        ...(canPost ? { approvedBy: me.staff.name, approvedAt: Date.now() } : {}),
      })
      if (canPost) await post(ctx, (await ctx.db.get(a.id))!)
      await audit(ctx, me.staff.name, canPost ? "edit+post" : "edit", `${jvNo(old.no)} corrected · ${total / 100}`, { journalId: a.id })
      return a.id
    }
    const no = await nextCounter(ctx, "journal")
    const status = canPost ? "posted" : "pending"
    const id = await ctx.db.insert("journals", {
      no, ...body, status, createdBy: me.staff.name, createdById: me.staff._id, createdAt: Date.now(),
      ...(canPost ? { approvedBy: me.staff.name, approvedAt: Date.now() } : {}),
    })
    if (canPost) await post(ctx, (await ctx.db.get(id))!)
    await audit(ctx, me.staff.name, canPost ? "create+post" : "create", `${jvNo(no)} ${a.type} ${a.date} · ${total / 100} · ${memo}`, { journalId: id })
    return id
  },
})

/** A new loan: opens its own liability account and books the money received into the chosen bank/cash account. */
export const createLoan = mutation({
  args: {
    lender: v.string(), amount: v.number(), date: v.string(), depositTo: v.id("glAccounts"),
    terms: v.optional(v.string()), reference: v.optional(v.string()),
    files: v.optional(v.array(v.object({ id: v.id("_storage"), name: v.string() }))),
  },
  handler: async (ctx, a) => {
    const me = await requirePerm(ctx, "books.enter")
    await seedChart(ctx)
    const lender = a.lender.trim()
    if (!lender) throw new ConvexError("Who gave the loan?")
    if (!Number.isInteger(a.amount) || a.amount <= 0) throw new ConvexError("Enter the loan amount.")
    const bank = await ctx.db.get(a.depositTo)
    if (!bank || !isCashKind(bank.kind)) throw new ConvexError("Pick the bank / cash account the loan money came into.")
    const loans = (await ctx.db.query("glAccounts").collect()).filter((x) => x.kind === "loan")
    const code = String(Number(LOAN_PARENT_CODE) + loans.length + 1)
    const loanId = await ctx.db.insert("glAccounts", {
      code, name: `Loan — ${lender}`, type: "liability", kind: "loan", group: "Loans", cf: "financing",
      lender, loanAmount: a.amount, loanDate: a.date, loanTerms: a.terms?.trim() || undefined, active: true, createdAt: Date.now(),
    })
    await audit(ctx, me.staff.name, "loan.create", `${code} Loan — ${lender} · ${a.amount / 100}`, { accountId: loanId })
    const lines: Line[] = [{ accountId: a.depositTo, debit: a.amount, credit: 0 }, { accountId: loanId, debit: 0, credit: a.amount }]
    await validate(ctx, "receipt", a.date, lines)
    const canPost = false // maker-checker: another approver posts it
    await assertOpen(ctx, a.date)
    const no = await nextCounter(ctx, "journal")
    const id = await ctx.db.insert("journals", {
      no, date: a.date, type: "loan", status: canPost ? "posted" : "pending",
      memo: `Loan received from ${lender}`, party: lender, reference: a.reference?.trim() || undefined,
      lines, total: a.amount, loanId, files: a.files?.length ? a.files : undefined,
      createdBy: me.staff.name, createdById: me.staff._id, createdAt: Date.now(), ...(canPost ? { approvedBy: me.staff.name, approvedAt: Date.now() } : {}),
    })
    if (canPost) await post(ctx, (await ctx.db.get(id))!)
    await audit(ctx, me.staff.name, canPost ? "create+post" : "create", `${jvNo(no)} loan ${a.date} · ${a.amount / 100}`, { journalId: id })
    return loanId
  },
})

export const saveLoanTerms = mutation({
  args: { id: v.id("glAccounts"), terms: v.optional(v.string()), active: v.boolean() },
  handler: async (ctx, a) => {
    const me = await requirePerm(ctx, "books.admin")
    const l = await ctx.db.get(a.id)
    if (!l || l.kind !== "loan") throw new ConvexError("Loan not found.")
    await ctx.db.patch(a.id, { loanTerms: a.terms?.trim() || undefined, active: a.active })
    await audit(ctx, me.staff.name, "loan.edit", `${l.name}${a.active ? "" : " closed"}`, { accountId: a.id })
  },
})

export const approve = mutation({
  args: { id: v.id("journals") },
  handler: async (ctx, { id }) => {
    const me = await requirePerm(ctx, "books.approve")
    const j = await ctx.db.get(id)
    if (!j) throw new ConvexError("Entry not found.")
    if (j.status !== "pending") throw new ConvexError("Only pending entries can be approved.")
    if (isMaker(j, me.staff)) throw new ConvexError("You made or corrected this entry, so someone else must approve it (maker-checker rule).")
    await validate(ctx, j.type === "loan" ? "receipt" : j.type, j.date, j.lines)
    await assertOpen(ctx, j.date)
    await ctx.db.patch(id, { status: "posted", approvedBy: me.staff.name, approvedAt: Date.now() })
    await post(ctx, (await ctx.db.get(id))!)
    await audit(ctx, me.staff.name, "approve", `${jvNo(j.no)} posted · ${j.total / 100}`, { journalId: id })
  },
})

/** Approver turns an entry down, or the maker withdraws their own pending entry. It stays on record as Rejected. */
export const reject = mutation({
  args: { id: v.id("journals"), reason: v.string() },
  handler: async (ctx, { id, reason }) => {
    const me = await requirePerm(ctx, "books.enter")
    const j = await ctx.db.get(id)
    if (!j) throw new ConvexError("Entry not found.")
    if (j.status !== "pending") throw new ConvexError("Only pending entries can be rejected.")
    if (!hasPerm(me.perms, "books.approve") && j.createdBy !== me.staff.name) throw new ConvexError("You can only withdraw your own entries.")
    const why = reason.trim()
    if (!why) throw new ConvexError("Give a reason.")
    await ctx.db.patch(id, { status: "rejected", rejectedBy: me.staff.name, rejectReason: why })
    await audit(ctx, me.staff.name, "reject", `${jvNo(j.no)} · ${why}`, { journalId: id })
  },
})

/** Undo a posted entry the accounting way: post the exact reverse. If its month is closed, the reverse goes on today. */
export const voidEntry = mutation({
  args: { id: v.id("journals"), reason: v.string() },
  handler: async (ctx, { id, reason }) => {
    const me = await requirePerm(ctx, "books.approve")
    const j = await ctx.db.get(id)
    if (!j) throw new ConvexError("Entry not found.")
    if (j.status !== "posted" || j.type === "reversal") throw new ConvexError("Only posted entries can be voided.")
    if (isMaker(j, me.staff)) throw new ConvexError("You made this entry, so someone else must void it (maker-checker rule).")
    const why = reason.trim()
    if (!why) throw new ConvexError("Give a reason.")
    const lock = await lockedUntil(ctx)
    const date = lock && j.date <= lock ? bdToday() : j.date
    await assertOpen(ctx, date)
    const no = await nextCounter(ctx, "journal")
    const rid = await ctx.db.insert("journals", {
      no, date, type: "reversal", status: "posted", memo: `Void of ${jvNo(j.no)}: ${why}`, party: j.party, reference: j.reference,
      lines: j.lines.map((l) => ({ accountId: l.accountId, debit: l.credit, credit: l.debit, memo: l.memo })),
      total: j.total, loanId: j.loanId, reversalOf: id,
      createdBy: me.staff.name, createdById: me.staff._id, createdAt: Date.now(), approvedBy: me.staff.name, approvedAt: Date.now(),
    })
    await post(ctx, (await ctx.db.get(rid))!)
    await ctx.db.patch(id, { status: "void", voidedBy: me.staff.name, voidReason: why, reversedBy: rid })
    await audit(ctx, me.staff.name, "void", `${jvNo(j.no)} voided by ${jvNo(no)} · ${why}`, { journalId: id })
    return rid
  },
})

/** Close the books up to a date (inclusive): nothing can be posted or voided on or before it. Empty = reopen all. */
export const setLock = mutation({
  args: { until: v.optional(v.string()) },
  handler: async (ctx, { until }) => {
    const me = await requirePerm(ctx, "books.admin")
    const row = await ctx.db.query("settings").withIndex("by_key", (q) => q.eq("key", LOCK_KEY)).unique()
    if (until) {
      if (!isDay(until)) throw new ConvexError("Pick a valid date.")
      const pending = await ctx.db.query("journals").withIndex("by_status_date", (q) => q.eq("status", "pending").lte("date", until)).first()
      if (pending) throw new ConvexError(`${jvNo(pending.no)} (${pending.date}) is still pending. Approve or reject it before closing.`)
    }
    if (row) await ctx.db.patch(row._id, { value: until ?? null })
    else await ctx.db.insert("settings", { key: LOCK_KEY, value: until ?? null })
    await audit(ctx, me.staff.name, "lock", until ? `Books closed up to ${until}` : "Books reopened")
  },
})

// ---------------------------------------------------------------- reading

type JRow = Doc<"journals"> & { amount: number; cashIn: number; cashOut: number }

export const journals = query({
  args: { from: v.string(), to: v.string(), status: v.optional(v.string()), type: v.optional(v.string()), accountId: v.optional(v.id("glAccounts")) },
  handler: async (ctx, a) => {
    const s = await viewer(ctx)
    if (!s) return null
    const accs = new Map((await ctx.db.query("glAccounts").collect()).map((x) => [x._id as string, x]))
    let rows = a.status
      ? await ctx.db.query("journals").withIndex("by_status_date", (q) => q.eq("status", a.status!).gte("date", a.from).lte("date", a.to)).collect()
      : await ctx.db.query("journals").withIndex("by_date", (q) => q.gte("date", a.from).lte("date", a.to)).collect()
    if (a.type) rows = rows.filter((j) => j.type === a.type)
    if (a.accountId) rows = rows.filter((j) => j.lines.some((l) => l.accountId === a.accountId))
    const out: JRow[] = rows.map((j) => {
      let cin = 0, cout = 0
      for (const l of j.lines) if (isCashKind(accs.get(l.accountId)?.kind)) { cin += l.debit; cout += l.credit }
      const net = cin - cout
      return { ...j, amount: j.total, cashIn: net > 0 ? net : 0, cashOut: net < 0 ? -net : 0 }
    })
    out.sort((x, y) => (x.date === y.date ? y.no - x.no : x.date < y.date ? 1 : -1))
    return {
      rows: out.slice(0, 1000),
      accounts: Object.fromEntries([...accs.values()].map((x) => [x._id, { code: x.code, name: x.name, kind: x.kind }])),
      pendingAll: (await ctx.db.query("journals").withIndex("by_status_date", (q) => q.eq("status", "pending")).collect()).length,
    }
  },
})

export const journal = query({
  args: { id: v.id("journals") },
  handler: async (ctx, { id }) => {
    const s = await viewer(ctx)
    if (!s) return null
    const j = await ctx.db.get(id)
    if (!j) return null
    const lines = await Promise.all(j.lines.map(async (l) => { const a = await ctx.db.get(l.accountId); return { ...l, code: a?.code ?? "?", name: a?.name ?? "(deleted)" } }))
    const files = await Promise.all((j.files ?? []).map(async (f) => ({ name: f.name, url: await ctx.storage.getUrl(f.id) })))
    const loan = j.loanId ? await ctx.db.get(j.loanId) : null
    const link = async (x?: Id<"journals">) => (x ? await ctx.db.get(x).then((r) => (r ? { id: r._id, no: r.no } : null)) : null)
    const log = await ctx.db.query("glAudit").withIndex("by_journal", (q) => q.eq("journalId", id)).collect()
    return { ...j, lines, files, rawFiles: j.files ?? [], loanName: loan?.name ?? null, reversal: await link(j.reversedBy), original: await link(j.reversalOf), log }
  },
})

/** General ledger of one account: opening balance, every posted line with running balance, closing balance. */
export const ledger = query({
  args: { accountId: v.id("glAccounts"), from: v.string(), to: v.string() },
  handler: async (ctx, { accountId, from, to }) => {
    const s = await viewer(ctx)
    if (!s) return null
    const acc = await ctx.db.get(accountId)
    if (!acc) return null
    const before = await ctx.db.query("glLines").withIndex("by_account_date", (q) => q.eq("accountId", accountId).lt("date", from)).collect()
    const opening = natural(acc, before.reduce((x, r) => x + r.debit, 0), before.reduce((x, r) => x + r.credit, 0))
    const rows = await ctx.db.query("glLines").withIndex("by_account_date", (q) => q.eq("accountId", accountId).gte("date", from).lte("date", to)).collect()
    const jcache = new Map<string, Doc<"journals"> | null>()
    const accCache = new Map<string, Doc<"glAccounts"> | null>()
    let run = opening
    const lines: any[] = []
    const sorted = [...rows].sort((a, b) => (a.date === b.date ? a._creationTime - b._creationTime : a.date < b.date ? -1 : 1))
    for (const r of sorted) {
      if (!jcache.has(r.journalId)) jcache.set(r.journalId, await ctx.db.get(r.journalId))
      const j = jcache.get(r.journalId)
      run += natural(acc, r.debit, r.credit)
      const others: any[] = []
      for (const l of j?.lines ?? []) {
        if (l.accountId === accountId) continue
        if (!accCache.has(l.accountId)) accCache.set(l.accountId, await ctx.db.get(l.accountId))
        const o = accCache.get(l.accountId)
        if (o) others.push(`${o.code} ${o.name}`)
      }
      lines.push({ date: r.date, journalId: r.journalId, no: j?.no ?? 0, type: j?.type ?? "", memo: r.memo || j?.memo || "", party: j?.party, against: [...new Set(others)].join(", "), debit: r.debit, credit: r.credit, balance: run })
    }
    return { account: acc, opening, lines, closing: run, debits: rows.reduce((x, r) => x + r.debit, 0), credits: rows.reduce((x, r) => x + r.credit, 0) }
  },
})

export const trialBalance = query({
  args: { asOf: v.string() },
  handler: async (ctx, { asOf }) => {
    const s = await viewer(ctx)
    if (!s) return null
    const accs = await ctx.db.query("glAccounts").collect()
    const m = await sums(ctx, asOf)
    const rows = accs
      .map((a) => { const b = m.get(a._id) ?? { dr: 0, cr: 0 }; const net = b.dr - b.cr; return { id: a._id, code: a.code, name: a.name, type: a.type, debit: net > 0 ? net : 0, credit: net < 0 ? -net : 0 } })
      .filter((r) => r.debit || r.credit)
      .sort((a, b) => a.code.localeCompare(b.code, undefined, { numeric: true }))
    const debit = rows.reduce((x, r) => x + r.debit, 0), credit = rows.reduce((x, r) => x + r.credit, 0)
    return { rows, debit, credit, balanced: debit === credit }
  },
})

function groupRows(accs: Doc<"glAccounts">[], m: Map<string, { dr: number; cr: number }>, type: AccType) {
  const groups = new Map<string, { group: string; total: number; rows: { id: Id<"glAccounts">; code: string; name: string; amount: number }[] }>()
  for (const a of accs) {
    if (a.type !== type) continue
    const b = m.get(a._id)
    if (!b) continue
    const amount = natural(a, b.dr, b.cr)
    if (!amount) continue
    const g = groups.get(a.group) ?? { group: a.group, total: 0, rows: [] }
    g.rows.push({ id: a._id, code: a.code, name: a.name, amount })
    g.total += amount
    groups.set(a.group, g)
  }
  const list = [...groups.values()].map((g) => ({ ...g, rows: g.rows.sort((x, y) => x.code.localeCompare(y.code, undefined, { numeric: true })) }))
  return { groups: list, total: list.reduce((x, g) => x + g.total, 0) }
}

/** Profit & Loss (income statement) for a period. Cost of sales is the "Cost of sales" group of expenses. */
export const profitLoss = query({
  args: { from: v.string(), to: v.string() },
  handler: async (ctx, { from, to }) => {
    const s = await viewer(ctx)
    if (!s) return null
    const accs = await ctx.db.query("glAccounts").collect()
    const m = await sums(ctx, to, from)
    const income = groupRows(accs, m, "income")
    const exp = groupRows(accs, m, "expense")
    const cogsGroups = exp.groups.filter((g) => g.group === "Cost of sales")
    const opex = exp.groups.filter((g) => g.group !== "Cost of sales")
    const cogs = cogsGroups.reduce((x, g) => x + g.total, 0)
    const opexTotal = opex.reduce((x, g) => x + g.total, 0)
    return { income, cogs: { groups: cogsGroups, total: cogs }, gross: income.total - cogs, opex: { groups: opex, total: opexTotal }, net: income.total - cogs - opexTotal }
  },
})

/** Balance sheet as at a date. Profit not yet moved to equity shows as "Profit / loss to date". */
export const balanceSheet = query({
  args: { asOf: v.string() },
  handler: async (ctx, { asOf }) => {
    const s = await viewer(ctx)
    if (!s) return null
    const accs = await ctx.db.query("glAccounts").collect()
    const m = await sums(ctx, asOf)
    const assets = groupRows(accs, m, "asset")
    const liabilities = groupRows(accs, m, "liability")
    const equity = groupRows(accs, m, "equity")
    const profit = groupRows(accs, m, "income").total - groupRows(accs, m, "expense").total
    const totalLE = liabilities.total + equity.total + profit
    return { assets, liabilities, equity, profit, totalLE, balanced: assets.total === totalLE }
  },
})

/**
 * Cash-flow statement, direct method: every posted movement of cash/bank/bKash in the period, grouped by what it
 * was for (the other account in the entry) into Operating / Investing / Financing. Transfers between your own
 * cash accounts cancel out. Opening + net change = closing cash, checked against the ledgers.
 */
export const cashFlow = query({
  args: { from: v.string(), to: v.string() },
  handler: async (ctx, { from, to }) => {
    const s = await viewer(ctx)
    if (!s) return null
    const accs = new Map((await ctx.db.query("glAccounts").collect()).map((a) => [a._id as string, a]))
    const cashIds = new Set([...accs.values()].filter((a) => isCashKind(a.kind)).map((a) => a._id as string))
    const before = await sums(ctx, prevDay(from))
    let opening = 0
    for (const id of cashIds) { const b = before.get(id); if (b) opening += b.dr - b.cr }
    const lines = await periodLines(ctx, from, to)
    const byJournal = new Map<string, typeof lines>()
    for (const l of lines) { const x = byJournal.get(l.journalId) ?? []; x.push(l); byJournal.set(l.journalId, x) }
    type Bucket = { id: string; code: string; name: string; inflow: number; outflow: number }
    const sections: Record<CfSection, Map<string, Bucket>> = { operating: new Map(), investing: new Map(), financing: new Map() }
    let net = 0
    // Bank-matching entries (1990 / 6990) cover money that left the bank with no record at any time in the year.
    // They are booked on the day the bank was matched, so they are kept out of the period's activities and shown apart.
    const isRecon = (code?: string) => code === "1990" || code === "6990"
    let recon = 0
    for (const ls of byJournal.values()) {
      const cash = ls.filter((l) => cashIds.has(l.accountId))
      if (!cash.length) continue
      const cashNet = cash.reduce((x, l) => x + l.debit - l.credit, 0)
      net += cashNet
      if (!cashNet) continue // a transfer between own accounts
      if (ls.some((l) => !cashIds.has(l.accountId) && isRecon(accs.get(l.accountId)?.code))) { recon += cashNet; continue }
      const other = ls.filter((l) => !cashIds.has(l.accountId))
      const effects = other.map((l) => ({ l, e: l.credit - l.debit })) // cash effect of each counterpart line
      const sumE = effects.reduce((x, o) => x + o.e, 0)
      let left = cashNet
      effects.forEach((o, i) => {
        // share the cash movement over the counterpart lines; the last one takes the rounding remainder
        const part = i === effects.length - 1 ? left : sumE ? Math.round((cashNet * o.e) / sumE) : 0
        left -= part
        if (!part) return
        const a = accs.get(o.l.accountId)!
        const sec = cfSectionOf(a as any)
        const b = sections[sec].get(a._id) ?? { id: a._id, code: a.code, name: a.name, inflow: 0, outflow: 0 }
        if (part > 0) b.inflow += part; else b.outflow += -part
        sections[sec].set(a._id, b)
      })
    }
    const pack = (m: Map<string, Bucket>) => {
      const rows = [...m.values()].sort((a, b) => (b.inflow + b.outflow) - (a.inflow + a.outflow))
      return { rows, inflow: rows.reduce((x, r) => x + r.inflow, 0), outflow: rows.reduce((x, r) => x + r.outflow, 0), net: rows.reduce((x, r) => x + r.inflow - r.outflow, 0) }
    }
    const after = await sums(ctx, to)
    let closing = 0
    for (const id of cashIds) { const b = after.get(id); if (b) closing += b.dr - b.cr }
    return { opening, operating: pack(sections.operating), investing: pack(sections.investing), financing: pack(sections.financing), recon, net, closing, balanced: opening + net === closing }
  },
})

/**
 * Lines dated inside [from, to], leaving out a voided entry together with its reversal when both fall in the range:
 * the pair cancels to zero, and counting both would show the same money going out and coming back in.
 */
async function periodLines(ctx: QueryCtx, from: string, to: string) {
  const lines = await ctx.db.query("glLines").withIndex("by_date", (q) => q.gte("date", from).lte("date", to)).collect()
  const ids = new Set(lines.map((l) => l.journalId as string))
  const drop = new Set<string>()
  for (const id of ids) {
    const j = await ctx.db.get(id as Id<"journals">)
    if (!j) continue
    if (j.status === "void" && j.reversedBy && ids.has(j.reversedBy)) { drop.add(id); drop.add(j.reversedBy) }
  }
  return drop.size ? lines.filter((l) => !drop.has(l.journalId)) : lines
}

function prevDay(d: string) {
  const t = Date.parse(d + "T00:00:00Z") - 86400000
  return new Date(t).toISOString().slice(0, 10)
}

/** Overview: what's in each cash/bank/bKash account now, this period's money in & out, pending, loans. */
export const overview = query({
  args: { from: v.string(), to: v.string() },
  handler: async (ctx, { from, to }) => {
    const s = await viewer(ctx)
    if (!s) return null
    const accs = await ctx.db.query("glAccounts").collect()
    if (!accs.length) return { empty: true as const }
    const all = await sums(ctx)
    const cash = accs.filter((a) => isCashKind(a.kind)).map((a) => { const b = all.get(a._id) ?? { dr: 0, cr: 0 }; return { id: a._id, code: a.code, name: a.name, kind: a.kind, bankName: a.bankName, accountNo: a.accountNo, active: a.active, balance: b.dr - b.cr } })
    // Money in / out per entry (net of the entry's cash lines), so a transfer between own accounts counts as neither
    const cashIds = new Set(cash.map((c) => c.id as string))
    const lines = await periodLines(ctx, from, to)
    const net = new Map<string, number>()
    for (const l of lines) if (cashIds.has(l.accountId)) net.set(l.journalId, (net.get(l.journalId) ?? 0) + l.debit - l.credit)
    let cashIn = 0, cashOut = 0
    for (const n of net.values()) { if (n > 0) cashIn += n; else cashOut += -n }
    const pending = await ctx.db.query("journals").withIndex("by_status_date", (q) => q.eq("status", "pending")).collect()
    const loans = accs.filter((a) => a.kind === "loan").map((a) => { const b = all.get(a._id) ?? { dr: 0, cr: 0 }; return { id: a._id, name: a.name, owed: b.cr - b.dr } })
    return {
      empty: false as const,
      cash: cash.sort((a, b) => a.code.localeCompare(b.code, undefined, { numeric: true })),
      totalCash: cash.reduce((x, c) => x + c.balance, 0),
      cashIn, cashOut,
      pending: { count: pending.length, amount: pending.reduce((x, j) => x + j.total, 0) },
      loansOwed: loans.reduce((x, l) => x + l.owed, 0),
      lockedUntil: await lockedUntil(ctx),
    }
  },
})

/** Every loan: received, repaid, still owed — and where the loan money went (spending tagged to it). */
export const loans = query({
  args: {},
  handler: async (ctx) => {
    const s = await viewer(ctx)
    if (!s) return null
    const accs = await ctx.db.query("glAccounts").collect()
    const byId = new Map(accs.map((a) => [a._id as string, a]))
    const out: any[] = []
    for (const loan of accs.filter((a) => a.kind === "loan")) {
      // A voided entry and its reversal cancel out: leave both out so "received" and "repaid" show only real money
      const all = await ctx.db.query("glLines").withIndex("by_account_date", (q) => q.eq("accountId", loan._id)).collect()
      const ls: typeof all = []
      // Full history of the loan, each line labelled: borrowed, interest charged, or repaid
      const history: { id: string; no: number; date: string; memo: string; kind: "borrowed" | "interest" | "repaid"; amount: number }[] = []
      let interest = 0
      for (const l of all) {
        const j = await ctx.db.get(l.journalId)
        if (!j || j.status === "void" || j.reversalOf) continue
        ls.push(l)
        const isInterest = l.credit > 0 && j.lines.some((x) => byId.get(x.accountId)?.code === "6420" && x.debit > 0)
        if (isInterest) interest += l.credit
        history.push({ id: j._id, no: j.no, date: l.date, memo: j.memo, kind: l.debit > 0 ? "repaid" : isInterest ? "interest" : "borrowed", amount: l.debit || l.credit })
      }
      const received = ls.reduce((x, l) => x + l.credit, 0)
      const repaid = ls.reduce((x, l) => x + l.debit, 0)
      const borrowed = received - interest
      const firstBorrowed = history.filter((h) => h.kind === "borrowed").map((h) => h.date).sort()[0]
      const tagged = (await ctx.db.query("journals").withIndex("by_loan", (q) => q.eq("loanId", loan._id)).collect()).filter((j) => j.status === "posted" || j.status === "void" || j.type === "reversal")
      const spend = new Map<string, { name: string; amount: number }>()
      let spent = 0
      const entries: any[] = []
      for (const j of tagged) {
        if (j.type === "loan") continue
        // money that left cash in this entry, spread over what it paid for (excluding the loan account itself = repayments)
        for (const l of j.lines) {
          const a = byId.get(l.accountId)
          if (!a || isCashKind(a.kind) || a._id === loan._id) continue
          const amt = l.debit - l.credit
          if (!amt) continue
          const k = `${a.code} ${a.name}`
          const x = spend.get(k) ?? { name: k, amount: 0 }
          x.amount += amt
          spend.set(k, x)
          spent += amt
        }
        if (j.type !== "reversal" && j.status === "posted") entries.push({ id: j._id, no: j.no, date: j.date, memo: j.memo, party: j.party, amount: j.total })
      }
      out.push({
        id: loan._id, code: loan.code, name: loan.name, lender: loan.lender, principal: loan.loanAmount || borrowed, date: loan.loanDate || firstBorrowed, terms: loan.loanTerms, active: loan.active,
        received, borrowed, interest, repaid, owed: received - repaid, spent, unaccounted: borrowed - spent,
        history: history.sort((a, b) => (a.date === b.date ? b.no - a.no : a.date < b.date ? 1 : -1)),
        spending: [...spend.values()].filter((x) => x.amount).sort((a, b) => b.amount - a.amount),
        entries: entries.sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, 200),
      })
    }
    // Loans still owed first (biggest first), then paid-off ones, closed accounts last
    return out.sort((a, b) => (Number(b.active) - Number(a.active)) || (Number(b.owed > 0) - Number(a.owed > 0)) || (b.owed - a.owed) || ((a.date ?? "") < (b.date ?? "") ? 1 : -1))
  },
})

export const auditLog = query({
  args: {},
  handler: async (ctx) => {
    const s = await viewer(ctx)
    if (!s) return null
    return await ctx.db.query("glAudit").withIndex("by_at").order("desc").take(300)
  },
})

/**
 * At-a-glance money picture for a period: every cash movement allocated (like the cash-flow statement) to a plain
 * bucket — sales, loans, stock, ads, salaries… — per month, with the biggest accounts inside each bucket.
 */
export const insights = query({
  args: { from: v.string(), to: v.string() },
  handler: async (ctx, { from, to }) => {
    const s = await viewer(ctx)
    if (!s) return null
    const accs = new Map((await ctx.db.query("glAccounts").collect()).map((a) => [a._id as string, a]))
    if (!accs.size) return { empty: true as const }
    const cashIds = new Set([...accs.values()].filter((a) => isCashKind(a.kind)).map((a) => a._id as string))
    const lines = await periodLines(ctx, from, to)
    const byJournal = new Map<string, typeof lines>()
    for (const l of lines) { const x = byJournal.get(l.journalId) ?? []; x.push(l); byJournal.set(l.journalId, x) }
    const months = new Map<string, Record<string, number>>()
    const totals: Record<string, number> = {}
    const byAcc = new Map<string, { bucket: BucketKey; name: string; code: string; amount: number }>()
    for (const ls of byJournal.values()) {
      const cash = ls.filter((l) => cashIds.has(l.accountId))
      if (!cash.length) continue
      const cashNet = cash.reduce((x, l) => x + l.debit - l.credit, 0)
      if (!cashNet) continue
      const other = ls.filter((l) => !cashIds.has(l.accountId))
      // Bank-reconciliation entries (difference built up over many months) are not this period's spending
      if (other.some((l) => { const c = accs.get(l.accountId)?.code; return c === "1990" || c === "6990" })) continue
      const effects = other.map((l) => ({ l, e: l.credit - l.debit }))
      const sumE = effects.reduce((x, o) => x + o.e, 0)
      let left = cashNet
      const month = ls[0].date.slice(0, 7)
      const m = months.get(month) ?? {}
      effects.forEach((o, i) => {
        const part = i === effects.length - 1 ? left : sumE ? Math.round((cashNet * o.e) / sumE) : 0
        left -= part
        if (!part) return
        const a = accs.get(o.l.accountId)!
        // money coming back from a spending account (refund, correction) nets against that spending bucket
        const b = bucketOf(a, part > 0 && a.type !== "expense")
        const amt = Math.abs(part)
        // money coming back into a spending bucket (e.g. a voided payment) nets against it
        const signed = BUCKETS[b].dir === "in" ? (part > 0 ? amt : -amt) : (part < 0 ? amt : -amt)
        m[b] = (m[b] ?? 0) + signed
        totals[b] = (totals[b] ?? 0) + signed
        const k = a._id as string
        const x = byAcc.get(k) ?? { bucket: b, name: a.name, code: a.code, amount: 0 }
        x.amount += signed
        byAcc.set(k, x)
      })
      months.set(month, m)
    }
    const all = await sums(ctx)
    const bankNow = [...cashIds].reduce((x, id) => { const b = all.get(id); return x + (b ? b.dr - b.cr : 0) }, 0)
    const suspense = [...accs.values()].filter((a) => a.code === "1990" || a.code === "6990").reduce((x, a) => { const b = all.get(a._id); return x + (b ? b.dr - b.cr : 0) }, 0)
    const loansOwed = [...accs.values()].filter((a) => a.kind === "loan").reduce((x, a) => { const b = all.get(a._id); return x + (b ? b.cr - b.dr : 0) }, 0)
    const pending = await ctx.db.query("journals").withIndex("by_status_date", (q) => q.eq("status", "pending")).collect()
    const top: Record<string, { code: string; name: string; amount: number }[]> = {}
    for (const x of byAcc.values()) (top[x.bucket] ??= []).push({ code: x.code, name: x.name, amount: x.amount })
    for (const k of Object.keys(top)) top[k] = top[k].filter((r) => r.amount).sort((a, b) => b.amount - a.amount).slice(0, 6)
    return {
      empty: false as const,
      months: [...months.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([month, v]) => ({ month, ...v })),
      totals, top, bankNow, loansOwed, suspense,
      pending: { count: pending.length, amount: pending.reduce((x, j) => x + j.total, 0) },
      lockedUntil: await lockedUntil(ctx),
    }
  },
})
