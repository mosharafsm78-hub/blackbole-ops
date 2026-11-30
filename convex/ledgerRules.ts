// Accounts book (double-entry). Shared by Convex functions AND the React UI — keep it free of server imports.
//
// How it works, in plain words:
// - Every taka sits in an ACCOUNT (Chart of Accounts): Assets, Liabilities, Equity, Income, Expenses.
// - Every movement is a JOURNAL with two or more lines. Total debit must equal total credit, always.
//   (Money in to the bank = debit Bank, credit Sales/Loan/...; money out = debit Rent/Ads/..., credit Bank.)
// - A journal counts in the books only when POSTED. Entries made by someone without approval rights wait as
//   PENDING until an approver posts them. Posted journals are never edited or deleted: a mistake is undone
//   with a VOID, which posts an exact reverse journal — so the audit trail keeps every penny.
// - Months can be LOCKED (closed): nothing can be posted or voided on a date inside a closed period.
// - Amounts are stored in poisha (1 taka = 100 poisha) as whole numbers, so sums never drift.

export type AccType = "asset" | "liability" | "equity" | "income" | "expense"

export const ACC_TYPE_LABEL: Record<AccType, string> = {
  asset: "Assets",
  liability: "Liabilities",
  equity: "Equity",
  income: "Income",
  expense: "Expenses",
}

/** Debit-normal types grow with debits; the others grow with credits. */
export const debitNormal = (t: AccType) => t === "asset" || t === "expense"

/** Cash-flow statement section of the account on the OTHER side of a cash movement. */
export type CfSection = "operating" | "investing" | "financing"

/** Kinds that change how an account behaves in the app. */
export type AccKind = "cash" | "bank" | "mobile" | "loan" | "fixed" | "normal"

export const SEED_ACCOUNTS: { code: string; name: string; type: AccType; kind?: AccKind; cf?: CfSection; group: string }[] = [
  // Assets
  { code: "1010", name: "Cash in hand", type: "asset", kind: "cash", group: "Cash & bank" },
  { code: "1110", name: "Receivable from Pathao (COD)", type: "asset", group: "Receivables" },
  { code: "1120", name: "Receivable from outlets", type: "asset", group: "Receivables" },
  { code: "1130", name: "Other receivables", type: "asset", group: "Receivables" },
  { code: "1200", name: "Inventory (stock)", type: "asset", group: "Inventory" },
  { code: "1300", name: "Advances to suppliers", type: "asset", group: "Advances & deposits" },
  { code: "1310", name: "Staff advances", type: "asset", group: "Advances & deposits" },
  { code: "1320", name: "Security deposits (rent etc.)", type: "asset", group: "Advances & deposits" },
  { code: "1510", name: "Equipment & machinery", type: "asset", kind: "fixed", cf: "investing", group: "Fixed assets" },
  { code: "1520", name: "Furniture & shop fit-out", type: "asset", kind: "fixed", cf: "investing", group: "Fixed assets" },
  { code: "1530", name: "Computers & phones", type: "asset", kind: "fixed", cf: "investing", group: "Fixed assets" },
  // Liabilities
  { code: "2010", name: "Payable to suppliers", type: "liability", group: "Payables" },
  { code: "2020", name: "Salaries payable", type: "liability", group: "Payables" },
  { code: "2030", name: "Other payables", type: "liability", group: "Payables" },
  { code: "2100", name: "Customer advances (pre-orders)", type: "liability", group: "Customer advances" },
  // Loans are created one by one (each loan is its own account under 2200).
  // Equity
  { code: "3010", name: "Owner's capital", type: "equity", cf: "financing", group: "Equity" },
  { code: "3020", name: "Owner's drawings", type: "equity", cf: "financing", group: "Equity" },
  { code: "3900", name: "Opening balance equity", type: "equity", cf: "financing", group: "Equity" },
  // Income
  { code: "4010", name: "Online sales (COD & prepaid)", type: "income", group: "Sales" },
  { code: "4020", name: "Outlet sales", type: "income", group: "Sales" },
  { code: "4030", name: "Delivery charges collected", type: "income", group: "Sales" },
  { code: "4090", name: "Other income", type: "income", group: "Other income" },
  // Cost of sales
  { code: "5010", name: "Product purchases / production", type: "expense", group: "Cost of sales" },
  { code: "5020", name: "Courier & delivery charges", type: "expense", group: "Cost of sales" },
  { code: "5030", name: "COD & payment gateway charges", type: "expense", group: "Cost of sales" },
  { code: "5040", name: "Packaging", type: "expense", group: "Cost of sales" },
  { code: "5050", name: "Import, freight & customs", type: "expense", group: "Cost of sales" },
  // Operating expenses
  { code: "6010", name: "Meta / Facebook ads", type: "expense", group: "Marketing" },
  { code: "6020", name: "Other marketing (influencers, shoots, printing)", type: "expense", group: "Marketing" },
  { code: "6110", name: "Salaries & wages", type: "expense", group: "People" },
  { code: "6120", name: "Bonuses & commissions", type: "expense", group: "People" },
  { code: "6210", name: "Rent (office, warehouse, outlets)", type: "expense", group: "Premises" },
  { code: "6220", name: "Electricity, water & internet", type: "expense", group: "Premises" },
  { code: "6310", name: "Software & subscriptions", type: "expense", group: "Office" },
  { code: "6320", name: "Office supplies & conveyance", type: "expense", group: "Office" },
  { code: "6330", name: "Repairs & maintenance", type: "expense", group: "Office" },
  { code: "6410", name: "Bank & bKash charges", type: "expense", group: "Finance costs" },
  { code: "6420", name: "Loan interest", type: "expense", group: "Finance costs" },
  { code: "6510", name: "Customer refunds & returns cost", type: "expense", group: "Other expenses" },
  { code: "6900", name: "Miscellaneous expenses", type: "expense", group: "Other expenses" },
]

export const LOAN_PARENT_CODE = "2200"

/** Cash-flow section when this account is the counterpart of cash. Loans and equity = financing, fixed assets = investing. */
export function cfSectionOf(a: { type: AccType; kind?: string; cf?: string }): CfSection {
  if (a.cf === "operating" || a.cf === "investing" || a.cf === "financing") return a.cf
  if (a.kind === "loan" || a.type === "equity") return "financing"
  if (a.kind === "fixed") return "investing"
  return "operating"
}

export const isCashKind = (k?: string) => k === "cash" || k === "bank" || k === "mobile"

/** 1,234.50 → 123450 poisha. Rejects more than 2 decimals and negatives. */
export function toPoisha(taka: number): number {
  if (!Number.isFinite(taka) || taka < 0) throw new Error("Amount must be zero or more")
  const p = Math.round(taka * 100)
  if (Math.abs(p - taka * 100) > 0.001) throw new Error("Use at most 2 decimals (poisha)")
  return p
}
export const fromPoisha = (p: number) => p / 100

/** ৳1,23,456.50 — Bangladeshi grouping, poisha shown only when not zero. */
export function bdt(poisha: number) {
  const neg = poisha < 0
  const abs = Math.abs(poisha)
  const t = Math.floor(abs / 100), ps = abs % 100
  const s = t.toLocaleString("en-IN") + (ps ? "." + String(ps).padStart(2, "0") : "")
  return (neg ? "−৳" : "৳") + s
}

export const JOURNAL_TYPE_LABEL: Record<string, string> = {
  receipt: "Money in",
  payment: "Money out",
  transfer: "Transfer",
  journal: "Journal",
  loan: "Loan received",
  opening: "Opening balance",
  reversal: "Void (reversal)",
}

/** Accounting dates are Bangladesh calendar days, "YYYY-MM-DD". */
export const isDay = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d + "T00:00:00Z"))
export const bdToday = (now = Date.now()) => new Date(now + 6 * 3600000).toISOString().slice(0, 10)

// ---------------------------------------------------------------- money-flow buckets (at-a-glance dashboard)
// Every cash movement is put in one plain-language bucket by the account on the other side of the entry.
// "Healthy" ranges are rules of thumb for a Bangladeshi D2C footwear brand selling COD through Meta ads,
// shown as % of sales collected in the same period. They are guides for decisions, not law.

export type BucketKey =
  | "sales" | "loanIn" | "ownerIn" | "otherIn"
  | "stock" | "delivery" | "ads" | "people" | "premises" | "running" | "refunds"
  | "loanOut" | "owner" | "otherBiz" | "assets" | "unrecorded"

export const BUCKETS: Record<BucketKey, { label: string; dir: "in" | "out"; color: string; max?: number; hint: string }> = {
  sales: { label: "Sales collected", dir: "in", color: "#16a34a", hint: "Pathao COD, SSLCommerz, bKash, outlets" },
  loanIn: { label: "Loans taken", dir: "in", color: "#f59e0b", hint: "Borrowed money — must be repaid" },
  ownerIn: { label: "Owner money in", dir: "in", color: "#0ea5e9", hint: "Capital put in by owners" },
  otherIn: { label: "Other money in", dir: "in", color: "#94a3b8", hint: "Anything else" },
  stock: { label: "Products & stock", dir: "out", color: "#2563eb", max: 45, hint: "Purchases, production, freight, packaging" },
  delivery: { label: "Delivery & COD fees", dir: "out", color: "#06b6d4", max: 8, hint: "Courier and payment charges" },
  ads: { label: "Ads & marketing", dir: "out", color: "#8b5cf6", max: 20, hint: "Meta ads (Card-7720), influencers, shoots" },
  people: { label: "Salaries & people", dir: "out", color: "#ec4899", max: 12, hint: "Salaries, bonuses, commissions" },
  premises: { label: "Rent & utilities", dir: "out", color: "#f97316", max: 7, hint: "Office, warehouse, outlet rent, power, internet" },
  running: { label: "Office & running costs", dir: "out", color: "#64748b", max: 5, hint: "Software, transport, supplies, repairs, bank fees" },
  refunds: { label: "Customer refunds", dir: "out", color: "#eab308", max: 2, hint: "Money returned to customers" },
  loanOut: { label: "Loan repayments & interest", dir: "out", color: "#dc2626", max: 10, hint: "Paying back lenders" },
  owner: { label: "Owner / personal", dir: "out", color: "#a855f7", max: 3, hint: "Family & personal spending from business money" },
  otherBiz: { label: "Other businesses (Amazon etc.)", dir: "out", color: "#14b8a6", max: 2, hint: "Business money used for other ventures" },
  assets: { label: "Deposits & equipment", dir: "out", color: "#0f766e", hint: "Rent advances, FDR, computers — still owned" },
  unrecorded: { label: "Unrecorded (no WhatsApp entry)", dir: "out", color: "#111827", max: 0, hint: "Left the bank with no record — must be explained" },
}

/** Which bucket an account's cash movement belongs to. `inflow` = money came in. */
export function bucketOf(a: { code: string; type: string; kind?: string }, inflow: boolean): BucketKey {
  const c = a.code
  if (inflow) {
    if (a.type === "income") return "sales"
    if (a.kind === "loan") return "loanIn"
    if (a.type === "equity") return "ownerIn"
    return "otherIn"
  }
  if (c === "6990") return "unrecorded"
  if (a.kind === "loan" || c === "6420") return "loanOut"
  if (c === "3020") return "owner"
  if (c === "1600") return "otherBiz"
  if (["5010", "5040", "5050", "1200", "1300", "2010"].includes(c)) return "stock"
  if (["5020", "5030"].includes(c)) return "delivery"
  if (["6010", "6020"].includes(c)) return "ads"
  if (["6110", "6120", "2020"].includes(c)) return "people"
  if (["6210", "6220"].includes(c)) return "premises"
  if (c === "6510") return "refunds"
  if (a.type === "asset") return "assets"
  if (a.type === "equity") return "owner"
  return "running"
}
