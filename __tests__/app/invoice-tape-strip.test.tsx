import "@testing-library/jest-dom/vitest"
import { describe, expect, it } from "vitest"
import { render, screen } from "@testing-library/react"
import { TapeStrip, TAPE_STRIP, type StripOrder } from "@/components/invoice-tape-strip"

const order = (over: Partial<StripOrder> = {}): StripOrder => ({
  invoiceNo: 13801,
  createdAt: Date.UTC(2026, 11, 26, 6, 0),
  externalName: "#30412",
  customerName: "Rahim Uddin",
  phone: "01711000000",
  address: "House 12, Road 5",
  areaName: "Sector 7",
  zoneName: "Uttara",
  cityName: "Dhaka",
  due: 1670,
  courier: "pathao",
  deliveryPartnerName: "Pathao",
  consignmentId: "DB261226ABCD12",
  deliveryFee: 90,
  discount: 0,
  total: 1670,
  paidAmount: 0,
  items: [{ sku: "FK-OL-42", name: "Fly-Knit Mesh Sneaker", attrs: "Olive / 42", weightKg: 0.8, price: 1580, qty: 1, discount: 0 }],
  ...over,
})

describe("tape strip invoice", () => {
  it("fits under one ~56 mm tape run with a margin, six to an A4 sheet", () => {
    expect(TAPE_STRIP.heightMm).toBeLessThanOrEqual(50)
    expect(TAPE_STRIP.pageTopMm * 2 + TAPE_STRIP.heightMm * TAPE_STRIP.perPage).toBeLessThanOrEqual(297)
    expect(TAPE_STRIP.widthMm).toBeLessThanOrEqual(210)
  })

  it("prints every fact the full invoice has", () => {
    render(<TapeStrip o={order()} />)
    const inv = screen.getByTestId("invoice")
    for (const t of ["BB-13801", "Rahim Uddin", "01711000000", "Collect: BDT 1,670.00", "DB261226ABCD12", "Pathao", "1,580.00", "90.00"]) {
      expect(inv.textContent).toContain(t)
    }
    expect(inv.textContent).toContain("House 12, Road 5, Sector 7, Uttara, Dhaka")
    expect(inv.textContent).toContain("Fly-Knit Mesh Sneaker - Olive / 42")
    expect(inv.textContent).toContain("FK-OL-42")
    expect(inv.textContent).toContain("Web #30412")
    expect(inv.textContent).toContain("December 26, 2026")
    expect(screen.getByTestId("invoice-barcode").innerHTML).not.toBe("")
  })

  it("adds up the same way as the full invoice (sub total, discounts, due)", () => {
    render(<TapeStrip o={order({
      items: [
        { sku: "A", name: "Item A", price: 1580, qty: 2, discount: 100, weightKg: 0 },
        { sku: "B", name: "Item B", price: 990, qty: 1, discount: 0, weightKg: 0 },
      ],
      discount: 50, deliveryFee: 90, total: 4090, paidAmount: 500, due: 3590,
    })} />)
    const t = screen.getByTestId("invoice").textContent!
    expect(t).toContain("4,150.00") // sub total 1580×2 + 990
    expect(t).toContain("- 150.00") // item discount 100 + order discount 50
    expect(t).toContain("4,090.00")
    expect(t).toContain("500.00")
    expect(t).toContain("Collect: BDT 3,590.00")
    expect(screen.getByTestId("strip-items").children).toHaveLength(2)
  })

  it("shows exchange and the customer's note", () => {
    render(<TapeStrip o={order({ isExchange: true, customerNote: "Call before coming" })} />)
    const t = screen.getByTestId("invoice").textContent!
    expect(t).toContain("EXCHANGE — collect the old item")
    expect(t).toContain("Call before coming")
  })

  it("uses the legacy invoice code and store pickup when set", () => {
    render(<TapeStrip o={order({ invoiceCode: "SO-0005", courier: "pickup", consignmentId: undefined })} />)
    const t = screen.getByTestId("invoice").textContent!
    expect(t).toContain("SO-0005")
    expect(t).toContain("Store pickup")
  })
})
