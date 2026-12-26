import { describe, expect, it } from 'vitest';
import { DEFAULT_DAILY_RHYTHM, dueBriefKind, normalizeDailyRhythm, shouldTriggerBrief, type DailyRhythmConfig } from '../apps/health-web/src/daily-rhythm.js';

const base: DailyRhythmConfig = { ...DEFAULT_DAILY_RHYTHM };
// 07:30 in Asia/Kolkata is 02:00 UTC.
const at = (iso: string) => new Date(iso);

describe('shouldTriggerBrief', () => {
  it('fires inside the window and not outside it', () => {
    expect(shouldTriggerBrief(base, at('2026-03-10T02:00:00Z'), 'morning')).toBe(true);
    expect(shouldTriggerBrief(base, at('2026-03-10T02:59:00Z'), 'morning')).toBe(true);
    expect(shouldTriggerBrief(base, at('2026-03-10T01:59:00Z'), 'morning')).toBe(false);
    expect(shouldTriggerBrief(base, at('2026-03-10T03:00:00Z'), 'morning')).toBe(false);
  });
  it('uses the configured time zone', () => {
    const ny = { ...base, timeZone: 'America/New_York' };
    // 07:30 New York in March (EDT) is 11:30 UTC.
    expect(shouldTriggerBrief(ny, at('2026-03-10T11:40:00Z'), 'morning')).toBe(true);
    expect(shouldTriggerBrief(ny, at('2026-03-10T02:10:00Z'), 'morning')).toBe(false);
  });
  it('handles the evening window', () => {
    expect(shouldTriggerBrief(base, at('2026-03-10T16:00:00Z'), 'evening')).toBe(true); // 21:30 IST
    expect(shouldTriggerBrief(base, at('2026-03-10T16:00:00Z'), 'morning')).toBe(false);
  });
  it('sends at most once per local day', () => {
    const sent = { ...base, lastMorningDate: '2026-03-10' };
    expect(shouldTriggerBrief(sent, at('2026-03-10T02:10:00Z'), 'morning')).toBe(false);
    expect(shouldTriggerBrief(sent, at('2026-03-11T02:10:00Z'), 'morning')).toBe(true);
    expect(shouldTriggerBrief({ ...base, lastMorningDate: '2026-03-10' }, at('2026-03-10T16:00:00Z'), 'evening')).toBe(true);
  });
  it('uses the local date, not the UTC date, for dedupe', () => {
    // 2026-03-10 21:40 IST is still 2026-03-10 locally.
    expect(shouldTriggerBrief({ ...base, lastEveningDate: '2026-03-10' }, at('2026-03-10T16:10:00Z'), 'evening')).toBe(false);
  });
  it('never fires when disabled', () => {
    expect(shouldTriggerBrief({ ...base, enabled: false }, at('2026-03-10T02:10:00Z'), 'morning')).toBe(false);
    expect(dueBriefKind({ ...base, enabled: false }, at('2026-03-10T02:10:00Z'))).toBeNull();
  });
  it('dueBriefKind picks the matching kind', () => {
    expect(dueBriefKind(base, at('2026-03-10T02:10:00Z'))).toBe('morning');
    expect(dueBriefKind(base, at('2026-03-10T16:10:00Z'))).toBe('evening');
    expect(dueBriefKind(base, at('2026-03-10T08:00:00Z'))).toBeNull();
  });
});

describe('normalizeDailyRhythm', () => {
  it('fills defaults and rejects bad values', () => {
    expect(normalizeDailyRhythm(undefined)).toEqual(DEFAULT_DAILY_RHYTHM);
    expect(normalizeDailyRhythm({ morningTime: '25:00', timeZone: 'Nowhere/Land', lastMorningDate: 'x' })).toEqual(DEFAULT_DAILY_RHYTHM);
    expect(normalizeDailyRhythm({ enabled: false, eveningTime: '20:00', lastEveningDate: '2026-03-10' })).toMatchObject({ enabled: false, eveningTime: '20:00', lastEveningDate: '2026-03-10' });
  });
});
