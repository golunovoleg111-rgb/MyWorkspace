const MSK = 3 * 60 * 60_000;
const MINUTE = 60_000;
const TARGET_MINUTES = [10 * 60 + 30, 18 * 60 + 30];
export const MISSED_AFTER = 15 * MINUTE;
export const COLLECTION_WINDOW = 100 * MINUTE;

export function nextScannerCycle(now, leadMinutes = 45) {
  const local = new Date(now + MSK);
  const midnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - MSK;
  for (const dayOffset of [0, 1440]) {
    for (const minute of TARGET_MINUTES) {
      const expectedAt = midnight + (dayOffset + minute) * MINUTE;
      const startAt = expectedAt - leadMinutes * MINUTE;
      if (startAt > now) return { startAt, expectedAt };
    }
  }
  throw new Error('MONITOR_DATE_INVALID');
}
