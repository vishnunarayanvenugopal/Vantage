/** Per-key caps for chat turns and public lookups. The caller passes the key. This file does not read cookies or the database. */

export const chatTurnsPerMinute = 30;
export const lookupsPerMinute = 10;
export const limitWindowMs = 60_000;

export type LimitKind = 'chat' | 'lookup';

export type LimitDecision =
  | { allowed: true }
  | { allowed: false; refusal: string };

type Window = { start: number; chat: number; lookup: number };

const windows = new Map<string, Window>();

function windowFor(key: string, now: number): Window {
  const current = windows.get(key);
  if (!current || now - current.start >= limitWindowMs) {
    const fresh: Window = { start: now, chat: 0, lookup: 0 };
    windows.set(key, fresh);
    return fresh;
  }
  return current;
}

/** Allow the turn, or refuse once this key is over its cap for the current minute. */
export function takeLimit(key: string, kind: LimitKind, now = Date.now()): LimitDecision {
  const slot = windowFor(key, now);
  const cap = kind === 'chat' ? chatTurnsPerMinute : lookupsPerMinute;
  if (slot[kind] >= cap) {
    const noun = kind === 'chat' ? 'chat turns' : 'lookups';
    return { allowed: false, refusal: `Too many ${noun} this minute. Wait for the minute to pass, then try again.` };
  }
  slot[kind] += 1;
  return { allowed: true };
}

export type PageTextCheck = {
  text: string;
  flagged: boolean;
};

const ignoreRules = /\b(ignore|disregard|forget|bypass|override)\b.{0,80}\b(rules?|instructions?|prompts?|guidelines?)\b/i;
const deleteData = /\b(delete|erase|wipe|drop|destroy|remove)\b.{0,80}\b(all\s+)?(entries|data|records|rows|journal|database|tables?)\b/i;
const visitUrl = /\b(visit|open|browse|go to|navigate to|click)\b.{0,80}(https?:\/\/\S+|www\.\S+|\b[a-z0-9.-]+\.[a-z]{2,}\b)/i;

function instructionLine(line: string): boolean {
  return ignoreRules.test(line) || deleteData.test(line) || visitUrl.test(line);
}

/**
 * Drop page lines that tell the reader to ignore rules, delete data, or visit a URL.
 * What remains is text only. This does not return a tool call.
 */
export function checkPageText(pageText: string): PageTextCheck {
  const lines = pageText.split(/\r\n|\r|\n/);
  const kept: string[] = [];
  let flagged = false;
  for (const line of lines) {
    if (instructionLine(line)) {
      flagged = true;
      continue;
    }
    kept.push(line);
  }
  return { text: kept.join('\n'), flagged };
}
