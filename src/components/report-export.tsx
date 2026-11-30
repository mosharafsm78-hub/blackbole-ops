// Turn any on-screen report into something to forward: a sharp PNG image, an A4 PDF, a phone share sheet
// (WhatsApp etc.) or a print. The report is captured with a branded BlackBole header and footer, always in the
// light theme and at a fixed width, so it looks the same whether it was saved on a phone or a laptop.
import { useRef, useState, type ReactNode } from "react"
import { Download, FileDown, Printer, Share2 } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

const WIDTH = 960

export type ReportMeta = { title: string; period: string; by: string; fileBase: string }

const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))

/** Wraps a report. Children render as usual; while exporting, the branded header/footer appear and the width is fixed. */
export function useReportSheet(meta: ReportMeta) {
  const ref = useRef<HTMLDivElement>(null)
  const [exporting, setExporting] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)

  async function capture(): Promise<{ png: string; w: number; h: number }> {
    const node = ref.current
    if (!node) throw new Error("Nothing to save yet")
    const html = document.documentElement
    const wasDark = html.classList.contains("dark")
    setExporting(true)
    if (wasDark) html.classList.remove("dark")
    try {
      await nextFrame()
      await new Promise((r) => setTimeout(r, 250)) // let charts finish drawing at the new width
      const { toPng } = await import("html-to-image")
      const opts = {
        pixelRatio: 2,
        backgroundColor: "#ffffff",
        cacheBust: true,
        filter: (n: HTMLElement) => !(n.classList && n.classList.contains("no-print")),
      }
      await toPng(node, opts) // first pass loads fonts and images; the second is clean
      const png = await toPng(node, opts)
      return { png, w: node.offsetWidth, h: node.offsetHeight }
    } finally {
      if (wasDark) html.classList.add("dark")
      setExporting(false)
    }
  }

  const run = (label: string, fn: () => Promise<void>) => async () => {
    if (busy) return
    setBusy(label)
    try { await fn() } catch (e) { toast.error(e instanceof Error ? e.message : "Could not save the report") } finally { setBusy(null) }
  }

  const saveImage = run("image", async () => {
    const { png } = await capture()
    download(png, `${meta.fileBase}.png`)
    toast.success("Image saved")
  })

  const savePdf = run("pdf", async () => {
    const { png, w, h } = await capture()
    const { jsPDF } = await import("jspdf")
    const pdf = new jsPDF({ unit: "pt", format: "a4", orientation: "portrait" })
    const pageW = pdf.internal.pageSize.getWidth(), pageH = pdf.internal.pageSize.getHeight()
    const margin = 24
    const imgW = pageW - margin * 2
    const imgH = (h / w) * imgW
    const usable = pageH - margin * 2
    let shown = 0
    // A long report flows onto more A4 pages: the same image is drawn shifted up page by page
    while (shown < imgH) {
      if (shown > 0) pdf.addPage()
      pdf.addImage(png, "PNG", margin, margin - shown, imgW, imgH, undefined, "FAST")
      // white bands keep the next page's slice out of the margins
      pdf.setFillColor(255, 255, 255)
      pdf.rect(0, 0, pageW, margin, "F")
      pdf.rect(0, pageH - margin, pageW, margin, "F")
      shown += usable
    }
    pdf.save(`${meta.fileBase}.pdf`)
    toast.success("PDF saved")
  })

  const canShareFiles = typeof navigator !== "undefined" && typeof navigator.canShare === "function"
  const share = run("share", async () => {
    const { png } = await capture()
    const blob = await (await fetch(png)).blob()
    const file = new File([blob], `${meta.fileBase}.png`, { type: "image/png" })
    if (canShareFiles && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: `BlackBole — ${meta.title}`, text: `${meta.title} · ${meta.period}` }) } catch (e) { if ((e as Error).name !== "AbortError") throw e }
    } else {
      download(png, `${meta.fileBase}.png`)
      toast.success("Sharing isn't available on this device — the image was saved instead")
    }
  })

  const toolbar = (
    <div className="flex flex-wrap items-center gap-1 no-print" data-testid="report-export">
      <Button size="sm" variant="outline" onClick={share} disabled={!!busy} title="Send the report as an image (WhatsApp etc.)"><Share2 /> {busy === "share" ? "Preparing…" : "Share"}</Button>
      <Button size="sm" variant="outline" onClick={saveImage} disabled={!!busy}><Download /> {busy === "image" ? "Saving…" : "Image"}</Button>
      <Button size="sm" variant="outline" onClick={savePdf} disabled={!!busy}><FileDown /> {busy === "pdf" ? "Saving…" : "PDF"}</Button>
      <Button size="sm" variant="ghost" onClick={() => window.print()} disabled={!!busy}><Printer /> Print</Button>
    </div>
  )

  return { toolbar, ref, exporting, meta }

}

/** The report area. Pass the object returned by useReportSheet. Children keep their state across exports. */
export function ReportSheet({ sheet, children }: { sheet: ReturnType<typeof useReportSheet>; children: ReactNode }) {
  const { ref, exporting, meta } = sheet
  return (
    <div ref={ref} className={cn(exporting && "bg-white p-8 text-foreground")} style={exporting ? { width: WIDTH } : undefined}>
      <div className={cn("mb-5 items-center justify-between gap-4 border-b-2 border-black pb-3", exporting ? "flex" : "hidden print:flex")}>
        <div className="flex items-center gap-3">
          <img src="/blackbole-logo.png" alt="" className="h-10 w-10 rounded-md object-contain" />
          <div>
            <div className="text-lg font-extrabold tracking-tight">BlackBole</div>
            <div className="text-xs text-muted-foreground">Accounts book</div>
          </div>
        </div>
        <div className="text-right">
          <div className="text-xl font-bold">{meta.title}</div>
          <div className="text-sm text-muted-foreground">{meta.period}</div>
        </div>
      </div>
      {children}
      <div className={cn("mt-5 justify-between border-t pt-2 text-xs text-muted-foreground", exporting ? "flex" : "hidden print:flex")}>
        <span>All figures in Bangladeshi Taka (৳)</span>
        <span>Prepared {new Date().toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })} · {meta.by} · BlackBole Ops</span>
      </div>
    </div>
  )
}

function download(dataUrl: string, name: string) {
  const a = document.createElement("a")
  a.href = dataUrl
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
}
