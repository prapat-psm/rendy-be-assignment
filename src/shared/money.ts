/** Integer satang. 1 THB = 100 satang. Money never leaves this unit inside the app. */
export type Satang = number;

export function assertSatang(value: number, what: string): Satang {
  if (!Number.isSafeInteger(value)) throw new Error(`${what} must be an integer number of satang, got ${value}`);
  return value;
}

export function formatTHB(amount: Satang): string {
  const sign = amount < 0 ? '-' : '';
  const abs = Math.abs(amount);
  const baht = Math.floor(abs / 100).toLocaleString('en-US');
  const satang = String(abs % 100).padStart(2, '0');
  return `${sign}฿${baht}.${satang}`;
}

export const sum = (values: Iterable<number>): number => {
  let total = 0;
  for (const v of values) total += v;
  return total;
};
