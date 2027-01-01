import { useState } from "react"
import { Link } from "@tanstack/react-router"
import { useAction, useMutation, useQuery } from "convex/react"
import { toast } from "sonner"
import { api } from "@/convex/_generated/api"
import { Loading, Pill } from "@/components/bits"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { dateTime, errMsg } from "@/lib/format"

const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : "–")

/** Settings → TikTok leads: TikTok COD form leads become Pending orders (convex/tiktokLeads.ts). */
export function TikTokLeadsSettings() {
  const d = useQuery(api.tiktokLeads.overview)
  const save = useMutation(api.tiktokLeads.save)
  const runNow = useAction(api.tiktokLeads.runNow)
  const [token, setToken] = useState("")
  const [adv, setAdv] = useState<string | null>(null)
  const [wh, setWh] = useState<string | null>(null)
  const [on, setOn] = useState<boolean | null>(null)
  const [forms, setForms] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  if (d === undefined) return <Loading />
  if (!d) return null
  const t = d.totals
  const sku = (id: string, cur: string) => forms[id] ?? cur
  return (
    <div className="space-y-4">
      <section className="rounded-lg border bg-card p-5" data-testid="tiktok-leads">
        <h2 className="text-base font-semibold">TikTok leads</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Every 15 minutes Ops reads the TikTok COD form leads and places each new one as a Pending order, tagged TikTok, with a note to call before approving.
          A number that already has an order from the last 5 days is skipped.{" "}
          {d.hasToken ? <Pill tone="green">Token saved</Pill> : <Pill tone="amber">No token yet</Pill>}{" "}
          {d.enabled ? <Pill tone="green">On</Pill> : <Pill tone="gray">Off</Pill>}
        </p>

        <div className="mt-4 grid gap-1 text-sm" data-testid="tiktok-success">
          <div><b>{t.total}</b> TikTok lead orders · <b>{t.confirmed}</b> confirmed ({pct(t.confirmed, t.total - t.waiting)}) · {t.cancelled} cancelled · {t.waiting} waiting</div>
          <div className="text-muted-foreground">Of confirmed: {t.delivered} delivered · {t.returned} returned · {t.onTheWay} on the way · delivery rate {pct(t.delivered, t.delivered + t.returned)}</div>
          {d.campaigns.length > 1 && (
            <ul className="mt-1 text-xs text-muted-foreground">
              {d.campaigns.map((c) => <li key={c.name}>{c.name}: {c.total} orders · {c.confirmed} confirmed · {c.cancelled} cancelled · {c.delivered} delivered · {c.returned} returned</li>)}
            </ul>
          )}
        </div>

        <div className="mt-3 text-sm" data-testid="tiktok-last-run">
          {d.run ? (d.run.ok
            ? <span className="text-muted-foreground">Last check {dateTime(d.run.at)}: {d.run.found} leads read, {d.run.created} new orders.</span>
            : <span className="text-tone-red">Last check {dateTime(d.run.at)} failed: {d.run.error}</span>)
            : <span className="text-muted-foreground">Not checked yet.</span>}
        </div>

        <div className="mt-4 grid max-w-xl gap-3">
          <label className="flex items-center gap-2 text-sm"><Switch checked={on ?? d.enabled} onCheckedChange={setOn} />Place TikTok leads as orders automatically</label>
          <div className="grid gap-1.5"><Label htmlFor="tt-token">TikTok Marketing API access token</Label>
            <Input id="tt-token" type="password" autoComplete="new-password" placeholder={d.hasToken ? "Saved – leave blank to keep" : "From TikTok for Business Developers → your app"} value={token} onChange={(e) => setToken(e.target.value)} /></div>
          <div className="grid gap-2 sm:grid-cols-2">
            <div className="grid gap-1.5"><Label htmlFor="tt-adv">TikTok ad account ID</Label><Input id="tt-adv" inputMode="numeric" value={adv ?? d.advertiserId} onChange={(e) => setAdv(e.target.value)} /></div>
            <div className="grid gap-1.5"><Label htmlFor="tt-wh">Ship from (warehouse name)</Label><Input id="tt-wh" value={wh ?? d.locationName} onChange={(e) => setWh(e.target.value)} /></div>
          </div>
          <div className="grid gap-2">
            <Label>Product for each form (SKU with {"{size}"})</Label>
            {d.forms.map((f) => (
              <div key={f.id} className="grid gap-1 sm:grid-cols-[1fr_1fr] sm:items-center">
                <span className="text-sm">{f.name}{!sku(f.id, f.skuPattern) && <Pill tone="amber" className="ml-2">Needs a product</Pill>}</span>
                <Input value={sku(f.id, f.skuPattern)} placeholder="BB-SN-ZFKM-OLIVE-{size}" onChange={(e) => setForms({ ...forms, [f.id]: e.target.value })} />
              </div>
            ))}
          </div>
          <div className="flex gap-2">
            <Button disabled={busy} onClick={async () => {
              setBusy(true)
              try {
                await save({ enabled: on ?? d.enabled, token: token.trim() || undefined, advertiserId: adv ?? d.advertiserId, locationName: wh ?? d.locationName,
                  forms: d.forms.map((f) => ({ id: f.id, name: f.name, skuPattern: sku(f.id, f.skuPattern) })) })
                setToken(""); toast.success("TikTok leads saved")
              } catch (e) { toast.error(errMsg(e)) } finally { setBusy(false) }
            }}>Save</Button>
            <Button variant="outline" disabled={busy || !d.hasToken} onClick={async () => {
              setBusy(true)
              try {
                const r = await runNow({})
                if (!r.ran) toast.message("Switched off or no token")
                else if (r.error) toast.error(r.error)
                else toast.success(`${r.found} leads read, ${r.created} new orders`)
              } catch (e) { toast.error(errMsg(e)) } finally { setBusy(false) }
            }}>Check now</Button>
          </div>
        </div>
      </section>

      <section className="rounded-lg border bg-card p-5">
        <h3 className="text-sm font-semibold">Latest leads</h3>
        {d.recent.length === 0 ? <p className="mt-2 text-sm text-muted-foreground">None yet.</p> : (
          <ul className="mt-2 divide-y text-sm" data-testid="tiktok-recent">
            {d.recent.map((r) => (
              <li key={r.leadId} className="flex flex-wrap items-center gap-2 py-1.5">
                <span className="w-32 text-xs text-muted-foreground">{dateTime(r.leadAt)}</span>
                <span className="min-w-40">{r.name} · {r.phone} · size {r.size || "–"}</span>
                <Pill tone={r.result === "ordered" ? "green" : r.result === "skipped" ? "gray" : "red"}>{r.result === "ordered" ? "Order placed" : r.result === "skipped" ? "Skipped" : "Needs a look"}</Pill>
                {r.orderId && r.invoiceNo && <Link to="/order" search={{ id: r.orderId }} className="text-xs underline">BB-{r.invoiceNo}</Link>}
                {r.reason && <span className="text-xs text-muted-foreground">{r.reason}</span>}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}
