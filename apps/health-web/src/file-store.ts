import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { lifeOsDir } from './blocks.js';

export type FileRow = { name: string; value: number; note: string; date: string; owner: string };

type FileRowInput = { name: string; value: number; note: string; date?: string; owner?: string };

const rowLimit = 200;

function fileFor(dir = lifeOsDir()) {
  return join(dir, 'records.json');
}

function utcDay(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

function stampRow(row: FileRowInput, now = new Date()): FileRow {
  return {
    name: row.name,
    value: Number(row.value),
    note: typeof row.note === 'string' ? row.note : '',
    date: typeof row.date === 'string' && row.date !== '' ? row.date : utcDay(now),
    owner: typeof row.owner === 'string' ? row.owner : '',
  };
}

function readAll(dir?: string): Record<string, FileRowInput[]> {
  try {
    const parsed = JSON.parse(readFileSync(fileFor(dir), 'utf8')) as Record<string, FileRowInput[]>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeAll(dir: string, data: Record<string, FileRowInput[]>) {
  const temp = join(dir, `.${randomUUID()}.records.json.tmp`);
  writeFileSync(temp, JSON.stringify(data, null, 2));
  try {
    renameSync(temp, fileFor(dir));
  } catch (error) {
    try { unlinkSync(temp); } catch { /* temp file already gone */ }
    throw error;
  }
}

function presentRow(row: FileRowInput): FileRow {
  return {
    name: row.name,
    value: Number(row.value),
    note: typeof row.note === 'string' ? row.note : '',
    date: typeof row.date === 'string' ? row.date : '',
    owner: typeof row.owner === 'string' ? row.owner : '',
  };
}

export function readFileRecords(workspace: string, dir?: string): FileRow[] {
  const rows = readAll(dir)[workspace];
  return Array.isArray(rows) ? rows.filter(row => row && typeof row.name === 'string' && Number.isFinite(Number(row.value))).map(presentRow) : [];
}

export function addFileRecord(workspace: string, row: FileRowInput, dir = lifeOsDir()) {
  mkdirSync(dir, { recursive: true });
  const all = readAll(dir);
  const current = [...(all[workspace] ?? [])];
  if (current.length >= rowLimit) throw new Error('limit is 200');
  const next = [...current, stampRow(row)];
  writeAll(dir, { ...all, [workspace]: next });
  return next.map(presentRow);
}

export function updateFileRecord(workspace: string, name: string, value: number, note: string, dir = lifeOsDir(), date?: string, owner?: string): FileRow[] {
  mkdirSync(dir, { recursive: true });
  const all = readAll(dir);
  const current = [...(all[workspace] ?? [])];
  const index = current.findIndex(row => row?.name === name);
  const input: FileRowInput = { name, value, note };
  if (date) input.date = date;
  if (owner !== undefined) input.owner = owner;
  const nextRow = stampRow(input);
  const next = index >= 0 ? current.map((row, at) => at === index ? nextRow : row) : [...current, nextRow];
  writeAll(dir, { ...all, [workspace]: next });
  return next.map(presentRow);
}
