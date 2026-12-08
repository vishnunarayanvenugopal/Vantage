import { expect, it } from 'vitest';
import { clockAt, occurredOnDay } from '../apps/health-web/src/trackers.ts';

it('uses the save moment when the row is for today', () => {
  const now = new Date('2026-11-30T06:19:26.499Z');
  const at = occurredOnDay('2026-11-30', 'Asia/Kolkata', now);
  expect(at).toBe(now.toISOString());
  expect(clockAt(at, 'Asia/Kolkata')).toBe('11:49');
});

it('uses noon in the zone on another day, not noon UTC', () => {
  const now = new Date('2026-11-30T06:19:26.499Z');
  const at = occurredOnDay('2026-11-29', 'Asia/Kolkata', now);
  expect(clockAt(at, 'Asia/Kolkata')).toBe('12:00');
});
