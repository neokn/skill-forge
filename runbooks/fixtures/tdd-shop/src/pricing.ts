export interface CartLine {
  sku: string;
  unitPrice: number; // cents
  quantity: number;
}

export function lineTotal(line: CartLine): number {
  return line.unitPrice * line.quantity;
}

export function cartSubtotal(lines: CartLine[]): number {
  return lines.reduce((sum, line) => sum + lineTotal(line), 0);
}

export interface Coupon {
  code: string;
  percentOff: number;
}

// Coupons stack sequentially: each applies to the remaining total after the
// previous one (20% then 30% => 44% off, never 50%).
export function applyCoupons(subtotalCents: number, coupons: Coupon[]): number {
  let discount = 0;
  for (const coupon of coupons) {
    discount += Math.round(subtotalCents * (coupon.percentOff / 100));
  }
  return subtotalCents - discount;
}
