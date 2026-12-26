import { describe, expect, it } from 'vitest';
import {
  bareAcknowledgement,
  deliveriesPromptBlock,
  integrationsPromptBlock,
  sanitizeConnectedIntegrations,
  speakerPinLine
} from '../apps/health-web/src/chat-context.js';
import { isDuplicateReminder } from '../apps/health-web/src/reminder-notifications.js';

describe('connectedIntegrations', () => {
  it('keeps two booleans and a count and drops everything else', () => {
    const clean = sanitizeConnectedIntegrations({
      gmailConnected: true,
      driveConnected: 'yes',
      calendarCount: 3.7,
      refreshToken: 'secret-refresh',
      encryptedRefreshToken: 'secret-enc',
      accessToken: 'secret-access'
    });
    expect(clean).toEqual({ gmailConnected: true, driveConnected: false, calendarCount: 3 });
    const prompt = integrationsPromptBlock({ gmailConnected: true, refreshToken: 'secret-refresh', accessToken: 'secret-access' });
    expect(prompt).not.toContain('secret');
    expect(prompt).toContain('/email connect');
    expect(prompt).toContain('/cal connect');
    expect(prompt).toContain('/drive connect');
  });

  it('defaults to nothing connected on bad input', () => {
    expect(sanitizeConnectedIntegrations(null)).toEqual({ gmailConnected: false, driveConnected: false, calendarCount: 0 });
    expect(sanitizeConnectedIntegrations({ calendarCount: -4 }).calendarCount).toBe(0);
  });

  it('only offers the mail tool when connected', () => {
    expect(integrationsPromptBlock({ gmailConnected: false })).not.toContain('email.recent');
    expect(integrationsPromptBlock({ gmailConnected: true })).toContain('email.recent');
  });
});

describe('speaker pin, deliveries and acknowledgements', () => {
  it('pins the active speaker', () => {
    const line = speakerPinLine('ws-1', 'reader@example.com');
    expect(line).toContain('reader@example.com');
    expect(line).toContain('belongs to someone else');
  });

  it('lists the delivery records', () => {
    expect(deliveriesPromptBlock([])).toBe('');
    expect(deliveriesPromptBlock([{ at: '2026-12-25T08:00:00Z', title: 'Read pages', summary: '', status: 'delivered' }])).toContain('delivered');
  });

  it('recognises bare acknowledgements only', () => {
    expect(bareAcknowledgement('Thanks!')).toBe('thanks');
    expect(bareAcknowledgement('got it')).toBe('ack');
    expect(bareAcknowledgement('done')).toBe('ack');
    expect(bareAcknowledgement('ok add 3 pages')).toBeNull();
  });
});

describe('reminder deduplication', () => {
  const base = { title: 'Return library book', timeOfDay: '09:00', onceDate: null, daysOfWeek: [1, 3] };
  const now = Date.UTC(2026, 11, 26, 9, 0, 30);
  const fresh = { ...base, enabled: true, createdAtMs: now - 20_000 };

  it('treats the same reminder made seconds ago as a duplicate', () => {
    expect(isDuplicateReminder(fresh, { ...base, title: '  return  LIBRARY book ', daysOfWeek: [3, 1] }, now)).toBe(true);
  });

  it('does not match a different time, day, title, an old one, or a disabled one', () => {
    expect(isDuplicateReminder(fresh, { ...base, timeOfDay: '10:00' }, now)).toBe(false);
    expect(isDuplicateReminder(fresh, { ...base, onceDate: '2026-12-27' }, now)).toBe(false);
    expect(isDuplicateReminder(fresh, { ...base, title: 'Other' }, now)).toBe(false);
    expect(isDuplicateReminder({ ...fresh, createdAtMs: now - 61_000 }, base, now)).toBe(false);
    expect(isDuplicateReminder({ ...fresh, enabled: false }, base, now)).toBe(false);
  });
});
