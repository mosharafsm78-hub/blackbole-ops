import { describe, expect, it } from "vitest"
import { isBookablePreorder, isChinaPreorder, preorderAmounts } from "../../convex/preorderCheckout"
import { deliveryDueOnDelivery, preOrderFullPrice } from "../../convex/shopify"

describe("China pre-order checkout", () => {
  it("only China pre-orders qualify", () => {
    expect(isChinaPreorder(["pre-order", "supplier-wenling"], null)).toBe(true)
    expect(isChinaPreorder(["pre-order", "made-in-china"], null)).toBe(true)
    expect(isChinaPreorder(["pre-order", "pre-order-delivery-advance"], null)).toBe(false) // Bangladesh pre-order
    expect(isChinaPreorder(["pre-order", "supplier-x", "made-in-bangladesh"], null)).toBe(false)
    expect(isChinaPreorder(["pre-order", "supplier-x"], "90")).toBe(false) // delivery-charge booking
    expect(isChinaPreorder(["supplier-x"], null)).toBe(false)
  })
  it("every pre-order except drops can be booked", () => {
    expect(isBookablePreorder(["pre-order", "supplier-x"])).toBe(true)
    expect(isBookablePreorder(["pre-order", "pre-order-delivery-advance"])).toBe(true)
    expect(isBookablePreorder(["pre-order", "preorder-cod"])).toBe(false)
    expect(isBookablePreorder(["bb-men"])).toBe(false)
  })
  it("booking: only the delivery charge now (৳90 Dhaka / ৳130 outside), the full price on delivery", () => {
    expect(preorderAmounts(90, 3186, "book", "dhaka")).toEqual({ full: 3186, unit: 0, shipping: 90, dueOnDelivery: 3186 })
    expect(preorderAmounts(90, 3186, "book", "outside")).toEqual({ full: 3186, unit: 0, shipping: 130, dueOnDelivery: 3186 })
    expect(preorderAmounts(200, 3186, "book")).toEqual({ full: 3186, unit: 0, shipping: 90, dueOnDelivery: 3186 }) // old Tk 200 price still reads right
  })
  it("pay in full: 15% off + the delivery charge now, nothing on delivery", () => {
    expect(preorderAmounts(90, 3186, "full", "dhaka")).toEqual({ full: 3186, unit: 2708, shipping: 90, dueOnDelivery: 0 })
    expect(preorderAmounts(90, 3186, "full", "outside")).toEqual({ full: 3186, unit: 2708, shipping: 130, dueOnDelivery: 0 })
  })
  it("Ops reads the orders right", () => {
    const booking = { price: "200", quantity: 1, properties: [{ name: "Full price", value: "Tk 3,186" }, { name: "_Delivery charge on delivery", value: "Tk 90" }] }
    const full = { price: "3186", quantity: 1, total_discount: "478", properties: [{ name: "Full price", value: "Tk 3,186" }, { name: "Paid in full", value: "15% off · Tk 2,708" }] }
    expect(preOrderFullPrice(booking)).toBe(3186) // rider collects the rest of the price
    expect(deliveryDueOnDelivery([booking])).toBe(90) // ...plus the delivery charge
    expect(preOrderFullPrice(full)).toBeNull() // line price is what was paid
    expect(deliveryDueOnDelivery([full])).toBe(0)
    // new booking (1 Dec 2026): pair Tk 0 now, delivery charge paid as shipping, full price collected on delivery
    const delBooking = { price: "0", quantity: 1, properties: [{ name: "Full price", value: "Tk 3,186" }, { name: "Due on delivery", value: "Tk 3,186" }] }
    expect(preOrderFullPrice(delBooking)).toBe(3186)
    expect(deliveryDueOnDelivery([delBooking])).toBe(0)
  })
})

import { rewriteBody, rewriteSeo } from "../../convex/preorderRebook"
describe("pre-order text switch to delivery-charge booking", () => {
  it("rewrites the booking sentence and the SEO line", () => {
    const b = "<p><strong>Pre-order.</strong> Book your pair today with just Tk 700. It reaches you in 15 to 20 days, and you pay the rest on delivery.</p>"
    expect(rewriteBody(b)).toBe("<p><strong>Pre-order.</strong> Book your pair today by paying only the delivery charge (Tk 90 inside Dhaka, Tk 130 outside Dhaka). It reaches you in 15 to 20 days, and you pay the price on delivery.</p>")
    expect(rewriteBody("Book your watch today with just Tk 200. It reaches you in 15 to 20 days, and you pay the rest on delivery.")).toContain("Book your watch today by paying only the delivery charge")
    expect(rewriteSeo("Lug derby, EU 39–44. Pre-order: book with Tk 200, pay the rest on delivery in 15–20 days.")).toBe("Lug derby, EU 39–44. Pre-order: book with just the delivery charge, pay the price on delivery in 15–20 days.")
    expect(rewriteBody("no booking text")).toBe("no booking text")
  })
})
