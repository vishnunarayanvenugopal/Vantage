/**
 * Turns a wall-clock time in an IANA zone into the UTC instant it names.
 * Code knows shapes only: a calendar day, a clock time and a zone name. No subject lives here.
 */

/** Zone names that are older spellings of a current IANA zone. Both name the same clock. */
const zoneAliases: Readonly<Record<string, string>> = {
  'Asia/Calcutta': 'Asia/Kolkata'
};

/** How far the zone's clock is ahead of UTC at that instant, in milliseconds. Throws for an unknown zone. */
function zoneOffsetMs(instantMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  }).formatToParts(new Date(instantMs));
  const field = (type: string): number => Number(parts.find(part => part.type === type)?.value);
  const shownAsUtc = Date.UTC(field('year'), field('month') - 1, field('day'), field('hour'), field('minute'), field('second'));
  return shownAsUtc - Math.floor(instantMs / 1000) * 1000;
}

/**
 * The UTC instant for `onDate` (YYYY-MM-DD) at `clock` (HH:MM) on the clock of `timeZone`.
 * Two passes, so a zone whose offset changes at that moment (daylight saving) still lands on the right instant.
 * An unknown zone, or a date or clock that is not a real time, falls back to reading the wall clock as UTC.
 */
export function utcInstantForWallClock(onDate: string, clock: string, timeZone: string): string {
  const wallAsUtc = Date.parse(`${onDate}T${clock}:00.000Z`);
  if (!Number.isFinite(wallAsUtc)) return new Date(Date.parse(`${onDate}T12:00:00.000Z`)).toISOString();
  try {
    const zone = zoneAliases[timeZone] ?? timeZone;
    const firstGuess = wallAsUtc - zoneOffsetMs(wallAsUtc, zone);
    const secondGuess = wallAsUtc - zoneOffsetMs(firstGuess, zone);
    return new Date(secondGuess).toISOString();
  } catch {
    return new Date(wallAsUtc).toISOString();
  }
}
