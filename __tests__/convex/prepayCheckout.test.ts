import { describe, expect, it } from "vitest"
import { cityFromAddress, prepayCode, splitName } from "../../convex/prepayCheckout"

describe("pay in advance form", () => {
  it("only lets the online-payment codes through", () => {
    expect(prepayCode("advance6")).toBe("ADVANCE6")
    expect(prepayCode("FRIDAY30")).toBe("ADVANCE6")
    expect(prepayCode("winter10")).toBe("WINTER10")
    expect(prepayCode("")).toBe("ADVANCE6")
  })
  it("guesses the district for Shopify's city box", () => {
    expect(cityFromAddress("Road 4, Mirpur 10, Dhaka")).toBe("Dhaka")
    expect(cityFromAddress("Professor Para, Chandpur Sadar, Chandpur")).toBe("Chandpur")
    expect(cityFromAddress("7 No Ward, Thana Road, Charfassion, Bhola")).toBe("Bhola")
    expect(cityFromAddress("Kalurghat, Chattogram, 4208")).toBe("Chattogram")
    expect(cityFromAddress("house 5")).toBe("house 5")
  })
  it("splits the name", () => {
    expect(splitName("Rahim Uddin")).toEqual({ firstName: "Rahim", lastName: "Uddin" })
    expect(splitName("Rahim")).toEqual({ firstName: "Rahim", lastName: "-" })
  })
})
