import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseConnectorExportPayload, parseShortcutMetricPayload, readConnectorCatalog } from '../apps/health-web/src/connector-sync.js';

describe('connector catalog and health ecosystem import', () => {
  it('exposes Apple Health, Google Health Connect, Smart BLE Scale, and Custom IoT sources', () => {
    const catalog = readConnectorCatalog();
    const ids = catalog.sources.map((s) => s.id);
    expect(ids).toEqual(expect.arrayContaining(['apple-health', 'health-connect', 'ble-scale', 'custom-iot']));
    const hc = catalog.sources.find((s) => s.id === 'health-connect');
    expect(hc?.metrics.map((m) => m.key)).toEqual(
      expect.arrayContaining(['step_count', 'active_energy_burned', 'body_mass', 'sleep_hours', 'resting_heart_rate', 'hydration_ml'])
    );
  });

  it('normalizes Apple Health Auto Export JSON with daily aggregation', () => {
    const payload = JSON.stringify({
      data: {
        metrics: [
          {
            name: 'Step Count',
            units: 'steps',
            data: [
              { date: '2026-12-08 08:00:00 +0530', qty: 4200 },
              { date: '2026-12-08 19:00:00 +0530', qty: 5100 }
            ]
          },
          {
            name: 'Weight',
            units: 'kg',
            data: [
              { date: '2026-12-08 07:00:00 +0530', qty: 64.1 },
              { date: '2026-12-08 07:15:00 +0530', qty: 63.65 }
            ]
          }
        ]
      }
    });
    const samples = parseConnectorExportPayload('apple-health', 'json', payload, 'Asia/Kolkata');
    const steps = samples.find((s) => s.metricKey === 'step_count');
    const mass = samples.find((s) => s.metricKey === 'body_mass');
    expect(steps).toMatchObject({ source: 'apple-health', onDate: '2026-12-08', value: 9300 });
    expect(mass).toMatchObject({ source: 'apple-health', onDate: '2026-12-08', value: 63.65 });
  });

  it('normalizes Google Health Connect record arrays and CSV exports', () => {
    const hcJson = JSON.stringify([
      { type: 'StepsRecord', startTime: '2026-12-09T06:30:00Z', value: 6400 },
      { type: 'ActiveCaloriesBurnedRecord', startTime: '2026-12-09T07:00:00Z', value: 315.4 },
      { type: 'SleepSessionRecord', startTime: '2026-12-09T00:00:00Z', value: 7.5 }
    ]);
    const jsonSamples = parseConnectorExportPayload('health-connect', 'json', hcJson, 'Asia/Kolkata');
    expect(jsonSamples).toHaveLength(3);
    expect(jsonSamples.find((s) => s.metricKey === 'active_energy_burned')?.value).toBe(315.4);
    expect(jsonSamples.find((s) => s.metricKey === 'sleep_hours')?.value).toBe(7.5);

    const csv = 'date,metric,value,unit\n2026-12-09,StepsRecord,2000,steps\n2026-12-09,StepsRecord,3500,steps\n2026-12-09,RestingHeartRateRecord,58,bpm\n';
    const csvSamples = parseConnectorExportPayload('health-connect', 'csv', csv, 'Asia/Kolkata');
    expect(csvSamples.find((s) => s.metricKey === 'step_count')?.value).toBe(5500);
    expect(csvSamples.find((s) => s.metricKey === 'resting_heart_rate')?.value).toBe(58);
  });

  it('normalizes flat Apple Health Shortcut payloads and ships an Apple-signed AEA1 shortcut', () => {
    const samples = parseShortcutMetricPayload({
      source: 'apple-health',
      onDate: '2026-12-09',
      atTime: '21:15',
      timeZone: 'Asia/Kolkata',
      metrics: {
        active_energy_burned: '642.5 kcal',
        step_count: '9,410',
        hydration_ml: '',
        workout_minutes: 0
      }
    });
    expect(samples).toHaveLength(2);
    expect(samples.find((s) => s.metricKey === 'active_energy_burned')).toMatchObject({
      source: 'apple-health',
      onDate: '2026-12-09',
      atTime: '21:15',
      value: 642.5
    });
    expect(samples.find((s) => s.metricKey === 'step_count')?.value).toBe(9410);

    const scPath = join(import.meta.dirname, '..', 'apps', 'health-web', 'public', 'Vantage-Health-Sync.shortcut');
    const bytes = readFileSync(scPath);
    expect(bytes.subarray(0, 4).toString('ascii')).toBe('AEA1');
    expect(bytes.length).toBeGreaterThan(10_000);
  });
});
