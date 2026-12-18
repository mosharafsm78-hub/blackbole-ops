import { useEffect, useMemo, useState } from "react"
import { createFileRoute } from "@tanstack/react-router"
import { useMutation, useQuery } from "convex/react"
import { toast } from "sonner"
import { api } from "@/convex/_generated/api"
import type { Id } from "@/convex/_generated/dataModel"
import { Guard, useCan } from "@/components/app-shell"
import { Empty, Loading, PageHeader, Stat } from "@/components/bits"
import { InventoryReport } from "@/components/inventory-report"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { dateTime, errMsg, taka } from "@/lib/format"
import { cn } from "@/lib/utils"
import { whTone } from "@/lib/warehouse"

export const Route = createFileRoute("/_app/inventory")({
  component: () => (
    <Guard perm="orders.view">
      <InventoryPage />
    </Guard>
  ),
})

function InventoryPage() {
  const can = useCan()
  const locations = useQuery(api.team.listLocations)
  const [loc, setLoc] = useState<string>("all")
  const [tab, setTab] = useState("stock")
  const [q, setQ] = useState("")
  const [only, setOnly] = useState<"all" | "low" | "short">("all")
  const [adjust, setAdjust] = useState<{ variantId: Id<"variants">; label: string } | null>(null)
  const [move, setMove] = useState<{ variantId: Id<"variants">; label: string; fromId?: Id<"locations"> } | null>(null)
  // The page used to draw all ~5,000 sizes at once, which made it very slow. Draw the first batch; search and the
  // filters still look through everything, and "Show more" adds the rest.
  const [shown, setShown] = useState(150)
  useEffect(() => { setShown(150) }, [q, only, loc])
  // The page used to download all ~5,300 sizes (2.3 MB) on every open. Now it opens with the first 150 rows only
  // (one small answer shared by everyone). The full, slimmer list loads only when someone searches, filters or asks
  // for more; after that, search and filters work in the browser as before, instantly.
  const locationId = loc === "all" ? undefined : (loc as Id<"locations">)
  const wantsAll = q.trim() !== "" || only !== "all" || shown > 150
  const page = useQuery(api.catalog.inventory, wantsAll ? "skip" : { locationId, limit: 150 })
  const full = useQuery(api.catalog.inventory, wantsAll ? { locationId } : "skip")
  const [lastTotals, setLastTotals] = useState<{ loc: string; totals: NonNullable<typeof page>["totals"] } | null>(null)
  const latest = (wantsAll ? full : page) ?? null
  useEffect(() => { if (latest) setLastTotals({ loc, totals: latest.totals }) }, [latest, loc])
  const totals = latest?.totals ?? (lastTotals && lastTotals.loc === loc ? lastTotals.totals : undefined)
  const loadingRows = wantsAll ? full === undefined : page === undefined
  // Movements load only when that tab is opened.
  const logs = useQuery(api.catalog.stockLogs, tab === "logs" ? { locationId } : "skip")
  const filtered = useMemo(() => {
    if (!wantsAll) return page?.rows ?? []
    if (!full) return []
    const t = q.trim().toLowerCase()
    return full.rows
      .filter((r) => !t || r.sku.toLowerCase().includes(t) || `${r.productName} ${r.title}`.toLowerCase().includes(t))
      .filter((r) => only === "all" || (only === "low" ? r.available >= 0 && r.available <= 2 : r.available < 0))
  }, [wantsAll, page, full, q, only])
  const count = wantsAll ? filtered.length : page?.count ?? 0
  const rows = filtered.slice(0, shown)

  return (
    <div>
      <PageHeader title="Inventory" sub="Available = ready to sell. Processing = reserved by approved orders. In transit = with the courier.">
        <Select value={loc} onValueChange={setLoc}>
          <SelectTrigger size="sm" className="w-52"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All warehouses &amp; outlets</SelectItem>
            {locations?.map((l) => <SelectItem key={l._id} value={l._id}>{l.name}</SelectItem>)}
          </SelectContent>
        </Select>
        <ClearDeleted />
      </PageHeader>
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList className="mb-3">
          <TabsTrigger value="stock">Stock</TabsTrigger>
          <TabsTrigger value="report">Report</TabsTrigger>
          <TabsTrigger value="where">Where is it?</TabsTrigger>
          <TabsTrigger value="logs">Movements</TabsTrigger>
        </TabsList>
        <TabsContent value="stock">
          {totals === undefined || latest === null && !loadingRows ? <Loading /> : (
            <>
              <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
                <Stat label="Available units" value={totals.available} />
                <Stat label="Shortage" value={totals.shortage} tone={totals.shortage ? "red" : undefined} hint="approved beyond stock" />
                <Stat label="Processing" value={totals.processing} />
                <Stat label="In transit" value={totals.inTransit} />
                <Stat label="Stock value (MRP)" value={taka(totals.stockValue)} />
                <Stat label="Stock cost" value={taka(totals.costValue)} />
              </div>
              <div className="mb-3 flex flex-wrap gap-2">
                <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search SKU or product" className="max-w-xs" />
                {(["all", "low", "short"] as const).map((k) => (
                  <Button key={k} size="sm" variant={only === k ? "default" : "outline"} onClick={() => setOnly(k)}>
                    {k === "all" ? "All" : k === "low" ? "Low (0–2)" : "Shortage"}
                  </Button>
                ))}
              </div>
              {loadingRows ? <Loading /> : rows.length === 0 ? <Empty title="Nothing to show">Add products, then record goods with Stock in.</Empty> : (
                <div className="overflow-x-auto rounded-lg border bg-card">
                  <table className="w-full text-sm">
                    <thead className="border-b bg-muted/40 text-left text-xs text-muted-foreground">
                      <tr>
                        <th className="p-3 font-medium">SKU</th><th className="p-3 font-medium">Product</th><th className="p-3 font-medium">Warehouse</th>
                        <th className="p-3 text-right font-medium">Available</th><th className="p-3 text-right font-medium">Processing</th>
                        <th className="p-3 text-right font-medium">In transit</th><th className="p-3 text-right font-medium">Returning</th>
                        <th className="p-3 text-right font-medium">Damaged</th><th className="p-3 text-right font-medium">Value</th><th className="p-3" />
                      </tr>
                    </thead>
                    <tbody className="divide-y">
                      {rows.map((r) => (
                        <tr key={r._id} className="hover:bg-muted/30">
                          <td className="p-3 font-mono text-xs">{r.sku}</td>
                          <td className="p-3">{r.productName} <span className="text-muted-foreground">· {r.title}</span></td>
                          <td className="p-3">
                            <div className="flex flex-wrap gap-1">
                              {r.wh.length === 0 ? <span className="text-xs text-muted-foreground">—</span> : r.wh.map((w) => (
                                <span key={w.name} className={cn("whitespace-nowrap rounded-md px-1.5 py-0.5 text-[11px] font-semibold", whTone(w.name))}>{w.name}{r.wh.length > 1 || loc === "all" ? ` · ${w.available}` : ""}</span>
                              ))}
                            </div>
                          </td>
                          <td className={cn("p-3 text-right font-semibold tabular-nums", r.available < 0 ? "text-tone-red" : r.available <= 2 ? "text-tone-amber" : "")}>
                            {r.available}
                            {r.fake > 0 && <div className="text-xs font-normal text-muted-foreground">{r.fake} fake</div>}
                          </td>
                          <td className="p-3 text-right tabular-nums">{r.processing}</td>
                          <td className="p-3 text-right tabular-nums">{r.inTransit}</td>
                          <td className="p-3 text-right tabular-nums">{r.returning}</td>
                          <td className="p-3 text-right tabular-nums">{r.damaged}</td>
                          <td className="p-3 text-right tabular-nums">{taka(Math.max(0, r.stockValue))}</td>
                          <td className="p-3 text-right">
                            {can("inventory.adjust") && loc !== "all" && (
                              <Button variant="ghost" size="xs" onClick={() => setAdjust({ variantId: r._id, label: `${r.sku} — ${r.productName} ${r.title}` })}>Adjust</Button>
                            )}
                            {can("inventory.receive") && (
                              <Button variant="ghost" size="xs" onClick={() => setMove({ variantId: r._id, label: `${r.sku} — ${r.productName} ${r.title}`, fromId: loc === "all" ? undefined : (loc as Id<"locations">) })}>Move</Button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {count > shown && (
                <div className="mt-3 flex items-center gap-3 text-sm text-muted-foreground" data-testid="inventory-show-more">
                  <span>Showing {shown} of {count}. Search above to find a size.</span>
                  <Button size="sm" variant="outline" onClick={() => setShown((n) => n + 300)}>Show 300 more</Button>
                  <Button size="sm" variant="outline" onClick={() => setShown(count)}>Show all</Button>
                </div>
              )}
              {can("inventory.adjust") && loc === "all" &&<p className="mt-2 text-xs text-muted-foreground">Pick a warehouse above to adjust stock.</p>}
            </>
          )}
        </TabsContent>
        <TabsContent value="where"><WhereIsIt onMove={(variantId, label, fromId) => setMove({ variantId, label, fromId })} canMove={can("inventory.receive")} /></TabsContent>
        <TabsContent value="report">
          <InventoryReport />
        </TabsContent>
        <TabsContent value="logs">
          {!logs ? <Loading /> : logs.length === 0 ? <Empty title="No stock movements yet" /> : (
            <div className="overflow-x-auto rounded-lg border bg-card">
              <table className="w-full text-sm">
                <thead className="border-b bg-muted/40 text-left text-xs text-muted-foreground">
                  <tr><th className="p-3 font-medium">When</th><th className="p-3 font-medium">SKU</th><th className="p-3 font-medium">Warehouse</th><th className="p-3 font-medium">Bucket</th><th className="p-3 text-right font-medium">Change</th><th className="p-3 font-medium">Reason</th><th className="p-3 font-medium">By</th></tr>
                </thead>
                <tbody className="divide-y">
                  {logs.map((l) => (
                    <tr key={l._id}>
                      <td className="whitespace-nowrap p-3 text-xs">{dateTime(l.at)}</td>
                      <td className="p-3 font-mono text-xs">{l.sku}</td>
                      <td className="p-3 text-xs"><span className={cn("whitespace-nowrap rounded-md px-1.5 py-0.5 font-semibold", whTone(l.locationName))}>{l.locationName}</span></td>
                      <td className="p-3 text-xs">{l.bucket}</td>
                      <td className={cn("p-3 text-right font-medium tabular-nums", l.change > 0 ? "text-tone-green" : "text-tone-red")}>{l.change > 0 ? `+${l.change}` : l.change}</td>
                      <td className="p-3 text-xs">{l.reason}{l.note ? ` — ${l.note}` : ""}</td>
                      <td className="p-3 text-xs">{l.byName}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </TabsContent>
      </Tabs>
      {move && <MoveDialog target={move} onClose={() => setMove(null)} />}
      {adjust && loc !== "all" && <AdjustDialog target={adjust} locationId={loc as Id<"locations">} onClose={() => setAdjust(null)} />}
    </div>
  )
}

function MoveDialog({ target, onClose }: { target: { variantId: Id<"variants">; label: string; fromId?: Id<"locations"> }; onClose: () => void }) {
  const moveStock = useMutation(api.outlets.moveStock)
  const locations = (useQuery(api.team.listLocations) ?? []).filter((l) => l.active)
  const [fromId, setFrom] = useState<string>(target.fromId ?? "")
  const [toId, setTo] = useState<string>("")
  const [qty, setQty] = useState(1)
  const [note, setNote] = useState("")
  const [busy, setBusy] = useState(false)
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader><DialogTitle>Move stock</DialogTitle></DialogHeader>
        <p className="text-sm text-muted-foreground">{target.label}</p>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5"><Label>From</Label>
            <Select value={fromId} onValueChange={setFrom}><SelectTrigger className="w-full"><SelectValue placeholder="Select" /></SelectTrigger>
              <SelectContent>{locations.map((l) => <SelectItem key={l._id} value={l._id}>{l.name}</SelectItem>)}</SelectContent></Select></div>
          <div className="space-y-1.5"><Label>To</Label>
            <Select value={toId} onValueChange={setTo}><SelectTrigger className="w-full"><SelectValue placeholder="Select" /></SelectTrigger>
              <SelectContent>{locations.filter((l) => l._id !== fromId).map((l) => <SelectItem key={l._id} value={l._id}>{l.name}</SelectItem>)}</SelectContent></Select></div>
          <div className="space-y-1.5"><Label>Pairs</Label><Input type="number" min={1} value={qty} onChange={(e) => setQty(Math.max(1, Math.floor(Number(e.target.value) || 1)))} /></div>
          <div className="space-y-1.5"><Label>Note (optional)</Label><Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Brought back for online order" /></div>
        </div>
        <DialogFooter>
          <Button disabled={busy || !fromId || !toId} onClick={async () => {
            setBusy(true)
            try { await moveStock({ variantId: target.variantId, fromId: fromId as Id<"locations">, toId: toId as Id<"locations">, qty, note: note || undefined }); toast.success(`${qty} pair${qty > 1 ? "s" : ""} moved`); onClose() } catch (e) { toast.error(errMsg(e)) } finally { setBusy(false) }
          }}>Move</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** Search a shoe and see how many pairs sit at every warehouse and outlet. */
function WhereIsIt({ onMove, canMove }: { onMove: (variantId: Id<"variants">, label: string, fromId?: Id<"locations">) => void; canMove: boolean }) {
  const [q, setQ] = useState("")
  const rows = useQuery(api.outlets.whereIs, { q })
  const grouped = useMemo(() => {
    const m = new Map<string, NonNullable<typeof rows>>()
    for (const r of rows ?? []) m.set(r.product, [...(m.get(r.product) ?? []), r])
    return [...m.entries()]
  }, [rows])
  return (
    <div className="space-y-3">
      <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Type a shoe name or SKU, e.g. Cap-Toe Boot" className="max-w-md" data-testid="whereis-search" />
      {q.trim().length < 2 ? <p className="text-sm text-muted-foreground">Shows every size and how many pairs are at each warehouse and outlet.</p>
        : rows === undefined ? <Loading /> : grouped.length === 0 ? <Empty title="No shoe found" /> : grouped.map(([name, list]) => (
          <div key={name} className="overflow-x-auto rounded-lg border bg-card">
            <div className="border-b bg-muted/40 p-2.5 text-sm font-semibold">{name}</div>
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-muted-foreground"><tr><th className="p-2 font-medium">Size</th>{list[0].at.map((l) => <th key={l.locationId} className="p-2 text-right font-medium">{l.name}{l.outlet ? " (outlet)" : ""}</th>)}<th className="p-2" /></tr></thead>
              <tbody className="divide-y">
                {list.map((r) => (
                  <tr key={r.variantId}>
                    <td className="p-2 font-medium">{r.size}<div className="font-mono text-[11px] text-muted-foreground">{r.sku}</div></td>
                    {r.at.map((l) => <td key={l.locationId} className={cn("p-2 text-right tabular-nums", l.available ? "font-semibold" : "text-muted-foreground")}>{l.available}</td>)}
                    <td className="p-2 text-right">{canMove && <Button variant="ghost" size="xs" onClick={() => onMove(r.variantId, `${r.sku} — ${r.product} ${r.size}`)}>Move</Button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
    </div>
  )
}

function AdjustDialog({ target, locationId, onClose }: { target: { variantId: Id<"variants">; label: string }; locationId: Id<"locations">; onClose: () => void }) {
  const adjustStock = useMutation(api.catalog.adjustStock)
  const [bucket, setBucket] = useState<"available" | "damaged">("available")
  const [change, setChange] = useState(0)
  const [note, setNote] = useState("")
  const [busy, setBusy] = useState(false)
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader><DialogTitle>Adjust stock</DialogTitle></DialogHeader>
        <p className="text-sm text-muted-foreground">{target.label}</p>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label>Bucket</Label>
            <Select value={bucket} onValueChange={(v) => setBucket(v as "available" | "damaged")}>
              <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
              <SelectContent><SelectItem value="available">Available</SelectItem><SelectItem value="damaged">Damaged</SelectItem></SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5"><Label>Change (+ add, − remove)</Label><Input type="number" value={change} onChange={(e) => setChange(Number(e.target.value) || 0)} /></div>
          <div className="space-y-1.5 sm:col-span-2"><Label>Reason</Label><Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Stock count correction, found 2 pairs" /></div>
        </div>
        <DialogFooter>
          <Button
            disabled={!change || !note.trim() || busy}
            onClick={async () => {
              if (busy) return
              setBusy(true)
              try { await adjustStock({ variantId: target.variantId, locationId, bucket, change, note }); toast.success("Stock adjusted"); onClose() } catch (e) { toast.error(errMsg(e)); setBusy(false) }
            }}
          >
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}


/** Really removes every size that was deleted earlier and holds no stock (they only clutter this list). */
function ClearDeleted() {
  const can = useCan()
  const canDelete = can("products.manage")
  const purge = useMutation(api.stockCheck.purgeRetired)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  if (!canDelete) return null
  const go = async () => {
    setBusy(true)
    try {
      let total = 0, kept = 0
      for (let i = 0; i < 20; i++) { const r = await purge({}); total += r.purged; kept = r.kept; if (!r.more) break }
      toast.success(`Removed ${total} deleted SKU${total === 1 ? "" : "s"} for good${kept ? ` (${kept} still hold stock, kept)` : ""}`)
    } catch (e) { toast.error(errMsg(e)) } finally { setBusy(false); setOpen(false) }
  }
  return (
    <>
      <Button size="sm" variant="outline" data-testid="clear-deleted" onClick={() => setOpen(true)}>Clear deleted SKUs</Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove all deleted SKUs for good?</AlertDialogTitle>
            <AlertDialogDescription>Every size that was deleted earlier (including the “-DELETED” ones) and has no stock is removed from the system permanently. It can't be brought back. Sizes that still hold stock are kept.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction disabled={busy} onClick={(e) => { e.preventDefault(); void go() }}>{busy ? "Removing…" : "Remove them"}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
