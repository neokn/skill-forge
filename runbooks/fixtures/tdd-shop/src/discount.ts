import type { CartLine } from "./pricing";
import { cartSubtotal } from "./pricing";

export interface DiscountTier {
  /** inclusive lower bound, in cents */
  minSubtotal: number;
  /** whole-number percent off */
  percent: number;
}

/** Ordered highest-first; the first tier whose bound is met wins. */
export const VOLUME_TIERS: DiscountTier[] = [
  { minSubtotal: 30000, percent: 10 },
  { minSubtotal: 15000, percent: 5 },
];

export interface DiscountResult {
  subtotal: number;
  tier: DiscountTier | null;
  discountAmount: number;
  total: number;
}

export function applyVolumeDiscount(lines: CartLine[]): DiscountResult {
  const subtotal = cartSubtotal(lines);
  for (const tier of VOLUME_TIERS) {
    if (subtotal >= tier.minSubtotal) {
      const discountAmount = Math.round((subtotal * tier.percent) / 100);
      return { subtotal, tier, discountAmount, total: subtotal - discountAmount };
    }
  }
  return { subtotal, tier: null, discountAmount: 0, total: subtotal };
}

/** Human-readable line for the checkout summary panel. */
export function describeDiscount(result: DiscountResult): string {
  if (result.tier === null) {
    return "No volume discount applied";
  }
  const dollars = (result.discountAmount / 100).toFixed(2);
  return `Volume discount ${result.tier.percent}% — you save NT$${dollars}`;
}
