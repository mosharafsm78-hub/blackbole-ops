import { useEffect, useMemo, useState } from "react"
import { createFileRoute } from "@tanstack/react-router"
import { useMutation, useQuery } from "convex/react"
import { ChevronDown, Plus, X } from "lucide-react"
import { toast } from "sonner"
import { api } from "@/convex/_generated/api"
import type { Id } from "@/convex/_generated/dataModel"
import { Guard } from "@/components/app-shell"
import { Empty, Loading, PageHeader } from "@/components/bits"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { dateTime, errMsg } from "@/lib/format"
import { cn } from "@/lib/utils"

export const Route = createFileRoute("/_app/requisitions")({
  component: () => (
    <Guard perm="orders.view">
      <RequisitionsPage />
    </Guard>
  ),
})

const TABS = [
  { k: "requested", label: "Waiting to be ordered" },
  { k: "ordered", label: "Ordered" },
  { k: "received", label: "Received" },
  { k: "cancelled", label: "Cancelled" },
  { k: "all", label: "All" },
]
const STATUS_LABEL: Record<string, string> = { requested: "Waiting to be ordered", ordered: "Ordered from supplier", received: "Received", cancelled: "Cancelled" }
const STATUS_CLS: Record<string, string> = { requested: "bg-tone-amber-bg text-tone-amber", ordered: "bg-tone-blue-bg text-tone-blue", received: "bg-tone-green-bg text-tone-green", cancelled: "bg-muted text-muted-foreground" }

function RequisitionsPage() {
  const [tab, setTab] = useState("requested")
  const [open, setOpen] = useState(false)
  const ov = useQuery(api.requisitions.overview)
  const rows = useQuery(api.requisitions.list, { status: tab })
  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <PageHeader title="Product requisition" sub="Fulfillment lists the products and pairs it needs. Saju and Mofazzal see it here, order from the supplier, and mark it ordered.">
        <Button onClick={() => setOpen(true)}><Plus className="mr-1 size-4" />New requisition</Button>
      </PageHeader>
      <div className="flex flex-wrap gap-1.5">
        {TABS.map((t) => {
          const n = t.k === "requested" ? ov?.counts.requested : 0
          return (
            <button key={t.k} onClick={() => setTab(t.k)} className={cn("rounded-full border px-3 py-1 text-sm font-medium", tab === t.k ? "border-foreground bg-foreground text-background" : "hover:bg-accent")}>
              {t.label}{n ? <span className="ml-1.5 rounded-full bg-tone-red px-1.5 text-[11px] text-white">{n}</span> : null}
            </button>
          )
        })}
      </div>
      {rows === undefined ? <Loading /> : rows.length === 0 ? <Empty title="Nothing here">{tab === "requested" ? "No requisition is waiting to be ordered." : "No requisitions in this list."}</Empty> : (
        <div className="space-y-3">{rows.map((r) => <ReqCard key={r._id} r={r} isBuyer={!!ov?.isBuyer} meId={ov?.meId as string | undefined} />)}</div>
      )}
      <NewRequisition open={open} onOpenChange={setOpen} />
    </div>
  )
}

type Row = NonNullable<ReturnType<typeof useQuery<typeof api.requisitions.list>>>[number]

function ReqCard({ r, isBuyer, meId }: { r: Row; isBuyer: boolean; meId?: string }) {
  const ordered = useMutation(api.requisitions.markOrdered)
  const received = useMutation(api.requisitions.markReceived)
  const cancel = useMutation(api.requisitions.cancel)
  const addNote = useMutation(api.requisitions.addNote)
  const [supplier, setSupplier] = useState("")
  const [eta, setEta] = useState("")
  const [note, setNote] = useState("")
  const [busy, setBusy] = useState(false)
  const run = async (f: () => Promise<unknown>, ok: string) => {
    setBusy(true)
    try { await f(); toast.success(ok) } catch (e) { toast.error(errMsg(e)) } finally { setBusy(false) }
  }
  const mine = meId === (r.fromStaffId as string)
  return (
    <div className="rounded-xl border bg-card p-4" data-testid="requisition-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="font-semibold">{r.code}</span>
          <span className={cn("rounded-full px-2 py-0.5 text-xs font-semibold", STATUS_CLS[r.status])}>{STATUS_LABEL[r.status] ?? r.status}</span>
          {r.urgency === "urgent" && <span className="rounded-full bg-tone-red-bg px-2 py-0.5 text-xs font-semibold text-tone-red">Urgent</span>}
        </div>
        <div className="text-xs text-muted-foreground">{r.fromName} · {dateTime(r.createdAt)}</div>
      </div>
      <div className="mt-2 text-sm font-medium">{r.pairs} pairs · {r.products} product{r.products === 1 ? "" : "s"}</div>
      <div className="mt-2 divide-y rounded-lg border">
        <div className="grid grid-cols-[1fr_4rem_4.5rem_4.5rem] gap-2 bg-muted/40 px-3 py-1.5 text-[11px] font-medium text-muted-foreground"><span>Product</span><span className="text-right">Size</span><span className="text-right">In hand*</span><span className="text-right">Pairs needed</span></div>
        {r.lines.map((l) => (
          <div key={l.variantId} className="grid grid-cols-[1fr_4rem_4.5rem_4.5rem] items-center gap-2 px-3 py-1.5 text-sm">
            <span className="flex min-w-0 items-center gap-2">{l.imageUrl ? <img src={l.imageUrl} alt="" className="size-8 rounded object-cover" /> : <span className="size-8 rounded bg-muted" />}<span className="truncate">{l.name}</span></span>
            <span className="text-right tabular-nums">{l.size}</span>
            <span className="text-right tabular-nums text-muted-foreground">{l.stockAtRequest ?? "—"}</span>
            <span className="text-right font-semibold tabular-nums">{l.qty}</span>
          </div>
        ))}
        <div className="grid grid-cols-[1fr_4rem_4.5rem_4.5rem] gap-2 bg-muted/30 px-3 py-1.5 text-sm font-semibold"><span>Total</span><span /><span /><span className="text-right tabular-nums">{r.pairs}</span></div>
      </div>
      <p className="mt-1 text-[11px] text-muted-foreground">*Real pairs in hand when it was sent (fake pairs not counted).</p>
      {r.note && <p className="mt-2 rounded-md bg-muted/40 p-2 text-sm"><span className="font-medium">Note:</span> {r.note}</p>}
      {r.status !== "requested" && r.orderedByName && <p className="mt-2 text-sm text-tone-blue">Ordered by {r.orderedByName}{r.orderedAt ? ` · ${dateTime(r.orderedAt)}` : ""}{r.supplierNote ? ` · ${r.supplierNote}` : ""}{r.eta ? ` · expected ${r.eta}` : ""}</p>}
      {r.status === "cancelled" && r.cancelledNote && <p className="mt-2 text-sm text-muted-foreground">Cancelled: {r.cancelledNote}</p>}
      {r.notes.length > 0 && <div className="mt-2 space-y-0.5 text-xs text-muted-foreground">{r.notes.map((n, i) => <div key={i}>{n.byName} · {dateTime(n.at)}: {n.text}</div>)}</div>}
      {r.status === "requested" && isBuyer && (
        <div className="mt-3 grid gap-2 border-t pt-3 sm:grid-cols-[1fr_9rem_auto]">
          <Input value={supplier} onChange={(e) => setSupplier(e.target.value)} placeholder="Supplier / order reference (optional)" />
          <Input value={eta} onChange={(e) => setEta(e.target.value)} placeholder="Expected date" />
          <Button disabled={busy} onClick={() => run(() => ordered({ id: r._id, supplierNote: supplier, eta }), `${r.code} marked ordered`)}>Mark ordered</Button>
        </div>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {r.status === "ordered" && <Button size="sm" disabled={busy} onClick={() => run(() => received({ id: r._id }), `${r.code} marked received`)}>Mark received</Button>}
        {(r.status === "requested" || r.status === "ordered") && (isBuyer || mine) && (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => { if (window.confirm(`Cancel ${r.code}?`)) void run(() => cancel({ id: r._id }), `${r.code} cancelled`) }}>Cancel</Button>
        )}
        {r.status !== "cancelled" && (
          <form className="flex min-w-0 flex-1 gap-2" onSubmit={(e) => { e.preventDefault(); if (note.trim()) void run(async () => { await addNote({ id: r._id, text: note }); setNote("") }, "Note added") }}>
            <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Add a note" className="h-8 min-w-0 flex-1 text-sm" />
            <Button size="sm" variant="outline" type="submit" disabled={busy || !note.trim()}>Add</Button>
          </form>
        )}
      </div>
    </div>
  )
}

type Picked = { variantId: string; productName: string; size: string; available: number; qty: number }

function NewRequisition({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const create = useMutation(api.requisitions.create)
  const [picked, setPicked] = useState<Picked[]>([])
  const [note, setNote] = useState("")
  const [urgent, setUrgent] = useState(false)
  const [busy, setBusy] = useState(false)
  useEffect(() => { if (!open) { setPicked([]); setNote(""); setUrgent(false) } }, [open])
  const total = picked.reduce((t, p) => t + p.qty, 0)
  const add = (rows: Picked[]) => setPicked((cur) => {
    const m = new Map(cur.map((p) => [p.variantId, p]))
    for (const r of rows) m.set(r.variantId, { ...r, qty: (m.get(r.variantId)?.qty ?? 0) + r.qty })
    return [...m.values()]
  })
  const send = async () => {
    setBusy(true)
    try {
      const out = await create({ lines: picked.map((p) => ({ variantId: p.variantId as Id<"variants">, qty: p.qty })), note, urgency: urgent ? "urgent" : "normal" })
      toast.success(`${out.code} sent to Saju and Mofazzal`)
      onOpenChange(false)
    } catch (e) { toast.error(errMsg(e)) } finally { setBusy(false) }
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[92vh] max-w-2xl overflow-y-auto">
        <DialogHeader><DialogTitle>New product requisition</DialogTitle></DialogHeader>
        <Picker onAdd={add} />
        {picked.length > 0 && (
          <div className="rounded-lg border">
            <div className="grid grid-cols-[1fr_3.5rem_6rem_2rem] gap-2 bg-muted/40 px-3 py-1.5 text-[11px] font-medium text-muted-foreground"><span>Your list</span><span className="text-right">In hand</span><span className="text-right">Pairs needed</span><span /></div>
            {picked.map((p) => (
              <div key={p.variantId} className="grid grid-cols-[1fr_3.5rem_6rem_2rem] items-center gap-2 border-t px-3 py-1.5 text-sm">
                <span className="truncate">{p.productName} · size {p.size}</span>
                <span className="text-right tabular-nums text-muted-foreground">{p.available}</span>
                <Input type="number" min={1} value={p.qty} onChange={(e) => setPicked((c) => c.map((x) => x.variantId === p.variantId ? { ...x, qty: Math.max(0, Math.floor(Number(e.target.value) || 0)) } : x))} className="h-8 text-right" />
                <button type="button" aria-label="Remove" onClick={() => setPicked((c) => c.filter((x) => x.variantId !== p.variantId))} className="text-muted-foreground hover:text-foreground"><X className="size-4" /></button>
              </div>
            ))}
            <div className="flex justify-between border-t bg-muted/30 px-3 py-1.5 text-sm font-semibold"><span>Total pairs</span><span className="tabular-nums">{total}</span></div>
          </div>
        )}
        <Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note for Saju and Mofazzal (optional): colour, supplier, deadline…" rows={2} />
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={urgent} onChange={(e) => setUrgent(e.target.checked)} />Urgent</label>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Close</Button>
          <Button disabled={busy || picked.length === 0 || picked.some((p) => p.qty <= 0)} onClick={send}>Send requisition</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** Search a product, open it, type the pairs needed for each size, add. */
function Picker({ onAdd }: { onAdd: (rows: Picked[]) => void }) {
  const [q, setQ] = useState("")
  const [debounced, setDebounced] = useState("")
  useEffect(() => { const t = setTimeout(() => setDebounced(q), 250); return () => clearTimeout(t) }, [q])
  const results = useQuery(api.catalog.searchVariants, { q: debounced })
  const [openId, setOpenId] = useState<string | null>(null)
  const [qty, setQty] = useState<Record<string, number>>({})
  const groups = useMemo(() => {
    const m = new Map<string, { id: string; name: string; imageUrl?: string; rows: NonNullable<typeof results> }>()
    for (const r of results ?? []) {
      const g = m.get(r.productId) ?? { id: r.productId, name: r.productName, imageUrl: r.imageUrl, rows: [] }
      g.rows.push(r); m.set(r.productId, g)
    }
    for (const g of m.values()) g.rows.sort((a, b) => a.title.localeCompare(b.title, undefined, { numeric: true }))
    return [...m.values()]
  }, [results])
  useEffect(() => { if (groups.length === 1) setOpenId(groups[0].id) }, [groups])
  return (
    <div className="space-y-2">
      <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search product name or SKU, e.g. Veyron" autoFocus />
      <div className="max-h-72 overflow-auto rounded-md border bg-card">
        {results === undefined && <div className="p-3 text-sm text-muted-foreground">Loading…</div>}
        {results?.length === 0 && <div className="p-3 text-sm text-muted-foreground">No products found.</div>}
        {groups.map((g) => {
          const isOpen = openId === g.id
          const sel = g.rows.filter((r) => (qty[r._id] || 0) > 0)
          return (
            <div key={g.id} className="border-b last:border-b-0">
              <button type="button" className="flex w-full items-center gap-3 p-2.5 text-left hover:bg-muted/40" onClick={() => setOpenId(isOpen ? null : g.id)}>
                {g.imageUrl ? <img src={g.imageUrl} alt="" className="size-10 rounded object-cover" /> : <div className="size-10 rounded bg-muted" />}
                <div className="min-w-0 flex-1"><div className="truncate text-sm font-medium">{g.name}</div><div className="text-xs text-muted-foreground">{g.rows.length} sizes</div></div>
                <ChevronDown className={cn("size-4 shrink-0 transition-transform", isOpen && "rotate-180")} />
              </button>
              {isOpen && (
                <div className="bg-muted/20 px-2.5 pb-3">
                  <div className="grid grid-cols-[1fr_4rem_6rem] gap-2 px-1 py-1.5 text-[11px] text-muted-foreground"><span>Size</span><span className="text-right">In stock</span><span className="text-right">Pairs needed</span></div>
                  {g.rows.map((r) => (
                    <div key={r._id} className="grid grid-cols-[1fr_4rem_6rem] items-center gap-2 px-1 py-1 text-sm">
                      <span>{r.title}</span><span className="text-right tabular-nums text-muted-foreground">{r.available}</span>
                      <Input type="number" min={0} value={qty[r._id] || ""} placeholder="0" onChange={(e) => setQty((c) => ({ ...c, [r._id]: Math.max(0, Math.floor(Number(e.target.value) || 0)) }))} className="h-8 text-right" />
                    </div>
                  ))}
                  <div className="mt-2 flex justify-end">
                    <Button size="sm" disabled={sel.length === 0} onClick={() => { onAdd(sel.map((r) => ({ variantId: r._id, productName: g.name, size: r.title, available: r.available, qty: qty[r._id] }))); setQty((c) => { const n = { ...c }; for (const r of sel) delete n[r._id]; return n }) }}>Add to list ({sel.reduce((t, r) => t + qty[r._id], 0)} pairs)</Button>
                  </div>
                </div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}
