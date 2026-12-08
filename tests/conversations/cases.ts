import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const DEFAULT_CONVERSATIONS_DIR =
  process.env.LIFE_OS_CONVERSATIONS_DIR ?? 'tmp/conversations';

export const LIVE_MODEL_SKIP_REASON = 'live model not run in this piece';

const ID_PATTERN = /^[A-Z]+\d+$/;
const EMPTY_CONSTRAINT = /^(?:|—|–|-)$/;

export class ConversationParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConversationParseError';
  }
}

export type ConversationCase = {
  id: string;
  file: string;
  line: number;
  message: string;
  turns: readonly string[];
  mustHappen: string;
  mustNotHappen: string | null;
};

export type ConversationFile = {
  file: string;
  path: string;
  cases: ConversationCase[];
};

export type ConversationLoad = {
  directory: string;
  files: ConversationFile[];
};

export type FileRunCounts = {
  file: string;
  cases: number;
  ran: number;
  passed: number;
  failed: number;
  skipped: number;
  seconds: number;
  skipReason: string;
};

type ColumnMap = {
  id: number;
  message: number;
  mustHappen: number;
  mustNotHappen: number | null;
  width: number;
};

function fail(file: string, line: number, message: string): never {
  throw new ConversationParseError(`${file}:${line}: ${message}`);
}

function splitRow(line: string): string[] {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) {
    throw new ConversationParseError('table row is not closed with pipes');
  }
  const inner = trimmed.slice(1, -1);
  const cells: string[] = [];
  let current = '';
  for (let index = 0; index < inner.length; index += 1) {
    const character = inner[index] ?? '';
    if (character === '\\' && inner[index + 1] === '|') {
      current += '|';
      index += 1;
      continue;
    }
    if (character === '|') {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += character;
  }
  cells.push(current.trim());
  return cells;
}

function isSeparator(cells: readonly string[]): boolean {
  return cells.length > 0 && cells.every(cell => /^:?-+:?$/.test(cell));
}

function columnMap(file: string, line: number, headers: readonly string[]): ColumnMap {
  const names = headers.map(header => header.toLowerCase());
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) fail(file, line, `repeated column "${name}"`);
    seen.add(name);
  }
  const id = names.indexOf('id');
  const message = names.findIndex(name => name.startsWith('you say'));
  const mustHappen = names.findIndex(name => name === 'must happen' || name === 'must be heard as');
  const mustNot = names.indexOf('must not happen');
  if (id !== 0) fail(file, line, 'the first column must be id');
  if (message < 0) fail(file, line, 'missing the message column (You say)');
  if (mustHappen < 0) fail(file, line, 'missing what must happen');
  return {
    id,
    message,
    mustHappen,
    mustNotHappen: mustNot < 0 ? null : mustNot,
    width: headers.length
  };
}

function cell(cells: readonly string[], index: number, file: string, line: number): string {
  const value = cells[index];
  if (value === undefined) fail(file, line, 'row is shorter than the header');
  return value;
}

function turnsOf(file: string, line: number, message: string): string[] {
  const turns = message.split('//').map(turn => turn.trim());
  if (turns.length === 0 || turns.some(turn => turn.length === 0)) {
    fail(file, line, 'a turn is empty');
  }
  return turns;
}

function mustNotOf(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  return EMPTY_CONSTRAINT.test(trimmed) ? null : trimmed;
}

export function parseConversationMarkdown(file: string, source: string): ConversationCase[] {
  const lines = source.split(/\r?\n/);
  const cases: ConversationCase[] = [];
  const ids = new Set<string>();
  let columns: ColumnMap | null = null;

  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    const line = lines[index] ?? '';
    const trimmed = line.trim();
    if (!trimmed.startsWith('|')) {
      columns = null;
      continue;
    }
    let cells: string[];
    try {
      cells = splitRow(trimmed);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      fail(file, lineNumber, message);
    }
    if (columns === null) {
      if (isSeparator(cells)) fail(file, lineNumber, 'a table separator has no header');
      columns = columnMap(file, lineNumber, cells);
      continue;
    }
    if (isSeparator(cells)) continue;
    if (cells.length !== columns.width) {
      fail(file, lineNumber, `expected ${columns.width} columns and found ${cells.length}`);
    }
    const id = cell(cells, columns.id, file, lineNumber);
    if (!ID_PATTERN.test(id)) fail(file, lineNumber, `case id "${id}" is not valid`);
    if (ids.has(id)) fail(file, lineNumber, `duplicate id ${id}`);
    ids.add(id);
    const message = cell(cells, columns.message, file, lineNumber);
    const mustHappen = cell(cells, columns.mustHappen, file, lineNumber);
    if (message.length === 0) fail(file, lineNumber, 'the message is empty');
    if (EMPTY_CONSTRAINT.test(mustHappen)) fail(file, lineNumber, 'what must happen is empty');
    const mustNotIndex = columns.mustNotHappen;
    const mustNot = mustNotIndex === null ? null : cell(cells, mustNotIndex, file, lineNumber);
    cases.push({
      id,
      file,
      line: lineNumber,
      message,
      turns: turnsOf(file, lineNumber, message),
      mustHappen,
      mustNotHappen: mustNotOf(mustNot)
    });
  }

  if (cases.length === 0) fail(file, 1, 'no cases found');
  return cases;
}

function roundSeconds(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export function loadConversationCases(directory: string): ConversationLoad {
  let names: string[];
  try {
    names = readdirSync(directory).filter(name => name.endsWith('.md')).sort((left, right) => left.localeCompare(right));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ConversationParseError(`cannot read ${directory}: ${message}`);
  }
  if (names.length === 0) throw new ConversationParseError(`no conversation files in ${directory}`);

  const seen = new Map<string, string>();
  const files: ConversationFile[] = [];
  for (const name of names) {
    const path = join(directory, name);
    let source: string;
    try {
      source = readFileSync(path, 'utf8');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new ConversationParseError(`${name}: cannot read file: ${message}`);
    }
    const cases = parseConversationMarkdown(name, source);
    for (const item of cases) {
      const previous = seen.get(item.id);
      if (previous !== undefined) {
        throw new ConversationParseError(`duplicate id ${item.id} in ${previous} and ${name}`);
      }
      seen.set(item.id, name);
    }
    files.push({ file: name, path, cases });
  }

  return { directory, files };
}

export function skippedRun(loaded: ConversationLoad): FileRunCounts[] {
  return loaded.files.map(file => {
    const started = performance.now();
    for (const item of file.cases) {
      if (item.id.length === 0) {
        throw new ConversationParseError(`${file.file}: blank id`);
      }
    }
    return {
      file: file.file,
      cases: file.cases.length,
      ran: 0,
      passed: 0,
      failed: 0,
      skipped: file.cases.length,
      seconds: roundSeconds((performance.now() - started) / 1000),
      skipReason: LIVE_MODEL_SKIP_REASON
    };
  });
}

export function formatSkipReport(counts: readonly FileRunCounts[], model: string | null): string {
  const header = '| file | cases | ran | passed | failed | skipped | seconds | skip reason |';
  const rule = '|---|---:|---:|---:|---:|---:|---:|---|';
  const lines = counts.map(row =>
    `| ${row.file} | ${row.cases} | ${row.ran} | ${row.passed} | ${row.failed} | ${row.skipped} | ${row.seconds.toFixed(3)} | ${row.skipReason} |`
  );
  const total = counts.reduce((sum, row) => ({
    cases: sum.cases + row.cases,
    ran: sum.ran + row.ran,
    passed: sum.passed + row.passed,
    failed: sum.failed + row.failed,
    skipped: sum.skipped + row.skipped,
    seconds: roundSeconds(sum.seconds + row.seconds)
  }), { cases: 0, ran: 0, passed: 0, failed: 0, skipped: 0, seconds: 0 });
  const modelLine = model === null ? 'model: (none)' : `model: ${model}`;
  return [
    modelLine,
    header,
    rule,
    ...lines,
    `| total | ${total.cases} | ${total.ran} | ${total.passed} | ${total.failed} | ${total.skipped} | ${total.seconds.toFixed(3)} | ${LIVE_MODEL_SKIP_REASON} |`,
    ''
  ].join('\n');
}
