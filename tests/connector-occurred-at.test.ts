import { describe, expect, it } from 'vitest';
import { syncConnectorSamples, type ConnectorSample } from '../apps/health-web/src/connector-sync.js';
import { utcInstantForWallClock } from '../apps/health-web/src/zoned-instant.js';

// A table that is not about health or money: a date, a clock and a count.
const tracker = {
  id: '6f1c0d2e-0000-4000-8000-000000000001',
  name: 'Sessions',
  version: 1,
  timeField: 'on_date',
  fields: [
    { name: 'on_date', label: 'Date', type: 'date', required: true },
    { name: 'clock', label: 'Time', type: 'time', required: false },
    { name: 'steps', label: 'Steps', type: 'number', unit: 'steps', required: false }
  ]
};

const connectorSettings = {
  connectors: [
    { source: 'apple-health', metricKey: 'step_count', field: 'steps', aggregate: 'sum', enabled: true }
  ]
};

type Write = { sql: string; params: unknown[] };

/** A pool that answers the handful of queries a connector sync makes, and records each write. */
function routedPool(existingEntryId: string | null) {
  const writes: Write[] = [];
  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      if (/^\s*(INSERT|UPDATE)\s/.test(sql)) {
        writes.push({ sql, params });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('DISTINCT ON (name)')) return { rows: [tracker] };
      if (sql.includes('time_field AS "timeField", name FROM tracker_contracts')) return { rows: [tracker] };
      if (sql.includes('FROM table_settings')) return { rows: [{ record: connectorSettings, previous: null }] };
      if (sql.includes('retry_key = ANY')) return { rows: existingEntryId ? [{ id: existingEntryId }] : [] };
      return { rows: [] };
    }
  };
  return { pool: pool as unknown as Parameters<typeof syncConnectorSamples>[0], writes };
}

function stepSample(timeZone: string, atTime: string): ConnectorSample {
  return {
    source: 'apple-health',
    metricKey: 'step_count',
    onDate: '2026-12-08',
    atTime,
    value: 9300,
    timeZone,
    retryKey: 'apple-health:step_count:2026-12-08'
  };
}

describe('utcInstantForWallClock', () => {
  it.each(['Asia/Kolkata', 'Asia/Calcutta'])('reads a local clock in %s as its UTC instant', zone => {
    expect(utcInstantForWallClock('2026-12-08', '21:15', zone)).toBe('2026-12-08T15:45:00.000Z');
    expect(utcInstantForWallClock('2026-12-08', '00:30', zone)).toBe('2026-12-07T19:00:00.000Z');
  });

  it('follows daylight saving in a zone that has it', () => {
    expect(utcInstantForWallClock('2026-07-01', '12:00', 'America/New_York')).toBe('2026-07-01T16:00:00.000Z');
    expect(utcInstantForWallClock('2026-12-01', '12:00', 'America/New_York')).toBe('2026-12-01T17:00:00.000Z');
  });

  it('reads the wall clock as UTC when the zone is unknown', () => {
    expect(utcInstantForWallClock('2026-12-08', '21:15', 'Not/A_Zone')).toBe('2026-12-08T21:15:00.000Z');
  });

  it('falls back to noon UTC when the clock is not a real time', () => {
    expect(utcInstantForWallClock('2026-12-08', '25:99', 'Asia/Kolkata')).toBe('2026-12-08T12:00:00.000Z');
  });
});

describe('connector sync stores occurred_at as the true instant', () => {
  it.each(['Asia/Kolkata', 'Asia/Calcutta'])('writes the local clock converted to UTC on insert (%s)', async zone => {
    const { pool, writes } = routedPool(null);
    const result = await syncConnectorSamples(pool, 'ws-test', 'owner-test', [stepSample(zone, '21:15')]);

    expect(result.synced).toBe(1);
    const insert = writes.find(write => /INSERT INTO tracker_entries/.test(write.sql));
    expect(insert).toBeDefined();
    // occurred_at is the 7th bind: $7 after id, workspace, owner, writer, tracker_id, contract_version.
    expect(insert!.params[6]).toBe('2026-12-08T15:45:00.000Z');
    expect(insert!.params[7]).toBe(zone);
  });

  it.each(['Asia/Kolkata', 'Asia/Calcutta'])('refreshes occurred_at on update when a late-day sync arrives (%s)', async zone => {
    const { pool, writes } = routedPool('entry-1');
    // A sync at 23:30 local for a row first stored at noon UTC must move it to 18:00Z, not keep 12:00Z.
    const result = await syncConnectorSamples(pool, 'ws-test', 'owner-test', [stepSample(zone, '23:30')]);

    expect(result.updated).toBe(1);
    const update = writes.find(write => /UPDATE tracker_entries/.test(write.sql));
    expect(update).toBeDefined();
    expect(update!.sql).toContain('occurred_at');
    expect(update!.params[2]).toBe('2026-12-08T18:00:00.000Z');
    expect(update!.params[3]).toBe(zone);
    expect(update!.params[4]).toBe('entry-1');
  });
});
