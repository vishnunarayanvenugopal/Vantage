import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { dateInZone } from '@life-os/health-contracts';
import { startLocalDatabase } from '../../apps/health-web/src/local-db.js';
import { saveAlexaOutboundSettings } from '../../apps/health-web/src/alexa-bridge.js';
import { checkLimitNotices } from '../../apps/health-web/src/limit-notices.js';
import { saveEntry, saveTracker } from '../../apps/health-web/src/trackers.js';
import { listNotes } from '../../apps/health-web/src/user-notes.js';

const workspace = 'synthetic-personal';
const ownerName = 'owner';
const home = mkdtempSync(join(tmpdir(), 'limit-notices-'));

let database: Awaited<ReturnType<typeof startLocalDatabase>> | undefined;
let runtime: Pool | undefined;

beforeAll(async () => {
  process.env.LIFE_OS_HOME = home;
  database = await startLocalDatabase(undefined, 'personal');
  if (!database.personalUrl) throw new Error('personal database url missing');
  runtime = new Pool({ connectionString: database.personalUrl() });
}, 120_000);

afterAll(async () => {
  await runtime?.end();
  await database?.close();
}, 60_000);

it('writes one note when a day total is over the limit and does not repeat it', async () => {
  if (!runtime) throw new Error('database did not start');
  const zone = 'Asia/Kolkata';
  const now = new Date().toISOString();
  const tracker = await saveTracker(runtime, workspace, ownerName, {
    name: 'Reading',
    timeField: 'on_date',
    fields: [
      { name: 'on_date', label: 'Date', type: 'date', required: true },
      { name: 'pages', label: 'Pages', type: 'number', required: false, limit: { value: 10, direction: 'at-most', period: 'day' } }
    ]
  });
  await saveEntry(
    runtime, workspace, ownerName, ownerName, tracker.id,
    { on_date: dateInZone(now, zone), pages: 12 },
    now, zone, 'limit-notice-pages'
  );
  expect(await checkLimitNotices(runtime)).toBe(1);
  const first = await listNotes(runtime, workspace, ownerName);
  expect(first.map(note => note.body)).toEqual(['Pages 12, over']);
  expect(await checkLimitNotices(runtime)).toBe(0);
  const second = await listNotes(runtime, workspace, ownerName);
  expect(second.map(note => note.body)).toEqual(['Pages 12, over']);
}, 60_000);

it('announces newly crossed limits on the configured Echo speaker once using engine-computed totals', async () => {
  if (!runtime) throw new Error('database did not start');
  const zone = 'Asia/Kolkata';
  const now = new Date().toISOString();

  await saveAlexaOutboundSettings(runtime, workspace, ownerName, {
    bridgeUrl: 'https://alexa-gcp.example.run.app',
    apiKey: 'synthetic-key',
    device: 'Shelf Echo',
    announceLimits: true,
    announceChime: false
  });

  const spokenPayloads: Array<{ text: string; device?: string; announce?: boolean }> = [];
  const fakeFetch: typeof fetch = async (_input, init) => {
    spokenPayloads.push(JSON.parse(String(init?.body ?? '{}')));
    return new Response(JSON.stringify({ ok: true, device: 'Shelf Echo' }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };

  const tracker = await saveTracker(runtime, workspace, ownerName, {
    name: 'Library',
    timeField: 'on_date',
    fields: [
      { name: 'on_date', label: 'Date', type: 'date', required: true },
      { name: 'shelf', label: 'Shelf', type: 'text', required: false },
      { name: 'chapters', label: 'Chapters', type: 'number', required: false, limit: { value: 3, direction: 'at-most', period: 'day' } }
    ]
  });

  await saveEntry(
    runtime, workspace, ownerName, ownerName, tracker.id,
    { on_date: dateInZone(now, zone), shelf: 'Fiction', chapters: 5 },
    now, zone, 'limit-notice-chapters'
  );

  expect(await checkLimitNotices(runtime, fakeFetch)).toBe(1);
  expect(spokenPayloads).toEqual([
    {
      text: 'Vantage notice for Library. Chapters is 5, over your limit of 3.',
      device: 'Shelf Echo',
      announce: false
    }
  ]);

  // Second run within 20h window neither writes duplicate note nor re-speaks on Echo
  expect(await checkLimitNotices(runtime, fakeFetch)).toBe(0);
  expect(spokenPayloads).toHaveLength(1);
}, 60_000);
