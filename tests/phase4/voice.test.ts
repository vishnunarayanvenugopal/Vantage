import { describe, expect, it } from 'vitest';
import {
  bargeInEnabled, isBackchannel, isBargeInCandidate, isBargeInPhrase, isLikelyEcho, isStopCommand, isStopIntent,
  normalizeForSpeech, rankVoices, splitForSpeech
} from '../../apps/health-web/public/personal-voice.js';

const voice = (name: string, lang = 'en-US', localService = true, isDefault = false) =>
  ({ name, lang, localService, default: isDefault, voiceURI: name });

describe('personal voice', () => {
  it('prefers a natural local English voice over novelty voices', () => {
    const ranked = rankVoices([
      voice('Zarvox'), voice('Compact Robot'), voice('Google US English'), voice('Samantha'), voice('Daniel', 'en-GB')
    ]);
    expect(ranked[0]!.name).toBe('Samantha');
    expect(ranked.at(-1)!.name).toBe('Zarvox');
  });

  it('normalizes units and strips markdown for speech', () => {
    expect(normalizeForSpeech('**Today** is 82.4 kg and 300 kcal — good & steady.'))
      .toBe('Today is 82.4 kilograms and 300 calories, good and steady.');
  });

  it('splits long replies into bounded speech chunks', () => {
    const chunks = splitForSpeech('First sentence. Second sentence with more detail. Third sentence.', 30);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every(chunk => chunk.length <= 40)).toBe(true);
  });

  it('recognizes backchannels and stop commands without treating them as new turns', () => {
    expect(isBackchannel('mm-hmm')).toBe(true);
    expect(isBackchannel('actually make it thirty days')).toBe(false);
    expect(isStopCommand('wait')).toBe(true);
    expect(isStopCommand('stop')).toBe(true);
    expect(isStopCommand('show my weight')).toBe(false);
    expect(isStopIntent('Uh can you show my last seven days wait')).toBe(true);
    expect(isStopIntent('show my weight')).toBe(false);
  });

  it('does not treat the assistant echo or a backchannel as barge-in', () => {
    expect(isBargeInCandidate('today is 82.4 kilograms', 'Today is 82.4 kilograms.', 800)).toBe(false);
    expect(isBargeInCandidate('mm-hmm', 'Today is 82.4 kilograms.', 800)).toBe(false);
    expect(isBargeInCandidate('actually show thirty days', 'Today is 82.4 kilograms.', 800)).toBe(true);
    expect(isBargeInCandidate('actually show thirty days', 'Today is 82.4 kilograms.', 100)).toBe(false);
  });

  it('requires an explicit phrase to barge in while Life OS is speaking', () => {
    expect(bargeInEnabled()).toBe(false);
    expect(isBargeInPhrase('actually show thirty days')).toBe(true);
    expect(isBargeInPhrase('wait')).toBe(true);
    expect(isBargeInPhrase('show thirty days')).toBe(false);
    expect(isBargeInPhrase('I only have to observe the')).toBe(false);
  });

  it('detects a full self-echo without suppressing a genuine follow-up', () => {
    expect(isLikelyEcho(
      'Hello I am your Life OS here to help with your weight nutrition and finance questions',
      'Hello! I’m your Life OS, here to help with your weight, nutrition, and finance questions.'
    )).toBe(true);
    expect(isLikelyEcho('show me the last thirty days', 'Today is 82.4 kilograms.')).toBe(false);
  });
});
