import { z } from 'zod';

/**
 * What the model says it did in a turn, checked against what the tools of that turn actually did.
 * Nothing here reads the person's words or the reply text. Only the claim and the tool trace are compared.
 */

export const claimedAction = z.enum(['read', 'staged', 'saved', 'none']);
export type ClaimedAction = z.infer<typeof claimedAction>;

export const chartShape = z.enum(['bar', 'line']);
export type ChartShape = z.infer<typeof chartShape>;

/** The fields a final action may add. All are optional, so a final action without them is still accepted. */
export const claimFields = {
  did: z.array(claimedAction).max(4).optional(),
  tables: z.array(z.string().trim().min(1).max(40)).max(8).optional(),
  chart: chartShape.optional()
};

export type TurnClaim = { did?: ClaimedAction[] | undefined; tables?: string[] | undefined; chart?: ChartShape | undefined };

/** What one tool call did. `read` and `saved` are set when the call succeeded. `staged` is set when a change now waits for yes. */
export type TraceEffect = 'read' | 'staged' | 'saved';
export type ClaimTrace = { name: string; ok?: boolean; effect?: TraceEffect; table?: string; unknown?: boolean };

export type TraceFacts = {
  read: boolean;
  staged: boolean;
  saved: boolean;
  /** Tables a successful read touched, lower case. */
  readTables: string[];
  /** Every table named by a successful call, as written, without repeats. */
  tables: string[];
};

export function traceFacts(trace: readonly ClaimTrace[]): TraceFacts {
  const good = trace.filter(item => item.ok !== false);
  const tables: string[] = [];
  const seen = new Set<string>();
  for (const item of good) {
    if (!item.table) continue;
    const key = item.table.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tables.push(item.table);
  }
  return {
    read: good.some(item => item.effect === 'read'),
    staged: good.some(item => item.effect === 'staged'),
    saved: good.some(item => item.effect === 'saved'),
    readTables: [...new Set(good.filter(item => item.effect === 'read' && item.table).map(item => (item.table ?? '').toLowerCase()))],
    tables
  };
}

export type ClaimMismatch = { action: Exclude<ClaimedAction, 'none'>; reason: string };

/** The claims the trace does not back. An action that was not claimed is never a mismatch. */
export function claimMismatches(claim: TurnClaim, trace: readonly ClaimTrace[]): ClaimMismatch[] {
  const did = new Set(claim.did ?? []);
  const facts = traceFacts(trace);
  const found: ClaimMismatch[] = [];
  if (did.has('read')) {
    if (!facts.read) found.push({ action: 'read', reason: 'The final action says "read", but no read tool returned a result in this turn.' });
    else {
      const unread = (claim.tables ?? []).filter(name => !facts.readTables.includes(name.toLowerCase()));
      if (unread.length && facts.readTables.length) {
        found.push({ action: 'read', reason: `The final action says ${unread.join(', ')} was read, but the read tools of this turn read ${facts.readTables.join(', ')}.` });
      }
    }
  }
  if (did.has('staged') && !facts.staged) {
    found.push({ action: 'staged', reason: 'The final action says "staged", but no propose tool left a change waiting in this turn.' });
  }
  if (did.has('saved') && !facts.saved) {
    found.push({ action: 'saved', reason: 'The final action says "saved", but nothing was saved in this turn. A save happens only after the person says yes.' });
  }
  return found;
}

/** True when the reply says a row is already stored. Chat is not a table, so this needs a tool result. */
export function replyClaimsStoredRow(reply: string): boolean {
  return /\balready (logged|saved|recorded|added|entered)\b/i.test(reply) || /\b(do not|don't) want to add a duplicate\b/i.test(reply);
}

/** True when the reply prose claims a save/log happened in this turn even if `did` was omitted. */
export function replyClaimsNewSave(reply: string): boolean {
  const trimmed = reply.trim();
  return /\b(i['’]?ve|i have)\s+(saved|logged|added|recorded)\b/i.test(trimmed)
    || /\bi\s+(saved|logged|added)\b/i.test(trimmed)
    || /\b(has|have)\s+been\s+(saved|logged|added|recorded)\b/i.test(trimmed)
    || /\bundo removes (it|this|them|that)\b/i.test(trimmed)
    || /\ball changes have been saved\b/i.test(trimmed)
    || /^(saved on|added\s+\d)/i.test(trimmed)
    || /^(saved|logged|recorded|added)\b(?![^.!?\n]*\?)/i.test(trimmed);
}

/** What to tell the model when a change was staged (waiting for yes) yet the reply claimed it was already saved. */
export function stagedNotSavedInstruction(): string {
  return 'A change is waiting for approval and is not saved yet. Rewrite the reply to ask yes or no without claiming it was saved, logged, recorded, or added.';
}

/** What to tell the model when it described a stored row that no tool returned. */
export function unbackedRowInstruction(): string {
  return 'That reply says a row is already stored, but no tool read or saved a row in this turn. Chat is not the table. Call tracker.propose with the table and the values from this message. Do not refuse a row that no tool result lists.';
}

/** What to tell the model when its claim and the trace disagree. */
export function claimInstruction(mismatches: readonly ClaimMismatch[]): string {
  return [
    ...mismatches.map(item => item.reason),
    'Call the tool that does it, or send a final action whose "did" matches what the tools did. Do not state a stored value, a staged change or a save that no tool result shows.'
  ].join(' ');
}

/** Plain sentences for what the tools of this turn did. Used when the model keeps claiming something else. */
export function traceSentence(trace: readonly ClaimTrace[]): string {
  const facts = traceFacts(trace);
  const parts: string[] = [];
  if (facts.read) parts.push(facts.readTables.length ? `I read ${facts.tables.filter(name => facts.readTables.includes(name.toLowerCase())).join(', ')}.` : 'I read your stored data.');
  if (facts.saved) parts.push('A change was saved.');
  if (facts.staged) parts.push('A change is waiting for your yes. It is not saved yet.');
  if (!parts.length) return 'Nothing was read, staged or saved in this turn. Ask me again and I will do it.';
  if (!facts.saved) parts.push(facts.staged ? '' : 'Nothing was saved.');
  return parts.filter(Boolean).join(' ');
}

/** True when a call used a name that is not a tool and no real tool call succeeded after it. */
export function unknownToolUnanswered(trace: readonly ClaimTrace[]): boolean {
  let last = -1;
  trace.forEach((item, index) => { if (item.unknown) last = index; });
  if (last < 0) return false;
  return !trace.slice(last + 1).some(item => !item.unknown && item.ok !== false);
}

type ChartComponent = { lego: string };

/** Swap line and bar blocks to the shape the final action asked for. Returns undefined when nothing changes. */
export function withChartShape<T extends { components: ChartComponent[] }>(page: T, chart: ChartShape | undefined): T | undefined {
  if (!chart) return undefined;
  const from = chart === 'bar' ? 'ui.line-chart@1' : 'ui.bar-chart@1';
  const to = chart === 'bar' ? 'ui.bar-chart@1' : 'ui.line-chart@1';
  if (!page.components.some(component => component.lego === from)) return undefined;
  const next = structuredClone(page);
  for (const component of next.components) if (component.lego === from) component.lego = to;
  return next;
}
