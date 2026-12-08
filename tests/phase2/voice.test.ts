import { describe, expect, it } from 'vitest';
import * as personalVoice from '../../apps/health-web/public/personal-voice.js';

const voice = personalVoice as typeof personalVoice & {
  phraseSendWaitMs(phrase: string): number;
  isFillerPhrase(phrase: string): boolean;
  splitSpokenReply(text: string, maxChars?: number): { lead: string; rest: string };
  rangeControlVisible(spec: { queries?: Array<{ params?: { days?: number } }> }): boolean;
  chooseRecognitionLangs(reports: Record<string, string>): string[];
};

describe('phrase send wait', () => {
  it('holds a phrase that ends with and, or, a number, or a filler', () => {
    expect(voice.phraseSendWaitMs('two eggs and')).toBe(1600);
    expect(voice.phraseSendWaitMs('eggs or')).toBe(1600);
    expect(voice.phraseSendWaitMs('um')).toBe(1600);
    expect(voice.phraseSendWaitMs('uh')).toBe(1600);
    expect(voice.phraseSendWaitMs('eighty two')).toBe(1600);
    expect(voice.phraseSendWaitMs('eighty two point')).toBe(1600);
    expect(voice.phraseSendWaitMs('eighty two point four')).toBe(1600);
    expect(voice.phraseSendWaitMs('82.4')).toBe(1600);
  });

  it('keeps the short wait for a clear short phrase', () => {
    expect(voice.phraseSendWaitMs('yes')).toBe(450);
    expect(voice.phraseSendWaitMs('stop')).toBe(450);
    expect(voice.phraseSendWaitMs('two eggs')).toBe(450);
  });

  it('uses the settled wait for a longer finished phrase', () => {
    expect(voice.phraseSendWaitMs('show my weight this week')).toBe(1000);
  });

  it('does not treat a filler-only phrase as something to send', () => {
    expect(voice.isFillerPhrase('um')).toBe(true);
    expect(voice.isFillerPhrase('uh')).toBe(true);
    expect(voice.isFillerPhrase('Um.')).toBe(true);
    expect(voice.isFillerPhrase('um, two eggs')).toBe(false);
    expect(voice.isFillerPhrase('two eggs and')).toBe(false);
    expect(voice.isFillerPhrase('')).toBe(false);
  });
});

describe('spoken reply split', () => {
  it('speaks the first sentence and leaves the rest unread', () => {
    const split = voice.splitSpokenReply('You had two eggs. The table stays on screen.');
    expect(split.lead).toBe('You had two eggs.');
    expect(split).toEqual({
      lead: 'You had two eggs.',
      rest: 'The table stays on screen.'
    });
    expect(voice.splitSpokenReply('82.4 kg.')).toEqual({ lead: '82.4 kilograms.', rest: '' });
    expect(voice.splitSpokenReply('')).toEqual({ lead: '', rest: '' });
  });

  it('keeps a long reply to a short first sentence', () => {
    const reply = `You had two eggs. ${'The table stays on screen. '.repeat(30)}`;
    const parts = voice.splitSpokenReply(reply);
    expect(parts.lead).toBe('You had two eggs.');
    expect(parts.rest.length).toBeGreaterThan(400);
    expect(parts.lead.length).toBeLessThan(80);
  });

  it('cuts a single very long sentence instead of reading all of it', () => {
    const reply = `${'alpha '.repeat(120).trim()}.`;
    const parts = voice.splitSpokenReply(reply);
    expect(parts.lead.length).toBeLessThanOrEqual(180);
    expect(parts.lead.length).toBeGreaterThan(40);
    expect(parts.rest.length).toBeGreaterThan(200);
  });
});

describe('day range control', () => {
  it('shows for any table whose query has a day window', () => {
    expect(voice.rangeControlVisible({ queries: [{ params: { days: 28 } }] })).toBe(true);
    expect(voice.rangeControlVisible({ queries: [{ params: {} }] })).toBe(false);
  });
});

describe('recognition language choice', () => {
  it('asks for Indian English and US English when the browser has both', () => {
    expect(voice.chooseRecognitionLangs({
      'en-IN,en-US': 'available',
      'en-IN': 'available',
      'en-US': 'available'
    })).toEqual(['en-IN', 'en-US']);
  });

  it('uses Indian English alone when the pair is not accepted', () => {
    expect(voice.chooseRecognitionLangs({
      'en-IN,en-US': 'unsupported',
      'en-IN': 'available',
      'en-US': 'available'
    })).toEqual(['en-IN']);
  });

  it('falls back to US English when Indian English is not available', () => {
    expect(voice.chooseRecognitionLangs({
      'en-IN,en-US': 'unavailable',
      'en-IN': 'unavailable',
      'en-US': 'available'
    })).toEqual(['en-US']);
    expect(voice.chooseRecognitionLangs({})).toEqual(['en-US']);
  });
});
