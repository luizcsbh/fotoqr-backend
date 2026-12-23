const DAY = 24 * 60 * 60 * 1000;

/** How long before the end the customer is told, and may already pay for the next term. */
export const RENEWAL_WINDOW_MS = 7 * DAY;

/** Same day of a later month, or its last day when it is shorter (31 January → 28 February). */
export function addMonths(date: Date, months: number): Date {
  const result = new Date(date);
  const day = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(day, lastDay));
  return result;
}

/** End of the term one payment buys, counted from `start`. Null: the payment does not expire. */
export function paidTermEnd(billingInterval: string, start: Date): Date | null {
  if (billingInterval === 'monthly') return addMonths(start, 1);
  if (billingInterval === 'yearly') return addMonths(start, 12);
  return null;
}

/**
 * Whether the subscription no longer gives the benefits of its plan: the trial or paid term has passed,
 * it was canceled, or an administrator marked it as past due. Plans granted have no end.
 */
export function isTermOver(status: string, end: Date | null, now = Date.now()): boolean {
  if (status === 'past_due') return true;
  if (status === 'canceled') return end === null || new Date(end).getTime() <= now;
  return (status === 'trialing' || status === 'active') && end !== null && new Date(end).getTime() <= now;
}
