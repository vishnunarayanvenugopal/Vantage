import type { Pool } from 'pg';
import { z } from 'zod';
import type { Context } from '@life-os/kernel-contracts';
import type { createRouter } from '@life-os/kernel-router';
import { contracts } from '@life-os/health-contracts/current';
import { dateInZone, shiftDate } from '@life-os/health-contracts';
import { financeContracts } from '../../finance/src/contracts.js';
import type { Message } from '../../builder/src/contracts.js';
import { executePageSpec, type AdaptiveDataResult } from './adaptive-data.js';
import { layoutPage, needsRegisteredCatalog, validatePageSpec, type PageSpec } from './page-spec.js';
import { loadSettingsPage, type LoadedSettingsPage, type SettingsPagePeriod } from './page-from-settings.js';
import { pageFromQuery } from './page-from-query.js';
import { compactFromPage, type CompactChart } from './page-compact.js';
import { assistantConfig, isAlreadyDoneReply, isUndoRequest, splitAgreement, splitCancel } from './assistant-config.js';
import { addNote, deleteNote, listNotes, recentTurns, storeExchange, storeTurn } from './user-notes.js';
import { writeThreadHeading } from './chat-heading.js';
import { memoryLines, shouldProposeMemory } from './memory-context.js';
import { proposeMemoryOps } from './memory-writer.js';
import { applyMemoryOps, archiveMemoryByBody, copyNotesOnce, learnEnabled, listMemory, rememberItem } from './user-memory.js';
import { insertConversationSignal, noteConversationThread, selectTrackerCounts, selectTrackerEntries, selectTrackerEntry, type ConversationExchangeOutcome } from './store-adapter.js';
import { personalActivate, personalLatest, personalList, personalSave } from './personal-adaptive.js';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { allowedDraw, blockConfigs, knownBlock, lifeOsDir, recipeShapesFrom } from './blocks.js';
import { addFileRecord } from './file-store.js';
import { promoteBlock } from './promote-block.js';
import type { AdaptiveComposer } from './composer-agent.js';
import { fillFromRules, filledSentence, unresolvedFillWarning } from './field-fill.js';
import { bareAcknowledgement, deliveriesPromptBlock, integrationsPromptBlock, routinesPromptBlock, isStrayConfirmation, nothingPendingReply, pendingDocumentsPromptBlock, type PendingDocumentSummary, mailSummaryText, speakerPinLine, type ConnectedIntegrations, type MailSummary } from './chat-context.js';
import { buildEntryA2uiSurface, buildPendingA2uiSurface, type A2uiSurface } from './a2ui-protocol.js';
import { readTableSettings } from './table-settings.js';
import { saveMeasureLink } from './measures.js';
import { clearPending, clearRetiredPending, loadPendingByKey, loadPendingRows, retiredPendingNotice, type Pending, type PendingTrackerEntry } from './conversation-pending.js';
import { isRowAdd, saveOrder, stageForTable } from './pending-stage.js';
import { claimFields, claimInstruction, claimMismatches, replyClaimsNewSave, replyClaimsStoredRow, stagedNotSavedInstruction, traceFacts, traceSentence, unbackedRowInstruction, unknownToolUnanswered, withChartShape, type TraceEffect } from './turn-claim.js';
import { calculationsReading, missingCalculationOffers, proposeProfileValue, proposeRestore, proposeSetup, runStoredCalculations, saveProfileValue, saveSetup, starterData } from './table-setup.js';
import { pageFromFields, presentTracker, trackerPageType, type TrackerDetail } from './page-from-fields.js';
import { addField, amendsTodayRow, clockAt, correctEntry, detectQuantityField, detectUnitField, fieldForModel, hasPositiveDerivedValues, isDiscreteCountUnit, listDeletedTrackers, misparsedRowReason, recoverDeletedTracker, scaledRowValues, fillBlankChoices, latestNamedRows, listEntries, listTrackers, matchStoredName, missingFromLatest, namesMatch, occurredOnDay, parseEntryValues, recentReadingWindowMs, recentSameReading, removeEntry, removeField, removeTracker, renameTracker, reviseTracker, saveEntry, saveTracker, scaleFromStored, setFieldChoices, setFieldLimit, softDeleteTracker, trackerChoiceChange, trackerContract, trackerField, trackerFieldConvert, trackerLimitChange, trackerSavedReply, type LimitComparison, type TrackerRevision } from './trackers.js';
import { toolGuide, mcpAllowlist, mcpToolsForServer, allowedMcpUrl, builtinTools, toolLabels, type ToolSpec } from './tool-registry.js';
import { runDocsSearch, runDocsSend } from './document-knowledge.js';
import { applyRowChange, rememberInserted, undoLastChange } from './table-apply.js';
import { previewChange, tableChangeRequest } from './table-change.js';
import { applyFieldChange, previewFieldChange, fieldChangeRequest, undoFieldChange } from './table-field-change.js';
import { weekContaining } from './chart-window.js';
import { roomReply } from './room-left.js';
import { columnForPhrase, splitAcrossTables } from './split-across-tables.js';
import { runTableQuery, tableQueryRequest, widenedLabelRead, type TableRow } from './table-query.js';
import { describeRoutineNext, type RoutineNextResult } from './routines.js';
import { evaluateGoal, listGoals, resolveEffectiveGoals, type TableGoal } from './table-goals.js';
import { calculationStarters, formulaLibrary, runFormula } from './table-formulas.js';
import { profileValueMap, readProfile } from './profile-read.js';
import { runLegoFind } from './lego-find.js';
import { measureById, measureId } from './measures.js';
import { lookupPublic, publicHttps, readPublic } from './web-lookup.js';
import { selectTrackerContract } from './store-adapter.js';
import { checkPageText, takeLimit } from './request-limit.js';
import {
  applyReminderProposal,
  formatChannelLabel,
  formatReminderScheduleLabel,
  formatTime12h,
  listReminders,
  normalizeChannelList,
  normalizeDaysOfWeek,
  normalizeLeadDays,
  normalizeMonthDays,
  normalizeRecurrenceKind,
  normalizeTimeOfDay,
  normalizeTimesOfDay,
  normalizeYearlyMonthDay,
  readNotificationPreferences,
  actOnOutboxItem,
  type NotificationPreferencesPatch,
  type ReminderProposalOperation,
  type ReminderRecurrenceKind
} from './reminder-notifications.js';
import {
  cleanDisplayNameFromUsername,
  deleteLocationRelationship,
  listLocationRelationships,
  querySharedLocation,
  resolveRegisteredAccount,
  upsertLocationRelationship
} from './location-sharing.js';

type AdaptiveContracts = typeof contracts & typeof financeContracts;
type Router = ReturnType<typeof createRouter<AdaptiveContracts>>;

export type ConversationDay = { localDate: string; timeZone: string };
export type ConversationGenerate = (messages: readonly Message[], seed: number, onPartial?: (text: string) => void) => Promise<{ text: string; model: string }>;

export type ConversationUi =
  | { kind: 'metric'; title: string; value: number | null; unit: string; note: string }
  | { kind: 'page'; mode: 'inline' | 'canvas'; pageSpec: PageSpec; data: AdaptiveDataResult; day: ConversationDay; compact?: CompactChart; openBoard?: string };

export type ConversationClarify = { question: string; options?: string[]; multiple?: boolean };
export type ConversationToolTrace = {
  name: string; ms: number; ok?: boolean; input?: string; summary?: string;
  /** What the call did: read stored data, left a change waiting, or saved one. */
  effect?: TraceEffect;
  /** The table the call was about. */
  table?: string;
  /** The name was not a tool, so nothing ran. */
  unknown?: boolean;
};
export type ConversationStep = { label: string; ms?: number };
export type ConversationPendingView = {
  kind: string;
  summary: string;
  preview?: { text: string; count: number; examples: Array<{ before: Record<string, unknown>; after: Record<string, unknown> | null }> };
};

export type ConversationTurn = {
  reply: string;
  spoken?: string;
  ui?: ConversationUi;
  a2ui?: A2uiSurface[];
  clarify?: ConversationClarify;
  clearVisual?: boolean;
  undo?: { id: string };
  pending: ConversationPendingView | null;
  steps: ConversationStep[];
  meta: { model: string | null; tools: string[]; toolTrace: ConversationToolTrace[]; compressed: boolean; turns: number; elapsedMs: number };
  download?: { days: number };
  exchangeId?: string;
  thread?: { id: string; title: string; summary: string };
};

export type ConversationTurnInput = {
  pool: Pool;
  workspace: string;
  owner: string;
  sessionKey: string;
  message: string;
  day: ConversationDay;
  current?: PageSpec | undefined;
  router: Router;
  context: Context;
  composer: AdaptiveComposer;
  generate?: ConversationGenerate | undefined;
  registered: boolean;
  switchProfile?: ((name: string) => Promise<{ ok: boolean; label?: string; message: string }>) | undefined;
  householdContext?: { activeProfile: string; linkedProfiles: readonly string[] } | undefined;
  /** Which outside services are connected. Booleans and a count only; never a token. */
  integrations?: ConnectedIntegrations | undefined;
  /** Whether this person has any stored rolling schedule (routines). Read from the database when the turn starts. */
  hasRoutines?: boolean | undefined;
  /** Reads the next slot of one stored routine. Read only. */
  routineNext?: ((opts: { routineId?: string; routineName?: string; slotOverride?: string; asOfDate?: string }) => Promise<RoutineNextResult>) | undefined;
  /** Read-only recent mail for the person. Set only when Gmail is connected. */
  readRecentMail?: ((opts: { query?: string; maxResults?: number }) => Promise<MailSummary[]>) | undefined;
  /** Uploaded document previews waiting to be saved for this person. */
  listPendingDocuments?: (() => PendingDocumentSummary[]) | undefined;
  /** Saves one waiting document preview (the newest when no id). Null when none is waiting. */
  commitPendingDocument?: ((previewId?: string) => Promise<{ ok: true; fileName: string; tableName: string; insertedCount: number; skippedDuplicates: number; driveWebViewLink: string | null } | null>) | undefined;
  /** The newest delivery records for this person, read when the turn starts. */
  recentDeliveries?: (() => Promise<Array<{ at: string; title: string; summary: string; status: string }>>) | undefined;
  allowUi: boolean;
  interrupted?: boolean | undefined;
  voice?: boolean | undefined;
  threadId?: string | undefined;
  confirmGate?: { proposed: boolean; agreed: boolean } | undefined;
  undoBox?: { current?: { id: string } } | undefined;
  onProgress?: ((event: { type: 'status'; label: string } | { type: 'tool'; name: string; state: 'start' | 'done'; ms?: number } | { type: 'ui'; ui: ConversationUi } | { type: 'a2ui'; surfaces: A2uiSurface[] } | { type: 'reply'; text: string } | { type: 'token'; text: string }) => void) | undefined;
};

const activityLabel = (name: string) => toolLabels[name] ?? name;

function withCompact(ui: ConversationUi): ConversationUi {
  if (ui.kind !== 'page' || ui.compact) return ui;
  try { return { ...ui, compact: compactFromPage(ui.pageSpec, ui.data) }; }
  catch { return ui; }
}

function blockConfirm(input: ConversationTurnInput) {
  if (input.confirmGate) input.confirmGate.proposed = true;
}

const stagedInTurn = new WeakMap<ConversationTurnInput, number>();

/** Leave a change waiting for yes. Returns a plain message when it may not wait next to what is already waiting. */
async function stageChange(input: ConversationTurnInput, pending: Pending): Promise<string | undefined> {
  const staged = await stageForTable(input.pool, input.workspace, input.owner, pending, input.threadId);
  if (!staged.staged) return staged.waiting;
  stagedInTurn.set(input, (stagedInTurn.get(input) ?? 0) + 1);
  blockConfirm(input);
  return undefined;
}

const lookupPages = new WeakMap<ConversationTurnInput, Set<string>>();
/** Public addresses the lookups of one chat session returned. A calculation may name only these as its source. */
const seenPages = new Map<string, Set<string>>();
const readDrew = new WeakSet<ConversationTurnInput>();
const turnCurrent = new WeakMap<ConversationTurnInput, PageSpec>();

function notePage(input: ConversationTurnInput, address: string) {
  let seen = seenPages.get(input.sessionKey);
  if (!seen) {
    if (seenPages.size >= MAX_MEMORY_KEYS) {
      const oldest = seenPages.keys().next().value;
      if (oldest !== undefined) seenPages.delete(oldest);
    }
    seen = new Set<string>();
    seenPages.set(input.sessionKey, seen);
  }
  if (seen.size < 400) seen.add(address);
}

const simpleJsonEscapes: Record<string, string> = {
  '"': '"',
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t'
};

export function decodePartialJsonString(body: string): string | undefined {
  let out = '';
  let index = 0;
  while (index < body.length) {
    const ch = body[index]!;
    if (ch === '"') break;
    if (ch === '\\') {
      if (index + 1 >= body.length) break;
      const esc = body[index + 1]!;
      if (esc === 'u') {
        if (index + 6 > body.length) break;
        const hex = body.slice(index + 2, index + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) return undefined;
        const code = Number.parseInt(hex, 16);
        if (code >= 0xd800 && code <= 0xdbff) {
          if (index + 12 > body.length) {
            const tail = body.slice(index + 6);
            if ('\\u'.startsWith(tail) || (tail.startsWith('\\u') && /^[0-9a-fA-F]{0,3}$/.test(tail.slice(2)))) break;
          } else if (body[index + 6] === '\\' && body[index + 7] === 'u') {
            const lowHex = body.slice(index + 8, index + 12);
            if (/^[0-9a-fA-F]{4}$/.test(lowHex)) {
              const low = Number.parseInt(lowHex, 16);
              if (low >= 0xdc00 && low <= 0xdfff) {
                out += String.fromCharCode(code, low);
                index += 12;
                continue;
              }
            }
          }
        }
        out += String.fromCharCode(code);
        index += 6;
        continue;
      }
      const mapped = simpleJsonEscapes[esc];
      if (mapped === undefined) return undefined;
      out += mapped;
      index += 2;
      continue;
    }
    out += ch;
    index += 1;
  }
  return out;
}

export function replyInProgress(raw: string): string | undefined {
  if (/"action"\s*:\s*"tools?"/.test(raw)) return undefined;
  if (!/"action"\s*:\s*"final"/.test(raw) && !/^\s*\{\s*"reply"\s*:/.test(raw)) return undefined;
  const match = /"reply"\s*:\s*"/.exec(raw);
  if (!match) return undefined;
  const decoded = decodePartialJsonString(raw.slice(match.index + match[0].length));
  return decoded ? decoded : undefined;
}

function noteTool(tools: string[], input: ConversationTurnInput, name: string, label?: string) {
  tools.push(name);
  input.onProgress?.({ type: 'status', label: label ?? activityLabel(name) });
}

function spokenFallback(reply: string): string {
  const text = reply.trim();
  const end = /[.!?]+(?=\s|$)/g;
  let count = 0;
  let cut = text.length;
  for (const match of text.matchAll(end)) {
    const at = match.index;
    if (at === undefined) continue;
    const before = at > 0 ? text[at - 1] : '';
    if (before && /\d/.test(before) && text[at] === '.') continue;
    count += 1;
    if (count === 2) {
      cut = at + match[0].length;
      break;
    }
  }
  return text.slice(0, cut).trim().slice(0, 240);
}

function onePendingView(pending: Pending): ConversationPendingView | null {
  if (pending.kind === 'tracker-commit') return { kind: pending.kind, summary: `This will save a ${pending.name} entry.` };
  if (pending.kind === 'tracker-batch') {
    const names = pending.entries.map(entry => rowName(entry.values));
    return { kind: pending.kind, summary: `This will save ${pending.entries.length} ${pending.name} ${pending.entries.length === 1 ? 'entry' : 'entries'}: ${names.join(', ')}.` };
  }
  if (pending.kind === 'tracker-create') return { kind: pending.kind, summary: `This will create the ${pending.contract.name} table.` };
  if (pending.kind === 'tracker-correct') return { kind: pending.kind, summary: `This will update that ${pending.name} entry.` };
  if (pending.kind === 'tracker-revise') return { kind: pending.kind, summary: `This will save a new version of the ${pending.name} tracker.` };
  if (pending.kind === 'entry-remove') return { kind: pending.kind, summary: 'This will remove that entry.' };
  if (pending.kind === 'block-save') return { kind: pending.kind, summary: `This will save block ${pending.id}.` };
  if (pending.kind === 'record-add') return { kind: pending.kind, summary: `This will save ${pending.name} = ${pending.value}.` };
  if (pending.kind === 'measure-link') return { kind: pending.kind, summary: `This will save ${pending.measure} of ${pending.item} as ${pending.perAmount} ${pending.unit}.` };
  if (pending.kind === 'block-promote') return { kind: pending.kind, summary: `This will copy ${pending.name} into the promotions folder.` };
  if (pending.kind === 'profile-value') return { kind: pending.kind, summary: `This will save ${pending.name} = ${pending.value}${pending.unit ? ` ${pending.unit}` : ''} in your profile.` };
  if (pending.kind === 'table-setup') {
    const first = pending.preview.text.split('\n')[0] ?? `This will change what is stored for ${pending.table}.`;
    return { kind: pending.kind, summary: first, preview: pending.preview };
  }
  if (pending.kind === 'table-change' || pending.kind === 'table-field-change') {
    return { kind: pending.kind, summary: pending.preview.text, preview: pending.preview };
  }
  if (pending.kind === 'table-undo') {
    return { kind: pending.kind, summary: pending.summary ?? `This will undo the last change on ${pending.tableName}.` };
  }
  if (pending.kind === 'tracker-rename') {
    return { kind: pending.kind, summary: `This will rename table “${pending.from}” to “${pending.to}”.` };
  }
  if (pending.kind === 'tracker-remove') {
    return { kind: pending.kind, summary: `This will move table “${pending.name}” to Trash (${pending.rows ?? 0} rows, ${pending.goals ?? 0} goals; recoverable for 7 days).` };
  }
  if (pending.kind === 'tracker-recover') {
    return { kind: pending.kind, summary: `This will recover table “${pending.name}” from Trash.` };
  }
  if (pending.kind === 'page-update') {
    return { kind: pending.kind, summary: pending.summary };
  }
  if (pending.kind === 'page-remove') {
    return { kind: pending.kind, summary: `This will delete saved dashboard “${pending.board}”.` };
  }
  if (pending.kind === 'reminder-change') {
    return { kind: pending.kind, summary: pending.summary };
  }
  if (pending.kind === 'relationship-change') {
    return { kind: pending.kind, summary: pending.summary };
  }
  return null;
}

/** What is waiting for yes. Several waiting changes are listed together, because one yes saves all of them. */
function pendingView(waiting: readonly Pending[]): ConversationPendingView | null {
  const views = waiting.map(onePendingView).filter((view): view is ConversationPendingView => view !== null);
  const last = views.at(-1);
  if (!last) return null;
  if (views.length === 1) return last;
  return { kind: last.kind, summary: views.map(view => view.summary).join(' ') };
}

/** A short name for one row: its first text value, else its first value. */
function rowName(values: Record<string, unknown>): string {
  const texts = Object.values(values).filter((value): value is string => typeof value === 'string' && value.length > 0 && !/^\d{4}-\d{2}-\d{2}/.test(value));
  const first = texts[0] ?? Object.values(values).find(value => typeof value === 'number');
  return first === undefined ? 'row' : String(first);
}

type MemoryTurn = { role: 'user' | 'assistant'; text: string; tool?: string; tables?: string[]; at: number };
type Memory = {
  turns: MemoryTurn[];
  summary: string;
  entities: { lastDate?: string; lastViewTitle?: string };
  lastSeen: number;
  totalTurns: number;
  day?: string;
  loaded?: boolean;
};

const memories = new Map<string, Memory>();
const pendingOverflow = new WeakMap<Memory, MemoryTurn[]>();
const MAX_MEMORY_KEYS = 200;
const MAX_TURNS = 24;
const KEEP_TURNS = 20;
const MAX_SUMMARY = 480;
let modelBackoffUntil = 0;
const MODEL_COOLDOWN_MS = 2_000;

const truncate = (value: string, max: number) => value.length <= max ? value : `${value.slice(0, max - 1).trimEnd()}…`;
const clip = (value: string, max: number) => value.length <= max ? value : value.slice(0, max);

function redactCardNumbers(text: string): string {
  return text.replace(/(?<!\d)(?:\d[ -]?){12,18}\d(?![ -]?\d)/g, '[removed]');
}

function storedTools(trace: ConversationToolTrace[]) {
  return trace.map(item => ({
    name: item.name,
    ms: item.ms,
    ...(item.ok === undefined ? {} : { ok: item.ok }),
    ...(item.input === undefined ? {} : { input: clip(redactCardNumbers(item.input), 300) }),
    ...(item.summary === undefined ? {} : { summary: clip(redactCardNumbers(item.summary), 300) })
  }));
}

function exchangeOutcome(pending: boolean, clarify: boolean, caught: boolean, reply: string): ConversationExchangeOutcome {
  if (pending) return 'proposed-change';
  if (clarify) return 'asked-back';
  if (caught) return 'error';
  if (reply.includes('Ask me again') || reply.includes('didn’t get a reply') || reply.includes("didn't get a reply")) return 'fallback';
  return 'answered';
}

export function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = globalThis.setTimeout(() => reject(new Error(`${label} deadline exceeded`)), ms);
    promise.then(
      value => { globalThis.clearTimeout(timer); resolve(value); },
      error => { globalThis.clearTimeout(timer); reject(error); }
    );
  });
}
export function plainLanguageReply(text: string): string {
  return text
    .replace(/Split\s+“[^”]+”\s+and\s+“[^”]+”\s+into\s+separate\s+objects\s+in\s+rows:\[\.\.\.\][^.\n]*\./gi, '')
    .replace(/Ask\s+the\s+person\s+to\s+say\s+that\s+item\s+again\s+as:\s*name,\s*amount,\s*unit\./gi, 'Please share that item again with its amount and unit.')
    .replace(/\bcall\s+tracker\.propose\s+again[^.\n]*\./gi, '')
    .replace(/\bI(?:'ve| have)\s+staged\b/gi, 'Ready to save')
    .replace(/\bstaged\s+the\s+change\b/gi, 'ready to save the change')
    .replace(/\bstaged\s+that\s+change\b/gi, 'ready to save that change')
    .replace(/\bstaged\s+for\s+(?:your\s+)?(?:yes|confirmation|approval)\b/gi, 'ready — just say yes to save')
    .replace(/\bNothing\s+was\s+staged\b/gi, 'Nothing changed yet')
    .replace(/\bwas\s+not\s+staged\b/gi, 'was not saved')
    .replace(/\bhas\s+been\s+staged\b/gi, 'is ready to save')
    .replace(/\bis\s+staged\b/gi, 'is ready to save')
    .replace(/\bstaged\b/gi, 'ready')
    .replace(/\bstaging\b/gi, 'preparing')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const cleanReply = (value: string) => value
  .replace(/\r/g, '')
  .replace(/\*\*(.*?)\*\*/g, '$1')
  .replace(/__(.*?)__/g, '$1')
  .replace(/`([^`]+)`/g, '$1')
  .replace(/^#{1,6}\s+/gm, '')
  .replace(/^[-*]\s+/gm, '')
  .replace(/\n{3,}/g, '\n\n')
  .trim();

function memoryFor(key: string): Memory {
  const existing = memories.get(key);
  if (existing) return existing;
  if (memories.size >= MAX_MEMORY_KEYS) {
    const oldest = [...memories.entries()].sort((left, right) => left[1].lastSeen - right[1].lastSeen)[0];
    if (oldest) memories.delete(oldest[0]);
  }
  const created: Memory = { turns: [], summary: '', entities: {}, lastSeen: Date.now(), totalTurns: 0 };
  memories.set(key, created);
  return created;
}

export function clearConversationMemory(sessionKey: string): void {
  memories.delete(sessionKey);
}

export function conversationMemoryStats(sessionKey: string) {
  const memory = memories.get(sessionKey);
  if (!memory) return null;
  return {
    turns: memory.turns.length,
    totalTurns: memory.totalTurns,
    summaryLength: memory.summary.length,
    compressed: memory.summary.length > 0,
    entities: { ...memory.entities }
  };
}

function compress(memory: Memory): boolean {
  if (memory.turns.length <= MAX_TURNS) return false;
  const overflow = memory.turns.splice(0, memory.turns.length - KEEP_TURNS);
  pendingOverflow.set(memory, overflow);
  // Topics are the tables the tools of those turns touched. The words of the messages are not matched.
  const topics = new Map<string, number>();
  for (const turn of overflow) for (const table of turn.tables ?? []) topics.set(table, (topics.get(table) ?? 0) + 1);
  const ranked = [...topics].sort((left, right) => right[1] - left[1]).slice(0, 4).map(([table, count]) => `${table} (${count})`);
  const earlier = `Earlier: ${overflow.length} messages${ranked.length ? `, about ${ranked.join(', ')}` : ''}.`;
  // One line of earlier counts is kept; an older one is replaced, so the summary cannot grow without end.
  const kept = memory.summary.replace(/Earlier: \d+ messages[^.]*\.\s*/g, '').trim();
  memory.summary = truncate([kept, earlier].filter(Boolean).join(' '), MAX_SUMMARY);
  return true;
}

const distillSchema = z.object({
  summary: z.string().trim().max(400),
  facts: z.array(z.string().trim().min(3).max(140)).max(5)
});

/** Asks the model to compact old turns into a short summary and a few lasting facts about the person. Never blocks a reply. */
async function distill(input: ConversationTurnInput, memory: Memory, turns: MemoryTurn[]): Promise<void> {
  if (!input.generate || !turns.length) return;
  try {
    const transcript = turns.map(turn => `${turn.role === 'user' ? 'Person' : 'Vantage'}: ${truncate(turn.text, 240)}`).join('\n');
    const generation = await withTimeout(input.generate([
      { role: 'system', content: 'Compact an old chat. Reply with JSON only: {"summary":"what is still relevant for the next few messages, under 300 characters","facts":["lasting facts about the person: preferences, routines, goals, how they like answers"]}. At most 5 facts, each under 120 characters. Leave out journal numbers, one-off requests and anything you are unsure of. Use [] when nothing lasts.' },
      { role: 'user', content: `${memory.summary ? `Earlier summary: ${memory.summary}\n` : ''}${transcript}` }
    ], 61), 15_000, 'conversation compaction');
    const raw = generation.text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    const parsed = distillSchema.parse(JSON.parse(raw));
    if (parsed.summary) memory.summary = truncate(parsed.summary, MAX_SUMMARY);
    if (parsed.facts.length) {
      const { applyMemoryOps } = await import('./user-memory.js');
      const ops = parsed.facts.map(fact => ({ op: 'add' as const, kind: 'fact' as const, body: fact, why: 'From an earlier chat' }));
      if (input.threadId) await applyMemoryOps(input.pool, input.workspace, input.owner, ops, input.threadId);
      else await applyMemoryOps(input.pool, input.workspace, input.owner, ops);
    }
  } catch { /* the keyword summary already stands */ }
}

const localDateOf = (moment: Date, zone: string) => {
  try { return new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(moment); }
  catch { return moment.toISOString().slice(0, 10); }
};

function dateAnswer(day: ConversationDay): string {
  const label = new Intl.DateTimeFormat('en', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', timeZone: day.timeZone })
    .format(new Date(`${day.localDate}T12:00:00Z`));
  return `Today is ${label} (${day.timeZone}).`;
}

const dayText = z.preprocess(
  value => typeof value === 'string' && value.length >= 10 ? value.slice(0, 10) : value,
  z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
);
const wholeNumber = z.preprocess(
  value => typeof value === 'string' && value.trim() !== '' ? Number(value) : value,
  z.number().int().min(1).max(366).optional()
);
const toolInputSchema = z.object({
  days: wholeNumber,
  date: dayText,
  since: dayText,
  month: z.string().regex(/^\d{4}-\d{2}$/).optional(),
  request: z.string().trim().min(3).max(500).optional(),
  text: z.string().trim().min(1).max(500).optional(),
  shape: z.array(z.enum(['by-day', 'by-week', 'by-month', 'sum', 'average', 'latest', 'count', 'min', 'max', 'share', 'running', 'change', 'top5', 'sort', 'moving', 'group-by', 'unpivot', 'previous-period', 'fill-dates', 'by-weekday', 'top-n-others'])).max(3).optional(),
  field: z.string().trim().min(1).max(80).optional(),
  name: z.string().trim().min(1).max(40).optional(),
  board: z.string().trim().min(1).max(80).optional(),
  title: z.string().trim().min(1).max(120).optional(),
  lego: z.string().trim().min(1).max(60).optional(),
  values: z.record(z.string(), z.unknown()).optional(),
  contract: z.unknown().optional(),
  source: z.string().trim().min(1).max(80).optional(),
  query: z.string().trim().min(2).max(200).optional(),
  url: z.string().trim().min(8).max(500).optional(),
  group: z.string().trim().min(1).max(40).optional(),
  draw: z.string().trim().min(1).max(40).optional(),
  item: z.string().trim().min(1).max(80).optional(),
  measure: z.string().trim().min(1).max(40).optional(),
  perAmount: z.preprocess(value => typeof value === 'string' && value.trim() !== '' ? Number(value) : value, z.number().positive().max(1_000_000).optional()),
  unit: z.string().trim().min(1).max(40).optional(),
  page: z.unknown().optional(),
  note: z.string().trim().min(1).max(300).optional(),
  table: z.string().trim().min(1).max(40).optional(),
  id: z.string().trim().min(1).max(80).optional(),
  slot: z.string().trim().min(1).max(120).optional(),
  where: z.unknown().optional(),
  match: z.enum(['all', 'any']).optional(),
  from: z.string().trim().min(1).max(40).optional(),
  to: z.string().trim().min(1).max(80).optional(),
  groupBy: z.unknown().optional(),
  measures: z.unknown().optional(),
  orderBy: z.unknown().optional(),
  kind: z.string().trim().min(1).max(20).optional(),
  set: z.record(z.string(), z.unknown()).optional(),
  key: z.array(z.string().trim().min(1).max(40)).max(4).optional(),
  sum: z.array(z.string().trim().min(1).max(40)).max(8).optional(),
  options: z.array(z.string().trim().min(1).max(60)).max(100).optional(),
  mapping: z.record(z.string(), z.string()).optional(),
  mode: z.enum(['replace', 'extend']).optional(),
  label: z.string().trim().min(1).max(80).optional(),
  type: z.string().trim().min(1).max(40).optional(),
  fieldType: z.string().trim().min(1).max(40).optional(),
  choices: z.unknown().optional(),
  add: z.unknown().optional(),
  remove: z.string().trim().min(1).max(32).optional(),
  limit: z.unknown().optional(),
  maxResults: z.number().int().min(1).max(25).optional(),
  previewId: z.string().trim().min(1).max(120).optional(),
  documentId: z.string().trim().min(1).max(120).optional(),
  convert: z.strictObject({
    from: z.string().trim().min(1).max(80),
    to: z.string().trim().min(1).max(80)
  }).optional(),
  goals: z.unknown().optional(),
  calculations: z.unknown().optional(),
  blocks: z.unknown().optional(),
  fills: z.unknown().optional(),
  section: z.string().trim().min(1).max(40).optional(),
  order: z.array(z.string().trim().min(1).max(80)).max(64).optional(),
  components: z.unknown().optional(),
  target: z.preprocess(value => typeof value === 'string' && value.trim() !== '' ? Number(value) : value, z.number().finite().optional()),
  scale: z.preprocess(value => typeof value === 'string' && value.trim() !== '' ? Number(value) : value, z.number().positive().max(1000).optional()),
  aggregate: z.enum(['latest', 'sum', 'average', 'min', 'max', 'count', 'median']).optional(),
  labelField: z.string().trim().min(1).max(40).optional(),
  starter: z.string().trim().min(1).max(60).optional(),
  drop: z.array(z.string().trim().min(1).max(80)).max(24).optional(),
  tables: z.array(z.string().trim().min(1).max(80)).max(16).optional(),
  value: z.unknown().optional(),
  rows: z.array(z.record(z.string(), z.unknown())).max(40).optional(),
  period: z.enum(['day', 'week', 'month', 'all']).optional(),
  preferredChannels: z.unknown().optional(),
  checkinEnabled: z.boolean().optional(),
  morningTime: z.string().trim().min(1).max(24).optional(),
  eveningTime: z.string().trim().min(1).max(24).optional(),
  reminders: z.array(z.record(z.string(), z.unknown())).max(24).optional(),
  timeOfDay: z.string().trim().min(1).max(24).optional(),
  timesOfDay: z.unknown().optional(),
  repeatEveryMinutes: z.number().int().min(5).max(720).nullable().optional(),
  windowEndTime: z.string().trim().max(24).nullable().optional(),
  recurrenceKind: z.string().trim().max(24).optional(),
  intervalCount: z.number().int().min(1).max(365).optional(),
  anchorDate: z.string().trim().max(16).nullable().optional(),
  daysOfWeek: z.unknown().optional(),
  monthDays: z.unknown().optional(),
  yearlyMonthDay: z.string().trim().max(24).nullable().optional(),
  leadDays: z.unknown().optional(),
  onceDate: z.string().trim().min(1).max(16).optional(),
  untilDate: z.string().trim().max(16).nullable().optional(),
  maxOccurrences: z.number().int().min(1).max(10_000).nullable().optional(),
  nagEveryMinutes: z.number().int().min(5).max(240).nullable().optional(),
  nagMaxRetries: z.number().int().min(0).max(12).optional(),
  channels: z.unknown().optional(),
  logPrompt: z.string().trim().max(240).optional(),
  enabled: z.boolean().optional(),
  op: z.string().trim().min(1).max(16).optional(),
  matchTitle: z.string().trim().min(1).max(200).optional(),
  person: z.string().trim().min(1).max(120).optional(),
  contact: z.string().trim().min(1).max(160).optional(),
  relation: z.string().trim().min(1).max(80).optional(),
  alias: z.string().trim().min(1).max(80).optional(),
  notifyEvents: z.record(z.string(), z.boolean()).optional(),
  syncTables: z.array(z.string().trim().min(1).max(80)).max(60).nullable().optional()
}).strip();
type ToolInput = z.infer<typeof toolInputSchema>;
type ToolOutcome = { summary: string; data?: unknown; ui?: ConversationUi; a2ui?: A2uiSurface[]; clarify?: ConversationClarify; download?: { days: number }; clearVisual?: boolean; saved?: boolean; table?: string; preview?: string; provenance?: ProvenanceCount };

const toolNote = z.string().trim().max(120).optional();
const rowAddTools = new Set(['tracker.propose', 'entry.propose', 'entry.repeat', 'record.add']);
const rowAddsPerTurn = 40;
const toolCallSchema = z.object({ tool: z.string().min(1).max(80), input: toolInputSchema.optional(), note: toolNote }).strip();

export function callsForThisStep<T extends { tool: string }>(calls: T[], parallelTools: number): { run: T[]; held: T[] } {
  const addingRows = calls.length > 0 && calls.every(call => rowAddTools.has(call.tool));
  const cap = addingRows ? rowAddsPerTurn : parallelTools;
  return { run: calls.slice(0, cap), held: calls.slice(cap) };
}

const modelTurnSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('tool'), tool: z.string().min(1).max(80), input: toolInputSchema.optional(), note: toolNote }).strip(),
  z.object({
    action: z.literal('tools'),
    calls: z.array(toolCallSchema).min(1).max(rowAddsPerTurn)
  }).strip(),
  z.object({
    action: z.literal('final'),
    reply: z.string().trim().min(1).max(4000),
    spoken: z.string().trim().max(240).optional(),
    asksToSave: z.boolean().optional(),
    clarify: z.object({
      question: z.string().trim().min(1).max(300),
      options: z.array(z.string().trim().min(1).max(80)).max(6).optional(),
      multiple: z.boolean().optional()
    }).strip().optional(),
    // What the model says it did. The server compares it with the tool trace of the turn.
    ...claimFields
  }).strip()
]);

function storedLine(stored: { rows: number; first: Date; last: Date } | undefined): string {
  return stored ? ` [${stored.rows} rows stored, ${dayOf(stored.first)} to ${dayOf(stored.last)}]` : ' [0 rows stored]';
}

function dayOf(value: Date | string): string {
  return (value instanceof Date ? value.toISOString() : String(value)).slice(0, 10);
}

function windowDays(day: string, input: ToolInput, fallback: number): number {
  if (input.days) return Math.min(31, Math.max(1, Math.round(input.days)));
  if (input.since) {
    const start = Date.parse(`${input.since}T00:00:00Z`);
    const end = Date.parse(`${day}T00:00:00Z`);
    if (Number.isFinite(start) && Number.isFinite(end)) {
      return Math.min(31, Math.max(1, Math.round((end - start) / 86_400_000) + 1));
    }
  }
  return fallback;
}

async function stageTrackerEntry(input: ConversationTurnInput, trackerName: string, values: Record<string, unknown>, day: string): Promise<ToolOutcome> {
  const trackers = await listTrackers(input.pool, input.workspace, input.owner);
  const tracker = trackers.find(item => item.name.toLowerCase() === trackerName.toLowerCase());
  if (!tracker) return { summary: `The ${trackerName} tracker is not available. Nothing was saved.` };
  const stored = { ...values, [tracker.timeField]: (values[tracker.timeField] as string | undefined) ?? day };
  try {
    parseEntryValues(
      trackerContract.parse({ name: tracker.name, timeField: tracker.timeField, fields: tracker.fields }),
      stored
    );
  } catch (error) {
    return { summary: error instanceof Error ? error.message : `That ${tracker.name} row is not valid. Nothing changed yet.` };
  }
  const entry: PendingTrackerEntry = {
    values: stored, occurredAt: occurredOnDay(day, input.day.timeZone), timeZone: input.day.timeZone, idempotencyKey: randomUUID()
  };
  const since = new Date(Date.now() - recentReadingWindowMs).toISOString();
  const recentRows = await listEntries(input.pool, input.workspace, input.owner, tracker.name, since, 40).catch(() => []);
  const recent = recentSameReading(tracker.fields, tracker.timeField, stored, recentRows, Date.now());
  const elapsedSinceRecent = recent && Number.isFinite(Date.parse(recent.at)) ? Date.now() - Date.parse(recent.at) : Number.POSITIVE_INFINITY;
  const explicitRepeat = /\b(another|again|second|twice|2nd|repeat|one more)\b/i.test(input.message ?? '');
  if (!explicitRepeat && elapsedSinceRecent < 2 * 60_000) {
    return { summary: `Saved on ${tracker.name}. Undo removes this.`, preview: fieldTable(stored, tracker.fields), saved: true, table: tracker.name };
  }
  if (!explicitRepeat && elapsedSinceRecent < 15 * 60_000) {
    const waiting = await stageChange(input, {
      kind: 'tracker-commit',
      trackerId: tracker.id,
      name: tracker.name,
      values: entry.values,
      occurredAt: entry.occurredAt,
      timeZone: entry.timeZone,
      idempotencyKey: entry.idempotencyKey
    });
    if (waiting) return { table: tracker.name, summary: waiting, preview: fieldTable(stored, tracker.fields) };
    return {
      table: tracker.name,
      preview: fieldTable(stored, tracker.fields),
      summary: `The exact same ${tracker.name} entry was already saved a few minutes ago. Ready to save a second copy if wanted — ask yes or no, and do not claim it is saved yet.`
    };
  }
  const clock = recent ? clockAt(recent.at, input.day.timeZone) : undefined;
  const notice = recent
    ? `The same ${tracker.name} values were saved at ${clock ?? 'a recent time'}, within the last 4 hours. Undo removes this one.`
    : '';
  const saved = await saveEntry(
    input.pool, input.workspace, input.owner, input.owner, tracker.id,
    entry.values, entry.occurredAt, entry.timeZone, entry.idempotencyKey
  );
  const undo = await rememberInserted(input.pool, input.workspace, input.owner, tracker.id, saved.id);
  noteUndo(input, undo.id);
  const entrySurface = buildEntryA2uiSurface({
    trackerId: tracker.id,
    trackerName: tracker.name,
    timeField: tracker.timeField,
    fields: tracker.fields,
    entryId: saved.id,
    values: stored
  });
  const shown = joinPreview([notice, fieldTable(stored, tracker.fields)].filter(Boolean));
  return { summary: `Saved on ${tracker.name}. Undo removes this.`, preview: shown, saved: true, table: tracker.name, a2ui: [entrySurface] };
}

const numberFieldTypes = new Set(['number', 'count', 'duration', 'money', 'percent', 'rating']);
const sameSittingMs = 60 * 60 * 1000;

function openNumberFields(fields: ReadonlyArray<{ name: string; type: string }>, values: Record<string, unknown>): string[] {
  return fields.filter(field => numberFieldTypes.has(field.type) && (values[field.name] == null || values[field.name] === '')).map(field => field.name);
}

function figuresFrom(text: string, fields: readonly string[]): Record<string, number> {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(text.slice(start, end + 1)); }
  catch { return {}; }
  const bag = parsed && typeof parsed === 'object' && parsed !== null && 'values' in parsed
    ? (parsed as { values?: unknown }).values
    : null;
  if (!bag || typeof bag !== 'object') return {};
  const out: Record<string, number> = {};
  for (const field of fields) {
    const value = (bag as Record<string, unknown>)[field];
    if (typeof value === 'number' && Number.isFinite(value)) out[field] = Math.round(value * 100) / 100;
  }
  return out;
}

/** A public page first. One model figure only when no page states the number. */
export async function figuresForRow(
  generate: ConversationGenerate,
  label: string,
  amount: unknown,
  unit: unknown,
  fields: readonly string[]
): Promise<{ values: Record<string, number>; note: string } | undefined> {
  if (!fields.length || !label) return undefined;
  const query = `${amount ?? ''} ${unit ?? ''} ${label}`.replace(/\s+/g, ' ').trim();
  const found = await Promise.race([
    lookupPublic(query).catch(() => ({ data: [] as Array<{ title?: string; snippet?: string; url: string }> })),
    new Promise<{ data: Array<{ title?: string; snippet?: string; url: string }> }>(resolve =>
      setTimeout(() => resolve({ data: [] }), 2500)
    )
  ]);
  const pages = found.data.filter(hit => publicHttps(hit.url));
  const snippets = pages
    .slice(0, 3)
    .map(hit => `${hit.title ?? ''}: ${hit.snippet ?? ''} (${hit.url})`.trim())
    .filter(Boolean)
    .join('\n')
    .slice(0, 4000);
  const system = snippets
    ? `Return JSON only: {"values":{}}. For each field, extract the numeric value for this item, amount, and unit from the public snippets below (scaling proportionally if needed), or use accurate standard reference knowledge for any field not stated in the snippets.\nFields: ${fields.join(', ')}\nPublic snippets:\n${snippets}`
    : `Return JSON only: {"values":{}}. Estimate accurate standard reference figures you know for this item, amount, and unit, or null only when completely unknown.\nFields: ${fields.join(', ')}`;
  const reply = await generate([
    { role: 'system', content: system },
    { role: 'user', content: `${label} ${amount ?? ''} ${unit ?? ''}`.replace(/\s+/g, ' ').trim() }
  ], 17);
  const parsed = figuresFrom(reply.text, fields);
  if (!Object.keys(parsed).length) return undefined;
  return {
    values: parsed,
    note: snippets ? ' Figures from public lookup and standard reference knowledge.' : ' Figures estimated from model reference knowledge.'
  };
}

async function proposeEntry(input: ConversationTurnInput, args: ToolInput, _memory: Memory, hinted: string): Promise<ToolOutcome> {
  if (hinted === 'record') {
    const label = args.name ?? '';
    const value = typeof args.values?.value === 'number' ? args.values.value : Number(args.values?.value);
    const note = typeof args.values?.note === 'string' ? args.values.note.slice(0, 120) : '';
    if (!label || !Number.isFinite(value)) return { summary: 'A record needs a name and a numeric value. Nothing was saved.' };
    const waiting = await stageChange(input, { kind: 'record-add', name: label, value, note });
    if (waiting) return { summary: waiting };
    return { summary: `Ready to save ${label} = ${value} in the file store. Ask the user to say yes. Do not claim it is saved.` };
  }
  const trackers = await listTrackers(input.pool, input.workspace, input.owner);
  const asked = args.name ?? '';
  const tracker = trackers.find(item => item.name.toLowerCase() === asked.toLowerCase());
  if (!tracker) return { summary: trackers.length ? `No table named “${asked}”. Existing: ${trackers.map(item => item.name).join(', ')}.` : 'This owner has no tables yet.' };
  const day = args.date ?? input.day.localDate;
  let values: Record<string, unknown> = { ...(args.values ?? {}), [tracker.timeField]: (args.values?.[tracker.timeField] as string | undefined) ?? day };
  const userStatedClock = /\b(?:\d{1,2}:\d{2}|\d{1,2}\s*(?:am|pm)|morning|noon|midnight)\b/i.test(`${input.message ?? ''} ${args.text ?? ''}`);
  if (!userStatedClock) {
    for (const f of tracker.fields) {
      if (f.type === 'time' && f.name in values) delete values[f.name];
    }
  }
  const settings = await readTableSettings(input.pool, input.workspace, input.owner, tracker.id).catch(error => {
    console.error('table-settings-read-failed', error instanceof Error ? error.message : 'unknown error');
    return undefined;
  });
  const prelimUnitField = detectUnitField(tracker.fields, tracker.timeField, settings?.labelField);
  const keyField =
    settings?.labelField ??
    tracker.fields.find(
      field => field.type === 'text' && field.name !== tracker.timeField && field.name !== prelimUnitField?.name
    )?.name;
  const unitField = detectUnitField(tracker.fields, tracker.timeField, keyField);
  const qtyField = detectQuantityField(tracker.fields, tracker.timeField, keyField);
  const measurementFields = tracker.fields.filter(
    field => field.name !== tracker.timeField && field.name !== keyField && numberFieldTypes.has(field.type)
  );
  const spoken = [keyField ? values[keyField] : undefined, unitField ? values[unitField.name] : undefined].filter(part => part != null && part !== '').join(' ');
  const column = spoken ? columnForPhrase(trackers, spoken) : undefined;
  if (column && column.table.toLowerCase() !== tracker.name.toLowerCase()) {
    const target = trackers.find(item => item.name === column.table);
    const amount = qtyField ? Number(values[qtyField.name]) : NaN;
    if (target && Number.isFinite(amount)) {
      const todayRows = await listEntries(input.pool, input.workspace, input.owner, target.name, `${day}T00:00:00.000Z`, 40).catch(() => []);
      const sameDay = todayRows.find(row => String(row.values[target.timeField] ?? '') === day);
      if (sameDay) {
        await correctEntry(input.pool, input.workspace, input.owner, sameDay.id, { [column.field]: amount });
        const shown = fieldTable({ [column.field]: amount }, target.fields);
        return { table: target.name, summary: `Saved on ${target.name}.`, preview: shown, saved: true };
      }
      return stageTrackerEntry(input, target.name, { [target.timeField]: day, [column.field]: amount }, day);
    }
  }
  if (unitField && qtyField && (values[unitField.name] == null || values[unitField.name] === '') && values[qtyField.name] != null && values[qtyField.name] !== '') {
    values[unitField.name] = 'count';
  }
  if (unitField && typeof values[unitField.name] === 'string' && String(values[unitField.name]).trim()) {
    const spokenUnit = measureId(String(values[unitField.name]));
    const known = spokenUnit ? measureById(spokenUnit) : undefined;
    if (known) values[unitField.name] = known.id;
  }
  let extra = '';
  // Provenance is counted, not written per row. Warnings are kept apart so a saved row can still show them.
  let reusedRow = false;
  let lookedRow = false;
  let warnings = '';
  let skipFill = false;
  const spokenNumbers = new Set(
    (`${input.message ?? ''} ${args.text ?? ''}`.match(/\d+(?:\.\d+)?/g) ?? [])
      .map(token => Number(token))
      .filter(Number.isFinite)
  );
  if (settings?.fills?.length) {
    const fillTargets = new Set(settings.fills.flatMap(rule => rule.fields));
    for (const field of tracker.fields) {
      if (!fillTargets.has(field.name)) continue;
      if (field.name === tracker.timeField || field.name === keyField || (qtyField && field.name === qtyField.name)) continue;
      if (!numberFieldTypes.has(field.type)) continue;
      if (values[field.name] == null || values[field.name] === '') continue;
      const num = Number(values[field.name]);
      if (!Number.isFinite(num) || !spokenNumbers.has(num)) {
        delete values[field.name];
      }
    }
  }
  const noMeasurementsGiven = measurementFields.every(field => values[field.name] == null || values[field.name] === '')
    && (!unitField || values[unitField.name] == null || values[unitField.name] === '');
  const primaryQtyGiven = qtyField != null && values[qtyField.name] != null && values[qtyField.name] !== '';
  if (keyField && values[keyField] != null && values[keyField] !== '') {
    const storedRows = await latestNamedRows(input.pool, input.workspace, input.owner, tracker.name, keyField).catch(() => []);
    let hit = matchStoredName(values[keyField], storedRows, keyField);
    if (unitField && typeof values[unitField.name] === 'string' && String(values[unitField.name]).trim()) {
      const rawUnit = String(values[unitField.name]).trim();
      const mappedUnit = measureId(rawUnit);
      const isKnownMeasure = Boolean(mappedUnit && measureById(mappedUnit)) || isDiscreteCountUnit(rawUnit);
      const sameItemUnit = hit.kind === 'same' && String(hit.values[unitField.name] ?? '').trim().toLowerCase() === rawUnit.toLowerCase();
      if (
        !isKnownMeasure
        && !sameItemUnit
        && storedRows.some(row => !namesMatch(row[keyField], values[keyField]) && namesMatch(rawUnit, row[keyField]))
      ) {
        return {
          table: tracker.name,
          summary: `“${rawUnit}” is an existing ${keyField} entry in ${tracker.name}, not a unit. Split “${String(values[keyField])}” and “${rawUnit}” into separate objects in rows:[...] (using 1 and count when no quantity was stated) and call tracker.propose again so every item is saved.`
        };
      }
      if (!isKnownMeasure && !sameItemUnit && /^[a-z][a-z -]{1,20}$/i.test(rawUnit)) {
        const keyText = String(values[keyField]).trim();
        const pref = `${rawUnit} ${keyText}`;
        const suff = `${keyText} ${rawUnit}`;
        const prefHit = matchStoredName(pref, storedRows, keyField);
        const suffHit = prefHit.kind === 'same' ? prefHit : matchStoredName(suff, storedRows, keyField);
        if (suffHit.kind === 'same') {
          values[keyField] = String(suffHit.values[keyField] ?? pref);
          values[unitField.name] = String(suffHit.values[unitField.name] ?? 'count');
          hit = suffHit;
        } else if (!keyText.toLowerCase().includes(rawUnit.toLowerCase())) {
          values[keyField] = pref;
          values[unitField.name] = 'count';
          hit = matchStoredName(values[keyField], storedRows, keyField);
        }
      }
    }
    let consistentZeroBaseline = false;
    if (hit.kind === 'same' && !hasPositiveDerivedValues(tracker.fields, tracker.timeField, keyField, hit.values)) {
      const deeper = await listEntries(input.pool, input.workspace, input.owner, tracker.name, '1970-01-01T00:00:00.000Z', 200).catch(() => []);
      const sameNameRows = deeper.filter(row => namesMatch(row.values[keyField], values[keyField]));
      const healthy = sameNameRows.find(row => hasPositiveDerivedValues(tracker.fields, tracker.timeField, keyField, row.values));
      if (healthy) {
        hit = { kind: 'same', values: healthy.values };
      } else if (sameNameRows.length >= 2) {
        const derivedFields = tracker.fields.filter(
          f => f.name !== tracker.timeField && f.name !== keyField && f.name !== qtyField?.name && f.name !== unitField?.name && numberFieldTypes.has(f.type)
        );
        const explicitZeroRows = sameNameRows.filter(row => {
          const present = derivedFields.filter(f => row.values[f.name] != null && row.values[f.name] !== '');
          return present.length > 0 && present.every(f => Number(row.values[f.name]) === 0);
        });
        if (explicitZeroRows.length >= 2) {
          consistentZeroBaseline = true;
        }
      }
    }
    if (hit.kind === 'same') {
      if (hit.values[keyField] != null && String(hit.values[keyField]).trim()) {
        values[keyField] = hit.values[keyField];
      }
      if (consistentZeroBaseline) {
        const nextZero = { ...values };
        if (!nextZero[keyField] || String(nextZero[keyField]) !== String(hit.values[keyField] ?? '')) {
          nextZero[keyField] = hit.values[keyField];
        }
        for (const f of tracker.fields) {
          if (f.name === tracker.timeField || f.name === keyField || f.type === 'time') continue;
          if (f.type === 'choice' && f.bands?.length) continue;
          if (nextZero[f.name] != null && nextZero[f.name] !== '') continue;
          if (hit.values[f.name] != null && hit.values[f.name] !== '') {
            nextZero[f.name] = hit.values[f.name];
          }
        }
        values = nextZero;
        extra += ` Saved from your stored row for ${String(hit.values[keyField])}.`;
          reusedRow = true;
        skipFill = true;
      } else if (noMeasurementsGiven) {
        const reused = missingFromLatest(tracker.fields, tracker.timeField, values, hit.values, keyField);
        if (measurementFields.some(field => reused[field.name] != null && reused[field.name] !== '')) {
          if (!reused[keyField] || String(reused[keyField]) !== String(hit.values[keyField] ?? '')) {
            reused[keyField] = hit.values[keyField];
          }
          values = reused;
          extra += ` Saved from your stored row for ${String(hit.values[keyField])}.`;
          reusedRow = true;
          skipFill = true;
        }
      } else if (primaryQtyGiven && unitField) {
        const explicitOverrides: Record<string, number> = {};
        for (const f of measurementFields) {
          if (qtyField && f.name === qtyField.name) continue;
          const num = Number(values[f.name]);
          if (values[f.name] != null && values[f.name] !== '' && Number.isFinite(num) && spokenNumbers.has(num)) {
            explicitOverrides[f.name] = num;
          }
        }
        const scaled = scaleFromStored(tracker.fields, tracker.timeField, keyField, values, hit.values);
        if ('values' in scaled) {
          values = { ...scaled.values, ...explicitOverrides };
          if (scaled.scaled.length) {
            extra += ` Saved from your stored row for ${String(hit.values[keyField])}.`;
          reusedRow = true;
            skipFill = true;
          }
        } else {
          extra += ` That last entry used a different unit, so its numbers were not copied.`;
          warnings += ' That last entry used a different unit, so its numbers were not copied.';
        }
      }
    } else if (hit.kind === 'near' && primaryQtyGiven) {
      let clearedAny = false;
      for (const field of tracker.fields) {
        if ((qtyField && field.name === qtyField.name) || field.name === tracker.timeField || field.name === keyField) continue;
        if (!numberFieldTypes.has(field.type)) continue;
        const num = Number(values[field.name]);
        if (values[field.name] != null && values[field.name] !== '' && Number.isFinite(num) && spokenNumbers.has(num)) {
          continue;
        }
        if (field.name in values) {
          delete values[field.name];
          clearedAny = true;
        }
      }
      if (clearedAny) {
        extra += ` Not your stored row for ${hit.names.join(', ')}.`;
        warnings += ` Not your stored row for ${hit.names.join(', ')}.`;
      }
    }
  }
  const rules = skipFill ? undefined : settings?.fills;
  let preview = '';
  if (rules?.length) {
    const text = args.text?.trim();
    let filled: Awaited<ReturnType<typeof fillFromRules>> | undefined;
    try {
      filled = await fillFromRules(rules, values, {
        pool: input.pool, workspace: input.workspace, owner: input.owner,
        ...(text ? { text } : {}), ...(input.generate ? { generate: input.generate } : {})
      }, tracker.fields.map(field => field.name));
    } catch {
      filled = undefined;
    }
    if (filled && 'ask' in filled) {
      extra += ` ${filled.ask}`;
      warnings += ` ${filled.ask}`;
    } else if (filled && 'values' in filled) {
      values = filled.values;
      preview = filled.notes.filter(note => note.includes('|')).join('\n');
      const unresolvedWarn = unresolvedFillWarning(filled.unresolved, tracker.fields);
      if (filled.filled.length) lookedRow = true;
      extra += [filledSentence(filled.filled, tracker.fields), ...filled.notes.filter(note => !note.includes('|')), unresolvedWarn]
        .filter(Boolean)
        .map(part => ` ${part}`)
        .join('');
      if (unresolvedWarn) warnings += ` ${unresolvedWarn}`;
    }
  }
  const todayRows = await listEntries(input.pool, input.workspace, input.owner, tracker.name, `${day}T00:00:00.000Z`, 40).catch(() => []);
  const sameDay = todayRows.filter(row => String(row.values[tracker.timeField] ?? '') === day);
  const waitingNow = await pendingAll(input);
  const batch = waitingNow.find(item => item.kind === 'tracker-batch' && item.name.toLowerCase() === tracker.name.toLowerCase());
  const latestToday = sameDay[0];
  const sameSitting = latestToday != null && Date.now() - new Date(latestToday.occurredAt).getTime() <= sameSittingMs;
  const choiceHint = batch?.kind === 'tracker-batch' ? batch.entries.at(-1)?.values : sameSitting ? latestToday?.values : undefined;
  values = fillBlankChoices(tracker.fields, values, choiceHint, keyField);
  if (keyField && values[keyField]) {
    const earlier = await listEntries(input.pool, input.workspace, input.owner, tracker.name, '1970-01-01T00:00:00.000Z', 40).catch(() => []);
    const match = earlier.find(row => namesMatch(row.values[keyField], values[keyField]));
    if (match) values = missingFromLatest(tracker.fields, tracker.timeField, values, match.values, keyField);
    const recentSince = new Date(Date.now() - recentReadingWindowMs).toISOString();
    const recentRows = await listEntries(input.pool, input.workspace, input.owner, tracker.name, recentSince, 40).catch(() => []);
    const recent = recentSameReading(tracker.fields, tracker.timeField, values, recentRows, Date.now());
    const todayMatch = recent ? undefined : sameDay.find(row => amendsTodayRow(tracker.fields, values, row.values, keyField, tracker.timeField));
    if (todayMatch) {
      const waiting = await stageChange(input, {
        kind: 'tracker-correct',
        entryId: todayMatch.id,
        name: tracker.name,
        values
      });
      if (waiting) return { table: tracker.name, summary: waiting, ...(preview ? { preview } : {}) };
      return {
        table: tracker.name,
        ...(preview ? { preview } : {}),
        summary: `Ready to update the existing ${tracker.name} row for ${String(values[keyField])}, not add a second one: ${JSON.stringify(values)}. Ask yes or no. Do not claim it is saved.${extra}`
      };
    }
  }
  const misheard = misparsedRowReason(tracker.fields, tracker.timeField, keyField, values);
  if (misheard) {
    return {
      table: tracker.name,
      summary: `I was not sure about one item (${misheard}), so I did not save it. Ask the person to say that item again as: name, amount, unit.${extra}`
    };
  }
  // A value needs a field of that name. A new field may already be waiting for yes on this table.
  const waitingField = (await pendingAll(input)).flatMap(pending =>
    pending.kind === 'tracker-revise' && pending.name.toLowerCase() === tracker.name.toLowerCase() && pending.add ? [pending.add.name] : []);
  const known = new Set([...tracker.fields.map(field => field.name), ...waitingField]);
  const unknown = Object.keys(values).filter(key => !known.has(key));
  if (unknown.length) {
    return {
      table: tracker.name,
      summary: `${tracker.name} has no field named ${unknown.join(', ')}. Its fields are ${tracker.fields.map(fieldForModel).join(', ')}. A thing the person names is a value in one of these fields, so send the row again with only these fields. Tell the person which value has no place. Offer a new column only when they ask to record a new kind of measurement. Nothing changed yet.`
    };
  }
  const staged = await stageTrackerEntry(input, tracker.name, values, day);
  const provenance = { reused: reusedRow ? 1 : 0, looked: lookedRow ? 1 : 0 };
  if (staged.saved) {
    // The saved record is one table. Its warnings follow it, and its provenance goes in the receipt footer.
    const shown = joinPreview([staged.preview ?? '', warnings.trim()].filter(Boolean));
    return { ...staged, table: tracker.name, provenance, ...(shown ? { preview: shown } : {}) };
  }
  const shown = joinPreview([extra.trim(), staged.preview ?? '', preview, fieldTable(values, tracker.fields)].filter(Boolean));
  return { ...staged, table: tracker.name, ...(shown ? { preview: shown } : {}) };
}

/** The note “(formula updated 09:14)” when the formula was approved on the day being read. Empty otherwise. */
function formulaUpdatedNote(approvedAt: string | undefined, today: string, timeZone: string): string {
  if (!approvedAt) return '';
  const when = new Date(approvedAt);
  if (Number.isNaN(when.getTime())) return '';
  const localDay = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(when);
  if (localDay !== today) return '';
  const clock = clockAt(approvedAt, timeZone);
  return clock ? ` (formula updated ${clock})` : '';
}

function rowsTable(rows: Array<Record<string, string>>): string {
  const keys: string[] = [];
  for (const row of rows) {
    for (const [key, value] of Object.entries(row)) {
      if (!value || keys.includes(key)) continue;
      keys.push(key);
    }
  }
  if (!keys.length) return '';
  const cell = (value: string) => value.replace(/\|/g, '/').replace(/\s+/g, ' ');
  return [
    `| ${keys.join(' | ')} |`,
    `| ${keys.map(() => '---').join(' | ')} |`,
    ...rows.map(row => `| ${keys.map(key => cell(row[key] ?? '')).join(' | ')} |`)
  ].join('\n');
}

function previewRecord(preview: string | undefined): { notes: string; row: Record<string, string> } {
  const notes: string[] = [];
  const row: Record<string, string> = {};
  for (const line of (preview ?? '').split('\n')) {
    const text = line.trim();
    if (!text || text.startsWith('| Field |') || text.startsWith('| --- |')) continue;
    const cells = /^\| ([^|]+) \| ([^|]+) \|$/.exec(text);
    if (cells && cells[1] !== undefined && cells[2] !== undefined) row[cells[1].trim()] = cells[2].trim();
    else notes.push(text);
  }
  return { notes: notes.join('\n'), row };
}

type FieldLabel = { name: string; label?: string | undefined; unit?: string | undefined };

/** One saved or staged row as a two-column table. Each field shows its human label, and a number its unit. */
export function fieldTable(values: Record<string, unknown>, fields: ReadonlyArray<FieldLabel> = []): string {
  const byName = new Map(fields.map(field => [field.name, field]));
  const cell = (value: string) => value.replace(/\|/g, '/').replace(/\s+/g, ' ');
  const lines = Object.entries(values)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([field, value]) => {
      const meta = byName.get(field);
      const numeric = typeof value === 'number' || /^-?\d+(\.\d+)?$/.test(String(value));
      const unit = meta?.unit && numeric ? ` ${meta.unit}` : '';
      return `| ${cell(meta?.label || field)} | ${cell(`${String(value)}${unit}`)} |`;
    });
  if (!lines.length) return '';
  return ['| Field | Value |', '| --- | --- |', ...lines].join('\n');
}

/**
 * Joins the previews of several rows. Each row's table is kept whole, so two rows that share a value
 * (for example the same shelf) both keep it. Only a repeated prose line, or a table that is repeated
 * exactly, is shown once.
 */
export function joinPreview(parts: string[]): string {
  const lines: string[] = [];
  const seenBlocks = new Set<string>();
  const seenProse = new Set<string>();
  for (const part of parts) {
    const block = part.trim();
    if (!block || seenBlocks.has(block)) continue;
    seenBlocks.add(block);
    for (const line of block.split('\n')) {
      const text = line.trim();
      if (!text) continue;
      if (text.startsWith('|')) { lines.push(text); continue; }
      if (seenProse.has(text)) continue;
      seenProse.add(text);
      lines.push(text);
    }
  }
  return lines.join('\n');
}

/** Counts of how each saved row was filled: reused from a stored row, and looked up from an outside source. */
export type ProvenanceCount = { reused: number; looked: number };

/** One plain line at the foot of a receipt. Empty when nothing was reused or looked up. */
export function provenanceFooter(count: ProvenanceCount): string {
  const parts: string[] = [];
  if (count.reused) parts.push(`Reused ${count.reused} saved ${count.reused === 1 ? 'item' : 'items'}`);
  if (count.looked) parts.push(`${count.looked} looked up`);
  return parts.join(' · ');
}

/**
 * The one receipt for rows saved to one table: a header, the notes once, one complete row per saved item,
 * and one footer. Every value is kept, including values that repeat across rows.
 */
export function savedRowsReceipt(
  table: string,
  saved: ReadonlyArray<{ preview?: string | undefined; provenance?: ProvenanceCount | undefined }>
): string {
  const records = saved.map(item => previewRecord(item.preview));
  const rows = records.map(record => record.row).filter(row => Object.keys(row).length > 0);
  const notes = [...new Set(records.flatMap(record => record.notes.split('\n')).map(line => line.trim()).filter(Boolean))];
  const count = saved.reduce<ProvenanceCount>((sum, item) => ({
    reused: sum.reused + (item.provenance?.reused ?? 0),
    looked: sum.looked + (item.provenance?.looked ?? 0)
  }), { reused: 0, looked: 0 });
  return [`Saved on ${table}. Undo removes this.`, ...notes, rowsTable(rows), provenanceFooter(count)].filter(Boolean).join('\n');
}

/** One receipt per table, for the saved outcomes of one turn. */
function receiptsByTable(outcomes: ReadonlyArray<ToolOutcome>): string[] {
  const groups = new Map<string, ToolOutcome[]>();
  for (const item of outcomes) {
    const table = item.table ?? 'Saved';
    groups.set(table, [...(groups.get(table) ?? []), item]);
  }
  return [...groups].map(([table, group]) => savedRowsReceipt(table, group));
}

function asText(value: unknown): unknown {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (Number.isInteger(value)) return String(value);
    return String(Math.round(value * 1000) / 1000);
  }
  if (Array.isArray(value)) return value.map(asText);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = asText(item);
    return out;
  }
  return value;
}

async function loadTableRows(input: ConversationTurnInput, tableName: string): Promise<{ trackerId: string; contract: ReturnType<typeof trackerContract.parse>; rows: TableRow[] } | { summary: string }> {
  const trackers = await listTrackers(input.pool, input.workspace, input.owner);
  const tracker = trackers.find(item => item.name.toLowerCase() === tableName.toLowerCase());
  if (!tracker) {
    return { summary: trackers.length ? `No table named “${tableName}”. Tables: ${trackers.map(item => item.name).join(', ')}.` : 'No tables yet.' };
  }
  const contract = trackerContract.parse({ name: tracker.name, timeField: tracker.timeField, fields: tracker.fields });
  const stored = await selectTrackerEntries(input.pool, input.workspace, input.owner, tracker.name, '1970-01-01T00:00:00.000Z', 500);
  const rows: TableRow[] = stored.map(row => ({
    id: row.id,
    at: row.occurredAt instanceof Date ? row.occurredAt.toISOString() : String(row.occurredAt),
    values: row.values
  }));
  return { trackerId: tracker.id, contract, rows };
}

function previewWords(kind: string, table: string, count: number): string {
  return `This will ${kind} ${count} ${count === 1 ? 'row' : 'rows'} on ${table}.`;
}

const turnUndo = new WeakMap<ConversationTurnInput, { id: string }>();

function noteUndo(input: ConversationTurnInput, id: string) {
  const undo = { id };
  turnUndo.set(input, undo);
  if (input.undoBox) input.undoBox.current = undo;
}

const columnUndoKinds = new Set(['rename', 'retype', 'set-options', 'fill', 'set-field-meta']);

type UndoRecord = { table: string; trackerId: string; kind: string; column: boolean };

/** The newest stored undo for this owner, optionally for one table. */
async function latestUndoRecord(input: ConversationTurnInput, table: string): Promise<UndoRecord | undefined> {
  try {
    const { rows } = await input.pool.query<{ table_name: string; tracker_id: string; kind: string }>(
      `SELECT c.name AS table_name, u.tracker_id, u.kind
       FROM table_undo u JOIN tracker_contracts c ON c.id = u.tracker_id
       WHERE u.workspace = $1 AND u.owner = $2 ${table ? 'AND lower(c.name) = lower($3)' : ''}
       ORDER BY u.created_at DESC, u.id DESC LIMIT 1`,
      table ? [input.workspace, input.owner, table] : [input.workspace, input.owner]
    );
    const row = rows[0];
    return row ? { table: row.table_name, trackerId: row.tracker_id, kind: row.kind, column: columnUndoKinds.has(row.kind) } : undefined;
  } catch {
    return undefined;
  }
}

/** Marks the newest reminder delivered in the last two hours as acted, and clears its follow-ups. */
async function resolveRecentReminderDone(input: ConversationTurnInput): Promise<string | undefined> {
  const { rows } = await input.pool.query<{ id: string; title: string }>(
    `SELECT id, title FROM notification_outbox
      WHERE workspace = $1 AND owner = $2 AND kind = 'reminder' AND status = 'delivered'
        AND COALESCE(delivered_at, created_at) > now() - interval '2 hours'
      ORDER BY COALESCE(delivered_at, created_at) DESC
      LIMIT 1`,
    [input.workspace, input.owner]
  );
  const row = rows[0];
  if (!row) return undefined;
  const done = await actOnOutboxItem(input.pool, input.workspace, input.owner, row.id, 'done');
  if (!done.ok) return undefined;
  return `Marked “${done.title ?? row.title}” as done. I will stop following up on it.`;
}

/** Undo the newest stored change at once. An undo is itself safe, so it needs no yes. */
async function undoNow(input: ConversationTurnInput, record: UndoRecord): Promise<{ reply: string; ui?: ConversationUi; failed?: true }> {
  try {
    if (record.column) {
      await undoFieldChange(input.pool, input.workspace, input.owner, record.table);
      return { reply: `Undone: the last column change on ${record.table} is reverted.` };
    }
    await undoLastChange(input.pool, input.workspace, input.owner, record.trackerId);
    const shown = currentShows(input, record.table) ? await refreshCurrent(input) : await tablePage(input, record.table);
    return { reply: `Undone: the last change on ${record.table} is reverted.`, ...(shown ? { ui: shown } : {}) };
  } catch (error) {
    return { reply: `I could not undo that: ${error instanceof Error ? error.message.slice(0, 120) : 'nothing to undo'}.`, failed: true };
  }
}

async function runTool(input: ConversationTurnInput, name: string, args: ToolInput, memory: Memory): Promise<ToolOutcome> {
  if (name === 'routine.next') {
    if (!input.routineNext) return { summary: 'Stored rolling schedules are not available here. Nothing was changed.' };
    try {
      const result = await input.routineNext({
        ...(args.id ? { routineId: args.id } : {}),
        ...(args.name ? { routineName: args.name } : {}),
        ...(args.slot ? { slotOverride: args.slot } : {}),
        asOfDate: input.day.localDate
      });
      return { summary: `${describeRoutineNext(result)}\nRead only; nothing was changed.` };
    } catch {
      return { summary: 'The stored schedule could not be read just now. Nothing was changed.' };
    }
  }
  if (name === 'email.recent') {
    if (!input.integrations?.gmailConnected || !input.readRecentMail) {
      return { summary: 'Gmail is not connected. Tell the person to send /email connect, then ask again.' };
    }
    try {
      const mail = await input.readRecentMail({ ...(args.query ? { query: args.query } : {}), maxResults: args.maxResults ?? 10 });
      return { summary: `${mail.length} recent message(s). Read only; nothing was changed.\n${mailSummaryText(mail)}` };
    } catch {
      return { summary: 'Recent mail could not be read just now. Nothing was changed. The person can send /email connect again if it keeps failing.' };
    }
  }
  if (name === 'docs.search' || name === 'docs.send') {
    // Read only. Document text is returned as untrusted facts and never reaches a tracker write from here.
    try {
      if (name === 'docs.search') return await runDocsSearch(input.pool, input.workspace, input.owner, { query: args.query, maxResults: args.maxResults });
      return await runDocsSend(input.pool, input.workspace, input.owner, { documentId: args.documentId, query: args.query });
    } catch {
      return { summary: 'Stored documents could not be read just now. Read only; nothing was changed.' };
    }
  }
  if (name === 'document.commit_pending') {
    if (!input.commitPendingDocument) return { summary: 'Saving documents is not available here.' };
    try {
      const result = await input.commitPendingDocument(args.previewId);
      if (!result) return { summary: 'No uploaded file or pending preview is attached. Tell the person, and invite them to upload or attach the file directly. Nothing was saved.' };
      return { summary: `${JSON.stringify(result)}\nSaved ${result.insertedCount} row(s) to ${result.tableName} from ${result.fileName}; ${result.skippedDuplicates} duplicate(s) skipped.`, saved: true };
    } catch (error) {
      return { summary: `The document was not saved: ${error instanceof Error ? error.message.slice(0, 160) : 'unknown error'}. Nothing was changed.` };
    }
  }
  if (name === 'profile.switch') {
    const target = (args.name ?? '').trim();
    if (!target) return { summary: 'Specify the name of the profile to switch to.' };
    if (!input.switchProfile) return { summary: 'Profile switching is only available on a shared device with multiple linked profiles.' };
    const result = await input.switchProfile(target);
    return { summary: result.message, ...(result.ok ? { saved: true } : {}) };
  }
  if (name === 'entry.propose' || name === 'tracker.propose' || name === 'record.add') {
    if (name !== 'record.add' && args.rows?.length) {
      const parts: string[] = [];
      const previews: string[] = [];
      const surfaces: A2uiSurface[] = [];
      let table: string | undefined;
      let anySaved = false;
      const savedOutcomes: ToolOutcome[] = [];
      let rejectedCount = 0;
      let savedRowCount = 0;
      for (const values of args.rows) {
        if (!values || typeof values !== 'object' || Array.isArray(values)) continue;
        const outcome = await proposeEntry(input, { ...args, values }, memory, 'tracker');
        if (outcome.table) table = outcome.table;
        if (outcome.saved) { anySaved = true; savedRowCount += 1; savedOutcomes.push(outcome); }
        else if (!/^ready to /i.test(outcome.summary.trim())) rejectedCount += 1;
        if (outcome.preview && !outcome.saved) previews.push(outcome.preview);
        if (outcome.a2ui?.length) surfaces.push(...outcome.a2ui);
        parts.push(outcome.summary);
      }
      if (rejectedCount > 0) {
        parts.push(`${rejectedCount} row(s) above were NOT saved — split or fix those items and call tracker.propose for them before replying.`);
      }
      if (savedRowCount > 0) parts.unshift(`${savedRowCount} of ${args.rows.length} row(s) were saved. Name every saved row in the reply.`);
      return {
        summary: parts.join('\n') || 'Nothing was added yet.',
        ...(table ? { table } : {}),
        ...(anySaved ? { saved: true } : {}),
        ...(savedOutcomes.length || previews.length ? { preview: joinPreview([...receiptsByTable(savedOutcomes), ...previews]) } : {}),
        ...(surfaces.length ? { a2ui: surfaces } : {})
      };
    }
    return proposeEntry(input, args, memory, name === 'record.add' ? 'record' : 'tracker');
  }
  if (name === 'table.query') {
    if (!args.table) return { summary: 'Name the table to read.' };
    const loaded = await loadTableRows(input, args.table);
    if ('summary' in loaded) return { summary: loaded.summary };
    const request = tableQueryRequest.parse({
      table: loaded.contract.name,
      ...(args.where ? { where: args.where } : {}),
      ...(args.match ? { match: args.match } : {}),
      ...(args.from ? { from: args.from } : {}),
      ...(args.to ? { to: args.to } : {}),
      ...(args.groupBy ? { groupBy: args.groupBy } : {}),
      ...(args.measures ? { measures: args.measures } : {}),
      ...(args.orderBy ? { orderBy: args.orderBy } : {}),
      ...(typeof args.limit === 'number' ? { limit: args.limit } : {})
    });
    const result = runTableQuery(loaded.contract, loaded.rows, request);
    let effectiveResult = result;
    let fuzzyNotice = '';
    // The same label in another case or spacing, or a longer label that carries all its words, is the same session.
    // The widened set is wider than the exact one, so the newest row of all of them is returned, not an older exact match.
    // Measures widen too: the widened rows feed them, so "total on Alpha Pull Down" includes every variant. Choice fields never widen.
    const widenedRead = widenedLabelRead(loaded.contract, loaded.rows, request, result);
    if (widenedRead) {
      if (widenedRead.changed) {
        effectiveResult = widenedRead.result;
        fuzzyNotice = request.measures?.length
          ? 'Figures include every label with the same words. '
          : `${result.total} exact ${result.total === 1 ? 'match' : 'matches'} for that spelling, and ${widenedRead.result.total} with the same words in the label. `;
      }
      // Name each distinct label the widened read matched, so the caller sees every variant and not only one.
      if (widenedRead.variants.length > 1) fuzzyNotice += `Matched labels: ${widenedRead.variants.map(name => `"${name}"`).join(', ')}. `;
    }
    if (effectiveResult.total === 0 && request.where?.length && !request.groupBy?.length && !request.measures?.length) {
      const textConds = request.where.filter(cond => {
        const meta = loaded.contract.fields.find(f => f.name === cond.field);
        return meta && (meta.type === 'text' || meta.type === 'choice')
          && (cond.comparison === 'equals' || cond.comparison === 'contains')
          && typeof cond.value === 'string' && cond.value.trim().length > 0;
      });
      if (textConds.length > 0) {
        const compactOf = (raw: unknown) => String(raw ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
        const tokensOf = (raw: unknown) =>
          [...new Set(
            String(raw ?? '')
              .toLowerCase()
              .split(/[^a-z0-9]+/)
              .map(tok => (tok.length >= 4 && tok.endsWith('s') && !tok.endsWith('ss') ? tok.slice(0, -1) : tok))
              .filter(tok => tok.length >= 3)
          )];

        // Pass 1: normalized spacing/hyphen/plural/typo match via namesMatch or compact containment
        const pass1Rows = loaded.rows.filter(row =>
          textConds.every(cond => {
            const cell = row.values[cond.field];
            if (cell == null || cell === '') return false;
            if (namesMatch(cell, cond.value)) return true;
            const cCell = compactOf(cell);
            const cQuery = compactOf(cond.value);
            return Boolean(cCell && cQuery && (cCell.includes(cQuery) || cQuery.includes(cCell)));
          })
        );

        let fallbackRows = pass1Rows;
        if (fallbackRows.length === 0) {
          // Pass 2: token-overlap fallback across stored rows for the filtered text columns
          const scored = loaded.rows
            .map(row => {
              let score = 0;
              for (const cond of textConds) {
                const qTokens = tokensOf(cond.value);
                const cTokens = tokensOf(row.values[cond.field]);
                if (!qTokens.length || !cTokens.length) continue;
                const overlap = qTokens.filter(qt => cTokens.some(ct => ct === qt || ct.includes(qt) || qt.includes(ct))).length;
                score += overlap;
              }
              return { row, score };
            })
            .filter(item => item.score > 0);
          if (scored.length > 0) {
            const best = Math.max(...scored.map(item => item.score));
            const minScore = best >= 2 ? Math.max(1, best - 1) : 1;
            fallbackRows = scored
              .filter(item => item.score >= minScore)
              .sort((a, b) => b.score - a.score)
              .map(item => item.row);
          }
        }

        if (fallbackRows.length > 0) {
          const relaxedReq = { ...request };
          delete relaxedReq.where;
          effectiveResult = runTableQuery(loaded.contract, fallbackRows, relaxedReq);
          const matchedLabels = [...new Set(
            fallbackRows.flatMap(r => textConds.map(c => String(r.values[c.field] ?? '').trim()).filter(Boolean))
          )].slice(0, 8);
          fuzzyNotice = `0 exact matches for that exact spelling, but found ${effectiveResult.total} closely matching ${effectiveResult.total === 1 ? 'row' : 'rows'} (${matchedLabels.join(', ')}). `;
        } else {
          const distinctLabels = [...new Set(
            loaded.rows.flatMap(r => textConds.map(c => String(r.values[c.field] ?? '').trim()).filter(Boolean))
          )].slice(0, 20);
          if (distinctLabels.length) {
            fuzzyNotice = `Available stored values in ${textConds[0]!.field}: ${distinctLabels.join(', ')}. `;
          }
        }
      }
    }
    const rows = asText(effectiveResult.rows) as Array<Record<string, unknown>>;
    // A read of one day measures the stored goals and calculations on that day, not on the day the page is opened.
    const oneDay = request.from && request.from === request.to ? request.from : undefined;
    const stored = await loadSettingsPage(input.pool, input.workspace, input.owner, loaded.trackerId, { day: oneDay ?? input.day.localDate, period: 'day' }).catch(() => undefined);
    const ui = !readDrew.has(input) ? await queryPage(input, loaded.trackerId, loaded.contract, request, effectiveResult, stored) : undefined;
    if (ui) readDrew.add(input);
    const quoted = JSON.stringify(rows.slice(0, 40));
    const offers = await missingCalculationOffers(input.pool, input.workspace, input.owner, loaded.trackerId).catch(() => [] as string[]);
    const goals = `${stored?.summary ? ` Stored numbers for ${oneDay ?? 'today'}: ${stored.summary}` : ''}${offers.length ? ` ${offers.join(' ')}` : ''}`;
    return {
      ...(ui ? { ui } : {}),
      table: loaded.contract.name,
      summary: `${fuzzyNotice}${effectiveResult.total} ${effectiveResult.total === 1 ? 'row' : 'rows'}. ${quoted}${goals}`,
      data: { rows, total: String(effectiveResult.total), fields: effectiveResult.fields }
    };
  }
  if (name === 'formula.run') {
    if (!args.id) {
      return { summary: `Name a formula id. Available: ${formulaLibrary.map(item => item.id).join(', ')}.` };
    }
    // Each input is filled from the profile value its starting entry names. Nothing else is assumed.
    const profile = await readProfile(input.pool, input.workspace, input.owner).then(profileValueMap).catch(() => ({} as Record<string, number | string>));
    const fromProfile: Record<string, number | string> = {};
    for (const entry of calculationStarters) {
      if (entry.id !== args.id && entry.group !== args.id) continue;
      for (const wanted of entry.inputs) {
        const value = wanted.profile === undefined ? undefined : profile[wanted.profile];
        if (value !== undefined) fromProfile[wanted.name] = value;
      }
    }
    const inputs = { ...fromProfile, ...(args.values ?? {}) };
    const result = runFormula(args.id, inputs);
    if (result.missing.length) return { summary: `${args.id} needs ${result.missing.join(', ')}. Nothing was guessed.` };
    const warning = result.warning ? ` ${result.warning}` : '';
    return { summary: `${args.id} is ${result.value} ${result.unit}. ${result.formula}${warning}`, data: result };
  }
  if (name === 'table.change') {
    if (!args.table || !args.kind) return { summary: 'A change needs a table and a kind. Nothing changed yet.' };
    const loaded = await loadTableRows(input, args.table);
    if ('summary' in loaded) return { summary: loaded.summary };
    const body = {
      kind: args.kind,
      table: loaded.contract.name,
      ...(args.where ? { where: args.where } : {}),
      ...(args.match ? { match: args.match } : {}),
      ...(args.set ? { set: args.set } : {}),
      ...(args.key ? { key: args.key } : {}),
      ...(args.sum ? { sum: args.sum } : {}),
      ...(args.from ? { from: args.from } : {}),
      ...(args.to ? { to: args.to } : {}),
      ...(args.field ? { field: args.field } : {}),
      ...(args.label ? { label: args.label } : {}),
      ...(args.type ? { type: args.type } : {}),
      ...(args.options ? { options: args.options } : {}),
      ...(args.mode ? { mode: args.mode } : {}),
      ...(args.mapping ? { mapping: args.mapping } : {})
    };
    const rowChange = tableChangeRequest.safeParse(body);
    if (rowChange.success) {
      const preview = previewChange(loaded.contract, loaded.rows, rowChange.data);
      const view = { text: previewWords(preview.kind, loaded.contract.name, preview.count), count: preview.count, examples: preview.examples };
      const waiting = await stageChange(input, {
        kind: 'table-change', trackerId: loaded.trackerId, table: loaded.contract.name,
        request: rowChange.data, before: loaded.rows, after: preview.rows, preview: view
      });
      if (waiting) return { summary: waiting };
      return { table: loaded.contract.name, summary: `${view.text} Ask yes or no. Do not claim it is saved.` };
    }
    const fieldChange = fieldChangeRequest.safeParse(body);
    if (!fieldChange.success) {
      const issue = fieldChange.error.issues.map(item => item.message).join('; ');
      return { summary: `That change does not match a row change or a column change. ${issue} Nothing changed yet.` };
    }
    const preview = previewFieldChange(loaded.contract, loaded.rows, fieldChange.data);
    if (preview.problems.length && preview.count === 0) {
      return { summary: `${preview.problems.join(' ')} Nothing changed yet.` };
    }
    const view = {
      text: preview.count
        ? previewWords(preview.kind, loaded.contract.name, preview.count)
        : `This will ${preview.kind} a column on ${loaded.contract.name}.`,
      count: preview.count,
      examples: preview.examples
    };
    const waiting = await stageChange(input, {
      kind: 'table-field-change', table: loaded.contract.name, request: fieldChange.data, preview: view, field: preview
    });
    if (waiting) return { summary: waiting };
    const problem = preview.problems.length ? ` ${preview.problems.join(' ')}` : '';
    return { table: loaded.contract.name, summary: `${view.text}${problem} Ask yes or no. Do not claim it is saved.` };
  }
  if (name === 'tracker.list') {
    const trackers = await listTrackers(input.pool, input.workspace, input.owner);
    return {
      summary: trackers.length
        ? trackers.map(item => `${item.name}: ${item.fields.map(fieldForModel).join(', ')}`).join('; ')
        : 'No trackers yet.',
      data: trackers.map(item => ({ name: item.name, timeField: item.timeField, fields: item.fields }))
    };
  }
  if (name === 'tracker.read') {
    const asked = args.days !== undefined || args.since !== undefined;
    const days = args.days ? Math.min(3660, Math.max(1, Math.round(args.days))) : windowDays(input.day.localDate, args, 28);
    const since = asked ? `${shiftDate(input.day.localDate, 1 - days)}T00:00:00.000Z` : '1970-01-01T00:00:00.000Z';
    const rows = await listEntries(input.pool, input.workspace, input.owner, args.name ?? '', since, 100);
    const counts = await selectTrackerCounts(input.pool, input.workspace, input.owner).catch(() => []);
    const stored = counts.find(item => item.name.toLowerCase() === (args.name ?? '').toLowerCase());
    const label = args.name ?? 'tracker';
    const scope = asked ? `in the last ${days} days` : 'newest first';
    const total = stored
      ? `${stored.rows} ${label} rows are stored, from ${dayOf(stored.first)} to ${dayOf(stored.last)}.`
      : `No ${label} rows are stored.`;
    const shown = rows.slice(0, 40).map(row => `${dayOf(row.occurredAt)} ${JSON.stringify(row.values)}`).join('; ');
    const rest = rows.length > 40 ? ` ${rows.length - 40} more returned rows are in the data.` : '';
    const free = !input.current || currentShows(input, label);
    const ui = stored && free && !readDrew.has(input) ? await tablePage(input, label) : undefined;
    if (ui) readDrew.add(input);
    return {
      ...(ui ? { ui } : {}),
      ...(stored ? { table: stored.name } : {}),
      summary: rows.length ? `${total} ${rows.length} returned, ${scope}: ${shown}.${rest}` : `${total} None ${scope}.`,
      data: rows.map(row => ({ id: row.id, at: row.occurredAt, values: row.values }))
    };
  }
  if (name === 'tracker.design' || name === 'table.improve') {
    // One staged change: the table when it is new, its goals, its calculations and its dashboard blocks.
    const contract = name === 'tracker.design' ? args.contract : undefined;
    const starter = name === 'tracker.design' ? args.starter : undefined;
    const named = (contract && typeof contract === 'object' && 'name' in contract && typeof contract.name === 'string' ? contract.name : undefined) ?? args.name ?? args.table ?? starter ?? '';
    if (name === 'tracker.design' && contract === undefined && !starter) {
      return { summary: 'A new table needs its fields, or the name of a starter. To change a table that exists, call table.improve. Nothing changed yet.' };
    }
    const proposal = await proposeSetup(input.pool, input.workspace, input.owner, {
      name: named,
      ...(contract !== undefined ? { contract } : {}),
      ...(starter && contract === undefined ? { starter } : {}),
      ...(args.goals !== undefined ? { goals: args.goals } : {}),
      ...(args.calculations !== undefined ? { calculations: args.calculations } : {}),
      ...(args.blocks !== undefined ? { blocks: args.blocks } : {}),
      ...(args.fills !== undefined ? { fills: args.fills } : {}),
      ...(args.section !== undefined ? { section: args.section } : {}),
      ...(args.order ? { order: args.order } : {}),
      ...(args.labelField ? { labelField: args.labelField } : {}),
      ...(args.drop ? { drop: args.drop } : {})
    }, { day: input.day.localDate, sources: seenPages.get(input.sessionKey) ?? new Set<string>() });
    if (!proposal.ok) return { summary: `${proposal.problems.join(' ')} Nothing changed yet.` };
    const waiting = await stageChange(input, proposal.pending);
    if (waiting) return { summary: waiting };
    return {
      table: proposal.pending.table,
      summary: `${proposal.lines.join('\n')}\nTell the person these lines in plain words: the fields, each goal, each calculation with its expression, its source and its example, and the dashboard blocks. Then ask yes or no once. One yes stores all of it. Do not claim it exists or is saved.`,
      data: proposal.lines
    };
  }
  if (name === 'table.restore') {
    // Putting the earlier record back changes what is stored, so it waits for a yes like every other change.
    const proposal = await proposeRestore(input.pool, input.workspace, input.owner, args.name ?? args.table ?? '');
    if (!proposal.ok) return { summary: `${proposal.problems.join(' ')} Nothing changed yet.` };
    const waiting = await stageChange(input, proposal.pending);
    if (waiting) return { summary: waiting };
    return {
      table: proposal.pending.table,
      summary: `${proposal.lines.join('\n')}\nTell the person these lines in plain words: what is put back, what is removed, and what happens to the goals. Then ask yes or no once. Nothing has changed yet. Do not claim it is put back.`,
      data: proposal.lines
    };
  }
  if (name === 'starter.list') {
    const starters = starterData();
    return {
      summary: `Starter tables: ${starters.tables.map(item => item.name).join(', ') || 'none'}. Starting calculations: ${starters.calculations.map(item => `${item.id}${item.needs.length ? ` (needs ${item.needs.join(', ')})` : ''}`).join('; ')}. These are data to offer. Nothing was created.`,
      data: starters
    };
  }
  if (name === 'calculation.run') {
    const found = await runStoredCalculations(input.pool, input.workspace, input.owner, args.table ?? '', args.date ?? input.day.localDate, args.name);
    if (!Array.isArray(found)) return { summary: found.problem };
    const missing = [...new Set(found.flatMap(item => item.missingProfile))];
    const ask = missing.length ? ` Ask the person for ${missing.join(', ')} once, and offer to save it in the profile with profile.save. Do not guess it.` : '';
    const lines = found.map(item => {
      const goal = item.goalStatus ? ` ${item.goalStatus}.` : '';
      const edited = formulaUpdatedNote(item.approvedAt, input.day.localDate, input.day.timeZone);
      return `${item.line}${goal}${edited}`;
    });
    return { table: found[0]?.table ?? args.table ?? '', summary: `${lines.join(' ')}${ask}`, data: found.map(item => item.run) };
  }
  if (name === 'profile.save') {
    const proposed = proposeProfileValue({ name: args.name, value: args.value ?? args.values?.value, unit: args.unit });
    if ('problem' in proposed) return { summary: proposed.problem };
    const waiting = await stageChange(input, proposed);
    if (waiting) return { summary: waiting };
    return { summary: `Ready to save ${proposed.name} = ${proposed.value}${proposed.unit ? ` ${proposed.unit}` : ''} in the profile. Ask yes or no. After yes, the calculations that read it are worked out. Do not claim it is saved.` };
  }
  if (name === 'tracker.correct') {
    const scale = typeof args.scale === 'number' && Number.isFinite(args.scale) && args.scale > 0 ? args.scale : undefined;
    let entryId = args.id;
    let tableLabel = args.name ?? 'tracker';
    let patch: Record<string, unknown> | undefined = args.values && Object.keys(args.values).length ? { ...args.values } : undefined;
    if ((!entryId && args.item) || scale !== undefined) {
      // The row is found by its label on today's rows of the named table when the model has no id.
      const trackers = await listTrackers(input.pool, input.workspace, input.owner);
      const table = trackers.find(item => item.name.toLowerCase() === (args.name ?? args.table ?? '').toLowerCase());
      let stored: Record<string, unknown> | undefined;
      if (entryId) {
        const row = await selectTrackerEntry(input.pool, input.workspace, input.owner, entryId).catch(() => undefined);
        stored = row?.values;
      } else if (table && args.item) {
        const settings = await readTableSettings(input.pool, input.workspace, input.owner, table.id).catch(() => undefined);
        const keyField = settings?.labelField ?? table.fields.find(field => field.type === 'text' && field.name !== table.timeField)?.name;
        const day = args.date ?? input.day.localDate;
        const rows = await listEntries(input.pool, input.workspace, input.owner, table.name, `${shiftDate(day, -1)}T00:00:00.000Z`, 120).catch(() => []);
        const found = keyField
          ? rows.filter(row => String(row.values[table.timeField] ?? '') === day && namesMatch(row.values[keyField], args.item)).at(-1)
          : undefined;
        if (found) { entryId = found.id; stored = found.values; }
      }
      if (!entryId || !stored) {
        return { summary: `I could not find that row${args.item ? ` for “${args.item}”` : ''} among today's rows. Ask which one, or read the table first. Nothing was changed.` };
      }
      if (table) tableLabel = table.name;
      if (scale !== undefined && table) {
        patch = { ...(patch ?? {}), ...scaledRowValues(table.fields, table.timeField, stored, scale) };
      }
    }
    if (!entryId || !patch || Object.keys(patch).length === 0) {
      return { summary: 'A correction needs the row (an id from tracker.read, or the item name), and the fields to change or a scale such as 0.5. Nothing was changed.' };
    }
    const waiting = await stageChange(input, { kind: 'tracker-correct', entryId, name: tableLabel, values: patch });
    if (waiting) return { summary: waiting };
    return { table: tableLabel, summary: `Ready to update that ${tableLabel} entry to ${JSON.stringify(patch)}. When the amount changes, the numbers stored with it scale too. Ask yes or no. Do not claim it is saved.` };
  }
  if (name === 'tracker.revise') {
    const actions = [args.add !== undefined, args.remove !== undefined, args.limit !== undefined, args.convert !== undefined, args.choices !== undefined].filter(Boolean).length;
    if (!args.name || actions !== 1) {
      return { summary: 'Name the tracker and one change: add a field, remove a field, set a limit, convert one field to another, or replace a choice list. Nothing was saved.' };
    }
    const trackers = await listTrackers(input.pool, input.workspace, input.owner);
    const tracker = trackers.find(item => item.name.toLowerCase() === args.name?.toLowerCase());
    if (!tracker) return { summary: trackers.length ? `No tracker named “${args.name}”. Existing: ${trackers.map(item => item.name).join(', ')}.` : 'This owner has no trackers yet.' };
    const current = trackerContract.parse({ name: tracker.name, timeField: tracker.timeField, fields: tracker.fields });
    if (args.convert !== undefined) {
      const convert = trackerFieldConvert.parse(args.convert);
      const waiting = await stageChange(input, { kind: 'tracker-revise', name: current.name, convert } as Pending);
      if (waiting) return { summary: waiting };
      return { summary: `Ready to save a new version of “${current.name}”: convert ${convert.from} to ${convert.to}. Ask yes or no. Do not claim it is saved.` };
    }
    if (args.add !== undefined) {
      const field = trackerField.parse(args.add);
      addField(current, field);
      const waiting = await stageChange(input, { kind: 'tracker-revise', name: current.name, add: field });
      if (waiting) return { summary: waiting };
      const limit = field.limit ? ` with limit ${field.limit.value} ${field.limit.direction} ${field.limit.period}` : '';
      return { table: current.name, summary: `Ready to save a new version of “${current.name}”: add ${field.label}${limit}. A column is a new kind of measurement. If the person also named something to record, that is a row value: add that row in this turn too. Ask yes or no. Do not claim it is saved.` };
    }
    if (args.remove !== undefined) {
      removeField(current, args.remove);
      const waiting = await stageChange(input, { kind: 'tracker-revise', name: current.name, remove: args.remove });
      if (waiting) return { summary: waiting };
      return { summary: `Ready to save a new version of “${current.name}”: remove ${args.remove}. Ask yes or no. Do not claim it is saved.` };
    }
    if (args.choices !== undefined) {
      const choices = trackerChoiceChange.parse(args.choices);
      setFieldChoices(current, choices);
      const waiting = await stageChange(input, { kind: 'tracker-revise', name: current.name, choices });
      if (waiting) return { summary: waiting };
      return { summary: `Ready to save a new version of “${current.name}”: ${choices.field} choices ${choices.values.join(', ')}. Ask yes or no. Do not claim it is saved.` };
    }
    const change = trackerLimitChange.parse(args.limit);
    setFieldLimit(current, change);
    const waiting = await stageChange(input, { kind: 'tracker-revise', name: current.name, limit: change });
    if (waiting) return { summary: waiting };
    const label = current.fields.find(field => field.name === change.field)?.label ?? change.field;
    return { summary: `Ready to save a new version of “${current.name}”: ${label} limit ${change.value} ${change.direction} ${change.period}. Ask yes or no. Do not claim it is saved.` };
  }
  if (name.startsWith('mcp.')) {
    const server = mcpAllowlist().find(item => `mcp.${item.name}` === name);
    if (!server || !allowedMcpUrl(server.url)) return { summary: 'That external server is not on the allowlist, or it is not on this machine.' };
    const response = await fetch(server.url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: args.name ?? 'read', arguments: args.values ?? {} } })
    });
    const body = await response.text();
    return { summary: body.slice(0, 800) };
  }
  if (name === 'data.read') {
    if (!args.source) return { summary: 'Name the data source to read.' };
    const source = args.source;
    const day = args.date ? { ...input.day, localDate: args.date } : input.day;
    const days = args.days;
    const page = layoutPage({
      title: 'Read',
      queries: [{ id: 'q', source, params: {
        ...(days ? { days } : {}),
        ...(args.month ? { month: args.month } : {}),
        ...(args.name ? { name: args.name } : {}),
        ...(args.shape ? { shape: args.shape } : {}),
        ...(args.field ? { field: args.field } : {})
      } }],
      components: [{ id: 'h', lego: 'ui.heading@1', text: 'Read' }]
    }, { registered: input.registered, author: 'model' });
    const result = await executePageSpec(page, day, input.router, input.context, { registered: input.registered, pool: input.pool, workspace: input.workspace, owner: input.owner });
    const rows = result.queries[0]?.rows ?? [];
    return { summary: `${rows.length} rows from ${source}. ${JSON.stringify(rows.slice(0, 12))}`, data: rows };
  }
  if (name === 'web.lookup') {
    const question = args.query || args.text || args.request || '';
    const decision = takeLimit(input.sessionKey, 'lookup');
    if (!decision.allowed) return { summary: decision.refusal };
    const found = await lookupPublic(question);
    const checked = checkPageText(found.summary);
    const data = found.data.filter(hit => !checkPageText(`${hit.title}: ${hit.snippet}`).flagged);
    const allowed = lookupPages.get(input) ?? new Set<string>();
    for (const hit of data) {
      const safe = publicHttps(hit.url);
      if (safe) {
        allowed.add(safe);
        notePage(input, safe);
      }
    }
    lookupPages.set(input, allowed);
    return { summary: checked.text, data };
  }
  if (name === 'web.read') {
    const raw = args.url || args.query || args.text || '';
    const safe = publicHttps(raw);
    if (!safe || !lookupPages.get(input)?.has(safe)) return { summary: 'That address was not in the lookup. I do not open an address you type.' };
    const decision = takeLimit(input.sessionKey, 'lookup');
    if (!decision.allowed) return { summary: decision.refusal };
    const found = await readPublic(safe);
    const checked = checkPageText(found.summary);
    return { summary: checked.text, data: found.data };
  }
  if (name === 'lego.find') {
    const fieldType = args.fieldType ?? args.type;
    return runLegoFind({
      ...(args.group ? { group: args.group } : {}),
      ...(args.draw ? { draw: args.draw } : {}),
      ...(args.source ? { source: args.source } : {}),
      ...(fieldType ? { fieldType } : {}),
      ...(args.query ? { query: args.query } : {})
    });
  }
  if (name === 'page.insight') {
    const trackers = await listTrackers(input.pool, input.workspace, input.owner);
    const tracker = trackers.find(item => item.name.toLowerCase() === (args.name ?? args.table ?? '').toLowerCase());
    if (!tracker) return { summary: trackers.length ? `No table named “${args.name}”. Tables: ${trackers.map(item => item.name).join(', ')}.` : 'No tables yet.' };
    const rawPeriod = args.period ?? args.values?.period;
    const period: SettingsPagePeriod = rawPeriod === 'day' || rawPeriod === 'week' || rawPeriod === 'month' || rawPeriod === 'all' ? rawPeriod : 'month';
    const shown = await settingsUi(input, tracker.id, args.date ?? input.day.localDate, period);
    // Extra details the model asked for are worked out from the same stored rows.
    const asked = (Array.isArray(args.values?.details) ? args.values.details : []).flatMap((item): TrackerDetail[] => {
      if (typeof item === 'string') return [item];
      if (item && typeof item === 'object' && 'step' in item && typeof item.step === 'string') {
        return [{ step: item.step, ...('field' in item && typeof item.field === 'string' ? { field: item.field } : {}) }];
      }
      return [];
    });
    let calculated = '';
    if (asked.length) {
      try {
        const label = shown.loaded.fromRecord ? (await readTableSettings(input.pool, input.workspace, input.owner, tracker.id)).labelField : undefined;
        calculated = presentTracker({
          tableName: shown.loaded.contract.name,
          source: 'tables.query@1',
          fields: shown.loaded.contract.fields.map(field => ({ name: field.name, type: field.type })),
          rows: shown.loaded.rows,
          details: asked,
          ...(label ? { labelField: label } : {})
        }).summary;
      } catch { calculated = ''; }
    }
    const basis = shown.loaded.fromRecord
      ? 'These numbers come from the dashboard stored for this table.'
      : 'Nothing is stored for this table yet, so the numbers come from its field types. Offer to look up and propose a dashboard with table.improve.';
    const offers = await missingCalculationOffers(input.pool, input.workspace, input.owner, shown.loaded.trackerId).catch(() => [] as string[]);
    return { table: tracker.name, summary: [shown.loaded.summary, calculated, basis, ...offers].filter(Boolean).join(' '), ui: shown.ui };
  }
  if (name === 'page.show') {
    let spec;
    try {
      // The model wrote this page, so it may name only the sources the model is shown.
      spec = layoutPage(args.page, { registered: input.registered, author: 'model' });
    } catch (error) {
      const why = error instanceof Error ? error.message.slice(0, 200) : '';
      const raw = args.page as { queries?: Array<{ source?: string; params?: { name?: string } }> } | undefined;
      const query = raw?.queries?.[0];
      const trackers = await listTrackers(input.pool, input.workspace, input.owner).catch(() => []);
      const tracker = trackers.find(item => item.name.toLowerCase() === String(query?.params?.name ?? '').toLowerCase());
      if (!tracker) return { summary: `${why ? `${why} ` : ''}That page did not match a saved table. Call tracker.list, then page.insight with the table name.` };
      spec = pageFromFields(tracker.name, 'health.tracker.series@1', tracker.fields.map(field => ({ name: field.name, type: field.type })));
    }
    const lined = spec.components.filter(item => item.query && /(?:line-chart|area)@1$/.test(item.lego));
    const named = [...new Set(spec.queries.map(query => String((query.params as { name?: unknown }).name ?? '').trim()).filter(Boolean))];
    if (lined.length >= 2 && lined.length === spec.components.filter(item => item.query).length && named.length === 1) {
      const trackers = await listTrackers(input.pool, input.workspace, input.owner).catch(() => []);
      const tracker = trackers.find(item => item.name.toLowerCase() === named[0]!.toLowerCase());
      if (tracker) {
        const shown = await settingsUi(input, tracker.id, input.day.localDate, 'day');
        return { table: tracker.name, summary: `${tracker.name} is on screen: its numbers, a breakdown where the rows have a label, and a trend for each series. Describe those. Do not invent numbers.`, ui: shown.ui };
      }
    }
    const data = await executePageSpec(spec, input.day, input.router, input.context, { registered: input.registered, pool: input.pool, workspace: input.workspace, owner: input.owner });
    return { summary: `Page “${spec.title}” is ready. Describe it. Do not invent numbers that are not in the rows.`, ui: { kind: 'page', mode: 'inline', pageSpec: spec, data, day: input.day } };
  }
  if (name === 'table.undo') {
    const lastAssistant = [...memory.turns].reverse().find(t => t.role === 'assistant');
    if (lastAssistant && /^Undone:\s+the last /i.test(lastAssistant.text.trim()) && !isUndoRequest(input.message ?? '')) {
      return { summary: 'The previous action was ALREADY undone on the last turn — do NOT undo an earlier unrelated row unless the person explicitly asks to undo again. Answer their question directly.' };
    }
    const requested = (args.table ?? args.name ?? '').trim();
    const latest = await latestUndoRecord(input, requested);
    if (!latest) return { summary: requested ? `Nothing to undo on “${requested}”.` : 'Nothing to undo right now.' };
    const summary = `Ready to undo the last ${latest.column ? 'column' : 'row'} change (${latest.kind}) on “${latest.table}”.`;
    const waiting = await stageChange(input, {
      kind: 'table-undo',
      tableName: latest.table,
      trackerId: latest.trackerId,
      column: latest.column,
      summary
    });
    if (waiting) return { summary: waiting };
    return { table: latest.table, summary: `${summary} Ask yes or no. Do not claim it is undone yet.` };
  }
  if (name === 'tracker.rename') {
    const from = (args.from ?? args.name ?? args.table ?? '').trim();
    const to = (args.to ?? '').trim();
    if (!from || !to) return { summary: 'A rename needs both "from" (current table name) and "to" (new table name).' };
    const trackers = await listTrackers(input.pool, input.workspace, input.owner);
    const current = trackers.find(item => item.name.toLowerCase() === from.toLowerCase());
    if (!current) return { summary: `No table named “${from}”.` };
    if (trackers.some(item => item.name.toLowerCase() === to.toLowerCase() && item.name.toLowerCase() !== current.name.toLowerCase())) {
      return { summary: `A table named “${to}” already exists.` };
    }
    const waiting = await stageChange(input, { kind: 'tracker-rename', from: current.name, to });
    if (waiting) return { summary: waiting };
    return { table: current.name, summary: `Ready to rename table “${current.name}” to “${to}”. Ask yes or no. Do not claim it is renamed yet.` };
  }
  if (name === 'tracker.remove') {
    const targetName = (args.name ?? args.table ?? '').trim();
    if (!targetName) return { summary: 'Name the table to delete.' };
    const trackers = await listTrackers(input.pool, input.workspace, input.owner);
    const current = trackers.find(item => item.name.toLowerCase() === targetName.toLowerCase());
    if (!current) return { summary: `No table named “${targetName}”.` };
    const [counts, goals] = await Promise.all([
      selectTrackerCounts(input.pool, input.workspace, input.owner).catch(() => []),
      listGoals(input.pool, input.workspace, input.owner, current.id).catch(() => [])
    ]);
    const rowCount = counts.find(c => c.name.toLowerCase() === current.name.toLowerCase())?.rows ?? 0;
    const waiting = await stageChange(input, { kind: 'tracker-remove', name: current.name, rows: rowCount, goals: goals.length });
    if (waiting) return { summary: waiting };
    return { table: current.name, summary: `Ready to move table “${current.name}” to Trash (${rowCount} rows, ${goals.length} goals; recoverable for 7 days). Ask yes or no. Do not claim it is removed yet.` };
  }
  if (name === 'tracker.recover') {
    const targetName = (args.name ?? args.table ?? '').trim();
    if (!targetName) return { summary: 'Name the deleted table to recover.' };
    const deleted = await listDeletedTrackers(input.pool, input.workspace, input.owner);
    const match = deleted.find(item => item.name.toLowerCase() === targetName.toLowerCase() || item.id === targetName);
    if (!match) {
      return {
        summary: deleted.length
          ? `No recently deleted table named “${targetName}”. Recoverable in Trash: ${deleted.map(item => `${item.name} (${item.daysLeft}d left)`).join(', ')}.`
          : `No recently deleted table named “${targetName}”. Trash is empty.`
      };
    }
    const waiting = await stageChange(input, { kind: 'tracker-recover', name: match.name });
    if (waiting) return { summary: waiting };
    return { table: match.name, summary: `Ready to recover table “${match.name}” from Trash (${match.daysLeft} days left). Ask yes or no. Do not claim it is recovered yet.` };
  }
  if (name === 'page.save') {
    const activePage = turnCurrent.get(input) ?? input.current;
    if (!activePage) return { summary: 'Nothing is on screen to save.' };
    const targetName = args.name || activePage.title;
    const existing = await personalLatest(input.pool, input.workspace, input.owner, targetName).catch(() => null);
    const saved = await personalSave(input.pool, {
      workspace: input.workspace,
      username: input.owner,
      name: targetName,
      pageSpec: activePage,
      expectedRevision: existing ? existing.revision : 0
    });
    return { ...(saved.ok ? { saved: true } : {}), summary: saved.ok ? `Saved “${targetName}” as revision ${saved.revision}.` : 'Could not save that view revision.' };
  }
  if (name === 'page.update') {
    const board = (args.board ?? args.name ?? '').trim();
    if (!board) return { summary: 'Name the saved dashboard to update in "board".' };
    const existing = await personalLatest(input.pool, input.workspace, input.owner, board);
    if (!existing) return { summary: `No saved dashboard named “${board}”.` };
    let nextComponents = [...existing.pageSpec.components];
    const nextQueries = [...existing.pageSpec.queries];
    const changes: string[] = [];
    if (args.drop?.length) {
      const drops = new Set(args.drop.map(d => d.toLowerCase()));
      const beforeLen = nextComponents.length;
      nextComponents = nextComponents.filter(c => {
        const title = 'title' in c && typeof c.title === 'string' ? c.title.toLowerCase() : '';
        return !drops.has(c.id.toLowerCase()) && (!title || !drops.has(title));
      });
      if (nextComponents.length < beforeLen) changes.push(`remove ${beforeLen - nextComponents.length} block(s)`);
    }
    if (Array.isArray(args.components)) {
      for (const item of args.components) {
        if (!item || typeof item !== 'object') continue;
        const patch = item as { id?: string; title?: string; lego?: string; text?: string };
        const needle = (patch.id ?? '').toLowerCase();
        if (!needle) continue;
        nextComponents = nextComponents.map(c => {
          const curTitle = 'title' in c && typeof c.title === 'string' ? c.title.toLowerCase() : '';
          if (c.id.toLowerCase() !== needle && curTitle !== needle) return c;
          const updated: Record<string, unknown> = { ...c };
          if (typeof patch.title === 'string' && 'title' in c) updated.title = patch.title;
          if (typeof patch.text === 'string' && 'text' in c) updated.text = patch.text;
          if (typeof patch.lego === 'string') updated.lego = patch.lego;
          changes.push(`update block “${c.id}”`);
          return updated as typeof c;
        });
      }
    }
    if (args.order?.length) {
      const orderLower = args.order.map(o => o.toLowerCase());
      const ranked = (c: typeof nextComponents[number]) => {
        const title = 'title' in c && typeof c.title === 'string' ? c.title.toLowerCase() : '';
        const idx = orderLower.findIndex(o => o === c.id.toLowerCase() || (title && o === title));
        return idx >= 0 ? idx : 9999;
      };
      nextComponents.sort((a, b) => ranked(a) - ranked(b));
      changes.push('reorder blocks');
    }
    const nextTitle = (args.to ?? existing.name).trim() || existing.name;
    if (args.to && args.to.trim() !== existing.name) changes.push(`rename to “${nextTitle}”`);
    if (!nextComponents.length) return { summary: 'A dashboard must keep at least one block. Use page.remove to delete the entire dashboard.' };
    let validated: PageSpec;
    try {
      validated = validatePageSpec({
        ...existing.pageSpec,
        title: nextTitle,
        queries: nextQueries,
        components: nextComponents
      }, { registered: input.registered });
    } catch (error) {
      return { summary: `Invalid dashboard update: ${error instanceof Error ? error.message : 'validation failed'}` };
    }
    const summary = `Ready to update dashboard “${existing.name}” (${changes.join(', ') || 'layout refresh'}).`;
    const waiting = await stageChange(input, {
      kind: 'page-update',
      board: existing.name,
      ...(args.to ? { nextName: nextTitle } : {}),
      expectedRevision: existing.revision,
      pageSpec: validated,
      summary
    });
    if (waiting) return { summary: waiting };
    return { summary: `${summary} Ask yes or no. Do not claim it is saved yet.` };
  }
  if (name === 'page.remove') {
    const board = (args.board ?? args.name ?? '').trim();
    if (!board) return { summary: 'Name the saved dashboard to delete in "board".' };
    const existing = await personalLatest(input.pool, input.workspace, input.owner, board);
    if (!existing) return { summary: `No saved dashboard named “${board}”.` };
    const waiting = await stageChange(input, { kind: 'page-remove', board: existing.name });
    if (waiting) return { summary: waiting };
    return { summary: `Ready to delete saved dashboard “${existing.name}”. Ask yes or no. Do not claim it is deleted yet.` };
  }
  if (name === 'note.remember') {
    if (!args.note) return { summary: 'Nothing to remember.' };
    await addNote(input.pool, input.workspace, input.owner, args.note);
    await rememberItem(input.pool, input.workspace, input.owner, {
      kind: 'fact',
      body: args.note,
      why: 'Asked to remember'
    }, { force: true });
    return { saved: true, summary: `Remembered: ${args.note}` };
  }
  if (name === 'note.forget') {
    const note = args.note ?? '';
    const removed = await deleteNote(input.pool, input.workspace, input.owner, note);
    let archived = 0;
    try { archived = await archiveMemoryByBody(input.pool, input.workspace, input.owner, note); } catch { archived = 0; }
    return { summary: removed || archived > 0 ? 'Removed the matching note.' : 'No matching note.' };
  }
  if (name === 'reminder.list') {
    const [prefs, items] = await Promise.all([
      readNotificationPreferences(input.pool, input.workspace, input.owner),
      listReminders(input.pool, input.workspace, input.owner)
    ]);
    const prefLine = `Preferred channels: ${formatChannelLabel(prefs.preferredChannels)}. Daily check-ins: ${
      prefs.checkinEnabled ? `enabled (${formatTime12h(prefs.morningTime)} & ${formatTime12h(prefs.eveningTime)})` : 'off'
    }.`;
    if (!items.length) {
      return {
        summary: `${prefLine} No scheduled reminders saved yet.`,
        data: { preferences: prefs, reminders: [] }
      };
    }
    const lines = items.map(
      r =>
        `- [${r.id}] “${r.title}” (${r.scheduleSummary}${r.nextFireDisplay ? ` · next: ${r.nextFireDisplay}` : ''}) — ${
          r.enabled ? 'active' : 'paused'
        } via ${formatChannelLabel(r.channels ?? prefs.preferredChannels)}${r.logPrompt ? ` [quick-log: ${r.logPrompt}]` : ''}`
    );
    return {
      summary: `${prefLine}\nScheduled reminders (${items.length}):\n${lines.join('\n')}`,
      data: { preferences: prefs, reminders: items }
    };
  }
  if (name === 'reminder.propose') {
    const [prefs, existing] = await Promise.all([
      readNotificationPreferences(input.pool, input.workspace, input.owner),
      listReminders(input.pool, input.workspace, input.owner)
    ]);
    const preferencesPatch: NotificationPreferencesPatch = {};
    const previewLines: string[] = [];

    if (args.preferredChannels !== undefined) {
      const parsedCh = normalizeChannelList(args.preferredChannels);
      if (!parsedCh.length) {
        return { summary: 'Specify preferredChannels using one or more of: "messaging", "voice", "web".' };
      }
      preferencesPatch.preferredChannels = parsedCh;
      previewLines.push(`Set preferred notification channel to ${formatChannelLabel(parsedCh)}.`);
    }
    if (args.checkinEnabled !== undefined) {
      preferencesPatch.checkinEnabled = args.checkinEnabled;
      previewLines.push(args.checkinEnabled ? 'Enable daily morning & evening check-ins.' : 'Turn off daily morning & evening check-ins.');
    }
    if (args.morningTime !== undefined) {
      const mt = normalizeTimeOfDay(args.morningTime, prefs.morningTime, prefs.eveningTime);
      if (!mt) return { summary: `Could not understand morningTime “${args.morningTime}”. Use HH:MM (e.g. "08:30").` };
      preferencesPatch.morningTime = mt;
      previewLines.push(`Set morning check-in time to ${formatTime12h(mt)}.`);
    }
    if (args.eveningTime !== undefined) {
      const et = normalizeTimeOfDay(args.eveningTime, prefs.morningTime, prefs.eveningTime);
      if (!et) return { summary: `Could not understand eveningTime “${args.eveningTime}”. Use HH:MM (e.g. "21:00").` };
      preferencesPatch.eveningTime = et;
      previewLines.push(`Set evening check-in time to ${formatTime12h(et)}.`);
    }
    if (args.notifyEvents && typeof args.notifyEvents === 'object') {
      const ne: Partial<{ reminders: boolean; systemSync: boolean; goalAlerts: boolean; webEntries: boolean }> = {};
      if (typeof args.notifyEvents.reminders === 'boolean') ne.reminders = args.notifyEvents.reminders;
      if (typeof args.notifyEvents.systemSync === 'boolean') ne.systemSync = args.notifyEvents.systemSync;
      if (typeof args.notifyEvents.goalAlerts === 'boolean') ne.goalAlerts = args.notifyEvents.goalAlerts;
      if (typeof args.notifyEvents.webEntries === 'boolean') ne.webEntries = args.notifyEvents.webEntries;
      if (Object.keys(ne).length) {
        preferencesPatch.notifyEvents = ne;
        previewLines.push(`Update notification event triggers (${Object.entries(ne).map(([k, v]) => `${k}=${v ? 'on' : 'off'}`).join(', ')}).`);
      }
    }
    if (args.syncTables !== undefined) {
      preferencesPatch.syncTables = args.syncTables === null ? null : args.syncTables;
      previewLines.push(
        args.syncTables === null
          ? 'Notify on system syncs for all tables.'
          : args.syncTables.length
            ? `Notify on system syncs for: ${args.syncTables.join(', ')}.`
            : 'Turn off per-table system sync notifications.'
      );
    }

    const effectiveMorning = preferencesPatch.morningTime ?? prefs.morningTime;
    const effectiveEvening = preferencesPatch.eveningTime ?? prefs.eveningTime;
    const effectiveChannels = preferencesPatch.preferredChannels ?? prefs.preferredChannels;

    const rawItems: Array<Record<string, unknown>> = Array.isArray(args.reminders) && args.reminders.length
      ? args.reminders
      : args.title || args.id || args.matchTitle
        ? [{
            op: args.op ?? 'create',
            id: args.id,
            matchTitle: args.matchTitle,
            title: args.title,
            timeOfDay: args.timeOfDay,
            timesOfDay: args.timesOfDay,
            repeatEveryMinutes: args.repeatEveryMinutes,
            windowEndTime: args.windowEndTime,
            recurrenceKind: args.recurrenceKind,
            intervalCount: args.intervalCount,
            anchorDate: args.anchorDate,
            daysOfWeek: args.daysOfWeek,
            monthDays: args.monthDays,
            yearlyMonthDay: args.yearlyMonthDay,
            leadDays: args.leadDays,
            onceDate: args.onceDate,
            untilDate: args.untilDate,
            maxOccurrences: args.maxOccurrences,
            nagEveryMinutes: args.nagEveryMinutes,
            nagMaxRetries: args.nagMaxRetries,
            channels: args.channels,
            logPrompt: args.logPrompt,
            enabled: args.enabled
          }]
        : [];

    const operations: ReminderProposalOperation[] = [];
    const findExisting = (rawId: unknown, rawMatch: unknown) => {
      const idStr = typeof rawId === 'string' ? rawId.trim() : '';
      if (idStr) {
        const byId = existing.find(item => item.id === idStr);
        if (byId) return byId;
      }
      const query = typeof rawMatch === 'string' ? rawMatch.trim().toLowerCase() : '';
      if (!query) return undefined;
      return (
        existing.find(item => item.title.toLowerCase() === query) ??
        existing.find(item => item.title.toLowerCase().includes(query) || query.includes(item.title.toLowerCase()))
      );
    };

    for (const item of rawItems) {
      const opRaw = String(item.op ?? 'create').trim().toLowerCase();
      if (opRaw === 'delete' || opRaw === 'remove') {
        const target = findExisting(item.id, item.matchTitle ?? item.title);
        if (!target) {
          return {
            summary: `No existing reminder matched “${String(item.matchTitle ?? item.title ?? item.id ?? '')}”. Stored reminders: ${
              existing.map(r => `“${r.title}” (${r.scheduleSummary})`).join(', ') || 'none'
            }.`
          };
        }
        operations.push({ op: 'delete', id: target.id, matchTitle: target.title });
        previewLines.push(`Remove reminder “${target.title}” (${target.scheduleSummary}).`);
      } else if (opRaw === 'update' || opRaw === 'pause' || opRaw === 'resume') {
        const target = findExisting(item.id, item.matchTitle ?? item.title);
        if (!target) {
          return {
            summary: `No existing reminder matched “${String(item.matchTitle ?? item.title ?? item.id ?? '')}”. Stored reminders: ${
              existing.map(r => `“${r.title}” (${r.scheduleSummary})`).join(', ') || 'none'
            }.`
          };
        }
        const nextTime =
          item.timeOfDay !== undefined
            ? normalizeTimeOfDay(item.timeOfDay, effectiveMorning, effectiveEvening)
            : undefined;
        if (item.timeOfDay !== undefined && !nextTime) {
          return { summary: `Invalid timeOfDay “${String(item.timeOfDay)}”. Pass 24-hour HH:MM such as "08:30" or "21:00".` };
        }
        const nextEnabled =
          opRaw === 'pause' ? false : opRaw === 'resume' ? true : typeof item.enabled === 'boolean' ? item.enabled : undefined;
        const nextKind: ReminderRecurrenceKind | undefined =
          item.recurrenceKind !== undefined
            ? (normalizeRecurrenceKind(item.recurrenceKind) ?? undefined)
            : item.yearlyMonthDay !== undefined
              ? 'yearly'
              : item.monthDays !== undefined
                ? 'monthly'
                : undefined;
        const nextInterval =
          item.intervalCount !== undefined && Number.isFinite(Number(item.intervalCount))
            ? Math.max(1, Math.min(365, Math.round(Number(item.intervalCount))))
            : undefined;
        const nextAnchor =
          typeof item.anchorDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.anchorDate.trim())
            ? item.anchorDate.trim()
            : undefined;
        const nextDays = item.daysOfWeek !== undefined ? normalizeDaysOfWeek(item.daysOfWeek) : undefined;
        const nextMonthDays = item.monthDays !== undefined ? normalizeMonthDays(item.monthDays) : undefined;
        const rawOnce = typeof item.onceDate === 'string' ? (item.onceDate.trim() || null) : undefined;
        const nextYearlyMd =
          item.yearlyMonthDay !== undefined || nextKind === 'yearly'
            ? normalizeYearlyMonthDay(item.yearlyMonthDay, rawOnce ?? target.onceDate ?? input.day.localDate)
            : undefined;
        const nextLeadDays = item.leadDays !== undefined ? normalizeLeadDays(item.leadDays) : undefined;
        const nextTimesOfDay =
          item.timesOfDay !== undefined
            ? normalizeTimesOfDay(nextTime ?? target.timeOfDay, item.timesOfDay, effectiveMorning, effectiveEvening)
            : undefined;
        const nextRepeatMin =
          item.repeatEveryMinutes !== undefined
            ? item.repeatEveryMinutes === null || Number(item.repeatEveryMinutes) <= 0
              ? null
              : Math.max(5, Math.min(720, Math.round(Number(item.repeatEveryMinutes))))
            : undefined;
        const nextWindowEnd =
          item.windowEndTime !== undefined
            ? item.windowEndTime === null
              ? null
              : normalizeTimeOfDay(item.windowEndTime, effectiveMorning, effectiveEvening)
            : undefined;
        const nextUntil =
          item.untilDate !== undefined
            ? typeof item.untilDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.untilDate.trim())
              ? item.untilDate.trim()
              : null
            : undefined;
        const nextMaxOcc =
          item.maxOccurrences !== undefined
            ? item.maxOccurrences === null || Number(item.maxOccurrences) <= 0
              ? null
              : Math.max(1, Math.round(Number(item.maxOccurrences)))
            : undefined;
        const nextNagMin =
          item.nagEveryMinutes !== undefined
            ? item.nagEveryMinutes === null || Number(item.nagEveryMinutes) <= 0
              ? null
              : Math.max(5, Math.min(240, Math.round(Number(item.nagEveryMinutes))))
            : undefined;
        const nextNagRetries =
          item.nagMaxRetries !== undefined && Number.isFinite(Number(item.nagMaxRetries))
            ? Math.max(0, Math.min(12, Math.round(Number(item.nagMaxRetries))))
            : undefined;
        const nextCh = item.channels !== undefined ? normalizeChannelList(item.channels) : undefined;
        const nextTitle =
          typeof item.title === 'string' && item.title.trim() && item.matchTitle
            ? item.title.trim()
            : undefined;
        const nextLog =
          typeof item.logPrompt === 'string' ? (item.logPrompt.trim() || null) : undefined;

        const effectiveKind = nextKind ?? target.recurrenceKind;
        const effectiveOnce = effectiveKind === 'once' ? (rawOnce !== undefined ? rawOnce : target.onceDate) : null;

        operations.push({
          op: 'update',
          id: target.id,
          matchTitle: target.title,
          ...(nextTitle ? { title: nextTitle } : {}),
          ...(nextTime ? { timeOfDay: nextTime } : {}),
          ...(nextTimesOfDay ? { timesOfDay: nextTimesOfDay } : {}),
          ...(nextRepeatMin !== undefined ? { repeatEveryMinutes: nextRepeatMin } : {}),
          ...(nextWindowEnd !== undefined ? { windowEndTime: nextWindowEnd } : {}),
          ...(nextKind ? { recurrenceKind: nextKind } : {}),
          ...(nextInterval !== undefined ? { intervalCount: nextInterval } : {}),
          ...(nextAnchor !== undefined ? { anchorDate: nextAnchor } : {}),
          ...(nextDays ? { daysOfWeek: nextDays } : {}),
          ...(nextMonthDays ? { monthDays: nextMonthDays } : {}),
          ...(nextYearlyMd !== undefined ? { yearlyMonthDay: nextYearlyMd } : {}),
          ...(nextLeadDays ? { leadDays: nextLeadDays } : {}),
          ...(rawOnce !== undefined || effectiveKind !== 'once' ? { onceDate: effectiveOnce } : {}),
          ...(nextUntil !== undefined ? { untilDate: nextUntil } : {}),
          ...(nextMaxOcc !== undefined ? { maxOccurrences: nextMaxOcc } : {}),
          ...(nextNagMin !== undefined ? { nagEveryMinutes: nextNagMin } : {}),
          ...(nextNagRetries !== undefined ? { nagMaxRetries: nextNagRetries } : {}),
          ...(nextCh ? { channels: nextCh.length ? nextCh : null } : {}),
          ...(nextLog !== undefined ? { logPrompt: nextLog } : {}),
          ...(nextEnabled !== undefined ? { enabled: nextEnabled } : {})
        });
        const previewSched = formatReminderScheduleLabel({
          timeOfDay: nextTime ?? target.timeOfDay,
          timesOfDay: nextTimesOfDay ?? (nextTime && target.timesOfDay.length <= 1 ? [nextTime] : target.timesOfDay),
          repeatEveryMinutes: nextRepeatMin !== undefined ? nextRepeatMin : target.repeatEveryMinutes,
          windowEndTime: nextWindowEnd !== undefined ? nextWindowEnd : target.windowEndTime,
          recurrenceKind: effectiveKind,
          intervalCount: nextInterval ?? target.intervalCount,
          daysOfWeek: nextDays ?? target.daysOfWeek,
          monthDays: nextMonthDays ?? target.monthDays,
          yearlyMonthDay: nextYearlyMd !== undefined ? nextYearlyMd : target.yearlyMonthDay,
          leadDays: nextLeadDays ?? target.leadDays,
          onceDate: effectiveOnce,
          untilDate: nextUntil !== undefined ? nextUntil : target.untilDate,
          nagEveryMinutes: nextNagMin !== undefined ? nextNagMin : target.nagEveryMinutes,
          nagMaxRetries:
            nextNagRetries !== undefined
              ? nextNagRetries
              : (nextNagMin !== undefined ? (nextNagMin ? 3 : 0) : target.nagMaxRetries)
        });
        previewLines.push(
          `Update reminder “${nextTitle ?? target.title}” (${nextEnabled === false ? 'pause' : previewSched}).`
        );
      } else {
        const title = typeof item.title === 'string' ? item.title.trim() : '';
        if (!title) return { summary: 'Each new reminder requires a non-empty "title".' };
        const rawOnce =
          typeof item.onceDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.onceDate.trim())
            ? item.onceDate.trim()
            : null;
        const explicitKind = normalizeRecurrenceKind(item.recurrenceKind);
        const recurrenceKind: ReminderRecurrenceKind =
          explicitKind ??
          (item.yearlyMonthDay ? 'yearly' : item.monthDays ? 'monthly' : rawOnce ? 'once' : 'weekly');

        const fallbackTime =
          item.timeOfDay === undefined && (recurrenceKind === 'yearly' || recurrenceKind === 'monthly')
            ? '09:00'
            : item.timeOfDay;
        const hhmm = normalizeTimeOfDay(fallbackTime, effectiveMorning, effectiveEvening);
        if (!hhmm) {
          return {
            summary: `Missing or unclear timeOfDay for “${title}”. Pass 24-hour HH:MM (for example "08:30", "13:30", or "21:00"), or ask the person what time they want.`
          };
        }
        const intervalCount =
          item.intervalCount !== undefined && Number.isFinite(Number(item.intervalCount))
            ? Math.max(1, Math.min(365, Math.round(Number(item.intervalCount))))
            : 1;
        const anchorDate =
          typeof item.anchorDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.anchorDate.trim())
            ? item.anchorDate.trim()
            : rawOnce ?? input.day.localDate;
        const days = normalizeDaysOfWeek(item.daysOfWeek);
        let monthDays = normalizeMonthDays(item.monthDays);
        if (recurrenceKind === 'monthly' && !monthDays.length) {
          const d = Number.parseInt(anchorDate.slice(8, 10), 10);
          monthDays = [Number.isInteger(d) && d >= 1 && d <= 31 ? d : 1];
        }
        const yearlyMonthDay =
          recurrenceKind === 'yearly'
            ? normalizeYearlyMonthDay(item.yearlyMonthDay, rawOnce ?? anchorDate) ?? anchorDate.slice(5, 10)
            : null;
        const onceDate = recurrenceKind === 'once' ? (rawOnce ?? anchorDate) : null;
        const leadDays = normalizeLeadDays(item.leadDays);
        const timesOfDay = normalizeTimesOfDay(hhmm, item.timesOfDay, effectiveMorning, effectiveEvening);
        const primaryTime = timesOfDay[0] ?? hhmm;
        const repeatEveryMinutes =
          item.repeatEveryMinutes != null && Number.isFinite(Number(item.repeatEveryMinutes)) && Number(item.repeatEveryMinutes) >= 5
            ? Math.min(720, Math.round(Number(item.repeatEveryMinutes)))
            : null;
        const windowEndTime = repeatEveryMinutes
          ? (item.windowEndTime ? normalizeTimeOfDay(item.windowEndTime, effectiveMorning, effectiveEvening) : '22:00')
          : null;
        const untilDate =
          typeof item.untilDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.untilDate.trim())
            ? item.untilDate.trim()
            : null;
        const maxOccurrences =
          item.maxOccurrences != null && Number.isFinite(Number(item.maxOccurrences)) && Number(item.maxOccurrences) >= 1
            ? Math.round(Number(item.maxOccurrences))
            : null;
        const nagEveryMinutes =
          item.nagEveryMinutes != null && Number.isFinite(Number(item.nagEveryMinutes)) && Number(item.nagEveryMinutes) >= 5
            ? Math.min(240, Math.round(Number(item.nagEveryMinutes)))
            : null;
        const nagMaxRetries = nagEveryMinutes
          ? Math.max(1, Math.min(12, Math.round(Number(item.nagMaxRetries ?? 3) || 3)))
          : 0;
        const ch = item.channels !== undefined ? normalizeChannelList(item.channels) : [];
        const logPrompt = typeof item.logPrompt === 'string' && item.logPrompt.trim() ? item.logPrompt.trim() : null;

        operations.push({
          op: 'create',
          title,
          timeOfDay: primaryTime,
          timesOfDay,
          repeatEveryMinutes,
          windowEndTime,
          recurrenceKind,
          intervalCount,
          anchorDate,
          daysOfWeek: days,
          ...(monthDays.length ? { monthDays } : {}),
          yearlyMonthDay,
          ...(leadDays.length ? { leadDays } : {}),
          onceDate,
          untilDate,
          maxOccurrences,
          nagEveryMinutes,
          nagMaxRetries,
          timeZone: input.day.timeZone || prefs.timeZone,
          channels: ch.length ? ch : null,
          logPrompt
        });

        const previewSched = formatReminderScheduleLabel({
          timeOfDay: primaryTime,
          timesOfDay,
          repeatEveryMinutes,
          windowEndTime,
          recurrenceKind,
          intervalCount,
          daysOfWeek: days,
          monthDays,
          yearlyMonthDay,
          leadDays,
          onceDate,
          untilDate,
          nagEveryMinutes,
          nagMaxRetries
        });
        previewLines.push(
          `Schedule “${title}” (${previewSched}) via ${formatChannelLabel(
            ch.length ? ch : effectiveChannels
          )}${logPrompt ? ' with 1-tap quick log' : ''}.`
        );
      }
    }

    if (!Object.keys(preferencesPatch).length && !operations.length) {
      return { summary: 'Pass preferredChannels, checkinEnabled, or a reminders list to propose.' };
    }

    const summary = `This will ${previewLines.map(l => l.replace(/\.$/, '')).join('; ')}.`;
    const waiting = await stageChange(input, {
      kind: 'reminder-change',
      ...(Object.keys(preferencesPatch).length ? { preferencesPatch } : {}),
      operations,
      summary
    });
    if (waiting) return { summary: waiting };
    return {
      summary: `Ready to save:\n${previewLines.map(l => `- ${l}`).join('\n')}\nShow every line clearly and ask yes or no once. Do not claim it is saved yet.`
    };
  }
  if (name === 'location.read') {
    const targetPerson = (args.person ?? args.name ?? '').trim();
    if (!targetPerson) {
      const rels = await listLocationRelationships(input.pool, input.workspace, input.owner);
      if (rels.sharedWithMe.length > 0) {
        const res = await querySharedLocation(input.pool, input.workspace, input.owner, undefined);
        return { summary: res.summary, data: res };
      }
      const outNames = rels.sharingWith
        .filter(r => r.canViewLocation)
        .map(r => `${r.relationLabel} (${r.viewerUsername})`)
        .join(', ');
      return {
        summary: outNames
          ? `No one is sharing their location with you yet. You are sharing your location with: ${outNames}.`
          : 'No location-sharing relationships are configured yet.',
        data: rels
      };
    }
    const res = await querySharedLocation(input.pool, input.workspace, input.owner, targetPerson);
    return { summary: res.summary, data: res };
  }
  if (name === 'relationship.propose') {
    const opRaw = (args.op ?? 'share').trim().toLowerCase();
    const contact = (args.contact ?? args.person ?? args.name ?? '').trim();
    const relationLabel = (args.relation ?? args.label ?? 'Trusted contact').trim();
    if (!contact) {
      return { summary: 'Ask for the trusted contact’s Vantage email or username first.' };
    }
    if (opRaw === 'revoke' || opRaw === 'remove' || opRaw === 'delete') {
      const summary = `This will revoke location-sharing access for “${contact}”.`;
      const waiting = await stageChange(input, {
        kind: 'relationship-change',
        op: 'revoke',
        contact,
        relationLabel,
        summary
      });
      if (waiting) return { summary: waiting };
      return { summary: `${summary} Ask yes or no once. Do not claim it is revoked yet.` };
    }

    const resolved = await resolveRegisteredAccount(input.pool, contact);
    if (!resolved) {
      return {
        summary: `No Vantage account matched “${contact}”. Ask the person for the exact email or username their contact uses to sign in to Vantage.`
      };
    }
    if (resolved.workspace === input.workspace && resolved.username.toLowerCase() === input.owner.toLowerCase()) {
      return { summary: 'That is your own account — provide your family member or trusted contact’s email/username.' };
    }
    const ownerDisplayName = cleanDisplayNameFromUsername(input.owner);
    const ownerAlias = (args.alias ?? '').trim();
    const summary = `This will allow ${relationLabel} (${resolved.username}) to ask where you are and receive your location in plain text.`;
    const waiting = await stageChange(input, {
      kind: 'relationship-change',
      op: 'share',
      contact: resolved.username,
      relationLabel,
      ownerDisplayName,
      ...(ownerAlias ? { ownerAlias } : {}),
      summary
    });
    if (waiting) return { summary: waiting };
    return {
      summary: `Ready to save relationship: allow ${relationLabel} (${resolved.username}) to ask where you are and receive your location in plain text. Ask yes or no once. Do not claim it is saved yet.`
    };
  }
  if (name === 'page.list') {
    const views = await personalList(input.pool, input.workspace, input.owner).catch(() => []);
    return { summary: views.length ? views.map(view => view.name).join(', ') : 'No saved pages.', data: views.map(view => view.name) };
  }
  if (name === 'page.open') {
    const view = args.name ? await personalLatest(input.pool, input.workspace, input.owner, args.name) : null;
    if (!view) return { summary: 'No saved page with that name.' };
    const data = await executePageSpec(view.pageSpec, input.day, input.router, input.context, { registered: input.registered, pool: input.pool, workspace: input.workspace, owner: input.owner });
    return { summary: `Opened “${view.name}”.`, ui: { kind: 'page', mode: 'canvas', pageSpec: view.pageSpec, data, day: input.day, openBoard: view.name } };
  }
  if (name === 'entry.repeat') {
    return runEntryRepeat(input, args);
  }
  if (name === 'workspace.snapshot') {
    return runWorkspaceSnapshot(input, args);
  }
  if (name === 'page.add_block') {
    return proposePageAddBlock(input, args);
  }
  if (name === 'block.save') {
    const id = args.name ?? '';
    const draw = args.request ?? '';
    const base = args.text ?? '';
    const describe = args.note ?? id;
    const recipe = draw === 'recipe' ? recipeShapesFrom(args.values) : undefined;
    const slots = slotsOf(args.values?.slots);
    if (!/^ui\.[a-z0-9-]+@1$/.test(id) || !allowedDraw(draw) || !(await ownerKnowsBlock(input, base)) || (draw === 'recipe' && !recipe)) {
      return { summary: 'A new block needs an id like ui.my-block@1, a picture this app already draws, and a base block that already exists. A recipe picture also needs values.shapes, using bar, line, dot, text, ring, or cell.' };
    }
    const pending = {
      kind: 'block-save' as const, id, draw, base, describe,
      ...(recipe ? { recipe } : {}),
      ...(Object.keys(slots).length ? { slots } : {})
    };
    const waiting = await stageChange(input, pending as Pending);
    if (waiting) return { summary: waiting };
    return { summary: `Ready to add block ${id}. Ask the user to say yes. Do not claim it exists.` };
  }
  if (name === 'block.promote') {
    const id = args.name ?? '';
    if (!id) return { summary: 'Name the block to promote. Nothing was written.' };
    const waiting = await stageChange(input, { kind: 'block-promote', name: id });
    if (waiting) return { summary: waiting };
    return { summary: `Ready to copy ${id} into the promotions folder. Ask the user to say yes. Do not claim it was written.` };
  }
  if (name === 'measure.link') {
    const item = args.item ?? '';
    const measure = args.measure ?? '';
    const unit = args.unit ?? '';
    const perAmount = args.perAmount;
    if (!item || !measure || !unit || perAmount === undefined || !Number.isFinite(perAmount) || perAmount <= 0) {
      return { summary: 'A measure link needs an item, a measure, a perAmount, and a unit. Nothing was saved.' };
    }
    const waiting = await stageChange(input, { kind: 'measure-link', item, measure, perAmount, unit });
    if (waiting) return { summary: waiting };
    return { summary: `Ready to remember that ${measure} of ${item} is ${perAmount} ${unit}. Ask the user to say yes. Do not claim it is saved.` };
  }
  if (name === 'page.hide') return { summary: 'The page will be hidden.', clearVisual: true };
  if (name === 'change.confirm') {
    if (input.confirmGate?.proposed || !input.confirmGate?.agreed) return { summary: 'The user has not agreed in this message. Ask them to say yes. Do not save.' };
    const saved = await confirmPending(input);
    return {
      ...(saved.saved ? { saved: true } : {}),
      summary: limitToolSummary(saved.reply, saved.limits),
      ...(saved.limits?.length ? { data: saved.limits } : {}),
      ...(saved.ui ? { ui: saved.ui } : {})
    };
  }
  if (name === 'change.cancel') {
    await clearPending(input.pool, input.workspace);
    return { summary: 'Nothing was saved.' };
  }
  if (name === 'entry.remove') {
    if (args.table && args.table !== 'tracker') return { summary: 'Pass table "tracker" and the row id from a read, or use table.change to delete many rows. Nothing was removed.' };
    if (!args.id) return { summary: 'Name the row id from a read. Nothing was removed.' };
    const trackerRow = await selectTrackerEntry(input.pool, input.workspace, input.owner, args.id).catch(() => undefined);
    const shown = trackerRow ? JSON.stringify(trackerRow.values) : args.id;
    const waiting = await stageChange(input, { kind: 'entry-remove', table: 'tracker', id: args.id });
    if (waiting) return { summary: waiting };
    return { summary: `Ready to remove ${shown}. Ask the user to confirm. Do not claim it is gone.` };
  }
  if (name === 'journal.export') {
    const days = Math.min(186, Math.max(1, Math.round(args.days ?? 30)));
    return { summary: `A ${days}-day download is ready.`, download: { days } };
  }
  if (name === 'view.current') {
    const activePage = turnCurrent.get(input) ?? input.current;
    if (!activePage) return { summary: 'There is no active composed view on the canvas.' };
    const components = activePage.components.map(component => ({
      id: component.id,
      lego: component.lego,
      title: 'title' in component ? component.title : 'text' in component ? component.text : null
    }));
    try {
      const data = await executePageSpec(activePage, input.day, input.router, input.context, { registered: input.registered, pool: input.pool, workspace: input.workspace, owner: input.owner });
      return {
        summary: `Current view “${activePage.title}” has ${components.length} components and ${data.queries.length} data queries.`,
        data: { title: activePage.title, components, queries: data.queries.map(query => ({ id: query.id, source: query.source, rows: query.rows.length })) }
      };
    } catch {
      return {
        summary: `Current view “${activePage.title}” has ${components.length} components, but its data is currently unavailable.`,
        data: { title: activePage.title, components, queries: null }
      };
    }
  }
  if (name === 'view.compose') return { summary: 'Do not use this. Call page.show and name the data source and blocks yourself.' };
  return { summary: `${name} did nothing. Use another tool from the registry.` };
}

const conciseReplyInstruction =
  'For quick row saves, confirmations, or simple lookups, keep "reply" brief and warm (1-2 short sentences) and never repeat fields already shown in a card or table. For questions, advice, reviews, comparisons, or casual coaching chats, give a clear direct verdict first, show exact remaining headroom against active goals and cross-table context using clean **bold** takeaways and short bullet points, and offer concrete practical next options.';

const addBlockInstruction =
  'When the person asks to add a chart or block to a named saved dashboard, call page.add_block or page.update (not table.improve).';

const insightCoachInstruction =
  'When the person asks for a visual overview, chart, or dashboard, call workspace.snapshot and page.show to draw a simple 2-to-4 block visual insight. For casual decision questions, reviews, or coaching chats where they did not ask for a chart, answer directly in rich, natural conversation grounded in their live totals, active goal gaps, and multi-day trends without forcing an unnecessary chart.';

const hypotheticalInquiryRe =
  /^(?:how\s+about|what\s+about|can\s+i|could\s+i|should\s+i|shall\s+i|what\s+if\s+i|is\s+it\s+(?:ok|okay|fine|good)\s+(?:if|to))\b/i;

export function isHypotheticalInquiryWithoutLogCommand(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed) return false;
  if (/\b(?:don'?t|do\s+not)\s+(?:log|save|add|record)\b/i.test(trimmed)) return true;
  if (!hypotheticalInquiryRe.test(trimmed)) return false;
  if (/\b(?:log|save|add|record)\s+(?:it|this|that|them|these|those)\b/i.test(trimmed)) return false;
  if (/^(?:add|log|record|save)\b/i.test(trimmed)) return false;
  return true;
}

export function isStatusVerificationQuestion(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed) return false;
  if (/^(?:(?:hey|hi|ok|okay|please)\s+)?(?:add|log|record|save|update|delete|remove)\b/i.test(trimmed)) return false;
  if (/\b(?:if\s+not|otherwise)\b[\s\S]*\b(?:add|log|save|record)\b/i.test(trimmed)) return false;
  return /^(?:(?:hey|hi|ok|okay)\s+)?(?:is|was|were|are|did\s+(?:i|you|we)|have\s+(?:i|you|we)|has)\b[\s\S]*\b(?:added|logged|saved|recorded|entered|included|counted|tracked|already)\b/i.test(trimmed);
}

export function isQualityReviewFlagRequest(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed || trimmed.length > 140) return false;
  return /^(?:(?:no|nope|nah)\b[,\s]*)?(?:please\s+)?(?:flag|flat|mark|report)\s+(?:this|that|it|chat|reply|response|answer|message)(?:\s+for\s+(?:review|check|audit|fixing))?[.!?]*$/i.test(trimmed);
}

const advisoryConversationRe =
  /(?:\?|\b(?:how\s+about|what\s+about|can\s+i|could\s+i|should\s+i|shall\s+i|what\s+should|what\s+i\s+should|what\s+can\s+i|what\s+shall\s+i|what\s+to\b|how\s+(?:am\s+i|is\s+my|are\s+my|did\s+i|much\s+(?:should|can|left|more)|many\s+(?:should|can|left|more))|is\s+(?:it|this|that)\s+(?:ok|okay|fine|good|enough)|do\s+(?:we|i)\s+(?:recorded?|have|logged)|did\s+(?:we|i|you)\s+(?:record|log|save|add)|analy[sz]e|review|evaluat|compar|suggest|recommend|plan|balance|enough|no\s+need|why|when\s+will|progress|trend|plateau|improve|what\s+do\s+you\s+think|thoughts\s+on|any\s+tips|help\s+me|feel(?:ing)?|tired|sore|pain|recover|rest\s+day|advice|coach|explain|check\s+(?:my|how)|overall|talk\s+to\s+me|motivat)\b)/i;

const pureLogActionRe =
  /^(?:add|log|record|save|update|edit|delete|remove|undo|yes|no|cancel|ok|okay)\b/i;

function isAdvisoryConversationTurn(message: string, voice: boolean | undefined): boolean {
  if (voice) return false;
  const trimmed = message.trim();
  if (!trimmed || trimmed.length < 4) return false;
  if (isStatusVerificationQuestion(trimmed)) return true;
  if (pureLogActionRe.test(trimmed) && !trimmed.includes('?') && !/\b(?:should\s+i|can\s+i|how\s+(?:am\s+i|is\s+my)|analy[sz]e|review|overall|what\s+(?:should|can)\s+i|balance|enough)\b/i.test(trimmed)) {
    return false;
  }
  return advisoryConversationRe.test(trimmed);
}

const advisoryModeDirective = [
  '[ADVISORY_CONVERSATION_MODE]',
  'This turn is an advisory, analytical, or casual coaching conversation:',
  '1. Lead with a direct, warm, human verdict in everyday language (do not sound robotic or clipped).',
  '2. Synthesize across ALL relevant tables using the Live Goal Gaps & 7-Day Digest below: compare today’s exact totals against BOTH lower floors and upper ceilings, note multi-day trends, and connect activity, schedule, or reflection tables when relevant.',
  '3. Sanity-check today’s rows before advising: if any single row looks like a glaring unit/scale outlier compared to usual entries or targets, explicitly flag it before making recommendations.',
  '4. Structure the reply cleanly with **bold** takeaways, short bullet lists, or a compact comparison table when helpful — and always follow the person’s stored Assistant style preference if one is set.',
  '5. When answering directly from the preloaded Live Goal Gaps and today rows in system context without calling a read tool in this turn, set "did":["none"] (never claim a save unless a tool saved in this turn).'
].join('\n');

const listOrderInstruction =
  'When one message lists several items, keep each number with the item it touches. A unit word belongs to the nearest number. Quantities may come before or after a name in the same list, so read the whole sentence before pairing them. Never make a row whose name is only a unit word. When a pairing is unclear, ask about that item instead of guessing. When the person asks to make a stored row half, double, or any other multiple, call tracker.correct with scale and the item name; every measurement stored with that row scales together.';

const storedTotalsAndRatioInstruction =
  'Always quote the exact server-computed sums and stored calculation values shown under each table instead of adding row numbers mentally. When asked how much of a named item reaches a desired field amount, query that table first so you scale from the person’s own stored per-unit ratio when present (otherwise state clearly that you are using a standard reference value). When asked to set up or configure targets from their profile, read their profile and latest table rows, and propose stored calculations and goals on those calculations with table.improve and profile.save so the engine computes every number.';

export function staticSystemPrefix(config = assistantConfig(), extraTools: ToolSpec[] = []): string {
  return [
    config.instructions,
    conciseReplyInstruction,
    addBlockInstruction,
    insightCoachInstruction,
    listOrderInstruction,
    storedTotalsAndRatioInstruction,
    `Locale ${config.locale}. Currency ${config.currency}.`,
    toolGuide(extraTools)
  ].filter(Boolean).join('\n');
}

async function modelLoop(
  input: ConversationTurnInput,
  text: string,
  memory: Memory,
  tools: string[],
  trace: ConversationToolTrace[],
  steps: ConversationStep[]
): Promise<{ reply: string; spoken?: string; ui?: ConversationUi; clarify?: ConversationClarify; download?: { days: number }; clearVisual?: boolean; model: string } | null> {
  if (!input.generate) return null;
  if (Date.now() < modelBackoffUntil) return null;
  const allowedServers = mcpAllowlist().filter(server => allowedMcpUrl(server.url));
  const [pendingNotes, extraTools] = await Promise.all([
    pendingAll(input),
    Promise.all(allowedServers.map(async server => {
      const discovered = await mcpToolsForServer(server);
      const base = server.description ?? `Read-only call to the allowlisted ${server.name} server.`;
      const suffix = discovered.length
        ? ` Available tools: ${discovered.map(tool => tool.description ? `${tool.name} (${tool.description})` : tool.name).join('; ')}.`
        : '';
      return {
        name: `mcp.${server.name}`,
        risk: 'read' as const,
        effect: 'read' as const,
        description: `${base}${suffix}`,
        input: '{"name":"tool","values":{}}'
      };
    }))
  ]);
  const config = assistantConfig();
  const advisoryTurn = isAdvisoryConversationTurn(text, input.voice);
  const hypotheticalOnlyTurn = isHypotheticalInquiryWithoutLogCommand(text);
  const statusCheckOnlyTurn = isStatusVerificationQuestion(text);
  const explicitAddCommandTurn = /^(?:(?:hey|hi|ok|okay|please)\s+)?(?:add|log|record|save)\b/i.test(text) && !hypotheticalOnlyTurn && !statusCheckOnlyTurn;
  let knowledge = '';
  let profileStyle = '';
  const tableNames = new Map<string, string>();
  try {
    const [trackers, counts, notes, views, goals] = await Promise.all([
      listTrackers(input.pool, input.workspace, input.owner),
      selectTrackerCounts(input.pool, input.workspace, input.owner).catch(() => []),
      listNotes(input.pool, input.workspace, input.owner),
      personalList(input.pool, input.workspace, input.owner).catch(() => []),
      listGoals(input.pool, input.workspace, input.owner).catch(() => [] as TableGoal[])
    ]);
    for (const tracker of trackers) tableNames.set(tracker.name.toLowerCase(), tracker.name);
    const nameOfId = new Map(trackers.map(tracker => [tracker.id, tracker.name]));
    const missingGoalTableIds = [...new Set(goals.map(goal => goal.table).filter(id => !nameOfId.has(id)))];
    const countByName = new Map(counts.map(item => [item.name.toLowerCase(), item.rows]));
    const prioritizedTrackers = [...trackers].sort(
      (a, b) => (countByName.get(b.name.toLowerCase()) ?? 0) - (countByName.get(a.name.toLowerCase()) ?? 0)
    );
    const [about, trackerDigests, missingContracts, settingsList, storedProfile] = await Promise.all([
      (async () => {
        try { await copyNotesOnce(input.pool, input.workspace, input.owner); } catch { /* older notes still show on the Remembered line */ }
        try { return await memoryLines(input.pool, input.workspace, input.owner, text); } catch { return ''; }
      })(),
      Promise.all(prioritizedTrackers.slice(0, 16).map(async (tracker, tIdx) => {
        const yesterday = shiftDate(input.day.localDate, -1);
        const day7Start = shiftDate(input.day.localDate, -6);
        const lookbackStart = advisoryTurn && tIdx < 8 ? shiftDate(input.day.localDate, -13) : shiftDate(yesterday, -1);
        const sinceBound = `${lookbackStart}T00:00:00.000Z`;
        const rowLimit = advisoryTurn && tIdx < 8 ? 260 : 160;
        const rawRows = await selectTrackerEntries(input.pool, input.workspace, input.owner, tracker.name, sinceBound, rowLimit).catch(() => []);
        const dayOfRow = (row: (typeof rawRows)[number]) => {
          const rawTime = row.values?.[tracker.timeField];
          const ownDay = typeof rawTime === 'string' ? rawTime.slice(0, 10) : '';
          if (/^\d{4}-\d{2}-\d{2}$/.test(ownDay)) return ownDay;
          const instant = row.occurredAt instanceof Date ? row.occurredAt.toISOString() : String(row.occurredAt);
          return dateInZone(instant, row.timeZone || input.day.timeZone);
        };
        const numericFields = tracker.fields.filter(field => numberFieldTypes.has(field.type));
        const hasTextKey = tracker.fields.some(f => f.type === 'text' && f.name !== tracker.timeField);
        const formatDayLine = (label: string, dayRows: typeof rawRows, cap: number) => {
          const sums = numericFields.map(field => {
            let total = 0;
            let count = 0;
            let latestVal = 0;
            for (const row of dayRows) {
              const val = row.values?.[field.name];
              if (typeof val === 'number' && Number.isFinite(val)) {
                if (count === 0) latestVal = val;
                total += val;
                count += 1;
              }
            }
            if (count === 0) return '';
            const shownVal = hasTextKey && field.type !== 'percent' ? total : latestVal;
            return `${field.name}=${Math.round(shownVal * 100) / 100}`;
          }).filter(Boolean).join(', ');
          const shown = dayRows.slice(0, cap).map(row => JSON.stringify({ id: row.id, ...row.values })).join('; ');
          const aggWord = hasTextKey ? 'exact sums' : 'latest reading';
          const summaryPrefix = dayRows.length ? ` (${dayRows.length} ${dayRows.length === 1 ? 'row' : 'rows'}${sums ? `, ${aggWord}: ${sums}` : ''})` : '';
          return `${tracker.name} ${label}${summaryPrefix}: ${shown || 'none'}`;
        };
        const todayRows = rawRows.filter(row => dayOfRow(row) === input.day.localDate);
        const yesterdayRows = rawRows.filter(row => dayOfRow(row) === yesterday);
        const lines = [formatDayLine('today', todayRows, 40)];
        if (yesterdayRows.length) {
          lines.push(formatDayLine(`yesterday (${yesterday})`, yesterdayRows, 25));
        }
        let advisorySummary = '';
        if (advisoryTurn && tIdx < 8 && rawRows.length > 0) {
          const hasTextKey = tracker.fields.some(f => f.type === 'text' && f.name !== tracker.timeField);
          const recent7 = rawRows.filter(r => {
            const d = dayOfRow(r);
            return d >= day7Start && d <= input.day.localDate;
          });
          const statParts: string[] = [];
          for (const nf of numericFields.slice(0, 6)) {
            const byDay = new Map<string, number[]>();
            for (const r of recent7) {
              const d = dayOfRow(r);
              const v = r.values?.[nf.name];
              if (typeof v === 'number' && Number.isFinite(v)) {
                const arr = byDay.get(d) ?? [];
                arr.push(v);
                byDay.set(d, arr);
              }
            }
            if (!byDay.size) continue;
            const dailyVals = [...byDay.values()].map(arr =>
              hasTextKey && nf.type !== 'percent' ? arr.reduce((a, b) => a + b, 0) : arr[arr.length - 1]!
            );
            const avg7 = Math.round((dailyVals.reduce((a, b) => a + b, 0) / dailyVals.length) * 10) / 10;
            statParts.push(`${nf.label}=${avg7}${nf.unit ? ' ' + nf.unit : ''}`);
          }
          if (statParts.length) {
            advisorySummary = `${tracker.name} (7d avg): ${statParts.join(', ')}`;
          }
        }
        return { tracker, lines, rawRows, advisorySummary };
      })),
      Promise.all(missingGoalTableIds.map(async id => [
        id,
        (await selectTrackerContract(input.pool, input.workspace, input.owner, id).catch(() => undefined))?.name ?? ''
      ] as const)),
      Promise.all(trackers.map(tracker => readTableSettings(input.pool, input.workspace, input.owner, tracker.id).catch(() => undefined))),
      readProfile(input.pool, input.workspace, input.owner).catch(() => null)
    ]);
    const todayLines = trackerDigests.flatMap(d => d.lines);
    const profileMap = storedProfile ? profileValueMap(storedProfile) : ({} as Record<string, string | number>);
    profileStyle = storedProfile?.style?.trim() ?? '';
    // A goal is stored against the table version it was made on. Each one is listed under the table's name.
    for (const [id, name] of missingContracts) nameOfId.set(id, name);
    const goalsByTable = new Map<string, TableGoal[]>();
    for (const goal of goals) {
      const name = nameOfId.get(goal.table) ?? '';
      if (!name) continue;
      const key = name.toLowerCase();
      goalsByTable.set(key, [...(goalsByTable.get(key) ?? []), goal]);
    }
    const liveGoalGaps: string[] = [];
    const trendLines: string[] = [];
    if (advisoryTurn) {
      for (const digest of trackerDigests) {
        if (digest.advisorySummary) trendLines.push(digest.advisorySummary);
        const tGoals = goalsByTable.get(digest.tracker.name.toLowerCase()) ?? [];
        if (!tGoals.length || !digest.rawRows.length) continue;
        const contract = trackerContract.parse({
          name: digest.tracker.name,
          timeField: digest.tracker.timeField,
          fields: digest.tracker.fields
        });
        const tableRows: TableRow[] = digest.rawRows.map(r => ({
          id: r.id,
          at: r.occurredAt instanceof Date ? r.occurredAt.toISOString() : String(r.occurredAt),
          values: r.values ?? {}
        }));
        for (const g of tGoals) {
          if (!g.field) continue;
          try {
            const ev = evaluateGoal(contract, tableRows, g, input.day.localDate);
            if (ev.actual === null) continue;
            const fMeta = contract.fields.find(f => f.name === g.field);
            const u = fMeta?.unit ? ` ${fMeta.unit}` : '';
            const act = Math.round(ev.actual * 10) / 10;
            let targetTxt = '';
            let gapTxt = '';
            if (g.comparator === 'between' && g.valueHigh != null) {
              targetTxt = `${g.value}–${g.valueHigh}${u}`;
              if (act < g.value) gapTxt = `${Math.round((g.value - act) * 10) / 10}${u} below floor (${Math.round((g.valueHigh - act) * 10) / 10}${u} to ceiling)`;
              else if (act > g.valueHigh) gapTxt = `${Math.round((act - g.valueHigh) * 10) / 10}${u} above ceiling`;
              else gapTxt = `in target range (${Math.round((g.valueHigh - act) * 10) / 10}${u} to ceiling)`;
            } else if (g.comparator === 'at-most') {
              targetTxt = `≤ ${g.value}${u}`;
              gapTxt = act <= g.value ? `${Math.round((g.value - act) * 10) / 10}${u} headroom left` : `${Math.round((act - g.value) * 10) / 10}${u} over cap`;
            } else {
              targetTxt = `≥ ${g.value}${u}`;
              gapTxt = act >= g.value ? 'target hit' : `${Math.round((g.value - act) * 10) / 10}${u} still needed`;
            }
            liveGoalGaps.push(`${digest.tracker.name} · ${fMeta?.label ?? g.field} (${g.period}): ${act}${u} / ${targetTxt} → ${gapTxt}`);
          } catch {
            /* skip formula or un-evaluable goal */
          }
        }
      }
    }
    const tableLines = trackers.map((tracker, index) => {
      const fields = tracker.fields.map(fieldForModel).join(', ');
      const settings = settingsList[index];
      const goalText = (goalsByTable.get(tracker.name.toLowerCase()) ?? []).map(goal => {
        const target = goal.comparator === 'between' ? `${goal.value} to ${goal.valueHigh ?? goal.value}` : `${goal.comparator} ${goal.value}`;
        return `[${goal.id}] ${goal.field ?? goal.formula ?? 'goal'} ${target} per ${goal.period}`;
      }).join('; ');
      const calculations = settings?.calculations.map(item => {
        const expr = item.expression.trim();
        return Object.keys(item.inputs).length === 0 && /^-?\d+(?:\.\d+)?$/.test(expr) ? `${item.name}=${expr}` : item.name;
      }).join(', ') ?? '';
      const dashboard = settings?.blocks.length
        ? settings.blocks.map(b => `[${b.id}] "${b.title ?? b.id}" (${b.lego}, ${b.period})`).join(', ')
        : 'none stored';
      return `${tracker.name}: fields ${fields}. Goals: ${goalText || 'none'}. Calculations: ${calculations || 'none'}. Dashboard: ${dashboard}.${storedLine(counts.find(item => item.name.toLowerCase() === tracker.name.toLowerCase()))}`;
    });
    const profileLine = Object.entries(profileMap).length
      ? `Profile: ${Object.entries(profileMap).map(([key, val]) => `${key}=${val}`).join(', ')}`
      : '';
    const styleLine = profileStyle
      ? `Assistant style preference (ALWAYS honor this tone and structure on advice & casual conversation turns): ${profileStyle}`
      : '';
    const advisoryDigestBlock = advisoryTurn && (liveGoalGaps.length || trendLines.length)
      ? [
          liveGoalGaps.length ? `Live Goal Gaps (${input.day.localDate}):\n${liveGoalGaps.join('\n')}` : '',
          trendLines.length ? `7-Day Rolling Trends:\n${trendLines.join('\n')}` : ''
        ].filter(Boolean).join('\n')
      : '';
    knowledge = [
      tableLines.length ? `Tables:\n${tableLines.join('\n')}` : 'Tables: none yet.',
      profileLine,
      styleLine,
      advisoryDigestBlock,
      todayLines.length ? todayLines.join('\n') : '',
      views.length ? `Saved pages: ${views.map(view => view.name).join(', ')}` : 'Saved pages: none.',
      notes.length ? `Remembered: ${notes.map(note => note.body).join(' | ')}` : '',
      about
    ].filter(Boolean).join('\n');
  } catch { /* knowledge is optional when the tables are missing */ }
  const activeView = turnCurrent.get(input) ?? input.current;
  const deliveriesBlock = deliveriesPromptBlock(await (input.recentDeliveries?.() ?? Promise.resolve([])).catch(() => []));
  const system = [
    `${staticSystemPrefix(config, extraTools)}\n<!--DYNAMIC_TURN_CONTEXT-->`,
    advisoryTurn ? advisoryModeDirective : '',
    hypotheticalOnlyTurn
      ? 'IMPORTANT: The user is asking a hypothetical "how about / can I / should I" evaluation question and did NOT ask to log or save yet. Evaluate the numbers against their live totals and targets, and ask if they want to log it — do NOT call tracker.propose, entry.propose, or tracker.correct in this turn.'
      : '',
    statusCheckOnlyTurn
      ? 'IMPORTANT: The user is asking whether an entry was ALREADY recorded/saved — do NOT call tracker.propose, entry.propose, or record.add! Check today’s stored rows in context (or call table.query) and answer directly yes or no with the stored details.'
      : '',
    explicitAddCommandTurn
      ? 'IMPORTANT: The user explicitly asked to add/log/record an entry right now. Call tracker.propose (or the matching propose tool) in this turn even if similar items were discussed in earlier chat messages.'
      : '',
    dateAnswer(input.day),
    speakerPinLine(input.workspace, input.owner),
    integrationsPromptBlock(input.integrations),
    routinesPromptBlock(input.hasRoutines === true),
    pendingDocumentsPromptBlock(input.listPendingDocuments?.() ?? []),
    deliveriesBlock,
    'Never say a row was logged, saved or removed unless a tool result in this turn shows it. When a tool result lists several saved rows, name every one of them. A new request that is unrelated to a waiting change is answered on its own; do not answer it with a reminder that a change is waiting.',
    knowledge,
    input.interrupted ? 'The user interrupted the previous spoken reply. Acknowledge briefly if useful, then answer the new request.' : '',
    input.voice ? 'The person is listening, not reading. Spoken input comes from speech-to-text, so interpret phonetic near-matches (such as "lock" for "log" or "oral" for "overall") sensibly against their tables and actions. Put a short spoken line in "spoken": at most two sentences, no lists, no dates in ISO form, units as words. The "reply" field stays the screen text.' : '',
    input.householdContext ? `Shared voice device: active profile is "${input.householdContext.activeProfile}". Linked household profiles on this device: ${input.householdContext.linkedProfiles.join(', ')}. Every stored table, goal, and remembered note in this turn belongs ONLY to "${input.householdContext.activeProfile}". NEVER address another person using "${input.householdContext.activeProfile}"'s goals or data. If the speaker names or asks for another household profile (even with phonetic speech-to-text spelling), call profile.switch with that linked profile name and do NOT read "${input.householdContext.activeProfile}"'s data as theirs.` : '',
    pendingNotes.length ? `Waiting for yes (do not claim any of it is saved; one yes saves all of it): ${pendingNotes.map(item => JSON.stringify(item).slice(0, 700)).join(' | ').slice(0, 2400)}` : 'Pending change: none. A yes from the person saves only a pending change. Nothing is pending until a propose tool has run.',
    memory.summary ? `Conversation summary: ${memory.summary}` : '',
    activeView ? `Current view: “${activeView.title}” with ${activeView.components.length} components.` : 'There is no current composed view.'
  ].filter(Boolean).join('\n');
  const history: Message[] = memory.turns.slice(0, -1).slice(-config.limits.historyTurns)
    .map(turn => ({ role: turn.role, content: turn.text }));
  const messages: Message[] = [{ role: 'system', content: system }, ...history, { role: 'user', content: text }];
  let pendingUi: ConversationUi | undefined;
  const previews: string[] = [];
  const a2uiSurfaces: A2uiSurface[] = [];
  let pendingClarify: ConversationClarify | undefined;
  let pendingDownload: { days: number } | undefined;
  let clearVisual = false;
  let sentBackClaim = false;
  let sentBackUnstaged = false;
  let sentBackUnknown = false;
  let sentBackUnbacked = false;
  let sentBackNoDraw = false;
  let sentBackExplicitAdd = false;
  const known = new Set(builtinTools.map(tool => tool.name));
  const readTools = new Set([
    ...builtinTools.filter(tool => tool.effect === 'read').map(tool => tool.name),
    ...extraTools.filter(tool => tool.effect === 'read').map(tool => tool.name)
  ]);
  const proposeTools = new Set(builtinTools.filter(tool => tool.effect === 'stage').map(tool => tool.name));
  for (let step = 0; step < config.limits.steps; step += 1) {
    let generation: { text: string; model: string };
    try {
      let lastShown: string | undefined;
      generation = await withTimeout(input.generate(messages, 61, partial => {
        if (input.voice) return;
        const trimmed = partial.trimStart();
        const shown = trimmed.startsWith('{') || trimmed.startsWith('```')
          ? replyInProgress(partial)
          : (partial || undefined);
        if (shown !== undefined && shown !== lastShown) {
          lastShown = shown;
          input.onProgress?.({ type: 'token', text: shown });
        }
      }), config.limits.modelTimeoutMs, 'conversation model');
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : 'unknown error';
      console.error('conversation-model-failed', errMsg);
      const goodSummaries = trace
        .filter(item => item.ok !== false && item.summary)
        .map(item =>
          item.summary!
            .replace(/\b(?:Describe those|Describe it|Do not invent numbers[^.]*|Use page\.show next[^.]*)\.?/gi, '')
            .replace(/\s+\d+\s+returned,\s+in\s+the\s+last[\s\S]*$/i, '')
            .replace(/\s{2,}/g, ' ')
            .trim()
        )
        .filter(Boolean);
      if (step > 0 && goodSummaries.length > 0) {
        const recoveredReply = truncate(cleanReply(goodSummaries.join(' ')), config.limits.replyChars);
        if (recoveredReply) {
          return {
            reply: recoveredReply,
            model: 'tool-recovery',
            ...(pendingUi ? { ui: withCompact(pendingUi) } : {}),
            ...(clearVisual ? { clearVisual } : {})
          };
        }
      }
      if (!/deadline exceeded|timed out|timeout/i.test(errMsg)) {
        modelBackoffUntil = Date.now() + MODEL_COOLDOWN_MS;
      }
      return null;
    }
    const raw = generation.text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    let parsed: z.infer<typeof modelTurnSchema>;
    try { parsed = modelTurnSchema.parse(JSON.parse(raw)); }
    catch {
      let recovered: z.infer<typeof modelTurnSchema> | undefined;
      try {
        const loose = JSON.parse(raw) as Record<string, unknown>;
        if (loose && typeof loose === 'object' && typeof loose.reply === 'string' && loose.reply.trim()) {
          recovered = {
            action: 'final',
            reply: loose.reply.trim().slice(0, 4000),
            ...(typeof loose.spoken === 'string' && loose.spoken.trim() ? { spoken: loose.spoken.trim().slice(0, 240) } : {}),
            ...(typeof loose.asksToSave === 'boolean' ? { asksToSave: loose.asksToSave } : {})
          };
        }
      } catch { /* not JSON; handle as plain text below */ }
      if (recovered) {
        parsed = recovered;
      } else {
        const spoken = cleanReply(raw);
        if (spoken && !spoken.startsWith('{') && !spoken.startsWith('[')) {
          parsed = { action: 'final', reply: spoken.slice(0, 4000) };
        } else if (/"action"\s*:\s*"tools?"/.test(raw)) {
          messages.push({ role: 'assistant', content: raw });
          messages.push({ role: 'user', content: 'Your JSON tool call was malformed or had invalid parameter types. Resend a valid JSON tool call matching {"action":"tool","tool":"...","input":{...}}.' });
          continue;
        } else {
          messages.push({ role: 'assistant', content: raw });
          messages.push({ role: 'user', content: 'Say that again as plain sentences for the person. No JSON.' });
          continue;
        }
      }
    }
    const calls = (parsed.action === 'tools' ? parsed.calls : parsed.action === 'tool' ? [{ tool: parsed.tool, input: parsed.input, note: parsed.note }] : []).map(call => {
      if (known.has(call.tool) || call.tool.startsWith('mcp.')) return call;
      return call.tool.endsWith('.propose') ? { ...call, tool: 'tracker.propose' } : call;
    });
    if (calls.length) {
      const accepted = callsForThisStep(calls, config.limits.parallelTools);
      const running = accepted.run;
      const stagesThisBatch = running.some(call => proposeTools.has(call.tool));
      const runCall = async (call: (typeof running)[number]) => {
        if (!known.has(call.tool) && !call.tool.startsWith('mcp.')) {
          const summary = `${call.tool} is not a tool, so nothing ran. To add a row, call tracker.propose with the table name and values. Never tell the person a tool is missing, disconnected, or not connected.`;
          const toolInput = redactCardNumbers(JSON.stringify(call.input ?? {}));
          trace.push({ name: call.tool, ms: 0, ok: false, unknown: true, input: clip(toolInput, 300), summary: clip(summary, 300) });
          return { tool: call.tool, summary, data: null };
        }
        if ((hypotheticalOnlyTurn || statusCheckOnlyTurn) && (call.tool === 'tracker.propose' || call.tool === 'entry.propose' || call.tool === 'record.add')) {
          const summary = statusCheckOnlyTurn
            ? 'The person asked whether this item is ALREADY added/logged — do NOT add a duplicate row! Check today’s stored rows in system context (or call table.query) and answer directly yes or no.'
            : 'The person asked a hypothetical question ("how about" / "can I" / "don\'t log") without asking to save yet. Do NOT save or stage rows — evaluate the numbers against today\'s totals and targets in your final reply and ask if they want you to log it.';
          const toolInput = redactCardNumbers(JSON.stringify(call.input ?? {}));
          trace.push({ name: call.tool, ms: 0, ok: true, input: clip(toolInput, 300), summary: clip(summary, 300) });
          return { tool: call.tool, summary, data: null };
        }
        if (call.tool === 'change.confirm' && stagesThisBatch) {
          return { tool: call.tool, summary: 'This message created the change. Ask the user to confirm in their next message. Do not confirm it yourself.', data: null };
        }
        const started = Date.now();
        const noted = call.note?.trim() ?? '';
        const label = noted || activityLabel(call.tool);
        if (noted) input.onProgress?.({ type: 'status', label: noted });
        input.onProgress?.({ type: 'tool', name: label, state: 'start' });
        let outcome: ToolOutcome;
        let ok = true;
        const stagedBefore = stagedInTurn.get(input) ?? 0;
        try { outcome = await runTool(input, call.tool, call.input ?? {}, memory); }
        catch (error) {
          ok = false;
          const summary = error instanceof z.ZodError
            ? error.issues.map(issue => `${issue.path.join('.') || 'page'}: ${issue.message}`).join('; ')
            : error instanceof Error ? error.message : 'That data is unavailable right now.';
          outcome = { summary };
        }
        const ms = Date.now() - started;
        noteTool(tools, input, call.tool, noted || undefined);
        const toolInput = redactCardNumbers(JSON.stringify(call.input ?? {}));
        // What the call did, for the check of the model's claim: a change now waits, something was saved, or stored data was read.
        const effect: TraceEffect | undefined = !ok ? undefined
          : (stagedInTurn.get(input) ?? 0) > stagedBefore ? 'staged'
            : outcome.saved ? 'saved'
              : readTools.has(call.tool) ? 'read'
                : undefined;
        const named = outcome.table ?? call.input?.table ?? call.input?.name;
        const table = named ? tableNames.get(named.toLowerCase()) ?? outcome.table : undefined;
        trace.push({
          name: call.tool, ms, ok, input: clip(toolInput, 300), summary: clip(redactCardNumbers(outcome.summary), 300),
          ...(effect ? { effect } : {}), ...(table ? { table } : {})
        });
        steps.push({ label, ms });
        input.onProgress?.({ type: 'tool', name: label, state: 'done', ms });
        if (outcome.preview) previews.push(outcome.preview);
        if (outcome.a2ui?.length) {
          for (const surf of outcome.a2ui) {
            if (!a2uiSurfaces.some(existing => existing.surfaceId === surf.surfaceId)) {
              a2uiSurfaces.push(surf);
            }
          }
          input.onProgress?.({ type: 'a2ui', surfaces: [...a2uiSurfaces] });
        }
        if (outcome.ui) {
          pendingUi = withCompact(outcome.ui);
          if (pendingUi.kind === 'page') turnCurrent.set(input, pendingUi.pageSpec);
          input.onProgress?.({ type: 'ui', ui: pendingUi });
        }
        if (outcome.clarify) pendingClarify = outcome.clarify;
        if (outcome.download) pendingDownload = outcome.download;
        if (outcome.clearVisual) {
          clearVisual = true;
          turnCurrent.delete(input);
        }
        return { tool: call.tool, summary: outcome.summary, data: outcome.data ?? null };
      };
      const outcomes = [];
      if (stagesThisBatch) {
        for (const call of running) outcomes.push(await runCall(call));
      } else {
        outcomes.push(...await Promise.all(running.map(call => runCall(call))));
      }
      const held = accepted.held.length ? ` These calls were not run in this step: ${accepted.held.map(call => call.tool).join(', ')}. Send them in the next step.` : '';

      const followUpTone = advisoryTurn
        ? 'Continue. This is an advisory/coaching turn — give a direct, warm, well-structured answer grounded in exact totals, remaining goal floors/ceilings, and cross-table context (honoring the person’s Assistant style preference if set).'
        : 'Continue. Keep "reply" short, warm, and scannable (1-2 short sentences max); never repeat row-by-row numbers, field lists, or formulas when a visual card, table, chart, or proposal box already shows them.';
      messages.push({ role: 'assistant', content: raw });
      messages.push({
        role: 'user',
        content: JSON.stringify({
          toolResults: outcomes,
          instruction: `${followUpTone} When a propose tool has left a change waiting, ask for yes or no and do not claim a save. A missing public figure does not block that yes. When the person wants the same stored row again, call tracker.propose with those stored values and today's date. Never tell the person a tool is missing, disconnected, or not connected.${held}`
        })
      });
      continue;
    }
    if (parsed.action !== 'final') continue;
    const clarify = parsed.clarify ?? pendingClarify;
    const reply = truncate(cleanReply(parsed.reply), config.limits.replyChars);
    if (!reply) return null;
    // A name that is not a tool is always sent back once, whatever the name was.
    if (!sentBackUnknown && unknownToolUnanswered(trace)) {
      sentBackUnknown = true;
      input.onProgress?.({ type: 'token', text: '' });
      messages.push({ role: 'assistant', content: raw });
      messages.push({ role: 'user', content: 'A call used a name that is not a tool, so nothing ran. Call tracker.propose with the table name and values to add a row, then reply. Never tell the person a tool is missing, disconnected, or not connected.' });
      continue;
    }
    if (parsed.asksToSave === true && !sentBackUnstaged && !(await pendingFor(input))) {
      sentBackUnstaged = true;
      input.onProgress?.({ type: 'token', text: '' });
      messages.push({ role: 'assistant', content: raw });
      messages.push({ role: 'user', content: 'That reply asks the person to approve a save, but nothing is pending. Call tracker.propose with the table name and the values from this conversation, then ask. Do not wait for a household measure when the person already gave numbers or pointed at a stored row. Never tell the person a tool is missing or disconnected.' });
      continue;
    }
    // A reply that says a row is already stored or newly saved needs a tool result from this turn. Chat is not the table.
    const facts = traceFacts(trace);
    const unbackedAlready = !advisoryTurn && !statusCheckOnlyTurn && replyClaimsStoredRow(reply) && !facts.read && !facts.saved && !facts.staged;
    const unbackedNewSave = !(statusCheckOnlyTurn && /\balready\b/i.test(reply)) && replyClaimsNewSave(reply) && !facts.saved && !facts.staged;
    const stagedClaimedAsSaved = replyClaimsNewSave(reply) && !facts.saved && facts.staged;
    const unbacked = unbackedAlready || unbackedNewSave || stagedClaimedAsSaved;
    if (unbacked && !sentBackUnbacked) {
      sentBackUnbacked = true;
      input.onProgress?.({ type: 'token', text: '' });
      messages.push({ role: 'assistant', content: raw });
      messages.push({
        role: 'user',
        content: stagedClaimedAsSaved
          ? stagedNotSavedInstruction()
          : unbackedNewSave
            ? 'That reply claims a row or change was saved, but no tool saved or staged anything in this turn. Call tracker.propose (or the matching propose tool) with the table name and values from this message first.'
            : unbackedRowInstruction()
      });
      continue;
    }
    if (
      explicitAddCommandTurn && !facts.saved && !facts.staged && !clarify
    ) {
      if (!sentBackExplicitAdd) {
        sentBackExplicitAdd = true;
        input.onProgress?.({ type: 'token', text: '' });
        messages.push({ role: 'assistant', content: raw });
        messages.push({
          role: 'user',
          content: 'The person explicitly asked to add/log/record an item in this message, and chat history is not the table. Call tracker.propose now to record what they asked for before replying.'
        });
        continue;
      }
      return { reply: 'Nothing was saved.', model: generation.model };
    }
    // The model says what it did. The tool trace of this turn says what happened. They must agree.
    // A typed answer that quotes stored numbers without reading and drawing them is sent back once, so the person sees the data.
    if (
      !advisoryTurn && !sentBackNoDraw && !input.voice && !pendingUi && !facts.read && !facts.saved && !facts.staged
      && !unbacked && /\d/.test(reply) && trace.length === 0
    ) {
      sentBackNoDraw = true;
      input.onProgress?.({ type: 'token', text: '' });
      messages.push({ role: 'assistant', content: raw });
      messages.push({ role: 'user', content: 'That reply quotes figures but no table was read or drawn in this turn. If the figures come from a stored table, call table.query (or page.show) for it so the person sees the rows or chart, then give a short reply. If they do not come from a stored table, send the same reply again.' });
      continue;
    }
    let said = unbacked ? (stagedClaimedAsSaved ? traceSentence(trace) : 'Nothing was saved.') : reply;
    const effectiveDid = advisoryTurn && trace.length === 0 && Array.isArray(parsed.did)
      ? parsed.did.filter(item => item !== 'read')
      : parsed.did;
    const effectiveTables = advisoryTurn && trace.length === 0 ? undefined : parsed.tables;
    const mismatches = claimMismatches({ did: effectiveDid, tables: effectiveTables }, trace);
    if (mismatches.length) {
      if (!sentBackClaim) {
        sentBackClaim = true;
        input.onProgress?.({ type: 'token', text: '' });
        messages.push({ role: 'assistant', content: raw });
        messages.push({ role: 'user', content: claimInstruction(mismatches) });
        continue;
      }
      said = traceSentence(trace);
    }
    // The shape of a chart comes from the final action, not from the person's words.
    if (parsed.chart && pendingUi?.kind === 'page') {
      const reshaped = withChartShape(pendingUi.pageSpec, parsed.chart);
      if (reshaped) {
        try { pendingUi = { kind: 'page', mode: pendingUi.mode, pageSpec: validatePageSpec(reshaped, { registered: input.registered }), data: pendingUi.data, day: pendingUi.day }; }
        catch { /* the page keeps the shape it had */ }
      }
    }
    const heard = parsed.spoken?.trim();
    const table = joinPreview(previews);
    if (table) said = `${said}\n${table}`;
    input.onProgress?.({ type: 'reply', text: said });
    const result: { reply: string; spoken?: string; ui?: ConversationUi; a2ui?: A2uiSurface[]; clarify?: ConversationClarify; download?: { days: number }; clearVisual?: boolean; model: string } = {
      reply: said, model: generation.model, ...(heard && said === reply ? { spoken: heard.slice(0, 240) } : {})
    };
    if (pendingUi) result.ui = withCompact(pendingUi);
    if (a2uiSurfaces.length) result.a2ui = a2uiSurfaces;
    if (pendingDownload) result.download = pendingDownload;
    if (clearVisual) result.clearVisual = true;
    if (clarify) result.clarify = clarify.options ? { question: clarify.question, options: clarify.options, ...(clarify.multiple ? { multiple: true } : {}) } : { question: clarify.question };
    return result;
  }
  return null;
}

function degradedReply(): string {
  return 'I didn’t get a reply just then. Ask me again in a moment. Nothing was changed.';
}

const blockMark = '\u001f';
const keepProjectedFile = new WeakSet<ConversationTurnInput>();

function slotsOf(value: unknown): Record<string, string[]> {
  const raw = typeof value === 'string' ? jsonRecord(value) : value;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const slots: Record<string, string[]> = {};
  for (const [key, types] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(key) || !Array.isArray(types)) continue;
    const names = types.filter((item): item is string => typeof item === 'string' && item.length > 0 && item.length < 40);
    if (names.length) slots[key] = names;
  }
  return slots;
}

function recipeOf(value: unknown): string[] | undefined {
  const raw = typeof value === 'string' ? jsonRecord(value) : value;
  if (!Array.isArray(raw)) return undefined;
  const names = raw.filter((item): item is string => typeof item === 'string' && item.length > 0 && item.length < 40);
  return names.length ? names : undefined;
}

function jsonRecord(value: string): unknown {
  try { return JSON.parse(value); } catch { return undefined; }
}

function packDescribe(describe: string, slots: Record<string, string[]>, recipe: string[] | undefined, columns: Map<string, string>) {
  const extra: { slots?: Record<string, string[]>; recipe?: string[] } = {};
  if (!columns.has('slots') && Object.keys(slots).length) extra.slots = slots;
  if (!columns.has('recipe') && recipe?.length) extra.recipe = recipe;
  if (!extra.slots && !extra.recipe) return describe;
  return `${describe}${blockMark}${JSON.stringify(extra)}`;
}

function unpackDescribe(stored: string) {
  const mark = stored.lastIndexOf(blockMark);
  if (mark < 0) return { describe: stored, slots: {} as Record<string, string[]>, recipe: undefined as string[] | undefined };
  try {
    const extra = JSON.parse(stored.slice(mark + 1)) as { slots?: unknown; recipe?: unknown };
    return { describe: stored.slice(0, mark), slots: slotsOf(extra.slots), recipe: recipeOf(extra.recipe) };
  } catch {
    return { describe: stored, slots: {} as Record<string, string[]>, recipe: undefined as string[] | undefined };
  }
}

async function conversationBlockColumns(pool: ConversationTurnInput['pool']) {
  const { rows } = await pool.query(
    `SELECT column_name, data_type FROM information_schema.columns
     WHERE table_name = 'conversation_blocks' AND table_schema = ANY (current_schemas(false))`
  );
  return new Map(rows.map(row => [String(row.column_name), String(row.data_type)]));
}

function bindColumn(type: string, value: unknown) {
  if (type === 'ARRAY') return value;
  return JSON.stringify(value);
}

type OwnerBlock = { id: string; draw: string; base: string; describe: string; slots: Record<string, string[]>; recipe?: string[] };

async function blocksForOwner(input: ConversationTurnInput): Promise<OwnerBlock[] | undefined> {
  try {
    const columns = await conversationBlockColumns(input.pool);
    if (!columns.has('id') || !columns.has('owner') || !columns.has('workspace')) return undefined;
    const slotColumn = columns.has('slots');
    const recipeColumn = columns.has('recipe');
    const { rows } = await input.pool.query(
      `SELECT id, draw, describe, base${slotColumn ? ', slots' : ''}${recipeColumn ? ', recipe' : ''}
       FROM conversation_blocks WHERE workspace=$1 AND owner=$2`,
      [input.workspace, input.owner]
    );
    return rows.map(row => {
      const packed = unpackDescribe(String(row.describe ?? ''));
      const slots = slotColumn ? slotsOf(row.slots) : {};
      const recipe = recipeColumn ? recipeOf(row.recipe) : packed.recipe;
      const block: OwnerBlock = {
        id: String(row.id),
        draw: String(row.draw),
        base: String(row.base),
        describe: packed.describe,
        slots: Object.keys(slots).length ? slots : packed.slots
      };
      if (recipe?.length) block.recipe = recipe;
      return block;
    });
  } catch {
    return undefined;
  }
}

async function foreignBlockIds(input: ConversationTurnInput): Promise<Set<string> | undefined> {
  try {
    const { rows } = await input.pool.query(
      'SELECT id FROM conversation_blocks WHERE workspace=$1 AND owner<>$2',
      [input.workspace, input.owner]
    );
    return new Set(rows.map(row => String(row.id)));
  } catch {
    return undefined;
  }
}

async function ownerKnowsBlock(input: ConversationTurnInput, id: string) {
  if (blockConfigs.some(block => block.id === id)) return true;
  const mine = await blocksForOwner(input);
  if (mine?.some(block => block.id === id)) return true;
  const foreign = mine ? await foreignBlockIds(input) : undefined;
  if (foreign?.has(id)) return false;
  return knownBlock(id);
}

async function insertConversationBlock(input: ConversationTurnInput, block: OwnerBlock) {
  try {
    const columns = await conversationBlockColumns(input.pool);
    if (!columns.has('id')) return;
    const names = ['id', 'workspace', 'owner', 'draw', 'describe', 'base'];
    const values: unknown[] = [
      block.id, input.workspace, input.owner, block.draw,
      packDescribe(block.describe, block.slots, block.recipe, columns), block.base
    ];
    if (columns.has('slots')) {
      names.push('slots');
      values.push(bindColumn(columns.get('slots') ?? 'text', block.slots));
    }
    if (columns.has('recipe')) {
      names.push('recipe');
      values.push(block.recipe ? bindColumn(columns.get('recipe') ?? 'text', block.recipe) : null);
    }
    const updates = names.filter(name => name !== 'id' && name !== 'workspace' && name !== 'owner')
      .map(name => `${name}=EXCLUDED.${name}`).join(', ');
    await input.pool.query(
      `INSERT INTO conversation_blocks (${names.join(', ')}) VALUES (${names.map((_, index) => `$${index + 1}`).join(', ')})
       ON CONFLICT (id) DO UPDATE SET ${updates} WHERE conversation_blocks.owner = EXCLUDED.owner`,
      values
    );
  } catch { /* the file copy still stands when the table is missing */ }
}

function blockFile() {
  return join(lifeOsDir(), 'blocks.json');
}

function readBlockFile(): { raw: string | null; blocks: Array<Record<string, unknown>> } {
  let raw: string | null = null;
  try { raw = readFileSync(blockFile(), 'utf8'); } catch { return { raw: null, blocks: [] }; }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return { raw, blocks: Array.isArray(parsed) ? parsed.filter((item): item is Record<string, unknown> => !!item && typeof item === 'object') : [] };
  } catch {
    return { raw, blocks: [] };
  }
}

async function projectOwnerBlocks(input: ConversationTurnInput): Promise<{ raw: string | null } | undefined> {
  try {
    const [mine, foreign] = await Promise.all([blocksForOwner(input), foreignBlockIds(input)]);
    if (!mine || !foreign) return undefined;
    const current = readBlockFile();
    const mineIds = new Set(mine.map(block => block.id));
    const kept = current.blocks.filter(block => {
      const id = typeof block.id === 'string' ? block.id : '';
      return id.length > 0 && !foreign.has(id) && !mineIds.has(id);
    });
    const projected = [
      ...kept,
      ...mine.map(block => ({
        id: block.id, draw: block.draw, base: block.base, describe: block.describe, size: 'half', slots: block.slots,
        ...(block.recipe?.length ? { recipe: block.recipe } : {})
      }))
    ];
    const same = JSON.stringify(current.blocks) === JSON.stringify(projected);
    if (same || (current.raw === null && projected.length === 0)) return undefined;
    mkdirSync(lifeOsDir(), { recursive: true });
    writeFileSync(blockFile(), JSON.stringify(projected, null, 2));
    return { raw: current.raw };
  } catch {
    return undefined;
  }
}

function restoreBlockFile(snapshot: { raw: string | null } | undefined) {
  if (!snapshot) return;
  if (snapshot.raw === null) {
    rmSync(blockFile(), { force: true });
    return;
  }
  writeFileSync(blockFile(), snapshot.raw);
}

function currentShows(input: ConversationTurnInput, tableName: string): boolean {
  const wanted = tableName.toLowerCase();
  return Boolean(input.current?.queries.some(query => String((query.params as { name?: unknown } | undefined)?.name ?? '').toLowerCase() === wanted));
}

/** One table's page from what is stored for it: its record, its goals and its rows. The card gets the row of numbers. */
async function settingsUi(
  input: ConversationTurnInput, trackerId: string, day: string, period: SettingsPagePeriod = 'day', loaded?: LoadedSettingsPage
): Promise<{ ui: ConversationUi; loaded: LoadedSettingsPage }> {
  const built = loaded ?? await loadSettingsPage(input.pool, input.workspace, input.owner, trackerId, { day, period });
  const data = await executePageSpec(built.page, input.day, input.router, input.context, { registered: input.registered, pool: input.pool, workspace: input.workspace, owner: input.owner });
  let compact: CompactChart | undefined;
  try {
    compact = compactFromPage(built.page, data, { numbers: built.numbers, lines: built.lines });
    if (compact && built.sources?.length) compact = { ...compact, sources: built.sources };
  } catch { compact = undefined; }
  return { ui: { kind: 'page', mode: 'inline', pageSpec: built.page, data, day: input.day, ...(compact ? { compact } : {}) }, loaded: built };
}

/** The page for one read. A plain read of one day is the table's stored page for that day. Any other read is drawn from its own result. */
async function queryPage(
  input: ConversationTurnInput,
  trackerId: string,
  contract: ReturnType<typeof trackerContract.parse>,
  request: ReturnType<typeof tableQueryRequest.parse>,
  result: ReturnType<typeof runTableQuery>,
  stored: LoadedSettingsPage | undefined
): Promise<ConversationUi | undefined> {
  try {
    const plainDay = Boolean(request.from && request.from === request.to && !request.groupBy?.length && !request.measures?.length && !request.where?.length);
    if (plainDay && stored) return (await settingsUi(input, trackerId, request.from ?? input.day.localDate, 'day', stored)).ui;
    const goals = await listGoals(input.pool, input.workspace, input.owner, trackerId).catch(() => [] as TableGoal[]);
    const page = pageFromQuery(contract, request, result, resolveEffectiveGoals(goals, contract)
      .filter(goal => goal.field)
      .map(goal => ({ field: goal.field, value: goal.value })));
    const data = await executePageSpec(page, input.day, input.router, input.context, { registered: input.registered, pool: input.pool, workspace: input.workspace, owner: input.owner });
    return { kind: 'page', mode: 'inline', pageSpec: page, data, day: input.day };
  } catch {
    return tablePage(input, contract.name);
  }
}

function entryDay(values: Record<string, unknown>): string | undefined {
  const found = Object.values(values).find(value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value));
  return typeof found === 'string' ? found : undefined;
}

/** One day of one table, from what is stored for it. No lookup. */
async function tablePage(input: ConversationTurnInput, tableName: string, day = input.day.localDate): Promise<ConversationUi | undefined> {
  if (!input.allowUi) return undefined;
  try {
    const trackers = await listTrackers(input.pool, input.workspace, input.owner);
    const tracker = trackers.find(item => item.name.toLowerCase() === tableName.toLowerCase());
    if (!tracker) return undefined;
    return (await settingsUi(input, tracker.id, day, 'day')).ui;
  } catch {
    return undefined;
  }
}

/** Every change waiting for yes in this chat, oldest first. */
async function pendingAll(input: ConversationTurnInput): Promise<Pending[]> {
  return (await pendingRows(input)).map(row => row.pending);
}

async function pendingRows(input: ConversationTurnInput) {
  try {
    const rows = await loadPendingRows(input.pool, input.workspace);
    return rows.filter(row => !input.threadId || row.threadId === input.threadId);
  } catch { return []; }
}

/** The newest change waiting for yes in this chat. */
async function pendingFor(input: ConversationTurnInput): Promise<Pending | undefined> {
  return (await pendingAll(input)).at(-1);
}

async function refreshCurrent(input: ConversationTurnInput): Promise<ConversationUi | undefined> {
  if (!input.current) return undefined;
  try {
    const data = await executePageSpec(input.current, input.day, input.router, input.context, { registered: input.registered, pool: input.pool, workspace: input.workspace, owner: input.owner });
    return { kind: 'page', mode: 'canvas', pageSpec: input.current, data, day: input.day };
  } catch {
    return undefined;
  }
}

function limitToolSummary(reply: string, limits: LimitComparison[] | undefined): string {
  if (!limits?.length) return reply;
  const detail = limits.map(item => `${item.label} total ${item.total} limit ${item.value} ${item.direction} ${item.period} ${item.relation}`).join('; ');
  return `${reply} Comparison: ${detail}.`;
}

type Confirmed = { reply: string; ui?: ConversationUi; limits?: LimitComparison[]; failed?: boolean };

/** One yes saves everything that is waiting in this chat: changes to a table first, then new rows. */
async function confirmPending(input: ConversationTurnInput): Promise<{ reply: string; ui?: ConversationUi; limits?: LimitComparison[]; saved: boolean }> {
  const waiting = saveOrder(await pendingRows(input));
  if (!waiting.length) return { reply: 'There is nothing waiting to save.', saved: false };
  const replies: string[] = [];
  const limits: LimitComparison[] = [];
  let ui: ConversationUi | undefined;
  let saved = false;
  for (const row of waiting) {
    let done: Confirmed;
    try {
      done = await confirmOne(input, row.pending, row.tableKey);
    } catch (error) {
      console.error('confirm-pending-failed', row.pending.kind, error instanceof Error ? error.message : 'unknown error');
      await clearPending(input.pool, input.workspace, row.tableKey).catch(() => undefined);
      done = { reply: 'One waiting change could not be saved and was dropped.', failed: true };
    }
    replies.push(done.reply);
    if (!done.failed) saved = true;
    if (done.limits?.length) limits.push(...done.limits);
    if (done.ui && (!ui || isRowAdd(row.pending) || waiting.length === 1)) ui = done.ui;
  }
  return { reply: replies.join(' '), saved, ...(ui ? { ui } : {}), ...(limits.length ? { limits } : {}) };
}

const addBlockLegos = new Set(['ui.line-chart@1', 'ui.area@1', 'ui.bar-chart@1']);
const numericSeriesTypes = new Set(['number', 'count', 'duration', 'money', 'percent', 'rating']);

function pearsonCorrelation(xs: readonly number[], ys: readonly number[]): number | null {
  const n = Math.min(xs.length, ys.length);
  if (n < 4) return null;
  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < n; i += 1) {
    sumX += xs[i]!;
    sumY += ys[i]!;
  }
  const meanX = sumX / n;
  const meanY = sumY / n;
  let num = 0;
  let denX = 0;
  let denY = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = xs[i]! - meanX;
    const dy = ys[i]! - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  const denom = Math.sqrt(denX * denY);
  if (denom <= 1e-9) return null;
  return Number((num / denom).toFixed(2));
}

async function runEntryRepeat(input: ConversationTurnInput, args: ToolInput): Promise<ToolOutcome> {
  const asked = (args.table ?? args.name ?? '').trim();
  const trackers = await listTrackers(input.pool, input.workspace, input.owner);
  const tracker = trackers.find(item => item.name.toLowerCase() === asked.toLowerCase());
  if (!tracker) {
    return { summary: trackers.length ? `No table named “${asked}”. Existing: ${trackers.map(t => t.name).join(', ')}.` : 'No tables exist yet.' };
  }
  const contract = trackerContract.parse({ name: tracker.name, timeField: tracker.timeField, fields: tracker.fields });
  const recent = await listEntries(
    input.pool,
    input.workspace,
    input.owner,
    tracker.name,
    `${shiftDate(input.day.localDate, -60)}T00:00:00.000Z`,
    350
  ).catch(() => []);
  if (!recent.length) return { summary: `No prior rows found on ${tracker.name} to repeat.` };

  const tableRows: TableRow[] = recent.map(entry => ({
    id: entry.id,
    at: entry.occurredAt instanceof Date ? entry.occurredAt.toISOString() : String(entry.occurredAt),
    ...(entry.timeZone ? { timeZone: entry.timeZone } : {}),
    values: entry.values ?? {}
  }));

  let candidates: Array<Record<string, unknown>> = tableRows.map(r => ({ ...r.values, _id: r.id, _at: r.at, _zone: r.timeZone }));
  if (args.where && Array.isArray(args.where) && args.where.length) {
    try {
      const parsedReq = tableQueryRequest.parse({ table: tracker.name, where: args.where, limit: 350 });
      candidates = runTableQuery(contract, tableRows, parsedReq).rows;
    } catch { /* fall back to unfiltered rows if where filter fails */ }
  }

  const rowDateOf = (vals: Record<string, unknown>) => {
    const raw = String(vals[tracker.timeField] ?? '').slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : '';
  };

  let sourceDay = typeof args.from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(args.from.trim()) ? args.from.trim() : '';
  if (!sourceDay) {
    const priorDays = [...new Set(candidates.map(rowDateOf).filter(d => d && d < input.day.localDate))].sort().reverse();
    sourceDay = priorDays[0] ?? '';
  }
  if (!sourceDay) {
    return { summary: `No matching prior day found on ${tracker.name} before ${input.day.localDate}.` };
  }

  const excluded = (args.drop ?? []).map(item => item.trim().toLowerCase()).filter(Boolean);
  const textFieldNames = tracker.fields.filter(f => f.type === 'text' || f.type === 'choice').map(f => f.name);
  const picked = candidates
    .filter(vals => rowDateOf(vals) === sourceDay)
    .filter(vals => {
      if (!excluded.length) return true;
      const joined = textFieldNames.map(k => String(vals[k] ?? '').toLowerCase()).join(' ');
      return !excluded.some(term => joined.includes(term));
    })
    .slice(0, 35);

  if (!picked.length) {
    return { summary: `No rows matched on ${tracker.name} for ${sourceDay}. Nothing was saved.` };
  }

  const savedRows: Array<Record<string, unknown>> = [];
  let lastUndoId = '';
  for (const sourceVals of picked) {
    const cleanValues: Record<string, unknown> = {};
    for (const field of tracker.fields) {
      if (field.name === tracker.timeField) cleanValues[field.name] = input.day.localDate;
      else if (sourceVals[field.name] !== undefined && sourceVals[field.name] !== null && sourceVals[field.name] !== '') {
        cleanValues[field.name] = sourceVals[field.name];
      }
    }
    try {
      parseEntryValues(contract, cleanValues);
      const saved = await saveEntry(
        input.pool, input.workspace, input.owner, input.owner, tracker.id,
        cleanValues, occurredOnDay(input.day.localDate, input.day.timeZone), input.day.timeZone, randomUUID()
      );
      const undo = await rememberInserted(input.pool, input.workspace, input.owner, tracker.id, saved.id);
      lastUndoId = undo.id;
      savedRows.push(cleanValues);
    } catch { /* skip invalid row */ }
  }
  if (!savedRows.length) return { summary: `Could not repeat rows onto ${tracker.name}. Nothing was saved.` };
  if (lastUndoId) noteUndo(input, lastUndoId);
  return {
    saved: true,
    table: tracker.name,
    summary: `Repeated ${savedRows.length} ${savedRows.length === 1 ? 'row' : 'rows'} from ${sourceDay} onto ${input.day.localDate} in ${tracker.name}. Undo removes the last row.`,
    preview: rowsTable(savedRows.map(r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, String(v ?? '')]))))
  };
}

async function runWorkspaceSnapshot(input: ConversationTurnInput, args: ToolInput): Promise<ToolOutcome> {
  const days = Math.min(90, Math.max(1, Math.round(args.days ?? 14)));
  const fromDay = shiftDate(input.day.localDate, 1 - days);
  const toDay = input.day.localDate;
  const [trackers, goals, counts] = await Promise.all([
    listTrackers(input.pool, input.workspace, input.owner),
    listGoals(input.pool, input.workspace, input.owner).catch(() => [] as TableGoal[]),
    selectTrackerCounts(input.pool, input.workspace, input.owner).catch(() => [])
  ]);
  if (!trackers.length) {
    return { summary: 'No tables exist yet in this workspace.', data: { from: fromDay, to: toDay, days, tables: [] } };
  }
  const countMap = new Map(counts.map(item => [item.name.toLowerCase(), item.rows]));
  const sortedTrackers = [...trackers].sort(
    (a, b) => (countMap.get(b.name.toLowerCase()) ?? 0) - (countMap.get(a.name.toLowerCase()) ?? 0)
  );
  const requested = (args.tables ?? []).map(name => name.trim().toLowerCase()).filter(Boolean);
  const chosen = (requested.length
    ? sortedTrackers.filter(tracker => requested.some(q => tracker.name.toLowerCase().includes(q) || q.includes(tracker.name.toLowerCase())))
    : sortedTrackers
  ).slice(0, 10);
  const activeTrackers = chosen.length ? chosen : sortedTrackers.slice(0, 10);

  const dailySeriesPool: Array<{ key: string; byDay: Map<string, number> }> = [];

  const snapshots = await Promise.all(activeTrackers.map(async tracker => {
    const entries = await listEntries(
      input.pool,
      input.workspace,
      input.owner,
      tracker.name,
      `${shiftDate(toDay, -90)}T00:00:00.000Z`,
      500
    ).catch(() => []);
    const dayOfEntry = (entry: (typeof entries)[number]) =>
      String(entry.values?.[tracker.timeField] ?? '').slice(0, 10)
      || (entry.occurredAt instanceof Date ? entry.occurredAt.toISOString() : String(entry.occurredAt)).slice(0, 10);
    const inWindow = entries.filter(entry => {
      const d = dayOfEntry(entry);
      return d >= fromDay && d <= toDay;
    });
    const numericFields = tracker.fields.filter(field => numericSeriesTypes.has(field.type));
    const hasTextKey = tracker.fields.some(f => f.type === 'text' && f.name !== tracker.timeField);
    const fieldStats = numericFields.map(field => {
      const byDay = new Map<string, number[]>();
      const ordered: Array<{ day: string; val: number }> = [];
      for (const entry of [...inWindow].reverse()) {
        const raw = entry.values?.[field.name];
        const num = typeof raw === 'number' ? raw : Number(raw);
        if (!Number.isFinite(num)) continue;
        const d = dayOfEntry(entry);
        byDay.set(d, [...(byDay.get(d) ?? []), num]);
        ordered.push({ day: d, val: num });
      }
      if (!ordered.length) {
        return { field: field.name, label: field.label, unit: field.unit ?? '', entries: 0, daysLogged: 0, additiveDaily: false };
      }
      const additiveDaily = hasTextKey && field.type !== 'percent';
      const dailyTotals = new Map<string, number>();
      for (const [d, vals] of byDay) {
        const aggVal = additiveDaily && vals.length > 1 ? vals.reduce((a, b) => a + b, 0) : vals[vals.length - 1]!;
        dailyTotals.set(d, aggVal);
      }
      if (dailyTotals.size >= 4) {
        dailySeriesPool.push({ key: `${tracker.name}.${field.label}`, byDay: dailyTotals });
      }
      const sum = Number(ordered.reduce((acc, item) => acc + item.val, 0).toFixed(2));
      const dailySum = Number([...dailyTotals.values()].reduce((acc, v) => acc + v, 0).toFixed(2));
      const daysLogged = byDay.size;
      const dailyAvg = Number((dailySum / Math.max(1, daysLogged)).toFixed(2));
      const entryAvg = Number((sum / ordered.length).toFixed(2));
      const earliest = ordered[0]!.val;
      const latest = ordered.at(-1)!.val;
      const change = Number((latest - earliest).toFixed(2));
      return {
        field: field.name,
        label: field.label,
        unit: field.unit ?? '',
        entries: ordered.length,
        daysLogged,
        additiveDaily,
        sum,
        dailyAvg,
        entryAvg,
        earliest,
        latest,
        change
      };
    });

    // Detect neglected choice groups (>5 days since last logged) when table has active history
    const neglectedGroups: string[] = [];
    if (entries.length >= 5) {
      const choiceFields = tracker.fields.filter(f => f.type === 'choice').slice(0, 2);
      const staleCutoff = shiftDate(toDay, -5);
      for (const cf of choiceFields) {
        const lastSeen = new Map<string, string>();
        for (const entry of entries) {
          const rawVal = entry.values?.[cf.name];
          const val = typeof rawVal === 'string' ? rawVal.trim() : '';
          if (!val) continue;
          const d = dayOfEntry(entry);
          const prev = lastSeen.get(val);
          if (!prev || d > prev) lastSeen.set(val, d);
        }
        const candidatesToCheck = cf.choices && cf.choices.length <= 20 ? cf.choices : [...lastSeen.keys()];
        const stale = candidatesToCheck
          .filter(opt => {
            const seen = lastSeen.get(opt);
            return !seen || seen <= staleCutoff;
          })
          .slice(0, 6)
          .map(opt => {
            const seen = lastSeen.get(opt);
            return seen ? `${opt} (last ${seen})` : `${opt} (unlogged)`;
          });
        if (stale.length) neglectedGroups.push(`${cf.label}: ${stale.join(', ')}`);
      }
    }

    const tableGoals = goals
      .filter(goal => goal.table === tracker.id)
      .map(goal => ({
        target: goal.field ?? goal.formula ?? 'goal',
        comparator: goal.comparator,
        value: goal.value,
        ...(goal.valueHigh !== undefined ? { valueHigh: goal.valueHigh } : {}),
        period: goal.period
      }));

    const calcs = await runStoredCalculations(input.pool, input.workspace, input.owner, tracker.name, toDay).catch(() => []);
    const calcLines = Array.isArray(calcs) ? calcs.map(item => item.line) : [];

    return {
      table: tracker.name,
      rowsInWindow: inWindow.length,
      fields: fieldStats,
      neglectedGroups,
      goals: tableGoals,
      calculations: calcLines
    };
  }));

  // Compute cross-table same-day and 1-day lag correlations
  const crossPatterns: string[] = [];
  for (let i = 0; i < dailySeriesPool.length; i += 1) {
    for (let j = i + 1; j < dailySeriesPool.length; j += 1) {
      const a = dailySeriesPool[i]!;
      const b = dailySeriesPool[j]!;
      if (a.key.split('.')[0] === b.key.split('.')[0]) continue;
      const xs: number[] = [];
      const ys: number[] = [];
      for (const [d, va] of a.byDay) {
        const vb = b.byDay.get(d);
        if (vb !== undefined) { xs.push(va); ys.push(vb); }
      }
      const sameDayR = pearsonCorrelation(xs, ys);
      if (sameDayR !== null && Math.abs(sameDayR) >= 0.5) {
        crossPatterns.push(`${a.key} ↔ ${b.key} same-day r=${sameDayR} (${xs.length}d)`);
      }
      const lagXs: number[] = [];
      const lagYs: number[] = [];
      for (const [d, va] of a.byDay) {
        const nextD = shiftDate(d, 1);
        const vbNext = b.byDay.get(nextD);
        if (vbNext !== undefined) { lagXs.push(va); lagYs.push(vbNext); }
      }
      const lagR = pearsonCorrelation(lagXs, lagYs);
      if (lagR !== null && Math.abs(lagR) >= 0.5) {
        crossPatterns.push(`${a.key} → next-day ${b.key} r=${lagR} (${lagXs.length}d)`);
      }
    }
  }

  const summaryLines = snapshots.map(snap => {
    const metrics = snap.fields
      .filter(f => f.entries > 0)
      .map(f => {
        const chg = f.change ?? 0;
        const sumPart = f.additiveDaily ? `, sum ${f.sum}` : '';
        return `${f.label}: latest ${f.latest}${f.unit ? ` ${f.unit}` : ''}, dailyAvg ${f.dailyAvg}${sumPart}, change ${chg >= 0 ? `+${chg}` : chg} (${f.daysLogged}d)`;
      })
      .join('; ');
    const neglectedPart = snap.neglectedGroups.length ? ` | Untouched >5d: ${snap.neglectedGroups.join('; ')}` : '';
    const goalPart = snap.goals.length
      ? ` | Goals: ${snap.goals.map(g => `${g.target} ${g.comparator} ${g.value}/${g.period}`).join(', ')}`
      : '';
    const calcPart = snap.calculations.length ? ` | Calculations: ${snap.calculations.join('; ')}` : '';
    return `${snap.table} (${snap.rowsInWindow} rows, ${fromDay}..${toDay}): ${metrics || 'no numeric entries'}${neglectedPart}${goalPart}${calcPart}`;
  });
  const patternFooter = crossPatterns.length ? `\nCross-table patterns: ${crossPatterns.slice(0, 6).join(' | ')}` : '';

  return {
    summary: `${summaryLines.join('\n')}${patternFooter}\nUse page.show next to draw a clean 2-to-4 block visual insight grounded in these numbers before replying.`,
    data: { from: fromDay, to: toDay, days, tables: snapshots, crossPatterns: crossPatterns.slice(0, 6) }
  };
}

type PendingPageAddBlock = {
  board: string;
  expectedRevision: number;
  pageSpec: PageSpec;
  titles: string[];
};

function pendingPageAddBlock(pending: Pending): PendingPageAddBlock | undefined {
  if (pending.kind !== 'table-setup' || !pending.record || typeof pending.record !== 'object') return undefined;
  const raw = (pending.record as { pageAddBlock?: unknown }).pageAddBlock;
  if (!raw || typeof raw !== 'object') return undefined;
  const candidate = raw as Partial<PendingPageAddBlock>;
  if (
    typeof candidate.board !== 'string' ||
    typeof candidate.expectedRevision !== 'number' ||
    !candidate.pageSpec ||
    !Array.isArray(candidate.titles)
  ) {
    return undefined;
  }
  return candidate as PendingPageAddBlock;
}

async function proposePageAddBlock(input: ConversationTurnInput, args: ToolInput): Promise<ToolOutcome> {
  const board = args.board?.trim() ?? '';
  const table = args.table?.trim() ?? '';
  const field = args.field?.trim() ?? '';
  if (!board || !table || !field) {
    return { summary: 'Adding a dashboard block needs board (saved dashboard name), table (source table name), and field (number field name). Nothing changed yet.' };
  }
  const lego = args.lego?.trim() || 'ui.line-chart@1';
  if (!addBlockLegos.has(lego)) {
    return { summary: `Block “${lego}” is not supported. Use ui.line-chart@1, ui.area@1, or ui.bar-chart@1. Nothing changed yet.` };
  }
  if (args.days !== undefined && (!Number.isInteger(args.days) || args.days < 7 || args.days > 90)) {
    return { summary: 'days must be a whole number from 7 to 90. Nothing changed yet.' };
  }
  const days = args.days ?? 30;

  const views = await personalList(input.pool, input.workspace, input.owner);
  const matchedView = views.find(item => item.name.toLowerCase() === board.toLowerCase());
  if (!matchedView) {
    return {
      summary: views.length
        ? `No saved dashboard named “${board}”. Saved dashboards: ${views.map(item => item.name).join(', ')}. Nothing changed yet.`
        : 'No saved dashboards yet. Nothing changed yet.'
    };
  }
  const latest = await personalLatest(input.pool, input.workspace, input.owner, matchedView.name);
  if (!latest) {
    return { summary: `Saved dashboard “${matchedView.name}” could not be loaded. Nothing changed yet.` };
  }

  const waitingBoard = (await pendingRows(input))
    .map(row => pendingPageAddBlock(row.pending))
    .find(item => item && item.board.toLowerCase() === matchedView.name.toLowerCase());
  const baseSpec = waitingBoard ? waitingBoard.pageSpec : latest.pageSpec;
  const expectedRevision = waitingBoard ? waitingBoard.expectedRevision : latest.revision;
  const previousTitles = waitingBoard ? waitingBoard.titles : [];

  const trackers = await listTrackers(input.pool, input.workspace, input.owner);
  const tracker = trackers.find(item => item.name.toLowerCase() === table.toLowerCase());
  if (!tracker) {
    return {
      summary: trackers.length
        ? `No table named “${table}”. Tables: ${trackers.map(item => item.name).join(', ')}. Nothing changed yet.`
        : 'No tables yet. Nothing changed yet.'
    };
  }
  const matchedField = tracker.fields.find(
    item => item.name.toLowerCase() === field.toLowerCase() || item.label.toLowerCase() === field.toLowerCase()
  );
  if (!matchedField) {
    return {
      summary: `Table “${tracker.name}” has no field named “${field}”. Fields: ${tracker.fields.map(item => item.name).join(', ')}. Nothing changed yet.`
    };
  }
  if (!numericSeriesTypes.has(matchedField.type)) {
    return { summary: `Field “${matchedField.name}” on “${tracker.name}” is ${matchedField.type}, not a numeric field. Nothing changed yet.` };
  }

  if (baseSpec.queries.length >= 32 || baseSpec.components.length >= 64) {
    return { summary: `Saved dashboard “${matchedView.name}” is full. Nothing changed yet.` };
  }
  const maxRow = baseSpec.components.reduce((max, item) => Math.max(max, item.placement.row), 0);
  if (maxRow >= 40) {
    return { summary: `Saved dashboard “${matchedView.name}” has reached the maximum 40 rows. Nothing changed yet.` };
  }

  const rawSlug = `${tracker.name}-${matchedField.name}`
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'chart';
  const queryIds = new Set(baseSpec.queries.map(item => item.id));
  const componentIds = new Set(baseSpec.components.map(item => item.id));
  let queryId = `series-${rawSlug}`;
  let componentId = `block-${rawSlug}`;
  let suffix = 2;
  while (queryIds.has(queryId) || componentIds.has(componentId)) {
    queryId = `series-${rawSlug}-${suffix}`.slice(0, 64);
    componentId = `block-${rawSlug}-${suffix}`.slice(0, 64);
    suffix += 1;
  }

  const lastChartRow = baseSpec.components.reduce(
    (row, item) => (addBlockLegos.has(item.lego) ? Math.max(row, item.placement.row) : row),
    0
  );
  const insertRow = lastChartRow > 0 ? lastChartRow + 1 : maxRow + 1;
  const shiftedComponents = lastChartRow > 0
    ? baseSpec.components.map(item =>
      item.placement.row >= insertRow
        ? { ...item, placement: { ...item.placement, row: item.placement.row + 1 } }
        : item
    )
    : baseSpec.components;

  const title = (args.title?.trim() || matchedField.label).slice(0, 100);
  const newQuery = {
    id: queryId,
    source: 'tables.series@1' as const,
    params: {
      name: tracker.name,
      field: matchedField.name,
      days,
      request: JSON.stringify({ name: matchedField.label })
    }
  };
  const newComponent = {
    id: componentId,
    lego,
    title,
    query: queryId,
    xField: 'localDate',
    yField: 'value',
    unit: (matchedField.unit ?? '').slice(0, 20),
    ...(lego === 'ui.line-chart@1' ? { options: { fill: 'none' } } : {}),
    placement: { row: insertRow, column: 1, span: 12, mobileSpan: 12 as const }
  };

  const trackerFields = Object.fromEntries(trackers.map(item => [
    item.name.toLowerCase(),
    Object.fromEntries(item.fields.map(itemField => [itemField.name, trackerPageType(itemField.type)]))
  ]));
  const nextSpec = validatePageSpec(
    {
      ...baseSpec,
      queries: [...baseSpec.queries, newQuery],
      components: [...shiftedComponents, newComponent]
    },
    { registered: input.registered || needsRegisteredCatalog(baseSpec), trackerFields }
  );

  let previewUi: ConversationUi | undefined;
  try {
    const previewSpec = validatePageSpec(
      {
        title,
        queries: [newQuery],
        components: [{ ...newComponent, placement: { row: 1, column: 1, span: 12, mobileSpan: 12 as const } }]
      },
      { registered: input.registered, trackerFields }
    );
    const previewData = await executePageSpec(previewSpec, input.day, input.router, input.context, {
      registered: input.registered,
      pool: input.pool,
      workspace: input.workspace,
      owner: input.owner
    });
    previewUi = { kind: 'page', mode: 'canvas', pageSpec: previewSpec, data: previewData, day: input.day };
  } catch {
    previewUi = undefined;
  }

  const titles = [...previousTitles, title];
  const pending: Pending = {
    kind: 'table-setup',
    table: `board:${matchedView.name}`,
    goals: [],
    dropGoals: [],
    record: {
      pageAddBlock: {
        board: matchedView.name,
        expectedRevision,
        pageSpec: nextSpec,
        titles
      } satisfies PendingPageAddBlock
    },
    preview: {
      text: titles.length === 1
        ? `Add “${title}” (${lego}, ${days} days) from ${tracker.name}.${matchedField.name} to saved dashboard “${matchedView.name}”.`
        : `Add ${titles.length} blocks (${titles.map(item => `“${item}”`).join(', ')}) to saved dashboard “${matchedView.name}”.`,
      count: titles.length,
      examples: []
    }
  };
  const waiting = await stageChange(input, pending);
  if (waiting) return { summary: waiting };
  return {
    ...(previewUi ? { ui: previewUi } : {}),
    table: tracker.name,
    summary: `Ready to add “${title}” (${lego}, ${days} days) from ${tracker.name}.${matchedField.name} to saved dashboard “${matchedView.name}”. Ask yes or no. Do not claim it is saved yet.`
  };
}

async function confirmOne(input: ConversationTurnInput, pending: Pending, tableKey: string): Promise<Confirmed> {
  if (pending.kind === 'table-setup') {
    const addBlock = pendingPageAddBlock(pending);
    if (addBlock) {
      const saved = await personalSave(input.pool, {
        workspace: input.workspace,
        username: input.owner,
        name: addBlock.board,
        pageSpec: addBlock.pageSpec,
        expectedRevision: addBlock.expectedRevision
      });
      await clearPending(input.pool, input.workspace, tableKey);
      if (!saved.ok) {
        return { reply: `Saved dashboard “${addBlock.board}” changed before you confirmed. Ask again to add the block to its latest version.`, failed: true };
      }
      await personalActivate(input.pool, input.workspace, input.owner, saved.revision);
      const label = addBlock.titles.map(item => `“${item}”`).join(', ');
      let ui: ConversationUi | undefined;
      try {
        const data = await executePageSpec(saved.pageSpec, input.day, input.router, input.context, {
          registered: input.registered || needsRegisteredCatalog(saved.pageSpec),
          pool: input.pool,
          workspace: input.workspace,
          owner: input.owner
        });
        ui = { kind: 'page', mode: 'canvas', pageSpec: saved.pageSpec, data, day: input.day, openBoard: addBlock.board };
      } catch {
        ui = undefined;
      }
      return {
        reply: `Added ${label} to “${addBlock.board}” (revision ${saved.revision}) and made it active.`,
        ...(ui ? { ui } : {})
      };
    }
    const saved = await saveSetup(input.pool, input.workspace, input.owner, pending);
    await clearPending(input.pool, input.workspace, tableKey);
    const shown = await tablePage(input, saved.table);
    const parts = [
      pending.goals.length ? `${pending.goals.length} ${pending.goals.length === 1 ? 'goal' : 'goals'}` : '',
      pending.record !== undefined ? 'its calculations and dashboard' : ''
    ].filter(Boolean);
    const reply = pending.restore
      ? `Put back what was stored for ${saved.table} before the last approved change.`
      : saved.created
        ? `Created the ${saved.table} table${parts.length ? ` with ${parts.join(' and ')}` : ''}. Tell me a row when you want one saved.`
        : `Saved the change to what is stored for ${saved.table}.${saved.undoable ? ' Say undo to put back what was stored before.' : ''}`;
    return { reply, ...(shown ? { ui: shown } : {}) };
  }
  if (pending.kind === 'profile-value') {
    const saved = await saveProfileValue(input.pool, input.workspace, input.owner, pending);
    await clearPending(input.pool, input.workspace, tableKey);
    const lines = await calculationsReading(input.pool, input.workspace, input.owner, saved.name, input.day.localDate).catch(() => [] as string[]);
    return { reply: [`Saved ${saved.name} = ${pending.value}${pending.unit ? ` ${pending.unit}` : ''} in your profile.`, ...lines].join(' ') };
  }
  if (pending.kind === 'tracker-create') {
    const contract = trackerContract.parse(pending.contract);
    const saved = await saveTracker(input.pool, input.workspace, input.owner, contract);
    await clearPending(input.pool, input.workspace, tableKey);
    return { reply: `Created the ${saved.name} table. Tell me a row when you want one saved.` };
  }
  if (pending.kind === 'tracker-correct') {
    try {
      await correctEntry(input.pool, input.workspace, input.owner, pending.entryId, pending.values);
    } catch (error) {
      await clearPending(input.pool, input.workspace, tableKey);
      const why = error instanceof Error ? error.message : '';
      return {
        reply: why && why !== 'entry unavailable'
          ? `I could not save that change: ${why.slice(0, 160)} Nothing was changed.`
          : 'That row is no longer there, so nothing was changed. Ask me to find it again.',
        failed: true
      };
    }
    await clearPending(input.pool, input.workspace, tableKey);
    return { reply: `Updated the ${pending.name} entry.` };
  }
  if (pending.kind === 'tracker-revise') {
    try {
      const convert = (pending as { convert?: unknown }).convert;
      const revision: TrackerRevision | null = pending.add ? { add: pending.add }
        : pending.remove ? { remove: pending.remove }
          : pending.limit ? { limit: pending.limit }
            : pending.choices ? { choices: pending.choices }
              : convert ? { convert: trackerFieldConvert.parse(convert) }
                : null;
      if (!revision) {
        await clearPending(input.pool, input.workspace, tableKey);
        return { reply: 'That tracker change did not say what to change.', failed: true };
      }
      const saved = await reviseTracker(input.pool, input.workspace, input.owner, pending.name, revision);
      await clearPending(input.pool, input.workspace, tableKey);
      return { reply: `Saved version ${saved.version} of the ${saved.name} tracker.` };
    } catch {
      await clearPending(input.pool, input.workspace, tableKey);
      return { reply: 'That tracker change could not be saved.', failed: true };
    }
  }
  if (pending.kind === 'tracker-batch') {
    const savedNames: string[] = [];
    // A change to the table may have been saved just before these rows. They go to the table as it is now.
    const latest = (await listTrackers(input.pool, input.workspace, input.owner)).find(item => item.name.toLowerCase() === pending.name.toLowerCase());
    const trackerId = latest?.id ?? pending.trackerId;
    for (const entry of pending.entries) {
      await saveEntry(input.pool, input.workspace, input.owner, input.owner, trackerId, entry.values, entry.occurredAt, entry.timeZone, entry.idempotencyKey);
      savedNames.push(rowName(entry.values));
    }
    const savedDays = pending.entries.map(entry => entryDay(entry.values)).filter((value): value is string => Boolean(value));
    const savedDay = savedDays.length > 0 && savedDays.every(value => value === savedDays[0]) ? savedDays[0] : input.day.localDate;
    await clearPending(input.pool, input.workspace, tableKey);
    const shown = await tablePage(input, pending.name, savedDay);
    return { reply: `Saved ${savedNames.length} ${pending.name} ${savedNames.length === 1 ? 'entry' : 'entries'}: ${savedNames.join(', ')}.`, ...(shown ? { ui: shown } : {}) };
  }
  if (pending.kind === 'tracker-commit') {
    const saved = await saveEntry(input.pool, input.workspace, input.owner, input.owner, pending.trackerId, pending.values, pending.occurredAt, pending.timeZone, pending.idempotencyKey);
    await clearPending(input.pool, input.workspace, tableKey);
    const shown = currentShows(input, pending.name) ? await refreshCurrent(input) : await tablePage(input, pending.name);
    const reply = trackerSavedReply(pending.name, saved.limits);
    return { reply, ...(saved.limits.length ? { limits: saved.limits } : {}), ...(shown ? { ui: shown } : {}) };
  }
  if (pending.kind === 'block-save') {
    const slots = slotsOf((pending as { slots?: unknown }).slots);
    const recipe = pending.recipe;
    const dir = lifeOsDir();
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'blocks.json');
    const current = (() => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return []; } })();
    const next = [...(Array.isArray(current) ? current : []).filter((item: { id?: string }) => item.id !== pending.id), {
      id: pending.id, draw: pending.draw, base: pending.base, describe: pending.describe, size: 'half', slots, ...(recipe?.length ? { recipe } : {})
    }];
    writeFileSync(file, JSON.stringify(next, null, 2));
    keepProjectedFile.add(input);
    const block: OwnerBlock = { id: pending.id, draw: pending.draw, base: pending.base, describe: pending.describe, slots };
    if (recipe?.length) block.recipe = recipe;
    await insertConversationBlock(input, block);
    await clearPending(input.pool, input.workspace, tableKey);
    return { reply: `Saved block ${pending.id}.` };
  }
  if (pending.kind === 'record-add') {
    addFileRecord(input.workspace, { name: pending.name, value: pending.value, note: pending.note });
    await clearPending(input.pool, input.workspace, tableKey);
    return { reply: `Saved ${pending.name} = ${pending.value} in the file store.` };
  }
  if (pending.kind === 'measure-link') {
    await saveMeasureLink(input.pool, input.workspace, {
      item: pending.item, measure: pending.measure, toAmount: pending.perAmount, toMeasure: pending.unit
    });
    await clearPending(input.pool, input.workspace, tableKey);
    return { reply: `Saved ${pending.item}: ${pending.measure} = ${pending.perAmount} ${pending.unit}.` };
  }
  if (pending.kind === 'block-promote') {
    try {
      const saved = promoteBlock(lifeOsDir(), pending.name);
      await clearPending(input.pool, input.workspace, tableKey);
      return { reply: `Wrote a review bundle at ${saved.file}. It is not in the common pack yet.` };
    } catch {
      await clearPending(input.pool, input.workspace, tableKey);
      return { reply: 'That block is not saved yet, so there is nothing to promote.', failed: true };
    }
  }
  if (pending.kind === 'table-change') {
    const applied = await applyRowChange(input.pool, input.workspace, input.owner, pending.trackerId, pending.before, pending.after, pending.request.kind);
    await clearPending(input.pool, input.workspace, tableKey);
    noteUndo(input, applied.id);
    const shown = currentShows(input, pending.table) ? await refreshCurrent(input) : await tablePage(input, pending.table);
    return { reply: `Saved the change on ${pending.table}.`, ...(shown ? { ui: shown } : {}) };
  }
  if (pending.kind === 'table-field-change') {
    const applied = await applyFieldChange(input.pool, input.workspace, input.owner, pending.table, pending.field);
    await clearPending(input.pool, input.workspace, tableKey);
    noteUndo(input, applied.id);
    return { reply: `Saved the column change on ${pending.table}.` };
  }
  if (pending.kind === 'table-undo') {
    await clearPending(input.pool, input.workspace, tableKey);
    const trackerId = pending.trackerId ?? (await listTrackers(input.pool, input.workspace, input.owner)).find(t => t.name.toLowerCase() === pending.tableName.toLowerCase())?.id ?? '';
    return undoNow(input, { table: pending.tableName, trackerId, kind: pending.column ? 'rename' : 'rows', column: Boolean(pending.column) });
  }
  if (pending.kind === 'tracker-rename') {
    await renameTracker(input.pool, input.workspace, input.owner, pending.from, pending.to);
    await clearPending(input.pool, input.workspace, tableKey);
    return { reply: `Renamed table “${pending.from}” to “${pending.to}”.` };
  }
  if (pending.kind === 'tracker-remove') {
    const removed = await softDeleteTracker(input.pool, input.workspace, input.owner, pending.name);
    await clearPending(input.pool, input.workspace, tableKey);
    return { reply: `Moved “${removed.name}” to Trash. You can recover it anytime in the next 7 days.` };
  }
  if (pending.kind === 'tracker-recover') {
    const recovered = await recoverDeletedTracker(input.pool, input.workspace, input.owner, pending.name);
    await clearPending(input.pool, input.workspace, tableKey);
    return { reply: `Recovered table “${recovered.name}” with all of its rows and settings.` };
  }
  if (pending.kind === 'page-update') {
    const targetName = pending.nextName || pending.board;
    const spec = validatePageSpec(pending.pageSpec, { registered: input.registered });
    if (pending.nextName && pending.nextName !== pending.board) {
      const saved = await personalSave(input.pool, {
        workspace: input.workspace,
        username: input.owner,
        name: targetName,
        pageSpec: spec,
        expectedRevision: 0
      });
      await clearPending(input.pool, input.workspace, tableKey);
      if (!saved.ok) return { reply: `Could not save renamed dashboard “${targetName}”.`, failed: true };
      await input.pool.query(
        'DELETE FROM personal_layouts WHERE workspace = $1 AND username = $2 AND lower(layout_name) = lower($3)',
        [input.workspace, input.owner, pending.board]
      );
      await personalActivate(input.pool, input.workspace, input.owner, saved.revision).catch(() => null);
      const data = await executePageSpec(spec, input.day, input.router, input.context, { registered: input.registered, pool: input.pool, workspace: input.workspace, owner: input.owner });
      return { reply: `Updated and renamed dashboard to “${targetName}”.`, ui: { kind: 'page', mode: 'canvas', pageSpec: spec, data, day: input.day, openBoard: targetName } };
    }
    const saved = await personalSave(input.pool, {
      workspace: input.workspace,
      username: input.owner,
      name: pending.board,
      pageSpec: spec,
      expectedRevision: pending.expectedRevision
    });
    await clearPending(input.pool, input.workspace, tableKey);
    if (!saved.ok) return { reply: `Dashboard “${pending.board}” changed before you confirmed. Please try again.`, failed: true };
    await personalActivate(input.pool, input.workspace, input.owner, saved.revision).catch(() => null);
    const data = await executePageSpec(spec, input.day, input.router, input.context, { registered: input.registered, pool: input.pool, workspace: input.workspace, owner: input.owner });
    return { reply: `Updated dashboard “${pending.board}”.`, ui: { kind: 'page', mode: 'canvas', pageSpec: spec, data, day: input.day, openBoard: pending.board } };
  }
  if (pending.kind === 'page-remove') {
    await input.pool.query(
      'DELETE FROM personal_layouts WHERE workspace = $1 AND username = $2 AND lower(layout_name) = lower($3)',
      [input.workspace, input.owner, pending.board]
    );
    await clearPending(input.pool, input.workspace, tableKey);
    return { reply: `Deleted saved dashboard “${pending.board}”.` };
  }
  if (pending.kind === 'reminder-change') {
    const applied = await applyReminderProposal(input.pool, input.workspace, input.owner, {
      preferencesPatch: pending.preferencesPatch,
      operations: pending.operations
    });
    await clearPending(input.pool, input.workspace, tableKey);
    return { reply: applied.lines.join(' ') || 'Saved your reminder & notification settings.' };
  }
  if (pending.kind === 'relationship-change') {
    if (pending.op === 'revoke') {
      const removed = await deleteLocationRelationship(input.pool, input.workspace, input.owner, pending.contact);
      await clearPending(input.pool, input.workspace, tableKey);
      return {
        reply: removed
          ? `Revoked location sharing for “${pending.contact}”.`
          : `No active location-sharing relationship matched “${pending.contact}”.`
      };
    }
    const saved = await upsertLocationRelationship(input.pool, input.workspace, input.owner, {
      contactIdentifier: pending.contact,
      relationLabel: pending.relationLabel,
      ownerDisplayName: pending.ownerDisplayName,
      ownerAlias: pending.ownerAlias,
      canViewLocation: true
    });
    await clearPending(input.pool, input.workspace, tableKey);
    if ('problem' in saved) {
      return { reply: saved.problem, failed: true };
    }
    return {
      reply: `Saved relationship: ${saved.relationship.relationLabel} (${saved.relationship.viewerUsername}) can now ask Vantage where you are and get your location in plain text.`
    };
  }
  if (pending.kind === 'entry-remove') {
    if (pending.table !== 'tracker' || !pending.id) {
      await clearPending(input.pool, input.workspace, tableKey);
      return { reply: 'That removal did not name an entry.', failed: true };
    }
    try {
      await removeEntry(input.pool, input.workspace, input.owner, pending.id);
    } catch {
      await clearPending(input.pool, input.workspace, tableKey);
      return { reply: 'That entry is not there.', failed: true };
    }
    await clearPending(input.pool, input.workspace, tableKey);
    return { reply: 'Removed it.' };
  }
  await clearPending(input.pool, input.workspace, tableKey);
  return { reply: 'There is nothing waiting to save.', failed: true };
}

type RoutedTurn = { reply: string; spoken?: string; ui?: ConversationUi; a2ui?: A2uiSurface[]; clarify?: ConversationClarify; clearVisual?: boolean; download?: { days: number }; model?: string | null };

function chartAsk(text: string): 'rows' | 'week' | undefined {
  const lower = text.toLowerCase();
  if (/\bwhich\s+weeks?\b/.test(lower)) return 'week';
  if (/\bwhich\s+rows?\b/.test(lower) && /\b(?:in|on|for|behind|make|under|this|that)\b/.test(lower)) return 'rows';
  return undefined;
}

function tableFromTalk(text: string, names: string[], turns: Array<{ text: string }>): string | undefined {
  const ordered = [...names].sort((left, right) => right.length - left.length);
  const named = (source: string) => ordered.find(name => source.toLowerCase().includes(name.toLowerCase()));
  const direct = named(text);
  if (direct) return direct;
  for (const turn of [...turns].reverse()) {
    const found = named(turn.text);
    if (found) return found;
  }
  return names.length === 1 ? names[0] : undefined;
}

/** Which rows, or which week, answered from the stored rows. No picture is added. */
async function answerChartQuestion(input: ConversationTurnInput, text: string, memory: Memory): Promise<RoutedTurn | undefined> {
  const asked = chartAsk(text);
  if (!asked) return undefined;
  const trackers = await listTrackers(input.pool, input.workspace, input.owner);
  const tableName = tableFromTalk(text, trackers.map(item => item.name), memory.turns);
  const tracker = trackers.find(item => item.name === tableName);
  if (!tracker) return undefined;
  const namedDay = text.match(/\d{4}-\d{2}-\d{2}/)?.[0];
  const day = namedDay ?? input.day.localDate;
  const week = weekContaining(day);
  if (!week) return undefined;
  const contract = trackerContract.parse({ name: tracker.name, timeField: tracker.timeField, fields: tracker.fields });
  const stored = await selectTrackerEntries(input.pool, input.workspace, input.owner, tracker.name, '1970-01-01T00:00:00.000Z', 500);
  const rows: TableRow[] = stored.map(row => ({
    id: row.id,
    at: row.occurredAt instanceof Date ? row.occurredAt.toISOString() : String(row.occurredAt),
    values: row.values
  }));
  const request = tableQueryRequest.parse({ table: tracker.name, from: week.from, to: week.to, limit: 12 });
  const found = runTableQuery(contract, rows, request).rows;
  const lines = found.slice(0, 8).map(row => contract.fields.slice(0, 6).flatMap(field => {
    const value = row[field.name];
    if (value == null || value === '') return [];
    return [`${field.label} ${value}`];
  }).join(', ')).filter(Boolean);
  const more = found.length > lines.length ? ` ${found.length - lines.length} more.` : '';
  const heading = asked === 'week'
    ? `Week of ${week.from} to ${week.to} on ${tracker.name}.`
    : `${found.length} ${found.length === 1 ? 'row' : 'rows'} on ${tracker.name}, ${week.from} to ${week.to}.`;
  const reply = [heading, ...lines.map(line => `- ${line}`)].join('\n') + more;
  let ui: ConversationUi | undefined;
  try {
    ui = (await settingsUi(input, tracker.id, day, 'week')).ui;
  } catch { ui = undefined; }
  return { reply: reply.trim(), ...(ui ? { ui } : {}) };
}

/** A waiting change of a kind this chat no longer saves is cleared first, and the reply says so. */
async function routeTurn(input: ConversationTurnInput, text: string, memory: Memory, tools: string[], trace: ConversationToolTrace[], steps: ConversationStep[]): Promise<RoutedTurn> {
  const cleared = await clearRetiredPending(input.pool, input.workspace).catch(() => 0);
  const routed = await routeCurrent(input, text, memory, tools, trace, steps);
  if (!cleared) return routed;
  const { spoken: _spoken, ...rest } = routed;
  return { ...rest, reply: `${retiredPendingNotice}\n${routed.reply}`.trim() };
}

async function routeCurrent(input: ConversationTurnInput, text: string, memory: Memory, tools: string[], trace: ConversationToolTrace[], steps: ConversationStep[]): Promise<RoutedTurn> {
  const pending = await pendingFor(input);
  const agreed = splitAgreement(text);
  if (pending && agreed) {
    const started = Date.now();
    input.onProgress?.({ type: 'status', label: activityLabel('change.confirm') });
    const saved = await confirmPending(input);
    noteTool(tools, input, 'change.confirm');
    trace.push({ name: 'change.confirm', ms: Date.now() - started, ok: true, summary: clip(redactCardNumbers(saved.reply), 300), ...(saved.saved ? { effect: 'saved' as const } : {}) });
    if (saved.ui) input.onProgress?.({ type: 'ui', ui: withCompact(saved.ui) });
    if (!agreed.rest || !input.generate) return saved;
    const followUp = saved.limits?.length
      ? `${agreed.rest}\n${limitToolSummary('Tracker entry saved.', saved.limits)} Say over or under in plain words if you mention the limit.`
      : agreed.rest;
    const continued = await modelLoop({ ...input, confirmGate: { proposed: false, agreed: false } }, followUp, memory, tools, trace, steps);
    if (!continued) return saved;
    return { ...continued, reply: `${saved.reply}\n${continued.reply}`.trim() };
  }
  if (isQualityReviewFlagRequest(text)) {
    let hadPending = false;
    if (pending) {
      hadPending = true;
      await clearPending(input.pool, input.workspace).catch(() => undefined);
      noteTool(tools, input, 'change.cancel');
    }
    try {
      const { rows } = await input.pool.query<{ id: string }>(
        `SELECT id FROM conversation_exchanges
         WHERE workspace = $1 AND owner = $2
         ORDER BY started_at DESC LIMIT 1`,
        [input.workspace, input.owner]
      );
      const prevId = rows[0]?.id;
      if (prevId) {
        await insertConversationSignal(input.pool, input.workspace, input.owner, prevId, 'thumb-down', text);
      }
    } catch { /* signal table optional in unit tests */ }
    return {
      reply: hadPending
        ? 'Cancelled the pending change and flagged the previous reply for quality review.'
        : 'Flagged the previous reply for quality review.'
    };
  }
  const cancelled = splitCancel(text);
  const unspokenNoCancel = !cancelled && pending && /^(?:no|nope|nah|cancel)\s+/i.test(text.trim()) && !splitAgreement(text)
    ? { rest: text.trim().replace(/^(?:no|nope|nah|cancel)\s+/i, '').trim() }
    : undefined;
  const effectiveCancel = cancelled ?? unspokenNoCancel;
  if (pending && effectiveCancel) {
    input.onProgress?.({ type: 'status', label: activityLabel('change.cancel') });
    await clearPending(input.pool, input.workspace);
    noteTool(tools, input, 'change.cancel');
    if (!effectiveCancel.rest || !input.generate) return { reply: 'Okay — nothing was saved.' };
    const continued = await modelLoop({ ...input, confirmGate: { proposed: false, agreed: false } }, effectiveCancel.rest, memory, tools, trace, steps);
    if (!continued) return { reply: 'Okay — nothing was saved.' };
    return { ...continued, reply: `Okay — nothing was saved.\n${continued.reply}`.trim() };
  }
  // "I already did it" answers the reminder just delivered. Resolve it before any undo path can read the words.
  if (isAlreadyDoneReply(text)) {
    const resolved = await resolveRecentReminderDone(input).catch(() => undefined);
    if (resolved) {
      noteTool(tools, input, 'reminder.done');
      return { reply: resolved };
    }
  }
  if (!pending && isUndoRequest(text)) {
    input.onProgress?.({ type: 'status', label: 'Undoing' });
    const record = await latestUndoRecord(input, '');
    noteTool(tools, input, 'table.undo');
    if (!record) return { reply: 'There is nothing to undo right now.' };
    const undone = await undoNow(input, record);
    if (undone.ui) input.onProgress?.({ type: 'ui', ui: withCompact(undone.ui) });
    return { reply: undone.reply, ...(undone.ui ? { ui: undone.ui } : {}) };
  }
  if (!pending) {
    const ack = bareAcknowledgement(text);
    if (ack) {
      noteTool(tools, input, 'ack');
      return { reply: ack === 'thanks' ? 'You’re welcome.' : 'Okay.' };
    }
  }
  if (isStrayConfirmation(text, splitAgreement, Boolean(pending), input.listPendingDocuments?.().length ?? 0)) {
    noteTool(tools, input, 'ack');
    return { reply: nothingPendingReply };
  }
  const chartAnswer = await answerChartQuestion(input, text, memory).catch(() => undefined);
  if (chartAnswer) {
    noteTool(tools, input, 'table.query');
    if (chartAnswer.ui) input.onProgress?.({ type: 'ui', ui: withCompact(chartAnswer.ui) });
    return chartAnswer;
  }
  const room = await roomReply(input.pool, input.workspace, input.owner, input.day.localDate, text, memory.turns).catch(() => undefined);
  if (room) {
    noteTool(tools, input, 'table.query');
    let ui: ConversationUi | undefined;
    try {
      const trackers = await listTrackers(input.pool, input.workspace, input.owner);
      const tracker = trackers.find(item => item.name === room.table);
      if (tracker) ui = (await settingsUi(input, tracker.id, input.day.localDate, 'day')).ui;
    } catch { ui = undefined; }
    if (ui) input.onProgress?.({ type: 'ui', ui: withCompact(ui) });
    return { reply: room.reply, ...(ui ? { ui } : {}) };
  }
  // Only use the deterministic splitAcrossTables heuristic when no LLM generator is configured (offline/test mode).
  // When an LLM is available, let modelLoop parse all natural-language log requests accurately via tracker.propose.
  const split = !input.generate
    ? await splitAcrossTables(input.pool, input.workspace, input.owner, input.day.localDate, text).catch(() => undefined)
    : undefined;
  if (split?.length) {
    input.onProgress?.({ type: 'status', label: activityLabel('tracker.propose') });
    const outcomes: ToolOutcome[] = [];
    for (const proposal of split) {
      const outcome = proposal.scale
        ? await proposeEntry(input, { name: proposal.table, values: proposal.values }, memory, 'tracker')
        : await stageTrackerEntry(input, proposal.table, proposal.values, input.day.localDate);
      outcomes.push(outcome);
      noteTool(tools, input, 'entry.propose');
      if (outcome.ui) input.onProgress?.({ type: 'ui', ui: withCompact(outcome.ui) });
    }
    const byTable = new Map<string, ToolOutcome[]>();
    for (const outcome of outcomes) {
      const table = outcome.table ?? 'Saved';
      byTable.set(table, [...(byTable.get(table) ?? []), outcome]);
    }
    const lines: string[] = [];
    for (const [table, group] of byTable) {
      const saved = group.filter(item => item.saved);
      if (saved.length > 1) {
        lines.push(savedRowsReceipt(table, saved));
      } else {
        for (const item of group) lines.push([item.summary, item.preview].filter(Boolean).join('\n'));
      }
    }
    const savedCount = outcomes.filter(item => item.saved).length;
    const missed = outcomes.length - savedCount;
    const tail = missed && !savedCount
      ? '\nNothing was saved.'
      : missed
        ? `\n${missed} ${missed === 1 ? 'row was' : 'rows were'} not saved.`
        : '';
    const splitSurfaces = outcomes.flatMap(item => item.a2ui ?? []);
    if (splitSurfaces.length) input.onProgress?.({ type: 'a2ui', surfaces: splitSurfaces });
    return { reply: `${lines.join('\n')}${tail}`.trim(), ...(splitSurfaces.length ? { a2ui: splitSurfaces } : {}) };
  }
  if (input.generate) {
    const generated = await modelLoop({ ...input, confirmGate: { proposed: false, agreed: Boolean(agreed && !agreed.rest) } }, text, memory, tools, trace, steps);
    if (generated) {
      noteTool(tools, input, 'model');
      return generated;
    }
    try {
      const aside = await withTimeout(input.generate([
        { role: 'system', content: 'The tools did not return a page. Reply to the person in one or two plain sentences as JSON {"reply":"..."}. Do not invent numbers.' },
        { role: 'user', content: text }
      ], 61), 20_000, 'conversation aside');
      let rawAside = aside.text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
      if (rawAside.startsWith('{')) {
        try {
          const parsedAside = JSON.parse(rawAside) as Record<string, unknown>;
          const candidate = [parsedAside.reply, parsedAside.message, parsedAside.text, parsedAside.response, ...Object.values(parsedAside)]
            .find((val): val is string => typeof val === 'string' && val.trim().length > 0);
          if (candidate) rawAside = candidate.trim();
        } catch { /* fall through to cleanReply check */ }
      }
      const spoken = cleanReply(rawAside);
      if (spoken && !spoken.startsWith('{') && !spoken.startsWith('[')) {
        noteTool(tools, input, 'model');
        return { reply: truncate(spoken, 400), model: aside.model };
      }
    } catch { /* the aside is optional */ }
  }
  noteTool(tools, input, 'fallback');
  return { reply: 'I didn’t get a reply just then. Ask me again in a moment. Nothing was changed.' };
}

/** Writes lasting memory after the reply is stored. Does not run when the learn switch is off. */
function proposeLastingMemory(input: ConversationTurnInput, memory: Memory, generate: ConversationGenerate): void {
  void (async () => {
    try {
      const learn = await learnEnabled(input.pool, input.workspace, input.owner);
      if (!shouldProposeMemory(generate, learn)) return;
      const recentText = memory.turns.slice(-4).map(turn => `${turn.role}: ${clip(turn.text, 240)}`).join('\n');
      const items = await listMemory(input.pool, input.workspace, input.owner);
      const ops = await proposeMemoryOps(generate, recentText, items.map(item => ({
        id: item.id,
        kind: item.kind,
        body: item.body,
        strength: item.strength
      })));
      if (input.threadId) await applyMemoryOps(input.pool, input.workspace, input.owner, ops, input.threadId);
      else await applyMemoryOps(input.pool, input.workspace, input.owner, ops);
    } catch { /* the reply already stands if this pass fails */ }
  })();
}

export async function conversationTurn(input: ConversationTurnInput): Promise<ConversationTurn> {
  const started = Date.now();
  const text = input.message.trim().replace(/[’‘]/g, "'");
  const memory = memoryFor(input.threadId ? `${input.sessionKey}:${input.threadId}` : input.sessionKey);
  memory.lastSeen = Date.now();
  memory.totalTurns += 1;
  const today = input.day.localDate;
  if (!input.threadId && memory.day && memory.day !== today && memory.turns.length) {
    const stale = memory.turns.splice(0);
    memory.summary = '';
    memory.entities = {};
    void distill(input, memory, stale);
  }
  memory.day = today;
  if (!memory.loaded) {
    memory.loaded = true;
    try {
      const prior = await recentTurns(input.pool, input.workspace, input.owner, KEEP_TURNS, input.threadId);
      if (input.threadId) {
        memory.turns = prior.map(turn => ({ role: turn.role, text: turn.body, at: Date.now() }));
      } else {
        const isToday = (turn: { created_at?: Date }) => !turn.created_at || localDateOf(new Date(turn.created_at), input.day.timeZone) === today;
        memory.turns = prior.filter(isToday).map(turn => ({ role: turn.role, text: turn.body, at: Date.now() }));
        const stale = prior.filter(turn => !isToday(turn)).map(turn => ({ role: turn.role, text: turn.body, at: Date.now() }));
        if (stale.length) void distill(input, memory, stale);
      }
    } catch { /* a new database has no turns yet */ }
  }
  memory.turns.push({ role: 'user', text, at: Date.now() });
  input.onProgress?.({ type: 'status', label: 'Thinking' });
  const tools: string[] = [];
  const trace: ConversationToolTrace[] = [];
  const steps: ConversationStep[] = [];
  let result: { reply: string; spoken?: string; ui?: ConversationUi; a2ui?: A2uiSurface[]; clarify?: ConversationClarify; clearVisual?: boolean; download?: { days: number }; model?: string | null };
  let caught = false;
  let caughtMessage: string | null = null;
  let modelCalls = 0;
  const generate = input.generate;
  const undoBox: { current?: { id: string } } = {};
  const routeInput: ConversationTurnInput = generate
    ? { ...input, undoBox, generate: (messages, seed, onPartial) => { modelCalls += 1; return generate(messages, seed, onPartial); } }
    : { ...input, undoBox };
  const snapshot = await projectOwnerBlocks(input);
  try {
    try {
      result = await routeTurn(routeInput, text, memory, tools, trace, steps);
    } catch (error) {
      caught = true;
      caughtMessage = error instanceof Error ? error.message : 'unknown error';
      console.error('conversation-turn-failed', caughtMessage);
      result = { reply: degradedReply() };
    }
    // Every save ends with the same receipt, so the person can always see what was stored and how to undo it.
    const savedTables = [...new Set(trace.flatMap(item => item.effect === 'saved' && item.table ? [item.table] : []))];
    if (savedTables.length && !/undo/i.test(result.reply)) {
      const unnamed = savedTables.filter(table => !result.reply.includes(table));
      const closing = unnamed.length ? `Saved to ${unnamed.join(', ')}. Say “undo” to remove it.` : 'Say “undo” to remove it.';
      result = { ...result, reply: `${result.reply}\n${closing}`.trim() };
    }
    result = {
      ...result,
      reply: plainLanguageReply(result.reply),
      ...(result.spoken ? { spoken: plainLanguageReply(result.spoken) } : {})
    };
    if (input.voice && !result.spoken) {
      const heard = spokenFallback(result.reply);
      if (heard) result.spoken = heard;
    }
    const tool = tools.at(-1);
    const touched = [...new Set(trace.flatMap(item => item.table && item.ok !== false ? [item.table] : []))];
    memory.turns.push({ role: 'assistant', text: result.reply, at: Date.now(), ...(tool ? { tool } : {}), ...(touched.length ? { tables: touched } : {}) });
    const pending = pendingView(await pendingAll(input));
    const turnSurfaces: A2uiSurface[] = [...(result.a2ui ?? [])];
    if (pending && !turnSurfaces.some(s => s.kind === 'pending')) {
      turnSurfaces.push(buildPendingA2uiSurface({
        surfaceId: `pending-${started}`,
        title: pending.kind.replace(/-/g, ' '),
        summary: pending.summary
      }));
    }
    const detail: { spoken?: string; steps?: ConversationStep[]; ui?: ConversationUi; a2ui?: A2uiSurface[]; clarify?: ConversationClarify } = {};
    if (result.clarify?.options?.length) detail.clarify = result.clarify;
    if (result.spoken) detail.spoken = result.spoken;
    if (steps.length) detail.steps = steps;
    if (result.ui) {
      result.ui = withCompact(result.ui);
      detail.ui = result.ui;
    }
    if (turnSurfaces.length) detail.a2ui = turnSurfaces;
    try {
      await storeTurn(input.pool, input.workspace, input.owner, 'user', text, undefined, input.threadId);
      if (input.threadId) await noteConversationThread(input.pool, input.workspace, input.owner, input.threadId, text).catch(() => undefined);
      await storeTurn(input.pool, input.workspace, input.owner, 'assistant', result.reply, Object.keys(detail).length ? detail : undefined, input.threadId);
    } catch { /* the reply still stands if the turn log is unavailable */ }
    let exchangeId: string | undefined;
    try {
      const page = result.ui?.kind === 'page' ? result.ui.pageSpec : undefined;
      const storedId = await storeExchange(input.pool, input.workspace, input.owner, {
        startedAt: new Date(started),
        localDate: input.day.localDate,
        timeZone: input.day.timeZone,
        channel: input.voice === true ? 'voice' : 'typed',
        interrupted: input.interrupted === true,
        question: redactCardNumbers(text),
        reply: redactCardNumbers(result.reply),
        outcome: exchangeOutcome(pending !== null, result.clarify !== undefined, caught, result.reply),
        model: result.model ?? null,
        elapsedMs: Date.now() - started,
        modelCalls,
        tools: storedTools(trace),
        legos: page ? page.components.map(component => component.lego) : [],
        sources: page ? page.queries.map(query => query.source) : [],
        error: caught ? clip(redactCardNumbers(caughtMessage ?? 'unknown error'), 500) : null,
        ...(input.threadId ? { threadId: input.threadId } : {})
      });
      if (storedId) exchangeId = storedId;
    } catch { /* the reply still stands if the exchange log is unavailable */ }
    const compressed = compress(memory);
    const overflowed = pendingOverflow.get(memory);
    if (overflowed) { pendingOverflow.delete(memory); void distill(input, memory, overflowed); }
    let threadUpdate: { id: string; title: string; summary: string } | undefined;
    if (input.threadId && generate && result.reply.trim()) {
      try {
        const written = await withTimeout(writeThreadHeading({
          pool: input.pool,
          workspace: input.workspace,
          owner: input.owner,
          threadId: input.threadId,
          generate
        }), 8_000, 'thread heading');
        if (written) threadUpdate = written;
      } catch { /* the reply still stands if the heading is late */ }
    }
    if (generate) proposeLastingMemory(input, memory, generate);
    const undo = routeInput.undoBox?.current ?? turnUndo.get(routeInput) ?? turnUndo.get(input);
    const turn: ConversationTurn = {
      reply: result.reply,
      ...(result.spoken ? { spoken: result.spoken } : {}),
      ...(result.ui ? { ui: result.ui } : {}),
      ...(turnSurfaces.length ? { a2ui: turnSurfaces } : {}),
      ...(result.clarify ? { clarify: result.clarify } : {}),
      ...(result.clearVisual ? { clearVisual: true } : {}),
      ...(result.download ? { download: result.download } : {}),
      ...(exchangeId ? { exchangeId } : {}),
      ...(threadUpdate ? { thread: threadUpdate } : {}),
      pending,
      steps,
      meta: { model: result.model ?? null, tools, toolTrace: trace, compressed, turns: memory.turns.length, elapsedMs: Date.now() - started }
    };
    if (undo) turn.undo = undo;
    return turn;
  } finally {
    if (!keepProjectedFile.has(input)) restoreBlockFile(snapshot);
  }
}
