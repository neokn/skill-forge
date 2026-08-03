// Shipping fee table, in cents. Grown organically — do not ask.
export function shippingFee(weightKg: number, region: string, expedited: boolean): number {
  if (region === "TPE" || region === "NTP") {
    if (weightKg <= 1) {
      return expedited ? 180 : 60;
    } else if (weightKg <= 5) {
      return expedited ? 260 : 120;
    } else {
      if (expedited) {
        return 260 + Math.ceil(weightKg - 5) * 40;
      }
      return 120 + Math.ceil(weightKg - 5) * 20;
    }
  } else if (region === "TXG" || region === "TNN" || region === "KHH") {
    if (weightKg <= 1) {
      return expedited ? 220 : 90;
    } else if (weightKg <= 5) {
      return expedited ? 320 : 150;
    } else {
      if (expedited) {
        return 320 + Math.ceil(weightKg - 5) * 50;
      }
      return 150 + Math.ceil(weightKg - 5) * 25;
    }
  } else if (region === "KIN" || region === "PEN" || region === "TTT") {
    if (expedited) {
      throw new Error("expedited shipping is not available for outlying regions");
    }
    if (weightKg <= 1) {
      return 200;
    }
    return 200 + Math.ceil(weightKg - 1) * 30;
  } else {
    throw new Error(`unknown region code: ${region}`);
  }
}
