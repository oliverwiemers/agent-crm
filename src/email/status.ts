/** An email left in `sending` longer than this was probably cut off mid-send, so its true state is unknown. */
export const STALE_SENDING_MS = 120_000;

/** The status to show: a `sending` email whose claim is older than STALE_SENDING_MS is `unknown`; every other status is as stored. */
export function effectiveStatus(email: Record<string, unknown>, now: string): string {
  const status = String(email.status);
  if (status !== 'sending' || typeof email.claimed_at !== 'string') return status;
  const claimed = Date.parse(email.claimed_at);
  return !Number.isNaN(claimed) && Date.parse(now) - claimed > STALE_SENDING_MS ? 'unknown' : status;
}
