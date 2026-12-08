export type VoiceLike = {
  name: string;
  lang: string;
  localService: boolean;
  default: boolean;
  voiceURI: string;
};

export const VOICE_RATE_KEY: string;
export const VOICE_PITCH_KEY: string;
export const VOICE_BARGE_IN_KEY: string;
export function rankVoices<T extends VoiceLike>(voices: T[]): T[];
export function voiceSettings(): { rate: number; pitch: number };
export function saveVoiceSettings(input: { rate?: number; pitch?: number }): boolean;
export function bargeInEnabled(): boolean;
export function setBargeIn(enabled: boolean): boolean;
export function normalizeForSpeech(text: string): string;
export function splitForSpeech(text: string, maxChars?: number): string[];
export function isBackchannel(text: string): boolean;
export function isStopCommand(text: string): boolean;
export function isStopIntent(text: string): boolean;
export function isBargeInPhrase(text: string): boolean;
export function isBargeInCandidate(
  partial: string,
  spoken: string,
  sinceSpeechStartMs: number,
  options?: { echoWindowMs?: number; minWords?: number }
): boolean;
export function isLikelyEcho(text: string, spoken: string, threshold?: number): boolean;
