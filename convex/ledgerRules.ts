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
