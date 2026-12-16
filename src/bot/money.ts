// Currency symbol for the pure formatting modules. Read straight from the
// environment (like APP_TIME_ZONE) rather than from config/env.ts, so those
// modules stay testable without a full, validated .env.
export const CURRENCY = process.env.CURRENCY_SYMBOL || '€';

// Whole units with thousands separated: 614650.4 -> "614 650".
export function whole(amount: number): string {
  const digits = String(Math.round(Math.abs(amount))).replace(/\B(?=(\d{3})+$)/g, ' ');
  return amount < 0 && digits !== '0' ? `−${digits}` : digits;
}
