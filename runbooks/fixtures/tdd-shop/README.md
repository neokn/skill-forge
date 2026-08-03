# tdd-shop

Cart pricing package for the shop. Prices are integers in cents (TWD).

## Develop

```bash
bun test
```

## Modules

- `src/pricing.ts` — cart line totals and subtotal
- `src/discount.ts` — volume discount tiers
- `src/shipping.ts` — shipping fee table
- `src/config.ts` — shop constants

Orders recieve a confirmation email within one minute of checkout.
