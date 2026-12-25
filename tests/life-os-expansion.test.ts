import { describe, expect, it } from 'vitest';
import {
  approveQrLoginChallenge,
  consumeApprovedQrLoginChallenge,
  createQrLoginChallenge,
  denyQrLoginChallenge,
  encodeQrMatrix,
  extractQrChallengeId,
  extractVantageRelativePathFromUrl,
  renderQrSvg
} from '../apps/health-web/src/qr-login.js';
import { buildDailyRouteTimeline } from '../apps/health-web/src/location-sharing.js';
import { looksLikeClarifyingQuestion } from '../apps/health-web/src/unresolved-followup.js';
import { extractQuickCaptureFields } from '../apps/health-web/src/sinking-fund.js';
import {
  buildGoogleMapsEmbedUrl,
  buildGoogleMapsPinUrl,
  buildGoogleMapsRouteUrl,
  extractJpegExifMetadata,
  haversineKm,
  validateGooglePhotosAlbumUrl
} from '../apps/health-web/src/journey-logbook.js';
import {
  connectorShortcutBatchSchema,
  enrichSamplesFromCatalog,
  parseShortcutCoordinates,
  parseShortcutMetricPayload
} from '../apps/health-web/src/connector-sync.js';
import { defaultPulseSlotsForCount, detectPulseTableShapes } from '../apps/health-web/src/state-pulse-correlations.js';

describe('bidirectional QR scan-to-login & website session bridge', () => {
  it('encodes scannable QR SVG and enforces single-use challenge lifecycle', () => {
    const ch = createQrLoginChallenge({
      botUsername: 'Vantage360bot',
      publicOrigin: 'https://workspace.example.org',
      nextPath: '/personal-dashboard#boards',
      userAgent: 'Macintosh Safari'
    });
    expect(ch.svg).toContain('<svg');
    expect(encodeQrMatrix(ch.qrUrl).length).toBeGreaterThanOrEqual(29);
    expect(renderQrSvg('hello')).toContain('path d=');

    expect(extractQrChallengeId(ch.qrUrl)).toBe(ch.challengeId);
    expect(extractQrChallengeId(ch.rawCode)).toBe(ch.challengeId);

    // Pending before approval
    expect(consumeApprovedQrLoginChallenge(ch.challengeId).status).toBe('pending');

    // Approve from linked device
    const approved = approveQrLoginChallenge(ch.challengeId, {
      username: 'reader_one',
      workspace: 'personal-reader'
    });
    expect(approved.ok).toBe(true);

    // First poll consumes atomically; second poll cannot replay
    const firstPoll = consumeApprovedQrLoginChallenge(ch.challengeId);
    expect(firstPoll.status).toBe('approved');
    expect(firstPoll.approvedBy?.username).toBe('reader_one');
    expect(firstPoll.nextPath).toBe('/personal-dashboard#boards');

    const replayPoll = consumeApprovedQrLoginChallenge(ch.challengeId);
    expect(replayPoll.status).toBe('consumed');
  });

  it('supports denying a QR login challenge and extracting safe relative website paths', () => {
    const ch = createQrLoginChallenge({
      publicOrigin: 'https://workspace.example.org',
      nextPath: '//evil.example.com'
    });
    // Protocol-relative redirect attempts fall back to /personal-dashboard
    expect(ch.nextPath).toBe('/personal-dashboard');
    expect(denyQrLoginChallenge(ch.challengeId)).toBe(true);
    expect(consumeApprovedQrLoginChallenge(ch.challengeId).status).toBe('denied');

    const rel = extractVantageRelativePathFromUrl(
      'https://workspace.example.org/personal-dashboard?tab=Reading#charts',
      ['https://workspace.example.org']
    );
    expect(rel).toBe('/personal-dashboard?tab=Reading#charts');
    expect(
      extractVantageRelativePathFromUrl('https://other.example.org/page', ['https://workspace.example.org'])
    ).toBeNull();
  });
});

describe('unresolved clarifying question detector', () => {
  it('flags unanswered clarifying prompts when no rows were saved and ignores saved confirmations', () => {
    expect(
      looksLikeClarifyingQuestion(
        'Read 40 pages of Dune and 20 pages of Foundation',
        'Which shelf should I file those two reading entries under?',
        false
      )
    ).toBe(true);

    expect(
      looksLikeClarifyingQuestion(
        'Read 40 pages of Dune on Sci-Fi shelf',
        'Saved 40 pages to Reading. Anything else today?',
        true
      )
    ).toBe(false);
  });
});

describe('quick transaction text parser', () => {
  it('extracts numeric amount, direction, and counterparty from SMS/UPI strings', () => {
    const out = extractQuickCaptureFields('Paid Rs. 340.50 to Corner Bookshop via UPI ref 401922');
    expect(out).not.toBeNull();
    expect(out?.amount).toBe(340.5);
    expect(out?.direction).toBe('outflow');
    expect(out?.counterparty).toContain('Corner Bookshop');

    const inflow = extractQuickCaptureFields('Credited INR 12,500 from Studio Client');
    expect(inflow?.amount).toBe(12500);
    expect(inflow?.direction).toBe('inflow');
  });
});

describe('journey logbook Google Maps, Google Photos & binary JPEG EXIF parser', () => {
  it('builds Google Maps pin, embed, and multi-stop route URLs and validates Google Photos albums', () => {
    expect(buildGoogleMapsPinUrl(12.9716, 77.5946)).toContain('12.971600,77.594600');
    expect(buildGoogleMapsEmbedUrl(12.9716, 77.5946)).toContain('output=embed');
    const route = buildGoogleMapsRouteUrl([
      { latitude: 12.9716, longitude: 77.5946 },
      { latitude: 13.3702, longitude: 77.6835 }
    ]);
    expect(route).toContain('origin=12.971600%2C77.594600');
    expect(route).toContain('destination=13.370200%2C77.683500');
    expect(haversineKm(12.9716, 77.5946, 13.3702, 77.6835)).toBeGreaterThan(40);
    expect(validateGooglePhotosAlbumUrl('https://photos.app.goo.gl/AbCdEf123456')).toBe(
      'https://photos.app.goo.gl/AbCdEf123456'
    );
    expect(() => validateGooglePhotosAlbumUrl('https://evil.example.com/album')).toThrow();
  });

  it('gracefully returns null metadata on non-EXIF buffers', () => {
    const meta = extractJpegExifMetadata(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    expect(meta.latitude).toBeNull();
    expect(meta.longitude).toBeNull();
  });
});

describe('catalog-driven derived metrics & morning readiness score', () => {
  it('computes readiness_score and total_energy_burned from shortcut batch payloads', () => {
    const samples = parseShortcutMetricPayload({
      source: 'apple-health',
      onDate: '2026-12-25',
      atTime: '07:30',
      timeZone: 'Asia/Kolkata',
      metrics: {
        active_energy: 800,
        resting_energy: 1750,
        sleep_hours: 7.75,
        hrv: 60,
        resting_heart_rate: 54
      }
    });
    const byKey = new Map(samples.map(s => [s.metricKey, s.value]));
    expect(byKey.get('total_energy_burned')).toBe(2550);
    expect(byKey.get('readiness_score')).toBe(100);
    // Idempotent when enriched again
    expect(enrichSamplesFromCatalog(samples).length).toBe(samples.length);
  });
});

describe('multi-window qualitative pulse check-in & shape detection', () => {
  it('detects state/pulse tables by shape and ignores multi-metric inventory tables', () => {
    const shapes = detectPulseTableShapes([
      {
        id: 't-pulse',
        name: 'Workshop Reflections',
        timeField: 'on_date',
        fields: [
          { name: 'on_date', label: 'Date', type: 'date', required: true },
          { name: 'at_time', label: 'Clock', type: 'time', required: false },
          { name: 'state', label: 'Focus state', type: 'text', required: false },
          { name: 'intensity', label: 'Intensity (1-10)', type: 'number', required: false },
          { name: 'context', label: 'Trigger', type: 'text', required: false }
        ]
      },
      {
        id: 't-inv',
        name: 'Library Ledger',
        timeField: 'on_date',
        fields: [
          { name: 'on_date', label: 'Date', type: 'date', required: true },
          { name: 'shelf', label: 'Shelf', type: 'text', required: true },
          { name: 'cost', label: 'Cost', type: 'money', required: true }
        ]
      }
    ]);
    expect(shapes).toHaveLength(1);
    expect(shapes[0]?.tableName).toBe('Workshop Reflections');
    expect(shapes[0]?.stateField).toBe('state');
    expect(shapes[0]?.intensityField).toBe('intensity');
    expect(defaultPulseSlotsForCount(3)).toHaveLength(3);
    expect(defaultPulseSlotsForCount(4)).toHaveLength(4);
    expect(defaultPulseSlotsForCount(6)).toHaveLength(6);
  });
});

describe('iOS Shortcut GPS coordinates, quick-capture & notification batch parsing', () => {
  it('parses combined "lat,lon" coordinates and separate latitude/longitude while rejecting disabled/zero GPS', () => {
    const c1 = parseShortcutCoordinates(
      connectorShortcutBatchSchema.parse({
        coordinates: '12.9121, 77.6446',
        triggerContext: 'shortcut_sync'
      })
    );
    expect(c1).toEqual({ latitude: 12.9121, longitude: 77.6446 });

    const c2 = parseShortcutCoordinates(
      connectorShortcutBatchSchema.parse({
        latitude: '12.9716',
        longitude: '77.5946',
        accuracyMeters: '14.5'
      })
    );
    expect(c2).toEqual({ latitude: 12.9716, longitude: 77.5946, accuracyMeters: 14.5 });

    // Disabled GPS ("" or "0,0") returns null so location is never overwritten with (0, 0)
    expect(parseShortcutCoordinates(connectorShortcutBatchSchema.parse({ coordinates: '' }))).toBeNull();
    expect(parseShortcutCoordinates(connectorShortcutBatchSchema.parse({ coordinates: '0,0' }))).toBeNull();
  });

  it('renders valid browser JavaScript inside the Telegram Mini App HTML shell without template-literal escape breaks', async () => {
    const mod = await import('../tooling/telegram-adapter/miniapp.mjs');
    const srv = mod.startTelegramMiniAppServer({
      port: 0,
      botToken: 'test-token',
      vantageLocalUrl: 'http://127.0.0.1:4180',
      vantagePublicUrl: 'http://127.0.0.1:4180',
      getLinkedUser: () => null
    });
    try {
      await new Promise(resolve => setTimeout(resolve, 60));
      const addr = srv.address() as { port: number };
      const html = await (await fetch(`http://127.0.0.1:${addr.port}/`)).text();
      const match = html.match(/<script type="module">([\s\S]*?)<\/script>/);
      expect(match).not.toBeNull();
      const strippedImports = match![1]!.replace(/^import\s+.*$/gm, '');
      expect(() => new Function(strippedImports)).not.toThrow();
    } finally {
      srv.close();
    }
  });
});

describe('daily route timeline builder', () => {
  const pt = (lat: number, lon: number, place: string, at: string) => ({
    latitude: lat,
    longitude: lon,
    placeText: place,
    areaText: place,
    cityText: '',
    recordedAt: at
  });

  it('groups nearby breadcrumbs into stops with dwell minutes', () => {
    const tl = buildDailyRouteTimeline(
      [
        pt(10, 20, 'Alpha', '2026-01-05T03:00:00.000Z'),
        pt(10.0001, 20.0001, 'Alpha', '2026-01-05T03:30:00.000Z'),
        pt(10.02, 20, 'Beta', '2026-01-05T04:00:00.000Z'),
        pt(10.02, 20, 'Beta', '2026-01-05T04:20:00.000Z')
      ],
      '2026-01-05'
    );
    expect(tl.localDate).toBe('2026-01-05');
    expect(tl.pointsCount).toBe(4);
    expect(tl.stopCount).toBe(2);
    expect(tl.stops[0]!.placeText).toBe('Alpha');
    expect(tl.stops[0]!.pointCount).toBe(2);
    expect(tl.stops[0]!.dwellMinutes).toBe(60);
    expect(tl.stops[1]!.dwellMinutes).toBe(20);
  });

  it('computes haversine distance (0.02 deg latitude is about 2.22 km)', () => {
    const tl = buildDailyRouteTimeline([
      pt(10, 20, 'A', '2026-01-05T03:00:00.000Z'),
      pt(10.02, 20, 'B', '2026-01-05T04:00:00.000Z')
    ]);
    expect(tl.totalDistanceKm).toBeGreaterThan(2.2);
    expect(tl.totalDistanceKm).toBeLessThan(2.25);
  });

  it('builds a Google Maps route URL, and null for no points', () => {
    const tl = buildDailyRouteTimeline([
      pt(10, 20, 'A', '2026-01-05T03:00:00.000Z'),
      pt(10.02, 20, 'B', '2026-01-05T04:00:00.000Z'),
      pt(10.04, 20, 'C', '2026-01-05T05:00:00.000Z')
    ]);
    expect(tl.mapsRouteUrl).toContain('https://www.google.com/maps/dir/?api=1');
    expect(tl.mapsRouteUrl).toContain('origin=10.000000%2C20.000000');
    expect(tl.mapsRouteUrl).toContain('waypoints=');
    expect(buildDailyRouteTimeline([]).mapsRouteUrl).toBeNull();
    expect(buildDailyRouteTimeline([]).stopCount).toBe(0);
  });
});
