import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildDriveAuthUrl, createOAuthState, decryptSecret, encryptSecret, verifyOAuthState } from '../apps/health-web/src/drive-oauth.js';

const saved = { ...process.env };
beforeEach(() => {
  process.env.VANTAGE_TOKEN_ENCRYPTION_KEY = 'test-secret-for-unit-tests';
  process.env.GOOGLE_DRIVE_CLIENT_ID = 'client-id-example';
});
afterEach(() => { process.env = { ...saved }; });

describe('secret encryption', () => {
  it('round-trips and uses a fresh iv each time', () => {
    const a = encryptSecret('refresh-token-value');
    expect(a).not.toContain('refresh-token-value');
    expect(decryptSecret(a)).toBe('refresh-token-value');
    expect(encryptSecret('refresh-token-value')).not.toBe(a);
  });
  it('rejects tampered text', () => {
    const raw = Buffer.from(encryptSecret('abc'), 'base64url');
    const last = raw.length - 1;
    raw[last] = (raw[last] ?? 0) ^ 1;
    expect(() => decryptSecret(raw.toString('base64url'))).toThrow();
  });
  it('accepts a 32-byte hex key', () => {
    process.env.VANTAGE_TOKEN_ENCRYPTION_KEY = 'ab'.repeat(32);
    expect(decryptSecret(encryptSecret('x'))).toBe('x');
  });
});

describe('oauth state', () => {
  it('round-trips a valid state', () => {
    const exp = Date.now() + 60_000;
    expect(verifyOAuthState(createOAuthState({ workspaceId: 'w1', owner: 'u1', exp }))).toEqual({ workspaceId: 'w1', owner: 'u1', exp });
  });
  it('rejects an expired state', () => {
    expect(verifyOAuthState(createOAuthState({ workspaceId: 'w1', owner: 'u1', exp: Date.now() - 1000 }))).toBeNull();
  });
  it('rejects a changed payload', () => {
    const state = createOAuthState({ workspaceId: 'w1', owner: 'u1', exp: Date.now() + 60_000 });
    const forged = `${Buffer.from(JSON.stringify({ w: 'w1', o: 'other', e: Date.now() + 60_000 })).toString('base64url')}.${state.split('.')[1]}`;
    expect(verifyOAuthState(forged)).toBeNull();
    expect(verifyOAuthState('garbage')).toBeNull();
  });
});

describe('buildDriveAuthUrl', () => {
  it('asks for offline access and carries the state', () => {
    const url = new URL(buildDriveAuthUrl({ state: 'st-1', redirectUri: 'https://example.test/cb', loginHint: 'a@b.test' }));
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('prompt')).toBe('consent');
    expect(url.searchParams.get('include_granted_scopes')).toBe('true');
    expect(url.searchParams.get('state')).toBe('st-1');
    expect(url.searchParams.get('redirect_uri')).toBe('https://example.test/cb');
    expect(url.searchParams.get('login_hint')).toBe('a@b.test');
  });
});
