import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { normalizeAudioPayload, synthesizeCloudSpeech, transcribeAudioClip } from '../apps/health-web/src/cloud-speech.js';
import {
  buildDeterministicEchoBriefing,
  readEchoBriefingStatus,
  runScheduledEchoBriefings,
  saveEchoBriefingSettings
} from '../apps/health-web/src/echo-briefing.js';
import { readTodayFocusStrip } from '../apps/health-web/src/focus-strip.js';
import { saveAlexaOutboundSettings } from '../apps/health-web/src/alexa-bridge.js';

const READING_TRACKER_ID = '11111111-1111-4111-8111-111111111111';
const PAGES_GOAL_ID = '22222222-2222-4222-8222-222222222222';

function createGenericReadingPool(today: string, pagesReadToday: number) {
  const profiles = new Map<string, Record<string, unknown>>();
  const pool = {
    async query(sql: string, params: unknown[] = []) {
      if (sql.includes('FROM tracker_entries')) {
        if (pagesReadToday <= 0) return { rows: [] };
        return {
          rows: [
            {
              id: '33333333-3333-4333-8333-333333333333',
              trackerId: READING_TRACKER_ID,
              occurredAt: new Date(`${today}T09:00:00Z`),
              timeZone: 'Asia/Kolkata',
              values: { on_date: today, pages: pagesReadToday, shelf: 'Shelf A' }
            }
          ]
        };
      }
      if (sql.includes('FROM tracker_contracts')) {
        return {
          rows: [
            {
              id: READING_TRACKER_ID,
              name: 'Reading',
              version: 1,
              timeField: 'on_date',
              fields: [
                { name: 'on_date', label: 'Date', type: 'date', required: true },
                { name: 'pages', label: 'Pages', type: 'number', unit: 'pages', required: false },
                { name: 'shelf', label: 'Shelf', type: 'text', required: false }
              ]
            }
          ]
        };
      }
      if (sql.includes('FROM table_goals')) {
        const ws = String(params[0] ?? 'ws-books');
        const owner = String(params[1] ?? 'reader@example.com');
        return {
          rows: [
            {
              id: PAGES_GOAL_ID,
              workspace: ws,
              owner,
              tracker_id: READING_TRACKER_ID,
              field: 'pages',
              comparator: 'at-least',
              value: 30,
              period: 'day',
              created_at: new Date('2026-11-01T00:00:00Z')
            }
          ]
        };
      }
      if (sql.includes('SELECT value FROM personal_profile WHERE workspace')) {
        const ws = String(params[0] ?? '');
        const val = profiles.get(ws);
        return { rows: val ? [{ value: val }] : [] };
      }
      if (sql.includes('INSERT INTO personal_profile') || sql.includes('UPDATE personal_profile SET value')) {
        const ws = String(params[0] ?? '');
        const val = JSON.parse(String(params[1] ?? '{}')) as Record<string, unknown>;
        profiles.set(ws, val);
        return { rows: [] };
      }
      if (sql.includes("WHERE value->'alexa' ? 'briefingsByUser'")) {
        const rows: Array<{ workspace: string; value: Record<string, unknown> }> = [];
        for (const [ws, val] of profiles) {
          const alexa = (val.alexa ?? {}) as Record<string, unknown>;
          if (alexa.briefingsByUser) rows.push({ workspace: ws, value: val });
        }
        return { rows };
      }
      return { rows: [] };
    }
  };
  return pool as unknown as Pool;
}

describe('Studio voice, Gemini audio, Focus Strip, and Echo Briefings (generic Reading shapes)', () => {
  it('synthesizes Chirp 3 HD MP3 speech with in-memory caching and transcribes base64 audio clips', async () => {
    const prevToken = process.env.VERTEX_ACCESS_TOKEN;
    process.env.VERTEX_ACCESS_TOKEN = 'test-oauth-token';
    try {
      let ttsCalls = 0;
      const fakeMp3 = Buffer.from('ID3-studio-mp3-sample').toString('base64');
      const fakeFetch: typeof fetch = async (input) => {
        const url = String(input);
        if (url.includes('texttospeech.googleapis.com')) {
          ttsCalls += 1;
          return new Response(JSON.stringify({ audioContent: fakeMp3 }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'Log 24 pages on Shelf B' }] } }]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      };

      const first = await synthesizeCloudSpeech(
        'Read 24 pages from Shelf B.',
        { voice: 'en-IN-Chirp3-HD-Aoede' },
        fakeFetch
      );
      expect(first.mimeType).toBe('audio/mpeg');
      expect(first.voice).toBe('en-IN-Chirp3-HD-Aoede');
      expect(first.audio.toString('utf8')).toBe('ID3-studio-mp3-sample');

      // Second identical call hits memory cache with zero network requests
      const second = await synthesizeCloudSpeech(
        'Read 24 pages from Shelf B.',
        { voice: 'en-IN-Chirp3-HD-Aoede' },
        fakeFetch
      );
      expect(second.audio.equals(first.audio)).toBe(true);
      expect(ttsCalls).toBe(1);

      const audioClipB64 = Buffer.from('webm-opus-audio-bytes-placeholder').toString('base64');
      const normalized = normalizeAudioPayload(`data:audio/webm;codecs=opus;base64,${audioClipB64}`, 'audio/webm;codecs=opus');
      expect(normalized.mimeType).toBe('audio/webm');

      const transcribed = await transcribeAudioClip(audioClipB64, 'audio/webm;codecs=opus', fakeFetch);
      expect(transcribed.transcript).toBe('Log 24 pages on Shelf B');
    } finally {
      if (prevToken === undefined) delete process.env.VERTEX_ACCESS_TOKEN;
      else process.env.VERTEX_ACCESS_TOKEN = prevToken;
    }
  });

  it('computes Today Focus Strip and delivers deduplicated 8 AM & 9 PM Echo briefings', async () => {
    const today = '2026-12-02';
    const pool = createGenericReadingPool(today, 12);

    const strip = await readTodayFocusStrip(pool, 'ws-books', 'reader@example.com', today);
    expect(strip.items).toHaveLength(1);
    expect(strip.items[0]).toMatchObject({
      table: 'Reading',
      label: 'Pages',
      unit: 'pages',
      actual: 12,
      target: 30,
      remaining: 18,
      satisfied: false
    });

    const morningText = await buildDeterministicEchoBriefing(
      pool,
      'ws-books',
      'reader@example.com',
      'morning',
      'Asia/Kolkata',
      new Date('2026-12-02T02:35:00Z') // 08:05 IST
    );
    expect(morningText).toContain('Good morning reader');
    expect(morningText).toContain('Pages in Reading (at least 30 pages)');

    const eveningText = await buildDeterministicEchoBriefing(
      pool,
      'ws-books',
      'reader@example.com',
      'evening',
      'Asia/Kolkata',
      new Date('2026-12-02T15:35:00Z') // 21:05 IST
    );
    expect(eveningText).toContain('Good evening reader');
    expect(eveningText).toContain('18 pages left on Pages in Reading');

    // Configure Echo bridge + enable scheduled briefings, verify deduplication within same day
    await saveAlexaOutboundSettings(pool, 'ws-books', 'reader@example.com', {
      bridgeUrl: 'https://alexa-gcp.example.run.app',
      apiKey: 'bridge-key-abc',
      device: 'Study Echo'
    });
    await saveEchoBriefingSettings(pool, 'ws-books', 'reader@example.com', {
      enabled: true,
      morningHour: 8,
      eveningHour: 21,
      timeZone: 'Asia/Kolkata'
    });
    expect((await readEchoBriefingStatus(pool, 'ws-books', 'reader@example.com')).enabled).toBe(true);

    let spokenCount = 0;
    const fakeBridgeFetch: typeof fetch = async () => {
      spokenCount += 1;
      return new Response(JSON.stringify({ ok: true, device: 'Study Echo' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    };

    const at8amIst = new Date('2026-12-02T02:35:00Z');
    expect(await runScheduledEchoBriefings(pool, at8amIst, fakeBridgeFetch)).toBe(1);
    // Second check at 08:20 IST on same date must not re-fire
    expect(await runScheduledEchoBriefings(pool, new Date('2026-12-02T02:50:00Z'), fakeBridgeFetch)).toBe(0);
    expect(spokenCount).toBe(1);
  });
});
