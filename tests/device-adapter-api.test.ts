import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  claimDevicePairCode,
  consumeDeviceLaunchTicket,
  createDeviceLaunchTicket,
  createDevicePairCode
} from '../apps/health-web/src/device-adapter-api.js';
import { replyClaimsNewSave } from '../apps/health-web/src/turn-claim.js';
import { createHmac } from 'node:crypto';
import { verifyTelegramWebAppInitData } from '../tooling/telegram-adapter/miniapp.mjs';

describe('generic device adapter pairing & strict product isolation', () => {
  it('mints one-time 6-digit pairing codes with multi-user workspace isolation and expiry', async () => {
    const inserts: Array<{ sql: string; params: unknown[] }> = [];
    const fakePool = {
      query: async (sql: string, params: unknown[]) => {
        inserts.push({ sql, params });
        return { rows: [] };
      }
    } as unknown as Parameters<typeof claimDevicePairCode>[0];

    const p1 = createDevicePairCode('personal-u1', 'user_one', 1_000);
    const p2 = createDevicePairCode('personal-u2', 'user_two', 1_000);
    expect(p1.code).toMatch(/^\d{6}$/);
    expect(p2.code).toMatch(/^\d{6}$/);
    expect(p1.code).not.toBe(p2.code);

    // Valid claim binds exact workspace & username, and cannot be replayed
    const claimed1 = await claimDevicePairCode(fakePool, p1.spacedCode, 2_000);
    expect(claimed1).not.toBeNull();
    expect(claimed1?.username).toBe('user_one');
    expect(claimed1?.workspace).toBe('personal-u1');
    expect(claimed1?.token).toMatch(/^[a-f0-9]{64}$/);
    expect(inserts).toHaveLength(1);

    const replay = await claimDevicePairCode(fakePool, p1.code, 3_000);
    expect(replay).toBeNull();

    // Expired claim fails cleanly
    const expired = await claimDevicePairCode(fakePool, p2.code, 1_000 + 11 * 60_000);
    expect(expired).toBeNull();
  });

  it('catches unnumbered Added save claims in turn-claim', () => {
    expect(replyClaimsNewSave('Added your items to the table.')).toBe(true);
    expect(replyClaimsNewSave('I have added 3 items.')).toBe(true);
    expect(replyClaimsNewSave('Added? Which table would you like?')).toBe(false);
  });

  it('keeps zero Telegram adapter leakage inside apps/health-web/src and apps/health-web/public', () => {
    for (const dir of ['apps/health-web/src', 'apps/health-web/public']) {
      for (const file of readdirSync(dir)) {
        if (!/\.(ts|js|html|json|css)$/.test(file)) continue;
        const content = readFileSync(join(dir, file), 'utf8');
        expect(content.toLowerCase(), `${dir}/${file} must not contain telegram leakage`).not.toContain('telegram');
      }
    }
  });

  it('mints single-use 90s launch tickets and verifies Telegram WebApp HMAC-SHA256 initData', () => {
    const t = createDeviceLaunchTicket('personal-u1', 'user_one', 25, 10_000);
    expect(t.ticket).toMatch(/^[a-f0-9]{48}$/);
    const ok = consumeDeviceLaunchTicket(t.ticket, 20_000);
    expect(ok).toEqual({ workspace: 'personal-u1', username: 'user_one', revision: 25 });
    expect(consumeDeviceLaunchTicket(t.ticket, 21_000)).toBeNull();

    const fakeBotTok = '123456:TEST_BOT_SECRET_TOKEN_XYZ';
    const nowSec = Math.floor(Date.now() / 1000);
    const userJson = JSON.stringify({ id: 9164210257, first_name: 'Vishnu' });
    const dataCheck = `auth_date=${nowSec}\nuser=${userJson}`;
    const secret = createHmac('sha256', 'WebAppData').update(fakeBotTok).digest();
    const hash = createHmac('sha256', secret).update(dataCheck).digest('hex');
    const qs = new URLSearchParams({ auth_date: String(nowSec), user: userJson, hash }).toString();

    expect(verifyTelegramWebAppInitData(qs, fakeBotTok)).toEqual({ id: 9164210257, first_name: 'Vishnu' });
    expect(verifyTelegramWebAppInitData(qs, 'wrong-token')).toBeNull();
  });
});
