import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findLegos } from '../apps/health-web/src/blocks.js';
import { runLegoFind } from '../apps/health-web/src/lego-find.js';
import { dataCatalog, isLegacyCatalogId, layoutPage, modelDataSources, modelSourceGuide, publicComposerCatalog } from '../apps/health-web/src/page-spec.js';
import { builtinTools, toolGuide } from '../apps/health-web/src/tool-registry.js';

/**
 * Generic code knows tables, fields, field types, goals, calculations and blocks. It knows no subject.
 * This test fails when a subject word appears in one of the generic files, or in the text the model is shown.
 * Subject things live in data: table-starters.json, calculation-starters.json, and each table's stored record.
 */

const source = join(import.meta.dirname, '..', 'apps', 'health-web', 'src');

/** Whole words, any case, with an optional plural s. A word inside a longer name counts when it starts a camelCase or snake_case part. */
const words = ['kcal', 'protein', 'nutrient', 'meal', 'food', 'weight', 'spend', 'budget', 'calorie'];
/** The names of the six starter tables. Any case. */
const starterNames = ['Meals', 'Weight', 'Spending', 'Budgets', 'Investments', 'Career'];

const patterns = [
  ...words.map(word => ({ word, test: new RegExp(`(?<![a-z])${word}s?(?![a-z])`, 'i') })),
  // The same word as a part of a camelCase name, such as energyKcal or lookupFoods. Case matters here.
  ...words.map(word => ({ word, test: new RegExp(`(?<=[a-z0-9])${word[0]!.toUpperCase()}${word.slice(1)}s?(?![a-z])`) })),
  ...starterNames.map(word => ({ word, test: new RegExp(`(?<![a-z])${word}(?![a-z])`, 'i') }))
];

/**
 * A line that may keep a subject word. Only for an id that stored pages still name.
 * Each entry: the file, the exact text that is allowed on a line, and one line saying why.
 */
const allowed: Array<{ file: string; text: string; reason: string }> = [];

function genericFiles(): string[] {
  const all = readdirSync(source);
  const named = [
    'conversation-runtime.ts', 'tool-registry.ts', 'assistant-config.json', 'shape.ts', 'calculation-run.ts',
    'field-fill.ts', 'turn-claim.ts', 'pending-stage.ts', 'page-compact.ts', 'old-goals-copy.ts', 'lego-find.ts',
    'metric-summary.ts',
    'chat-context.ts',
    'alexa-bridge.ts', 'assistant-config.ts', 'blocks.ts', 'chart-window.ts', 'chat-heading.ts',
    'cloud-speech.ts', 'conversation-pending.ts', 'daily-audit.ts', 'datasets.ts', 'echo-briefing.ts',
    'field-types.ts', 'file-store.ts', 'focus-strip.ts', 'a2ui-protocol.ts', 'life-os-mcp.ts', 'limit-notices.ts',
    'measures.ts', 'memory-context.ts', 'memory-select.ts', 'memory-writer.ts', 'personal-adaptive.ts',
    'photo-extract.ts', 'privacy-settings.ts', 'profile-read.ts', 'promote-block.ts', 'request-limit.ts',
    'room-left.ts', 'setup-export.ts', 'siri-voice.ts', 'split-across-tables.ts', 'statement-import.ts', 'target-alignment.ts', 'tracker-rules.ts',
    'trackers.ts', 'routines.ts', 'core-ingest.ts', 'core-read.ts', 'mcp-http.ts', 'mcp-ops.ts', 'user-memory.ts', 'user-notes.ts', 'drive-vault.ts', 'drive-backup.ts', 'gmail-sync.ts', 'document-knowledge.ts', 'calendar-sync.ts', 'expiry-watchdog.ts',
    'goal-forecast.ts', 'quick-presets.ts', 'session-runner.ts', 'cross-correlations.ts', 'date-watchdog.ts', 'family-care.ts', 'reminder-notifications.ts',
    'unresolved-followup.ts', 'qr-login.ts', 'remaining-solver.ts', 'micro-sprint.ts', 'sinking-fund.ts', 'journey-logbook.ts', 'daily-rhythm.ts', 'daily-signals.ts', 'today-home.ts', 'daily-wisdom.ts', 'state-pulse-correlations.ts',
    '../public/connected-accounts.js', '../public/daily-audit-panel.js', '../public/document-import.js', '../public/onboarding-walkthrough.js', '../public/legos/regions.js', '../public/legos/forecast.js',
    '../public/email-deck.js', '../../../tooling/telegram-adapter/email-deck.mjs',
    // Moved out of health-web: the guard still reads their real source, not the one-line shim left behind.
    '../../personal-assistant/src/calendar-sync.ts', '../../personal-assistant/src/drive-oauth.ts', '../../../packages/vantage-core/src/core-events.ts'
  ];
  const matched = all.filter(file => /^page-from-.*\.ts$/.test(file) || /^table-.*\.ts$/.test(file));
  return [...new Set([...named, ...matched])].sort();
}

function hits(text: string): string[] {
  return [...new Set(patterns.filter(item => item.test.test(text)).map(item => item.word))];
}

describe('no subject in generic code', () => {
  it('finds the words it is meant to find', () => {
    expect(hits('const energyKcal = 1')).toContain('kcal');
    expect(hits('lookupFoods()')).toContain('food');
    expect(hits('the Weight table')).toEqual(expect.arrayContaining(['weight', 'Weight']));
    expect(hits('health.food.items@1')).toContain('food');
    expect(hits('a SPENDING page')).toContain('Spending');
    expect(hits('weighted average of the mealy seafood')).toEqual([]);
  });

  it('covers every generic file', () => {
    const files = genericFiles();
    for (const file of ['conversation-runtime.ts', 'tool-registry.ts', 'assistant-config.json', 'shape.ts', 'calculation-run.ts', 'field-fill.ts', 'turn-claim.ts', 'pending-stage.ts', 'page-compact.ts']) {
      expect(files).toContain(file);
    }
    expect(files.some(file => file.startsWith('page-from-'))).toBe(true);
    expect(files.some(file => file.startsWith('table-'))).toBe(true);
    expect(files.every(file => !file.startsWith('table-') || file.endsWith('.ts'))).toBe(true);
  });

  it('has no subject word in a generic file', () => {
    const found: string[] = [];
    for (const file of genericFiles()) {
      const lines = readFileSync(join(source, file), 'utf8').split('\n');
      lines.forEach((line, index) => {
        let rest = line;
        for (const entry of allowed) if (entry.file === file) rest = rest.split(entry.text).join('');
        const bad = hits(rest);
        if (bad.length) found.push(`${file}:${index + 1} [${bad.join(', ')}] ${line.trim().slice(0, 140)}`);
      });
    }
    expect(found).toEqual([]);
  });

  it('keeps every allowed line in use and explained', () => {
    for (const entry of allowed) {
      expect(entry.reason.length).toBeGreaterThan(10);
      expect(readFileSync(join(source, entry.file), 'utf8')).toContain(entry.text);
    }
  });
});

describe('what the model is shown and may choose', () => {
  const legacyIds = Object.keys(dataCatalog).filter(isLegacyCatalogId);

  it('marks the older subject sources as legacy data and keeps the table and chat sources', () => {
    expect(legacyIds.length).toBeGreaterThan(0);
    const shown = modelDataSources().map(entry => entry.id);
    for (const id of ['tables.query@1', 'health.tracker.series@1']) expect(shown).toContain(id);
    for (const id of legacyIds) expect(shown).not.toContain(id);
  });

  it('has no subject word in the prompt text: the tool list, the tool guide and the source list', () => {
    const text = [toolGuide(), modelSourceGuide(), ...builtinTools.map(tool => `${tool.name} ${tool.description} ${tool.input}`)].join('\n');
    const found = text.split('\n').flatMap(line => hits(line).length ? [`[${hits(line).join(', ')}] ${line.slice(0, 160)}`] : []);
    expect(found).toEqual([]);
    for (const id of legacyIds) expect(text).not.toContain(id);
  });

  it('hides legacy sources and actions from the catalog the model gets, and keeps them for saved pages', () => {
    const forModel = publicComposerCatalog({ audience: 'model' });
    const forPages = publicComposerCatalog();
    for (const id of legacyIds) {
      expect(Object.keys(forModel.data)).not.toContain(id);
      expect(Object.keys(forPages.data)).toContain(id);
    }
    expect(Object.keys(forModel.actions).filter(isLegacyCatalogId)).toEqual([]);
  });

  it('refuses a model-written page that names a legacy source, and still lays out a saved one', () => {
    const id = legacyIds[0]!;
    const fields = Object.keys((dataCatalog as Record<string, { fields: Record<string, string> }>)[id]!.fields);
    const page = { title: 'Old', queries: [{ id: 'q', source: id, params: { days: 7 } }], components: [{ id: 'h', lego: 'ui.heading@1', text: 'Old' }] };
    expect(fields.length).toBeGreaterThan(0);
    expect(() => layoutPage(page, { author: 'model' })).toThrow(/is retired/);
    expect(() => layoutPage(page)).not.toThrow();
  });

  it('does not offer a block that is bound to a legacy source', () => {
    const offered = findLegos({});
    expect(offered.length).toBeGreaterThan(0);
    const viaTool = JSON.stringify(runLegoFind({ group: 'numbers' }));
    for (const id of legacyIds) expect(viaTool).not.toContain(id);
    expect(JSON.stringify(runLegoFind({ source: legacyIds[0]! }))).toMatch(/retired|not/i);
  });
});
