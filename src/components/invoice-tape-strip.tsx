import { useEffect, useRef } from "react"
import JsBarcode from "jsbarcode"
import { invoice } from "@/lib/format"

/**
 * Tape strip invoice: 194 mm × 47 mm, so one run of the warehouse's ~56 mm packing tape covers the whole
 * invoice with ~4.5 mm to spare on each side (one tape run instead of two). Six strips per A4 sheet.
 */
export const TAPE_STRIP = { widthMm: 194, heightMm: 47, perPage: 6, pageTopMm: 7.5 } as const

/** The order fields the strip prints (a subset of orders.printData's rows). */
export type StripOrder = {
  invoiceNo: number
  invoiceCode?: string
  createdAt: number
  externalName?: string
  customerName: string
  phone: string
  address: string
  areaName?: string
  zoneName?: string
  cityName?: string
  isExchange?: boolean
  customerNote?: string
  due: number
  courier?: string
  deliveryPartnerName?: string
  consignmentId?: string
  deliveryFee: number
  discount: number
  total: number
  paidAmount: number
  items: { sku: string; name: string; attrs?: string; weightKg?: number; price: number; qty: number; discount: number }[]
}

const money = (n: number) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const longDate = (t: number) => new Date(t).toLocaleDateString("en-US", { timeZone: "Asia/Dhaka", month: "long", day: "numeric", year: "numeric" })

/** One invoice on a 47 mm tall strip: same facts as the full invoice, laid out in three columns plus an items row. */
export function TapeStrip({ o }: { o: StripOrder }) {
  const no = o.invoiceCode ?? invoice(o.invoiceNo)
  const discount = o.items.reduce((s, i) => s + i.discount, 0) + o.discount
  const sub = o.items.reduce((s, i) => s + i.price * i.qty, 0)
  const place = [o.areaName, o.zoneName, o.cityName].filter(Boolean).join(", ")
  const n = o.items.length
  const itemFont = n <= 2 ? "10px" : n <= 4 ? "8.5px" : "7px"
  return (
    <div className="px-[3mm] py-[2mm] text-[9px] leading-tight" data-testid="invoice">
      <div className="flex gap-[3mm]">
        {/* brand, barcode, invoice number */}
        <div className="flex w-[50mm] shrink-0 flex-col">
          <div className="text-[11px] font-black leading-none tracking-[0.2em]">BLACKBOLE</div>
          <StripBarcode value={no} />
          <div className="text-[12px] font-bold leading-none">{no}</div>
          <div className="mt-[0.5mm] text-[8px]">{longDate(o.createdAt)}{o.externalName ? <> · Web {o.externalName}</> : null}</div>
        </div>
        {/* customer */}
        <div className="min-w-0 flex-1 border-l border-neutral-300 pl-[3mm]">
          <div className="text-[7.5px] font-bold uppercase text-neutral-600">Bill To</div>
          <div className="truncate text-[11px] font-bold">{o.customerName}</div>
          <div className="text-[14px] font-bold leading-none">{o.phone}</div>
          <div className="mt-[0.5mm] line-clamp-3 text-[9.5px]">{o.address}{place ? `, ${place}` : ""}</div>
          {o.isExchange && <div className="text-[9px] font-bold">EXCHANGE — collect the old item</div>}
          {o.customerNote && <div className="line-clamp-1 text-[8.5px]"><b>Note:</b> {o.customerNote}</div>}
        </div>
        {/* what to collect, courier */}
        <div className="flex w-[54mm] shrink-0 flex-col items-end text-right">
          <div className="rounded bg-black px-[2mm] py-[0.8mm] text-[13px] font-bold leading-none text-white">Collect: BDT {money(o.due)}</div>
          <div className="mt-[1mm]">Delivery: <b>{o.courier === "pickup" ? "Store pickup" : o.deliveryPartnerName ?? "Pathao"}</b></div>
          {o.consignmentId ? <div className="font-bold">{o.consignmentId}</div> : null}
          <table className="mt-[1mm] border-collapse text-[7.5px] tabular-nums">
            <tbody>
              <tr><td className="pr-[1.5mm] text-neutral-600">Sub total</td><td>{money(sub)}</td><td className="pl-[2mm] pr-[1.5mm] text-neutral-600">Delivery</td><td>{money(o.deliveryFee)}</td></tr>
              <tr><td className="pr-[1.5mm] text-neutral-600">Discount</td><td>- {money(discount)}</td><td className="pl-[2mm] pr-[1.5mm] text-neutral-600">Paid</td><td>{money(o.paidAmount)}</td></tr>
              <tr className="font-bold"><td className="pr-[1.5mm]">Total</td><td>{money(o.total)}</td><td className="pl-[2mm] pr-[1.5mm]">Due</td><td>{money(o.due)}</td></tr>
            </tbody>
          </table>
        </div>
      </div>
      {/* items, one line each (smaller type when there are many) */}
      <div className="mt-[1mm] border-t border-neutral-300 pt-[0.8mm]" style={{ fontSize: itemFont }} data-testid="strip-items">
        {o.items.map((i, k) => (
          <div key={k} className="flex gap-[2mm] leading-tight">
            <span className="w-[4mm] shrink-0">{k + 1}.</span>
            <span className="min-w-0 flex-1 truncate font-medium">{i.name}{i.attrs ? ` - ${i.attrs}` : ""} <span className="font-normal text-neutral-600">({i.sku}{i.weightKg ? ` · ${i.weightKg} kg` : ""})</span></span>
            <span className="shrink-0 tabular-nums">{money(i.price)} × {i.qty} = <b>{money(i.price * i.qty)}</b></span>
          </div>
        ))}
      </div>
    </div>
  )
}

/** Code 128 barcode of the invoice number (same code as the full invoice, scanned on the Scan page). */
function StripBarcode({ value }: { value: string }) {
  const ref = useRef<SVGSVGElement>(null)
  useEffect(() => {
    if (ref.current) JsBarcode(ref.current, value, { format: "CODE128", height: 34, width: 1.6, margin: 0, displayValue: false })
  }, [value])
  return <svg ref={ref} className="mt-[1mm] mb-[0.5mm]" data-testid="invoice-barcode" />
}
