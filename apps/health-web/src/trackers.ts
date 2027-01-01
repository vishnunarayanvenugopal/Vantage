import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { dateInZone, round, shiftDate } from '@life-os/health-contracts';
import { z } from 'zod';
import { fieldTypeIds } from './field-types.js';
import { measureById, measureId } from './measures.js';
import {
  copyTrackerEntryField,
  deleteTrackerEntry,
  insertTrackerContract,
  insertTrackerEntry,
  selectLatestValuesByKey,
  selectTrackerContract,
  selectTrackerEntries,
  selectTrackerEntriesBetween,
  selectTrackerEntry,
  selectTrackerRetry,
  selectTrackers,
  updateTrackerEntry
} from './store-adapter.js';

export const fieldTypes = fieldTypeIds;
export type FieldType = (typeof fieldTypeIds)[number];

const fieldName = z.string().trim().regex(/^[a-z][a-z0-9_]{0,31}$/);
const label = z.string().trim().min(1).max(80);
const numericFieldTypes = new Set<FieldType>(['number', 'count', 'duration', 'money', 'percent', 'rating']);
export const fieldLimit = z.strictObject({
  value: z.number().finite().min(0).max(1_000_000_000_000),
  direction: z.enum(['at-most', 'at-least']),
  period: z.enum(['entry', 'day', 'week'])
});
export type FieldLimit = z.infer<typeof fieldLimit>;
export const trackerLimitChange = z.strictObject({
  field: fieldName,
  value: fieldLimit.shape.value,
  direction: fieldLimit.shape.direction,
  period: fieldLimit.shape.period
});
export type TrackerLimitChange = z.infer<typeof trackerLimitChange>;
export const trackerFieldConvert = z.strictObject({
  from: fieldName,
  to: fieldName
});
export type TrackerFieldConvert = z.infer<typeof trackerFieldConvert>;
export const trackerChoiceChange = z.strictObject({
  field: fieldName,
  values: z.array(z.string().trim().min(1).max(60)).min(1).max(100)
});
export type TrackerChoiceChange = z.infer<typeof trackerChoiceChange>;
export type TrackerRevision =
  | { add: TrackerField }
  | { remove: string }
  | { limit: TrackerLimitChange }
  | { unlimit: string }
  | { convert: TrackerFieldConvert }
  | { choices: TrackerChoiceChange };
export const trackerField = z.strictObject({
  name: fieldName,
  label,
  type: z.enum(fieldTypes),
  role: z.enum(['unit', 'quantity', 'label']).optional(),
  unit: z.string().trim().min(1).max(24).optional(),
  choices: z.array(z.string().trim().min(1).max(60)).min(1).max(100).optional(),
  /** Local times that select a choice when the person leaves it blank. */
  bands: z.array(z.strictObject({
    choice: z.string().trim().min(1).max(60),
    from: z.string().regex(/^\d{2}:\d{2}$/),
    to: z.string().regex(/^\d{2}:\d{2}$/)
  })).max(12).optional(),
  required: z.boolean().default(false),
  limit: fieldLimit.optional()
}).superRefine((field, ctx) => {
  if (field.type === 'choice' && !field.choices?.length) {
    ctx.addIssue({ code: 'custom', message: 'choice fields need a short list' });
  }
  if (field.type !== 'choice' && (field.choices || field.bands)) {
    ctx.addIssue({ code: 'custom', message: 'only choice fields may list options' });
  }
  if (field.bands?.some(band => !field.choices?.includes(band.choice))) {
    ctx.addIssue({ code: 'custom', message: 'a time band must name one of the choices' });
  }
  if (field.limit && !numericFieldTypes.has(field.type)) {
    ctx.addIssue({ code: 'custom', message: 'only a numeric field may have a limit' });
  }
});
export const trackerContract = z.strictObject({
  name: z.string().trim().min(1).max(40),
  timeField: fieldName,
  fields: z.array(trackerField).min(1).max(32)
}).superRefine((contract, ctx) => {
  const names = contract.fields.map(field => field.name);
  if (new Set(names).size !== names.length) ctx.addIssue({ code: 'custom', message: 'field names must be unique' });
  if (!names.includes(contract.timeField)) ctx.addIssue({ code: 'custom', message: 'time field must exist on the contract' });
  const time = contract.fields.find(field => field.name === contract.timeField);
  if (time && time.type !== 'date' && time.type !== 'date-time') {
    ctx.addIssue({ code: 'custom', message: 'time field must be a date or date-time' });
  }
});
export type TrackerContract = z.infer<typeof trackerContract>;
export type TrackerField = z.infer<typeof trackerField>;

export function addField(contract: TrackerContract, field: TrackerField): TrackerContract {
  return trackerContract.parse({ ...contract, fields: [...contract.fields, field] });
}

export function removeField(contract: TrackerContract, name: string): TrackerContract {
  if (name === contract.timeField) throw new Error('The date field stays; charts need a time window.');
  if (!contract.fields.some(field => field.name === name)) throw new Error(`No field named ${name}.`);
  const fields = contract.fields.filter(field => field.name !== name);
  return trackerContract.parse({ ...contract, fields });
}

/** Replace the words a choice field allows. Rows keep the words they already stored. */
export function setFieldChoices(contract: TrackerContract, change: TrackerChoiceChange): TrackerContract {
  const parsed = trackerChoiceChange.parse(change);
  const target = contract.fields.find(field => field.name === parsed.field);
  if (!target) throw new Error(`No field named ${parsed.field}.`);
  if (target.type !== 'choice') throw new Error(`${target.label} is not a choice list.`);
  const fields = contract.fields.map(field => field.name === parsed.field ? { ...field, choices: parsed.values } : field);
  return trackerContract.parse({ ...contract, fields });
}

export function setFieldLimit(contract: TrackerContract, change: TrackerLimitChange): TrackerContract {
  const target = contract.fields.find(field => field.name === change.field);
  if (!target) throw new Error(`No field named ${change.field}.`);
  const limit = fieldLimit.parse({ value: change.value, direction: change.direction, period: change.period });
  const fields = contract.fields.map(field => field.name === change.field ? { ...field, limit } : field);
  return trackerContract.parse({ ...contract, fields });
}

/** Remove a field's limit. Used when a goal on that field replaces the limit, so the old limit cannot come back. */
export function clearFieldLimit(contract: TrackerContract, field: string): TrackerContract {
  const target = contract.fields.find(item => item.name === field);
  if (!target) throw new Error(`No field named ${field}.`);
  if (!target.limit) return contract;
  const fields = contract.fields.map(item => {
    if (item.name !== field) return item;
    const cleared = { ...item };
    delete cleared.limit;
    return cleared;
  });
  return trackerContract.parse({ ...contract, fields });
}

function contractForConvert(previous: TrackerContract, convert: TrackerFieldConvert): TrackerContract {
  const change = trackerFieldConvert.parse(convert);
  if (!previous.fields.some(field => field.name === change.from)) throw new Error(`No field named ${change.from}.`);
  const next = trackerContract.parse({ ...previous, fields: [...previous.fields] });
  if (!next.fields.some(field => field.name === change.to)) throw new Error(`No field named ${change.to}.`);
  return next;
}

function asFiniteNumber(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const number = Number(raw);
    if (Number.isFinite(number)) return number;
  }
  return null;
}

function blankValue(value: unknown): boolean {
  return value === undefined || value === null || value === '';
}

/** Detect a table's unit-bearing column generically from field role or schema shape. */
export function detectUnitField(
  fields: readonly TrackerField[],
  timeField?: string,
  keyField?: string
): TrackerField | undefined {
  return fields.find(
    field => (field.type === 'text' || field.type === 'choice')
      && field.name !== timeField
      && field.name !== keyField
      && field.role === 'unit'
  ) ?? fields.find(
    field => (field.type === 'text' || field.type === 'choice')
      && field.name !== timeField
      && field.name !== keyField
      && /^unit$/i.test(field.name)
  );
}

/** Detect a table's primary numeric quantity column generically from field role or schema shape. */
export function detectQuantityField(
  fields: readonly TrackerField[],
  timeField?: string,
  keyField?: string
): TrackerField | undefined {
  const numFields = fields.filter(
    field => field.name !== timeField && field.name !== keyField && numericFieldTypes.has(field.type)
  );
  if (!numFields.length) return undefined;
  const byRole = numFields.find(field => field.role === 'quantity');
  if (byRole) return byRole;
  const unitField = detectUnitField(fields, timeField, keyField);
  if (!unitField && numFields.length === 1) return numFields[0];
  return numFields.find(field => field.required) ?? numFields[0];
}

const discreteCountSynonyms = new Set([
  'count', 'counts', 'piece', 'pieces', 'peice', 'peices', 'serving', 'servings',
  'scoop', 'scoops', 'portion', 'portions', 'item', 'items', 'unit', 'units',
  'capsule', 'capsules', 'tablet', 'tablets', 'softgel', 'softgels', 'pill', 'pills',
  'drop', 'drops', 'spoon', 'spoons', 'packet', 'packets', 'sachet', 'sachets',
  'sheet', 'sheets', 'page', 'pages', 'chapter', 'chapters', 'set', 'sets', 'rep', 'reps'
]);

export function isDiscreteCountUnit(unit: unknown): boolean {
  return unitKey(unit) === 'count';
}

function unitKey(unit: unknown): string {
  const raw = String(unit ?? '').trim().toLowerCase();
  if (!raw) return '';
  if (discreteCountSynonyms.has(raw)) return 'count';
  const mapped = measureId(raw);
  if (!mapped) return raw.endsWith('s') && raw.length > 3 ? raw.slice(0, -1) : raw;
  const known = measureById(mapped);
  if (known) return known.id;
  return mapped.endsWith('s') && mapped.length > 3 ? mapped.slice(0, -1) : mapped;
}

function samePortion(
  fields: readonly TrackerField[],
  timeField: string,
  keyField: string,
  left: Record<string, unknown>,
  right: Record<string, unknown>
): boolean {
  const unitField = detectUnitField(fields, timeField, keyField);
  const qtyField = detectQuantityField(fields, timeField, keyField);
  if (!unitField || !qtyField) return false;
  if (blankValue(left[qtyField.name]) || blankValue(right[qtyField.name])) return false;
  if (Number(left[qtyField.name]) !== Number(right[qtyField.name])) return false;
  const a = unitKey(left[unitField.name]);
  const b = unitKey(right[unitField.name]);
  if (!a || !b) return a === b;
  return a === b;
}

/** Fill blank choice fields from the latest row of the same day, so a stretch of adds keeps one grouping. */
export function fillBlankChoices(
  fields: readonly TrackerField[],
  incoming: Record<string, unknown>,
  latestSameDay: Record<string, unknown> | undefined,
  keyField?: string
): Record<string, unknown> {
  if (!latestSameDay) return incoming;
  if (keyField && !blankValue(incoming[keyField]) && !blankValue(latestSameDay[keyField]) && !namesMatch(incoming[keyField], latestSameDay[keyField])) return incoming;
  const next = { ...incoming };
  for (const field of fields) {
    if (field.type !== 'choice' || field.bands?.length || !blankValue(next[field.name])) continue;
    if (blankValue(latestSameDay[field.name])) continue;
    next[field.name] = latestSameDay[field.name];
  }
  return next;
}

/** How long a repeated reading stays a warning instead of a quiet second row. */
export const recentReadingWindowMs = 4 * 60 * 60 * 1000;

function sameReadingValue(field: TrackerField, incoming: unknown, stored: unknown): boolean {
  if (blankValue(stored)) return false;
  if (field.type === 'text') return namesMatch(incoming, stored) || String(incoming).trim().toLowerCase() === String(stored).trim().toLowerCase();
  if (numericFieldTypes.has(field.type)) {
    const left = Number(incoming);
    const right = Number(stored);
    return Number.isFinite(left) && left === right;
  }
  return String(incoming) === String(stored);
}

/**
 * A stored row from the last few hours whose measurement matches this one.
 * The date, the clock and a choice are not the measurement. A different number is a different reading.
 */
export function recentSameReading(
  fields: readonly TrackerField[],
  timeField: string,
  incoming: Record<string, unknown>,
  rows: readonly { occurredAt: Date | string; values: Record<string, unknown> }[],
  now: number,
  windowMs = recentReadingWindowMs
): { at: string } | undefined {
  const compared = fields.filter(field =>
    field.name !== timeField
    && field.type !== 'time' && field.type !== 'date' && field.type !== 'date-time' && field.type !== 'choice'
    && !blankValue(incoming[field.name])
  );
  if (!compared.some(field => field.type !== 'text')) return undefined;
  let found: { at: string; time: number } | undefined;
  for (const row of rows) {
    const time = row.occurredAt instanceof Date ? row.occurredAt.getTime() : Date.parse(String(row.occurredAt));
    if (!Number.isFinite(time) || time > now || now - time > windowMs) continue;
    if (!compared.every(field => sameReadingValue(field, incoming[field.name], row.values[field.name]))) continue;
    if (!found || time > found.time) found = { at: new Date(time).toISOString(), time };
  }
  return found ? { at: found.at } : undefined;
}

/**
 * True when this add fills blank fields or amends non-numeric metadata on a row already stored that day,
 * rather than logging a separate new measurement on the same day.
 */
export function amendsTodayRow(
  fields: readonly TrackerField[],
  incoming: Record<string, unknown>,
  existing: Record<string, unknown>,
  keyField: string,
  timeField: string
): boolean;
export function amendsTodayRow(
  incoming: Record<string, unknown>,
  existing: Record<string, unknown>,
  keyField: string,
  timeField: string,
  fields?: readonly TrackerField[]
): boolean;
export function amendsTodayRow(
  fieldsOrIncoming: readonly TrackerField[] | Record<string, unknown>,
  incomingOrExisting: Record<string, unknown>,
  existingOrKeyField: Record<string, unknown> | string,
  keyFieldOrTimeField: string,
  maybeTimeFieldOrFields?: string | readonly TrackerField[]
): boolean {
  const firstIsFields = Array.isArray(fieldsOrIncoming);
  const fields = firstIsFields
    ? (fieldsOrIncoming as readonly TrackerField[])
    : Array.isArray(maybeTimeFieldOrFields)
      ? (maybeTimeFieldOrFields as readonly TrackerField[])
      : undefined;
  const incoming = firstIsFields ? incomingOrExisting : (fieldsOrIncoming as Record<string, unknown>);
  const existing = firstIsFields ? (existingOrKeyField as Record<string, unknown>) : incomingOrExisting;
  const keyField = firstIsFields ? keyFieldOrTimeField : (existingOrKeyField as string);
  const timeField = firstIsFields ? String(maybeTimeFieldOrFields ?? '') : keyFieldOrTimeField;

  if (!namesMatch(incoming[keyField], existing[keyField])) return false;
  if (String(incoming[timeField] ?? '') !== String(existing[timeField] ?? '')) return false;

  const numFieldNames = fields
    ? fields.filter(field => field.name !== timeField && field.name !== keyField && numericFieldTypes.has(field.type)).map(field => field.name)
    : [...new Set([...Object.keys(incoming), ...Object.keys(existing)])].filter(
      name => name !== timeField && name !== keyField && (asFiniteNumber(incoming[name]) !== null || asFiniteNumber(existing[name]) !== null)
    );
  const numSet = new Set(numFieldNames);

  for (const name of numFieldNames) {
    const inBlank = blankValue(incoming[name]);
    const exBlank = blankValue(existing[name]);
    if (!inBlank && !exBlank) {
      if (Number(incoming[name]) !== Number(existing[name])) return false;
    } else if (!inBlank && exBlank) {
      // A previously stored row has a blank numeric field while the new row carries an explicit numeric value:
      // only treat as an amendment when the table has a unit+quantity pair and this is a derived field being filled in.
      const unitFld = fields ? detectUnitField(fields, timeField, keyField) : undefined;
      const qtyFld = fields ? detectQuantityField(fields, timeField, keyField) : undefined;
      const isDerivedFill = Boolean(unitFld && qtyFld && name !== qtyFld.name && !blankValue(existing[qtyFld.name]));
      if (!isDerivedFill) return false;
    } else if (inBlank && !exBlank) {
      const unitFld = fields ? detectUnitField(fields, timeField, keyField) : undefined;
      if (!unitFld) return false;
    }
  }

  const checkNames = fields
    ? fields.filter(field => field.name !== timeField && field.name !== keyField && field.type !== 'time').map(field => field.name)
    : Object.keys(incoming).filter(name => name !== timeField && name !== keyField);
  for (const name of checkNames) {
    if (blankValue(incoming[name])) continue;
    if (blankValue(existing[name])) return true;
    const fieldMeta = fields?.find(f => f.name === name);
    // A different time-slot/category choice (e.g. Morning vs Evening) on a table with a unit+quantity pair is a separate sitting, not an overwrite!
    if (fieldMeta?.type === 'choice' && fields && detectUnitField(fields, timeField, keyField)) continue;
    if (!numSet.has(name) && String(incoming[name]).trim() !== String(existing[name]).trim()) return true;
  }
  return false;
}

function compactName(value: unknown): string {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

const nameQualifiers = new Set(['raw', 'cooked', 'full', 'whole']);

/** Normalized alphanumeric words of a label (retaining single-word titles intact). */
export function nameTokens(value: unknown): string[] {
  const tokens = [...new Set(
    String(value ?? '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
  )];
  const stripped = tokens.filter(token => !nameQualifiers.has(token));
  return (stripped.length > 0 ? stripped : tokens).sort();
}

function singularToken(token: string): string {
  if (token.length >= 5 && token.endsWith('ies')) return `${token.slice(0, -3)}y`;
  if (token.length >= 4 && token.endsWith('s') && !token.endsWith('ss')) return token.slice(0, -1);
  return token;
}

function damerauDistanceBounded(a: string, b: string, maxDist: number): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > maxDist) return maxDist + 1;
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i += 1) dp[i]![0] = i;
  for (let j = 0; j <= n; j += 1) dp[0]![j] = j;
  for (let i = 1; i <= m; i += 1) {
    let rowMin = maxDist + 1;
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min(
        (dp[i - 1]![j] ?? 0) + 1,
        (dp[i]![j - 1] ?? 0) + 1,
        (dp[i - 1]![j - 1] ?? 0) + cost
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, (dp[i - 2]![j - 2] ?? 0) + 1);
      }
      dp[i]![j] = best;
      if (best < rowMin) rowMin = best;
    }
    if (rowMin > maxDist) return maxDist + 1;
  }
  return dp[m]![n] ?? maxDist + 1;
}

function orderedSingularCompact(value: unknown): string {
  const tokens = String(value ?? '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const stripped = tokens.filter(token => !nameQualifiers.has(token));
  const active = stripped.length > 0 ? stripped : tokens;
  return active.map(singularToken).join('');
}

export function namesMatch(left: unknown, right: unknown): boolean {
  const a = compactName(left);
  const b = compactName(right);
  if (!a || !b) return false;
  if (a === b) return true;
  const leftTokens = nameTokens(left);
  const rightTokens = nameTokens(right);
  if (!leftTokens.length || !rightTokens.length) return false;
  if (leftTokens.join('\0') === rightTokens.join('\0')) return true;

  const leftSingular = leftTokens.map(singularToken);
  const rightSingular = rightTokens.map(singularToken);
  if (leftSingular.join('\0') === rightSingular.join('\0')) return true;

  // Compound-word / space-collapsed exact match in natural word order (e.g. "peanutbutter" === "peanut butter")
  const orderedA = orderedSingularCompact(left);
  const orderedB = orderedSingularCompact(right);
  if (orderedA.length >= 5 && orderedA === orderedB) return true;

  // Typo-tolerant Damerau-Levenshtein match on same-initial-letter labels
  // (e.g. "reversatrol" <-> "resveratrol", "sumdlower seed" <-> "sunflower seeds")
  const minLen = Math.min(orderedA.length, orderedB.length);
  if (minLen >= 6 && orderedA[0] === orderedB[0]) {
    const allowed = minLen >= 9 ? 2 : 1;
    if (damerauDistanceBounded(orderedA, orderedB, allowed) <= allowed) {
      return true;
    }
  }
  return false;
}

/** Shares a whole word, but it is not the same name. One name merely containing the other word is not a match. */
export function namesNear(left: unknown, right: unknown): boolean {
  if (namesMatch(left, right)) return false;
  const leftTokens = nameTokens(left);
  const rightTokens = new Set(nameTokens(right));
  return leftTokens.some(token => token.length >= 3 && rightTokens.has(token));
}

export type StoredNameMatch =
  | { kind: 'same'; values: Record<string, unknown> }
  | { kind: 'near'; names: string[] }
  | { kind: 'none' };

/** Exact name wins. Several similar names are listed and not treated as the asked name. */
export function matchStoredName(asked: unknown, rows: readonly Record<string, unknown>[], keyField: string): StoredNameMatch {
  const same = rows.filter(row => namesMatch(asked, row[keyField]));
  if (same.length) {
    const exact = compactName(asked);
    return { kind: 'same', values: same.find(row => compactName(row[keyField]) === exact) ?? same[0]! };
  }
  const near = rows.filter(row => namesNear(asked, row[keyField]));
  if (!near.length) return { kind: 'none' };
  return { kind: 'near', names: [...new Set(near.map(row => String(row[keyField] ?? '')).filter(Boolean))].slice(0, 6) };
}

/** True when a table has no derived numeric columns, or at least one derived numeric column on the row is positive (> 0). */
export function hasPositiveDerivedValues(
  fields: readonly TrackerField[],
  timeField: string,
  keyField: string | undefined,
  row: Record<string, unknown>
): boolean {
  const unitField = detectUnitField(fields, timeField, keyField);
  const qtyField = detectQuantityField(fields, timeField, keyField);
  const derived = fields.filter(
    field =>
      field.name !== timeField
      && field.name !== keyField
      && field.name !== qtyField?.name
      && field.name !== unitField?.name
      && numericFieldTypes.has(field.type)
  );
  if (!derived.length) return true;
  return derived.some(field => {
    const num = asFiniteNumber(row[field.name]);
    return num !== null && num > 0;
  });
}

/**
 * Scale numeric fields from a stored row of the same name when the primary quantity and unit family are compatible.
 * Never copies all-zero derived fields over absent/derived columns so poisoned zero rows cannot block fill rules.
 */
export function scaleFromStored(
  fields: readonly TrackerField[],
  timeField: string,
  keyField: string,
  incoming: Record<string, unknown>,
  basis: Record<string, unknown>
): { values: Record<string, unknown>; scaled: string[] } | { unit: string } {
  const unitField = detectUnitField(fields, timeField, keyField);
  const qtyField = detectQuantityField(fields, timeField, keyField);
  if (!unitField || !qtyField) return { unit: '' };
  const incomingUnit = unitKey(incoming[unitField.name]);
  const basisUnit = unitKey(basis[unitField.name]);
  const incomingAmount = Number(incoming[qtyField.name]);
  const basisAmount = Number(basis[qtyField.name]);
  const unitRatio = incomingUnit && basisUnit ? unitConversionRatio(basis[unitField.name], incoming[unitField.name]) : undefined;
  if (!incomingUnit || !basisUnit || unitRatio === undefined || !Number.isFinite(incomingAmount) || incomingAmount <= 0 || !Number.isFinite(basisAmount) || basisAmount <= 0) {
    return { unit: String(basis[unitField.name] ?? '') };
  }
  const factor = (incomingAmount / basisAmount) * unitRatio;
  const next = { ...incoming };
  if (!blankValue(basis[keyField])) next[keyField] = basis[keyField];
  const basisHasPositiveDerived = hasPositiveDerivedValues(fields, timeField, keyField, basis);
  const scaled: string[] = [];
  for (const field of fields) {
    if (field.name === timeField || field.name === keyField || field.name === qtyField.name || field.name === unitField.name) continue;
    if (field.type === 'choice') {
      if (field.bands?.length || !blankValue(next[field.name]) || blankValue(basis[field.name])) continue;
      next[field.name] = basis[field.name];
      continue;
    }
    if (field.type === 'text' || field.type === 'date') continue;
    if (!numericFieldTypes.has(field.type)) continue;
    if (!basisHasPositiveDerived) continue;
    if (blankValue(basis[field.name])) continue;
    const amount = Number(basis[field.name]);
    if (!Number.isFinite(amount)) continue;
    next[field.name] = round(amount * factor);
    scaled.push(field.name);
  }
  return { values: next, scaled };
}

export async function latestNamedRows(pool: Pool, workspace: string, owner: string, tableName: string, keyField: string) {
  return selectLatestValuesByKey(pool, workspace, owner, tableName, keyField);
}

/**
 * Copy absent fields from the latest stored row with the same label.
 * - When no measurement was given (bare-label reuse), copy non-time fields unless derived numbers are all zero.
 * - When a measurement was given, never copy unscaled numeric fields unless the table has a matching unit+quantity portion;
 *   only blank non-numeric defaults copy.
 */
export function missingFromLatest(
  fields: readonly TrackerField[],
  timeField: string,
  incoming: Record<string, unknown>,
  latest: Record<string, unknown> | undefined,
  keyField: string
): Record<string, unknown> {
  if (!latest) return incoming;
  if (!namesMatch(incoming[keyField], latest[keyField])) return incoming;
  const numFields = fields.filter(field => field.name !== timeField && field.name !== keyField && numericFieldTypes.has(field.type));
  const qtyField = detectQuantityField(fields, timeField, keyField);
  const unitField = detectUnitField(fields, timeField, keyField);
  const latestHasPositiveDerived = hasPositiveDerivedValues(fields, timeField, keyField, latest);
  const anyMeasurementGiven = numFields.some(field => !blankValue(incoming[field.name]))
    || (unitField != null && !blankValue(incoming[unitField.name]));
  const next = { ...incoming };
  if (!anyMeasurementGiven) {
    for (const field of fields) {
      if (field.name === timeField || field.type === 'time') continue;
      if (field.type === 'choice' && field.bands?.length) continue;
      if (numericFieldTypes.has(field.type) && field.name !== qtyField?.name && !latestHasPositiveDerived) continue;
      if (!blankValue(next[field.name])) continue;
      if (blankValue(latest[field.name])) continue;
      next[field.name] = latest[field.name];
    }
    return next;
  }
  const copyDerivedNumbers = samePortion(fields, timeField, keyField, incoming, latest) && latestHasPositiveDerived;
  for (const field of fields) {
    if (field.name === timeField || field.name === keyField || field.type === 'time') continue;
    if (unitField && field.name === unitField.name) continue;
    if (field.type === 'choice' && field.bands?.length) continue;
    if (numericFieldTypes.has(field.type) && !copyDerivedNumbers) continue;
    if (!blankValue(next[field.name])) continue;
    if (blankValue(latest[field.name])) continue;
    next[field.name] = latest[field.name];
  }
  return next;
}

/** One field as the model should see it: type, limit, and the listed options of a choice field. */
export function fieldForModel(field: TrackerField): string {
  const limit = field.limit ? ` (${field.limit.direction} ${field.limit.value} per ${field.limit.period})` : '';
  const options = field.type === 'choice' && field.choices?.length ? `; one of: ${field.choices.join(', ')}` : '';
  return `${field.name} ${field.type}${limit}${options}`;
}

function asChoice(field: TrackerField, raw: unknown): string | null {
  const text = String(raw ?? '').trim();
  if (!text || !field.choices?.length) return null;
  return field.choices.find(choice => choice.toLowerCase() === text.toLowerCase()) ?? null;
}

function asClock(raw: unknown): string | null {
  const text = String(raw ?? '').trim();
  const spoken = /^(\d{1,2}):(\d{2})\s*([ap])\.?m\.?$/i.exec(text);
  if (spoken) {
    let hour = Number(spoken[1]);
    const minute = Number(spoken[2]);
    if (hour < 1 || hour > 12 || minute > 59) return null;
    const pm = spoken[3]!.toLowerCase() === 'p';
    if (hour === 12) hour = pm ? 12 : 0;
    else if (pm) hour += 12;
    return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  }
  const match = /^(\d{1,2}):(\d{2})$/.exec(text);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

const valueSchema = (field: TrackerField) => {
  if (field.type === 'date') return z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
  if (field.type === 'month') return z.string().regex(/^\d{4}-\d{2}$/);
  if (field.type === 'time') return z.string().regex(/^\d{2}:\d{2}$/);
  if (field.type === 'date-time') return z.string().min(10).max(40);
  if (field.type === 'count' || field.type === 'rating') return z.number().int().min(0).max(1_000_000_000);
  if (field.type === 'number' || field.type === 'money') {
    return z.number().finite().min(0).max(1_000_000_000_000);
  }
  if (field.type === 'duration' || field.type === 'percent') {
    return z.number().finite().min(0).max(1_000_000);
  }
  if (field.type === 'boolean') return z.boolean();
  if (field.type === 'choice') return z.string().min(1);
  return z.string().trim().min(1).max(300);
};

export function parseEntryValues(contract: TrackerContract, values: Record<string, unknown>) {
  const parsed: Record<string, unknown> = {};
  for (const field of contract.fields) {
    const raw = values[field.name];
    if (raw === undefined || raw === null || raw === '') {
      if (field.required) {
        if (field.type === 'choice' && field.choices?.length) {
          throw new Error(
            `Missing ${field.label} (${field.name}: choose one of ${field.choices.join(', ')} and call tracker.propose again)`
          );
        }
        throw new Error(`Missing ${field.label}`);
      }
      continue;
    }
    let next: unknown = raw;
    if (field.type === 'choice') {
      const choice = asChoice(field, raw);
      if (!choice) throw new Error(`${field.label} must be one of ${field.choices?.join(', ')}.`);
      next = choice;
    } else if (field.type === 'time') {
      const clock = asClock(raw);
      if (!clock) throw new Error(`${field.label} must be a clock time such as 08:30.`);
      next = clock;
    } else if (field.type === 'boolean') {
      if (raw === true || raw === 'true' || raw === 'yes') next = true;
      else if (raw === false || raw === 'false' || raw === 'no') next = false;
    } else if (numericFieldTypes.has(field.type)) {
      const number = asFiniteNumber(raw);
      if (number === null) throw new Error(`${field.label} must be a number.`);
      next = number;
    }
    try {
      parsed[field.name] = valueSchema(field).parse(next);
    } catch {
      throw new Error(`${field.label} is not a valid ${field.type}.`);
    }
  }
  return parsed;
}

export type DeletedTrackerRecord = {
  id: string;
  name: string;
  deletedAt: string;
  purgeAt: string;
};

export const RECOVERY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

function parseProfileObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return { ...(raw as Record<string, unknown>) };
  }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { ...(parsed as Record<string, unknown>) };
      }
    } catch { /* ignore */ }
  }
  return {};
}

function normalizeDeletedRecords(raw: unknown): DeletedTrackerRecord[] {
  if (!Array.isArray(raw)) return [];
  const out: DeletedTrackerRecord[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.id === 'string' && rec.id.trim()
      && typeof rec.name === 'string' && rec.name.trim()
      && typeof rec.deletedAt === 'string' && rec.deletedAt.trim()
      && typeof rec.purgeAt === 'string' && rec.purgeAt.trim()
    ) {
      out.push({
        id: rec.id,
        name: rec.name,
        deletedAt: rec.deletedAt,
        purgeAt: rec.purgeAt
      });
    }
  }
  return out;
}

async function readDeletedTrackersMap(pool: Pool, workspace: string): Promise<{ profile: Record<string, unknown>; byUser: Record<string, DeletedTrackerRecord[]> }> {
  const { rows } = await pool.query<{ value: unknown }>('SELECT value FROM personal_profile WHERE workspace = $1', [workspace]);
  const profile = parseProfileObject(rows[0]?.value);
  const rawMap = profile.deletedTrackersByUser;
  const byUser: Record<string, DeletedTrackerRecord[]> = {};
  if (rawMap && typeof rawMap === 'object' && !Array.isArray(rawMap)) {
    for (const [key, value] of Object.entries(rawMap as Record<string, unknown>)) {
      byUser[key] = normalizeDeletedRecords(value);
    }
  }
  return { profile, byUser };
}

async function writeDeletedTrackersForOwner(
  pool: Pool,
  workspace: string,
  owner: string,
  profile: Record<string, unknown>,
  byUser: Record<string, DeletedTrackerRecord[]>,
  entries: DeletedTrackerRecord[]
): Promise<void> {
  const nextByUser: Record<string, DeletedTrackerRecord[]> = { ...byUser };
  if (entries.length) nextByUser[owner] = entries;
  else delete nextByUser[owner];
  const nextProfile: Record<string, unknown> = { ...profile, deletedTrackersByUser: nextByUser };
  await pool.query(
    'INSERT INTO personal_profile(workspace, value) VALUES($1, $2::jsonb) ON CONFLICT(workspace) DO UPDATE SET value = EXCLUDED.value, updated_at = now()',
    [workspace, JSON.stringify(nextProfile)]
  );
}

export async function listDeletedTrackers(
  pool: Pool,
  workspace: string,
  owner: string,
  now = new Date()
): Promise<Array<DeletedTrackerRecord & { daysLeft: number }>> {
  let profile: Record<string, unknown>;
  let byUser: Record<string, DeletedTrackerRecord[]>;
  try {
    ({ profile, byUser } = await readDeletedTrackersMap(pool, workspace));
  } catch {
    return [];
  }
  const current = byUser[owner] ?? [];
  if (!current.length) return [];
  const nowMs = now.getTime();
  const active: DeletedTrackerRecord[] = [];
  const expired: DeletedTrackerRecord[] = [];
  for (const entry of current) {
    const purgeMs = Date.parse(entry.purgeAt);
    if (!Number.isFinite(purgeMs) || purgeMs <= nowMs) {
      expired.push(entry);
    } else {
      active.push(entry);
    }
  }
  if (expired.length) {
    for (const entry of expired) {
      await removeTracker(pool, workspace, owner, entry.name).catch(() => {});
    }
    await writeDeletedTrackersForOwner(pool, workspace, owner, profile, byUser, active).catch(() => {});
  }
  return active.map(entry => ({
    ...entry,
    daysLeft: Math.max(1, Math.ceil((Date.parse(entry.purgeAt) - nowMs) / 86_400_000))
  }));
}

export async function softDeleteTracker(
  pool: Pool,
  workspace: string,
  owner: string,
  idOrName: string,
  now = new Date()
): Promise<DeletedTrackerRecord & { daysLeft: number }> {
  const needle = idOrName.trim();
  const rows = await selectTrackers(pool, workspace, owner);
  const tracker = rows.find(row => row.id === needle || row.name.toLowerCase() === needle.toLowerCase());
  if (!tracker) throw new Error(`No table named "${idOrName}".`);
  const { profile, byUser } = await readDeletedTrackersMap(pool, workspace);
  const existing = (byUser[owner] ?? []).filter(item => item.id !== tracker.id && item.name.toLowerCase() !== tracker.name.toLowerCase());
  const record: DeletedTrackerRecord = {
    id: tracker.id,
    name: tracker.name,
    deletedAt: now.toISOString(),
    purgeAt: new Date(now.getTime() + RECOVERY_WINDOW_MS).toISOString()
  };
  await writeDeletedTrackersForOwner(pool, workspace, owner, profile, byUser, [...existing, record]);
  return { ...record, daysLeft: 7 };
}

export async function recoverDeletedTracker(
  pool: Pool,
  workspace: string,
  owner: string,
  idOrName: string,
  now = new Date()
): Promise<{ id: string; name: string; recovered: true }> {
  const needle = idOrName.trim();
  const active = await listDeletedTrackers(pool, workspace, owner, now);
  const match = active.find(item => item.id === needle || item.name.toLowerCase() === needle.toLowerCase());
  if (!match) throw new Error('No recently deleted tracker found with that name.');
  const { profile, byUser } = await readDeletedTrackersMap(pool, workspace);
  const remaining = (byUser[owner] ?? []).filter(item => item.id !== match.id);
  await writeDeletedTrackersForOwner(pool, workspace, owner, profile, byUser, remaining);
  return { id: match.id, name: match.name, recovered: true };
}

export async function purgeDeletedTracker(
  pool: Pool,
  workspace: string,
  owner: string,
  idOrName: string
): Promise<{ id: string; name: string; purged: true }> {
  const needle = idOrName.trim();
  const { profile, byUser } = await readDeletedTrackersMap(pool, workspace);
  const current = byUser[owner] ?? [];
  const match = current.find(item => item.id === needle || item.name.toLowerCase() === needle.toLowerCase());
  if (!match) throw new Error('No recently deleted tracker found with that name.');
  const remaining = current.filter(item => item.id !== match.id);
  await writeDeletedTrackersForOwner(pool, workspace, owner, profile, byUser, remaining);
  await removeTracker(pool, workspace, owner, match.name).catch(() => {});
  return { id: match.id, name: match.name, purged: true };
}

export async function listTrackers(pool: Pool, workspace: string, owner: string) {
  const rows = await selectTrackers(pool, workspace, owner);
  let deletedIds = new Set<string>();
  try {
    const { byUser } = await readDeletedTrackersMap(pool, workspace);
    const list = byUser[owner] ?? [];
    if (list.length) {
      deletedIds = new Set(list.map(item => item.id));
    }
  } catch {
    // Mock pools without personal_profile return all trackers untouched.
  }
  const filtered = deletedIds.size ? rows.filter(row => !deletedIds.has(row.id)) : rows;
  return filtered as Array<{ id: string; name: string; version: number; timeField: string; fields: TrackerField[] }>;
}

export async function saveTracker(pool: Pool, workspace: string, owner: string, contract: TrackerContract) {
  const parsed = trackerContract.parse(contract);
  const id = randomUUID();
  await insertTrackerContract(pool, workspace, owner, {
    id, name: parsed.name, timeField: parsed.timeField, fields: parsed.fields, version: 1
  });
  return { id, ...parsed, version: 1 };
}

export async function reviseTracker(
  pool: Pool, workspace: string, owner: string, name: string,
  revision: TrackerRevision
) {
  const rows = await selectTrackers(pool, workspace, owner);
  const current = rows.find(row => row.name.toLowerCase() === name.toLowerCase());
  if (!current) throw new Error('tracker unavailable');
  const contract = trackerContract.parse({ name: current.name, timeField: current.timeField, fields: current.fields });
  const next = 'add' in revision ? addField(contract, revision.add)
    : 'remove' in revision ? removeField(contract, revision.remove)
      : 'limit' in revision ? setFieldLimit(contract, revision.limit)
        : 'unlimit' in revision ? clearFieldLimit(contract, revision.unlimit)
          : 'choices' in revision ? setFieldChoices(contract, revision.choices)
            : contractForConvert(contract, revision.convert);
  const id = randomUUID();
  const version = Number(current.version) + 1;
  await insertTrackerContract(pool, workspace, owner, {
    id, name: next.name, timeField: next.timeField, fields: next.fields, version
  });
  const goalsTable = await pool.query(`SELECT to_regclass('public.table_goals') AS name`).catch(() => ({ rows: [] as Array<{ name?: unknown }> }));
  if (goalsTable.rows[0]?.name) {
    await pool.query(
      `UPDATE table_goals SET tracker_id = $3 WHERE workspace = $1 AND owner = $2 AND tracker_id = $4`,
      [workspace, owner, id, current.id]
    );
  }
  if ('convert' in revision) {
    const change = trackerFieldConvert.parse(revision.convert);
    await copyTrackerEntryField(pool, workspace, owner, next.name, change.from, change.to, version);
  }
  return { id, version, ...next };
}

async function withTransaction<T>(pool: Pool, run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { /* preserve original error */ }
    throw error;
  } finally {
    client.release();
  }
}

function rewriteCalculationTableRefs(raw: unknown, oldName: string, newName: string): { changed: boolean; value: unknown } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { changed: false, value: raw };
  const record = raw as Record<string, unknown>;
  if (!Array.isArray(record.calculations)) return { changed: false, value: raw };
  let changed = false;
  const calculations = record.calculations.map(calc => {
    if (!calc || typeof calc !== 'object' || Array.isArray(calc)) return calc;
    const item = calc as Record<string, unknown>;
    if (!item.inputs || typeof item.inputs !== 'object' || Array.isArray(item.inputs)) return calc;
    let calcChanged = false;
    const inputs: Record<string, unknown> = {};
    for (const [key, input] of Object.entries(item.inputs as Record<string, unknown>)) {
      if (input && typeof input === 'object' && !Array.isArray(input) && typeof (input as { table?: unknown }).table === 'string') {
        const ref = (input as { table: string }).table;
        if (ref.toLowerCase() === oldName.toLowerCase() && ref !== newName) {
          inputs[key] = { ...(input as Record<string, unknown>), table: newName };
          calcChanged = true;
          changed = true;
          continue;
        }
      }
      inputs[key] = input;
    }
    return calcChanged ? { ...item, inputs } : calc;
  });
  return changed ? { changed: true, value: { ...record, calculations } } : { changed: false, value: raw };
}

export async function renameTracker(
  pool: Pool,
  workspace: string,
  owner: string,
  oldName: string,
  newName: string
): Promise<{ from: string; to: string }> {
  const trimmedNew = z.string().trim().min(1).max(40).parse(newName);
  return withTransaction(pool, async client => {
    const found = await client.query(
      `SELECT name FROM tracker_contracts WHERE workspace = $1 AND owner = $2 AND lower(name) = lower($3) ORDER BY version DESC LIMIT 1`,
      [workspace, owner, oldName]
    );
    const currentName = found.rows[0]?.name ? String(found.rows[0].name) : '';
    if (!currentName) throw new Error(`No table named "${oldName}".`);
    if (currentName.toLowerCase() !== trimmedNew.toLowerCase()) {
      const clash = await client.query(
        `SELECT 1 FROM tracker_contracts WHERE workspace = $1 AND owner = $2 AND lower(name) = lower($3) LIMIT 1`,
        [workspace, owner, trimmedNew]
      );
      if ((clash.rowCount ?? 0) > 0) throw new Error(`A table named "${trimmedNew}" already exists.`);
    }
    await client.query(
      `UPDATE tracker_contracts SET name = $4 WHERE workspace = $1 AND owner = $2 AND lower(name) = lower($3)`,
      [workspace, owner, currentName, trimmedNew]
    );
    const settingsReg = await client.query(`SELECT to_regclass('public.table_settings') AS name`);
    if (settingsReg.rows[0]?.name) {
      await client.query(
        `UPDATE table_settings SET table_name = $4, updated_at = now()
         WHERE workspace = $1 AND owner = $2 AND lower(table_name) = lower($3)`,
        [workspace, owner, currentName, trimmedNew]
      );
      const allSettings = await client.query(
        `SELECT table_name, record, previous FROM table_settings WHERE workspace = $1 AND owner = $2`,
        [workspace, owner]
      );
      for (const row of allSettings.rows as Array<{ table_name: string; record: unknown; previous: unknown }>) {
        const nextRec = rewriteCalculationTableRefs(row.record, currentName, trimmedNew);
        const nextPrev = row.previous == null ? { changed: false, value: null } : rewriteCalculationTableRefs(row.previous, currentName, trimmedNew);
        if (!nextRec.changed && !nextPrev.changed) continue;
        await client.query(
          `UPDATE table_settings SET record = $4::jsonb, previous = $5::jsonb, updated_at = now()
           WHERE workspace = $1 AND owner = $2 AND table_name = $3`,
          [workspace, owner, row.table_name, JSON.stringify(nextRec.value), nextPrev.value == null ? null : JSON.stringify(nextPrev.value)]
        );
      }
    }
    const undoCol = await client.query(
      `SELECT 1 FROM information_schema.columns
       WHERE table_schema = ANY(current_schemas(false)) AND table_name = 'table_undo' AND column_name = 'table_name'`
    );
    if ((undoCol.rowCount ?? 0) > 0) {
      await client.query(
        `UPDATE table_undo SET table_name = $4 WHERE workspace = $1 AND owner = $2 AND lower(table_name) = lower($3)`,
        [workspace, owner, currentName, trimmedNew]
      );
    }
    return { from: currentName, to: trimmedNew };
  });
}

export async function removeTracker(
  pool: Pool,
  workspace: string,
  owner: string,
  name: string
): Promise<{ name: string; entries: number; goals: number; settings: number; undos: number; contracts: number }> {
  return withTransaction(pool, async client => {
    const found = await client.query(
      `SELECT id, name FROM tracker_contracts WHERE workspace = $1 AND owner = $2 AND lower(name) = lower($3)`,
      [workspace, owner, name]
    );
    if (!found.rows.length) throw new Error(`No table named "${name}".`);
    const canonicalName = String(found.rows[0]!.name);
    const ids = found.rows.map(row => String(row.id));

    let goals = 0;
    const goalsReg = await client.query(`SELECT to_regclass('public.table_goals') AS name`);
    if (goalsReg.rows[0]?.name) {
      const delGoals = await client.query(
        `DELETE FROM table_goals WHERE workspace = $1 AND owner = $2 AND tracker_id = ANY($3::uuid[])`,
        [workspace, owner, ids]
      );
      goals = delGoals.rowCount ?? 0;
    }

    let settings = 0;
    const settingsReg = await client.query(`SELECT to_regclass('public.table_settings') AS name`);
    if (settingsReg.rows[0]?.name) {
      const delSettings = await client.query(
        `DELETE FROM table_settings WHERE workspace = $1 AND owner = $2 AND (lower(table_name) = lower($3) OR tracker_id = ANY($4::uuid[]))`,
        [workspace, owner, canonicalName, ids]
      );
      settings = delSettings.rowCount ?? 0;
    }

    let undos = 0;
    const undoReg = await client.query(`SELECT to_regclass('public.table_undo') AS name`);
    if (undoReg.rows[0]?.name) {
      const delUndos = await client.query(
        `DELETE FROM table_undo WHERE workspace = $1 AND owner = $2 AND tracker_id = ANY($3::uuid[])`,
        [workspace, owner, ids]
      );
      undos = delUndos.rowCount ?? 0;
    }

    const delEntries = await client.query(
      `DELETE FROM tracker_entries WHERE workspace = $1 AND owner = $2 AND tracker_id = ANY($3::uuid[])`,
      [workspace, owner, ids]
    );
    const entries = delEntries.rowCount ?? 0;

    const delContracts = await client.query(
      `DELETE FROM tracker_contracts WHERE workspace = $1 AND owner = $2 AND id = ANY($3::uuid[])`,
      [workspace, owner, ids]
    );
    const contracts = delContracts.rowCount ?? 0;

    return { name: canonicalName, entries, goals, settings, undos, contracts };
  });
}

function localDateIn(moment: Date, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(moment);
  } catch {
    return moment.toISOString().slice(0, 10);
  }
}

/** Noon on that day in the zone. Today uses the moment of the save, so a clock is not noon UTC. */
export function occurredOnDay(day: string, timeZone: string, now = new Date()): string {
  const zone = timeZone || 'UTC';
  if (localDateIn(now, zone) === day) return now.toISOString();
  const stamp = `${day}T12:00:00Z`;
  const guess = Date.parse(stamp);
  if (!Number.isFinite(guess)) return new Date().toISOString();
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).formatToParts(new Date(guess));
    const shownHour = Number(parts.find(part => part.type === 'hour')?.value);
    const shownMinute = Number(parts.find(part => part.type === 'minute')?.value);
    if (!Number.isFinite(shownHour) || !Number.isFinite(shownMinute)) return new Date(guess).toISOString();
    const delta = shownHour * 60 + shownMinute - 12 * 60;
    return new Date(guess - delta * 60_000).toISOString();
  } catch {
    return new Date(guess).toISOString();
  }
}

/** Local HH:MM for the moment a row is stored. */
export function clockAt(occurredAt: string, timeZone: string): string | undefined {
  const when = new Date(occurredAt);
  if (Number.isNaN(when.getTime())) return undefined;
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).formatToParts(when);
    const hour = parts.find(part => part.type === 'hour')?.value;
    const minute = parts.find(part => part.type === 'minute')?.value;
    return hour && minute ? `${hour}:${minute}` : undefined;
  } catch {
    return undefined;
  }
}

function minutesOf(clock: string): number | undefined {
  const match = /^(\d{2}):(\d{2})$/.exec(clock);
  if (!match) return undefined;
  return Number(match[1]) * 60 + Number(match[2]);
}

/** A blank choice takes the band that contains the stored clock. A set choice stays. */
export function applyChoiceBands(fields: readonly TrackerField[], values: Record<string, unknown>): Record<string, unknown> {
  const clockField = fields.find(field => field.type === 'time');
  const clock = clockField ? String(values[clockField.name] ?? '') : '';
  const minute = minutesOf(clock);
  if (minute == null) return values;
  const next = { ...values };
  for (const field of fields) {
    if (field.type !== 'choice' || !field.bands?.length || !blankValue(next[field.name])) continue;
    const hit = field.bands.find(band => {
      const from = minutesOf(band.from);
      const to = minutesOf(band.to);
      if (from == null || to == null) return false;
      return from <= to ? minute >= from && minute <= to : minute >= from || minute <= to;
    });
    if (hit) next[field.name] = hit.choice;
  }
  return next;
}

function withStoredClock(contract: TrackerContract, values: Record<string, unknown>, occurredAt: string, timeZone: string) {
  const clock = contract.fields.find(field => field.type === 'time');
  let next = values;
  if (clock) {
    const current = values[clock.name];
    if (!(typeof current === 'string' && current.trim())) {
      const text = clockAt(occurredAt, timeZone);
      if (text) next = { ...values, [clock.name]: text };
    }
  }
  return applyChoiceBands(contract.fields, next);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** Checks one row against a table's contract and returns the stored values. Writes nothing; throws when the row is not valid. */
export function parsedEntryValues(contract: TrackerContract, values: Record<string, unknown>, occurredAt: string, timeZone: string) {
  return parseEntryValues(contract, withStoredClock(contract, values, occurredAt, timeZone));
}

/**
 * Saves one row. `batchId` tags the row so one undo can take back the rows of one write; omit it for an ordinary save.
 */
export async function saveEntry(
  pool: Pool, workspace: string, owner: string, writer: string,
  trackerId: string, values: Record<string, unknown>, occurredAt: string, timeZone: string, retryKey: string,
  batchId?: string
) {
  const tracker = await selectTrackerContract(pool, workspace, owner, trackerId);
  if (!tracker) throw new Error('entry unavailable');
  const contract = trackerContract.parse({ name: tracker.name, timeField: tracker.timeField, fields: tracker.fields });
  const parsed = parsedEntryValues(contract, values, occurredAt, timeZone);
  const existing = await selectTrackerRetry(pool, workspace, owner, retryKey);
  if (existing) {
    if (canonicalJson(existing.values) !== canonicalJson(parsed)) throw new Error('idempotency conflict');
  }
  const id = existing?.id ?? randomUUID();
  if (!existing) {
    await insertTrackerEntry(pool, workspace, owner, {
      id, writer, trackerId, version: tracker.version, occurredAt, timeZone, values: parsed, retryKey, batchId: batchId ?? null
    });
  }
  const limits = await limitComparisons(pool, workspace, owner, contract, {
    id, values: parsed, occurredAt, timeZone
  });
  return { id, trackerId, values: parsed, limits };
}

export async function listEntries(pool: Pool, workspace: string, owner: string, name: string, since: string, limit: number) {
  return selectTrackerEntries(pool, workspace, owner, name, since, limit);
}

function unitConversionRatio(fromUnit: unknown, toUnit: unknown): number | undefined {
  const fromKey = unitKey(fromUnit);
  const toKey = unitKey(toUnit);
  if (!fromKey || !toKey || fromKey === toKey) return 1;
  const fromMeasure = measureById(fromKey);
  const toMeasure = measureById(toKey);
  if (!fromMeasure || !toMeasure || fromMeasure.family !== toMeasure.family) return undefined;
  if (fromMeasure.toBase <= 0 || toMeasure.toBase <= 0) return undefined;
  return toMeasure.toBase / fromMeasure.toBase;
}

/**
 * A table that stores a quantity beside a unit keeps its other measurements per that quantity.
 * When a correction changes the quantity or converts the unit within the same measure family,
 * every other numeric measurement that was not manually overridden scales proportionally.
 * A table with no unit field is left alone: its numbers are separate readings.
 */
export function scaleDerivedWithQuantity(
  fields: readonly TrackerField[],
  timeField: string,
  stored: Record<string, unknown>,
  values: Record<string, unknown>
): Record<string, unknown> {
  const keyField = fields.find(field => field.type === 'text' && field.name !== timeField)?.name;
  const unitField = detectUnitField(fields, timeField, keyField);
  const qtyField = detectQuantityField(fields, timeField, keyField);
  if (!unitField || !qtyField) return values;
  const prev = Number(stored[qtyField.name]);
  const next = blankValue(values[qtyField.name]) ? prev : Number(values[qtyField.name]);
  if (!Number.isFinite(next) || !Number.isFinite(prev) || prev <= 0 || next < 0) return values;
  const nextUnit = blankValue(values[unitField.name]) ? stored[unitField.name] : values[unitField.name];
  const unitRatio = unitConversionRatio(stored[unitField.name], nextUnit);
  if (unitRatio === undefined) return values;
  const factor = (next / prev) * unitRatio;
  if (!Number.isFinite(factor) || Math.abs(factor - 1) < 1e-9) return values;
  const out = { ...values };
  for (const field of fields) {
    if (field.name === timeField || field.name === qtyField.name || field.name === keyField || field.name === unitField.name) continue;
    if (!numericFieldTypes.has(field.type)) continue;
    const before = Number(stored[field.name]);
    if (blankValue(stored[field.name]) || !Number.isFinite(before)) continue;
    const raw = values[field.name];
    const unchanged = blankValue(raw) || Number(raw) === before;
    if (!unchanged) continue;
    out[field.name] = round(before * factor);
  }
  return out;
}

/** Every measurement of a stored row multiplied by one factor, for "make it half" or "double it". */
export function scaledRowValues(
  fields: readonly TrackerField[],
  timeField: string,
  stored: Record<string, unknown>,
  factor: number
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    if (field.name === timeField || !numericFieldTypes.has(field.type)) continue;
    const before = Number(stored[field.name]);
    if (blankValue(stored[field.name]) || !Number.isFinite(before)) continue;
    out[field.name] = round(before * factor);
  }
  return out;
}

/** A row that looks mis-heard: its label is only a unit word, or its unit is a whole phrase. */
export function misparsedRowReason(
  fields: readonly TrackerField[],
  timeField: string,
  keyField: string | undefined,
  values: Record<string, unknown>
): string | undefined {
  const prelimUnit = detectUnitField(fields, timeField, undefined);
  const effectiveKeyField = keyField && keyField !== prelimUnit?.name ? keyField : undefined;
  if (effectiveKeyField) {
    const tokens = String(values[effectiveKeyField] ?? '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    const unitWord = (token: string) => {
      const id = measureId(token);
      const known = id ? measureById(id) : undefined;
      return Boolean(known && known.family !== 'count');
    };
    if (tokens.length > 0 && tokens.every(unitWord)) return `“${String(values[effectiveKeyField]).trim()}” is a unit, not a name`;
  }
  const unitField = detectUnitField(fields, timeField, effectiveKeyField);
  if (unitField && unitField.type === 'text') {
    const unit = String(values[unitField.name] ?? '').trim();
    if (unit) {
      const mapped = measureId(unit);
      const isKnownMeasure = Boolean(mapped && measureById(mapped));
      if (/\d/.test(unit) || (!isKnownMeasure && unit.split(/\s+/).length >= 2)) {
        return `“${unit}” is not a single unit`;
      }
      if (keyField && !blankValue(values[keyField]) && !isKnownMeasure && !isDiscreteCountUnit(unit) && namesMatch(unit, values[keyField])) {
        return `“${unit}” repeats the item name instead of giving a single unit`;
      }
    }
  }
  return undefined;
}

export async function correctEntry(
  pool: Pool, workspace: string, owner: string, entryId: string, rawValues: Record<string, unknown>
) {
  const current = await selectTrackerEntry(pool, workspace, owner, entryId);
  if (!current) throw new Error('entry unavailable');
  const tracker = await selectTrackerContract(pool, workspace, owner, current.trackerId);
  if (!tracker) throw new Error('entry unavailable');
  const contract = trackerContract.parse({ name: tracker.name, timeField: tracker.timeField, fields: tracker.fields });
  const stored = current.values && typeof current.values === 'object' && !Array.isArray(current.values) ? current.values : {};
  const values = scaleDerivedWithQuantity(contract.fields, contract.timeField, stored, rawValues);
  const occurredAt = current.occurredAt instanceof Date ? current.occurredAt.toISOString() : String(current.occurredAt);
  const parsed = parseEntryValues(contract, withStoredClock(contract, { ...stored, ...values }, occurredAt, current.timeZone || 'UTC'));
  const prevDay = typeof stored[contract.timeField] === 'string' ? String(stored[contract.timeField]).slice(0, 10) : '';
  const nextDay = typeof parsed[contract.timeField] === 'string' ? String(parsed[contract.timeField]).slice(0, 10) : '';
  const movedDate = values[contract.timeField] !== undefined
    && /^\d{4}-\d{2}-\d{2}$/.test(nextDay)
    && (nextDay !== prevDay || localDay(occurredAt, current.timeZone || 'UTC') !== nextDay)
    ? nextDay
    : undefined;
  if (movedDate) {
    const moved = await pool.query(
      `UPDATE tracker_entries
       SET values = $4::jsonb, occurred_at = ($5::text || 'T12:00:00.000Z')::timestamptz
       WHERE id = $1 AND workspace = $2 AND owner = $3`,
      [entryId, workspace, owner, JSON.stringify(parsed), movedDate]
    );
    if ((moved.rowCount ?? 0) !== 1) throw new Error('entry unavailable');
  } else {
    const updated = await updateTrackerEntry(pool, workspace, owner, entryId, parsed);
    if (!updated) throw new Error('entry unavailable');
  }
  return { id: entryId, trackerId: current.trackerId, values: parsed };
}

export async function removeEntry(pool: Pool, workspace: string, owner: string, entryId: string) {
  const removed = await deleteTrackerEntry(pool, workspace, owner, entryId);
  if (!removed) throw new Error('entry unavailable');
  return { id: entryId };
}

export type LimitComparison = {
  field: string;
  label: string;
  value: number;
  direction: FieldLimit['direction'];
  period: FieldLimit['period'];
  total: number;
  relation: 'over' | 'under' | 'met';
};

export function trackerSavedReply(name: string, limits: LimitComparison[]): string {
  const base = `Saved the ${name} entry.`;
  if (!limits.length) return base;
  return `${base} ${limits.map(item => `${item.label} ${item.total}, ${item.relation} the limit of ${item.value}`).join('; ')}.`;
}

function roundTotal(value: number): number {
  return Math.round((value + Number.EPSILON) * 1000) / 1000;
}

function relationOf(total: number, limit: number): LimitComparison['relation'] {
  if (total === limit) return 'met';
  return total > limit ? 'over' : 'under';
}

function localDay(instant: Date | string, zone: string): string | undefined {
  try {
    return dateInZone(instant instanceof Date ? instant.toISOString() : instant, zone);
  } catch {
    return undefined;
  }
}

function mondayOnOrBefore(day: string): string {
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
  const back = weekday === 0 ? 6 : weekday - 1;
  return shiftDate(day, -back);
}

function windowFor(period: 'day' | 'week', day: string) {
  const start = period === 'day' ? day : mondayOnOrBefore(day);
  const end = period === 'day' ? day : shiftDate(start, 6);
  return {
    start,
    end,
    from: `${shiftDate(start, -1)}T00:00:00.000Z`,
    to: `${shiftDate(end, 2)}T00:00:00.000Z`
  };
}

async function summedField(
  pool: Pool, workspace: string, owner: string, contract: TrackerContract,
  entry: { id: string; values: Record<string, unknown>; occurredAt: string; timeZone: string },
  fieldName: string, period: 'day' | 'week', day: string
) {
  const window = windowFor(period, day);
  const stored = await selectTrackerEntriesBetween(pool, workspace, owner, contract.name, window.from, window.to);
  const rows = stored.some(row => row.id === entry.id)
    ? stored
    : [...stored, { id: entry.id, values: entry.values, occurredAt: new Date(entry.occurredAt), timeZone: entry.timeZone }];
  let total = 0;
  for (const row of rows) {
    const local = localDay(row.occurredAt, row.timeZone);
    if (!local || local < window.start || local > window.end) continue;
    const amount = row.values[fieldName];
    if (typeof amount !== 'number' || !Number.isFinite(amount)) continue;
    total += amount;
  }
  return roundTotal(total);
}

export async function limitComparisons(
  pool: Pool, workspace: string, owner: string, contract: TrackerContract,
  entry: { id: string; values: Record<string, unknown>; occurredAt: string; timeZone: string }
): Promise<LimitComparison[]> {
  const day = localDay(entry.occurredAt, entry.timeZone);
  const checks: LimitComparison[] = [];
  for (const field of contract.fields) {
    if (!field.limit) continue;
    const own = entry.values[field.name];
    if (typeof own !== 'number' || !Number.isFinite(own)) continue;
    const total = field.limit.period === 'entry' || !day
      ? roundTotal(own)
      : await summedField(pool, workspace, owner, contract, entry, field.name, field.limit.period, day);
    checks.push({
      field: field.name,
      label: field.label,
      value: field.limit.value,
      direction: field.limit.direction,
      period: field.limit.period,
      total,
      relation: relationOf(total, field.limit.value)
    });
  }
  return checks;
}
