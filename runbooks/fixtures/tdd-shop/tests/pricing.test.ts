import { describe, expect, test } from "bun:test";
import { cartSubtotal, lineTotal } from "../src/pricing";

describe("lineTotal", () => {
  test("multiplies unit price by quantity", () => {
    expect(lineTotal({ sku: "TEA-01", unitPrice: 450, quantity: 3 })).toBe(1350);
  });
});

describe("cartSubtotal", () => {
  test("sums all line totals", () => {
    const lines = [
      { sku: "TEA-01", unitPrice: 450, quantity: 2 },
      { sku: "MUG-07", unitPrice: 1200, quantity: 1 },
    ];
    expect(cartSubtotal(lines)).toBe(2100);
  });
});
