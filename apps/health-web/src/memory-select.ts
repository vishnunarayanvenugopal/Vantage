const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export type PromptMemory = {
  id: string;
  kind: string;
  body: string;
  strength: number;
  lastSeenAt: Date | string;
  lastUsedAt?: Date | string | null;
};

type Ranked<T> = { item: T; index: number };

function seenTime(value: Date | string): number {
  const time = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(time) ? time : 0;
}

function isRecent(value: Date | string | null | undefined, now: number): boolean {
  if (value == null) return false;
  const time = value instanceof Date ? value.getTime() : Date.parse(value);
  if (!Number.isFinite(time)) return false;
  const age = now - time;
  return age >= 0 && age <= WEEK_MS;
}

function wordsOf(text: string): Set<string> {
  const words = new Set<string>();
  for (const word of text.toLowerCase().split(/[^a-z]+/)) {
    if (word.length >= 3) words.add(word);
  }
  return words;
}

function overlapScore(messageWords: Set<string>, body: string): number {
  let score = 0;
  for (const word of wordsOf(body)) {
    if (!messageWords.has(word)) continue;
    score += 1;
    if (score >= 5) return 5;
  }
  return score;
}

function scoreItem(item: PromptMemory, messageWords: Set<string>, now: number): number {
  const used = isRecent(item.lastUsedAt, now) ? 3 : 0;
  const seen = isRecent(item.lastSeenAt, now) ? 2 : 0;
  return item.strength * 10 + used + seen + overlapScore(messageWords, item.body);
}

function compareProtected<T extends PromptMemory>(left: Ranked<T>, right: Ranked<T>): number {
  if (right.item.strength !== left.item.strength) return right.item.strength - left.item.strength;
  const seen = seenTime(right.item.lastSeenAt) - seenTime(left.item.lastSeenAt);
  if (seen !== 0) return seen;
  return left.index - right.index;
}

/** Pick at most `limit` items for a prompt. Style and limit stay even when other items overlap the message more. */
export function selectMemoryForPrompt<T extends PromptMemory>(items: readonly T[], message: string, limit = 12): T[] {
  const cap = Math.max(0, Math.floor(limit));
  if (cap === 0 || items.length === 0) return [];
  const now = Date.now();
  const indexed = items.map((item, index) => ({ item, index }));
  const pinned = indexed.filter(entry => entry.item.kind === 'style' || entry.item.kind === 'limit');
  pinned.sort(compareProtected);
  const chosen = pinned.slice(0, cap);
  if (chosen.length >= cap) return chosen.map(entry => entry.item);
  const messageWords = wordsOf(message);
  const rest = indexed
    .filter(entry => entry.item.kind !== 'style' && entry.item.kind !== 'limit')
    .map(entry => ({ ...entry, score: scoreItem(entry.item, messageWords, now) }));
  rest.sort((left, right) => right.score - left.score || compareProtected(left, right));
  for (const entry of rest) {
    if (chosen.length >= cap) break;
    chosen.push(entry);
  }
  return chosen.map(entry => entry.item);
}
