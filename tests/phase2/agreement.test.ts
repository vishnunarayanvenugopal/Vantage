import { describe, expect, it } from 'vitest';
import { splitAgreement, splitCancel } from '../../apps/health-web/src/assistant-config.js';

describe('conversation agreement', () => {
  it('treats a leading yes as agreement and keeps the rest of the message', () => {
    expect(splitAgreement('yes')).toEqual({ rest: '' });
    expect(splitAgreement('Yes for tracker\nlemon juice in one lemon')).toEqual({ rest: 'lemon juice in one lemon' });
    expect(splitAgreement('okay, please')).toEqual({ rest: '' });
  });

  it('does not treat a hesitant yes, or a word that only starts with yes, as agreement', () => {
    expect(splitAgreement('yes but change the fields')).toBeUndefined();
    expect(splitAgreement('yesterday I ate eggs')).toBeUndefined();
  });

  it('cancels on a leading no and keeps a following question', () => {
    expect(splitCancel('no')).toEqual({ rest: '' });
    expect(splitCancel('no, show my weight')).toEqual({ rest: 'show my weight' });
    expect(splitCancel('no but save it')).toBeUndefined();
  });

  it('confirms only a bare agree word, or that word plus a short name', () => {
    expect(splitAgreement('yes')).toEqual({ rest: '' });
    expect(splitAgreement('Yes for tracker')).toEqual({ rest: '' });
    expect(splitAgreement('ok.')).toEqual({ rest: '' });
    expect(splitAgreement('yes but make it 3')).toBeUndefined();
    expect(splitAgreement('save 82 kg')).toBeUndefined();
    expect(splitAgreement('ok so what about lunch')).toBeUndefined();
    expect(splitAgreement('sure, how many calories is that')).toBeUndefined();
    expect(splitAgreement('yes\n82 kg')).toBeUndefined();
  });

  it('keeps a yes that is followed by a separate request', () => {
    expect(splitAgreement("yes, and show today's food")).toEqual({ rest: "and show today's food" });
  });

  it('cancels only a bare no, not a food line or a goal that starts with a cancel word', () => {
    expect(splitCancel('no')).toEqual({ rest: '' });
    expect(splitCancel('nope')).toEqual({ rest: '' });
    expect(splitCancel('no sugar tea 1 cup')).toBeUndefined();
    expect(splitCancel('stop eating late is my goal')).toBeUndefined();
  });

  it('does not treat yep, yeah, or haan as yes', () => {
    expect(splitAgreement('yep')).toBeUndefined();
    expect(splitAgreement('yeah go ahead')).toBeUndefined();
    expect(splitAgreement('haan')).toBeUndefined();
  });
});
