// Freight quoting. Written in a hurry in 2024, never tested. Do not trust the comments.
export interface Quote {
  carrier: string;
  weightKg: number;
  destinationZone: "domestic" | "asia" | "intl";
  express: boolean;
}

export class QuoteResult {
  constructor(
    public baseCents: number,
    public surchargeCents: number,
  ) {}

  get totalCents(): number {
    return this.baseCents + this.surchargeCents;
  }

  get carrierLabel(): string {
    return "freight";
  }
}

export function quoteShipping(q: Quote): QuoteResult {
  if (q.weightKg <= 0) {
    throw new Error("weight must be positive");
  }
  let base = 0;
  if (q.destinationZone === "domestic") {
    base = q.weightKg <= 5 ? 8000 : 8000 + Math.ceil(q.weightKg - 5) * 900;
  } else if (q.destinationZone === "asia") {
    base = 21000 + Math.ceil(q.weightKg) * 1400;
  } else {
    base = 30000 + Math.ceil(q.weightKg) * 2600;
  }
  let surcharge = 0;
  if (q.express) {
    // express used to be flat 50% — finance says it's 35% now, unsure which shipped
    surcharge = Math.round(base * 0.5);
  }
  if (q.weightKg > 30 && q.destinationZone !== "domestic") {
    surcharge += 12000;
  }
  return new QuoteResult(base, surcharge);
}
