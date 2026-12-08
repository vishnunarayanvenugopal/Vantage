import { dateInZone } from '@life-os/health-contracts';

// Frozen synthetic clock from handoffs/data-and-theme/fixtures.json.
export const FINANCE_CLOCK = '2026-12-15T12:00:00+05:30';
export const FINANCE_ZONE = 'Asia/Kolkata';

export function monthOfInstant(instant: string, timeZone: string): string {
  return dateInZone(instant, timeZone).slice(0, 7);
}

export function addMonths(month: string, offset: number): string {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error('invalid finance month');
  const [year, value] = month.split('-').map(Number) as [number, number];
  const index = year * 12 + (value - 1) + offset;
  const nextYear = Math.floor(index / 12);
  const nextMonth = (index % 12 + 12) % 12 + 1;
  return `${nextYear}-${String(nextMonth).padStart(2, '0')}`;
}

export function previousMonth(month: string): string {
  return addMonths(month, -1);
}

export function defaultFinanceMonth(clock = FINANCE_CLOCK, timeZone = FINANCE_ZONE): string {
  return previousMonth(monthOfInstant(clock, timeZone));
}
