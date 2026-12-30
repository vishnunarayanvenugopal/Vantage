import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import shippedJson from './assistant-config.json' with { type: 'json' };
import { measureById, measureId } from './measures.js';

export type AssistantConfig = {
  instructions: string;
  limits: { steps: number; parallelTools: number; modelTimeoutMs: number; replyChars: number; historyTurns: number };
  amountExamples: Array<{ match: string; example: string }>;
  locale: string;
  currency: string;
  agreeWords: string[];
  cancelWords: string[];
  undoWords: string[];
  alreadyDoneWords: string[];
};

const agreeWordDefaults = ['yes', 'y', 'ok', 'okay', 'sure', 'confirm', 'agreed', 'save'];
const cancelWordDefaults = ['no', 'nope', 'cancel', 'never mind', 'forget it', 'stop'];
const undoWordDefaults = ['undo', 'undo that', 'undo it', 'undo last', 'take that back', 'revert that'];
const alreadyDoneWordDefaults = ['already did', 'already had', 'already took', 'already done'];

const shipped = shippedJson as unknown as AssistantConfig;

function withDefaults(config: AssistantConfig): AssistantConfig {
  return {
    ...config,
    amountExamples: config.amountExamples ?? [],
    locale: config.locale ?? 'en',
    currency: config.currency ?? 'INR',
    agreeWords: config.agreeWords ?? agreeWordDefaults,
    cancelWords: config.cancelWords ?? cancelWordDefaults,
    undoWords: config.undoWords ?? undoWordDefaults,
    alreadyDoneWords: config.alreadyDoneWords ?? alreadyDoneWordDefaults
  };
}

export function assistantConfig(): AssistantConfig {
  try {
    const override = JSON.parse(readFileSync(join(homedir(), '.life-os', 'assistant.json'), 'utf8')) as Partial<AssistantConfig>;
    return withDefaults({
      ...shipped,
      ...override,
      limits: { ...shipped.limits, ...override.limits },
      amountExamples: override.amountExamples ?? shipped.amountExamples ?? []
    });
  } catch {
    return withDefaults(shipped);
  }
}

function wordBody(words: readonly string[]) {
  return [...words]
    .sort((left, right) => right.length - left.length)
    .map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
}

function wordPattern(words: readonly string[]) {
  return new RegExp(`^(?:${wordBody(words)})[.!?]?$`, 'i');
}

const hesitation = /^(?:but|except|wait|don'?t|do not|not|however)\b/i;
const questionStart = /^(?:how|what|why|when|where|who|which|whose|so|or|if)\b/i;
const politeTail = /^[,!]?\s*(?:please|thanks|thank you|now|do it|without (?:further|any) (?:approval|confirmation)(?:[,\s]+do it)?)\b[.!?]*$/i;
const shortName = /^[A-Za-z][A-Za-z'-]*(?:[ \t]+[A-Za-z][A-Za-z'-]*){0,2}$/;
const commandSentence = /^(?:and\s+|then\s+)?(?:please\s+)?(?:show|list|open|tell|compare|chart|draw|hide|display|give|find|read|check|see|look)\b(?:\s+\S+){2,}[.!?]?$/i;
const numberWords = new Set(['a', 'an', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten']);

function isKnownMeasureWord(word: string): boolean {
  const clean = word.toLowerCase().replace(/\./g, '').trim();
  if (!clean) return false;
  const id = measureId(clean);
  return id !== null && measureById(id) !== undefined;
}

export function looksLikeMeasurementPhrase(text: string): boolean {
  const value = text.trim();
  if (/^\d/.test(value)) return true;
  for (const match of value.matchAll(/\b\d+(?:[.,]\d+)?\s*([A-Za-z.]+)\b/g)) {
    if (match[1] && isKnownMeasureWord(match[1])) return true;
  }
  const lead = value.match(/^([A-Za-z]+)\s+([A-Za-z.]+)\b/);
  if (lead && lead[1] && lead[2] && numberWords.has(lead[1].toLowerCase()) && isKnownMeasureWord(lead[2])) {
    return true;
  }
  return false;
}

function isClearSecondSentence(text: string) {
  const value = text.trim();
  if (!value || hesitation.test(value) || questionStart.test(value) || looksLikeMeasurementPhrase(value)) return false;
  const clause = value.replace(/^(?:and|then)\s+/i, '').replace(/^please\s+/i, '');
  if (hesitation.test(clause) || questionStart.test(clause) || looksLikeMeasurementPhrase(clause)) return false;
  return commandSentence.test(value);
}

function splitLead(text: string, words: readonly string[], stripTarget: boolean): { rest: string } | undefined {
  const source = text.trim();
  const lead = source.match(new RegExp(`^(?:${wordBody(words)})\\b`, 'i'));
  if (!lead) return undefined;
  let rest = source.slice(lead[0].length);
  if (/^[,.!?]*$/.test(rest.trim()) || politeTail.test(rest.trim())) return { rest: '' };
  if (stripTarget) {
    const named = rest.match(/^\s*for[ \t]+([A-Za-z][A-Za-z'-]*(?:[ \t]+[A-Za-z][A-Za-z'-]*){0,2})/i);
    if (named && shortName.test(named[1] ?? '')) {
      rest = rest.slice(named[0].length);
      if (/^[,.!?]*$/.test(rest.trim()) || politeTail.test(rest.trim())) return { rest: '' };
    }
  }
  const newlineAt = rest.indexOf('\n');
  if (newlineAt !== -1) {
    const before = rest.slice(0, newlineAt).trim();
    const second = rest.slice(newlineAt + 1).trim();
    if (before && !/^[,.!?]*$/.test(before)) return undefined;
    if (!second || looksLikeMeasurementPhrase(second)) return undefined;
    return { rest: second };
  }
  const broken = rest.trim().match(/^(?:[.!?]\s*|(?:,\s*))([\s\S]+)$/);
  const second = broken?.[1]?.trim() ?? '';
  if (!second || !isClearSecondSentence(second)) return undefined;
  return { rest: second };
}

export function splitAgreement(text: string, words: readonly string[] = assistantConfig().agreeWords) {
  return splitLead(text, words, true);
}

export function splitCancel(text: string, words: readonly string[] = assistantConfig().cancelWords) {
  return splitLead(text, words, false);
}

export function agreePattern(words: readonly string[] = assistantConfig().agreeWords) {
  return wordPattern(words);
}

export function cancelPattern(words: readonly string[] = assistantConfig().cancelWords) {
  return wordPattern(words);
}

/** True when the whole message asks to undo the last change. */
export function isUndoRequest(text: string, words: readonly string[] = assistantConfig().undoWords): boolean {
  return wordPattern(words).test(text.trim().replace(/[,]/g, ''));
}

/** True when the whole message says the person already did the thing a reminder asked for. */
export function isAlreadyDoneReply(text: string, words: readonly string[] = assistantConfig().alreadyDoneWords): boolean {
  return wordPattern(words).test(text.trim().replace(/[,]/g, ''));
}
