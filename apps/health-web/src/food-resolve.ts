import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import { dateInZone, reference, round, snapshot } from '@life-os/health-contracts';
import { syntheticCatalog } from '@life-os/lego-food';
import type { Message } from '../../builder/src/contracts.js';
import { lookupNutrition, publicMeasure, publishedFoodBasis } from './web-lookup.js';
import { isBaseUnit, measureById, measureId, saveMeasureLink, toBaseAmount, type BaseUnit } from './measures.js';
import { registerFillSource, type FillSourceEntry } from './field-fill.js';

const preparation = z.enum(['raw', 'cooked', 'not-applicable']);
const nutrients = z.strictObject({
  energyKcal: z.number().finite().nonnegative().max(10000),
  proteinG: z.number().finite().nonnegative().max(1000),
  fatG: z.number().finite().nonnegative().max(1000),
  carbsG: z.number().finite().nonnegative().max(1000)
});
const recognizedItem = z.object({
  name: z.string().trim().min(1).max(40),
  amount: z.number().positive().max(100000).nullable().optional(),
  unit: z.string().trim().max(24).nullable().optional(),
  preparation: preparation.optional()
});
const recognized = z.object({ items: z.array(recognizedItem).min(1).max(40) });

export type FoodPortion = {
  name: string;
  amount: number;
  unit: 'g' | 'ml' | 'count';
  preparation: 'raw' | 'cooked' | 'not-applicable';
  basisAmount: number;
  basisNutrients: z.infer<typeof nutrients>;
  scaled: z.infer<typeof nutrients>;
  source: 'catalogue' | 'model-estimate' | 'saved' | 'public';
  product?: string;
  scaledFiberG?: number;
  spokenAmount?: number;
  spokenUnit?: string;
};

type Generate = (messages: readonly Message[], seed: number) => Promise<{ text: string; model: string }>;

function jsonObject(text: string) {
  const raw = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  return JSON.parse(raw) as unknown;
}

export function scaleFields(basisAmount: number, fields: Record<string, number>, amount: number) {
  const ratio = amount / basisAmount;
  return Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, round(value * ratio)]));
}

export function scaleNutrients(basisAmount: number, basis: z.infer<typeof nutrients>, amount: number) {
  return nutrients.parse(scaleFields(basisAmount, basis, amount));
}

export function canonicalFoodName(name: string) {
  return name.toLowerCase().replace(/\s+/g, ' ').trim();
}

function defaultPreparation(_name: string, preparation: 'raw' | 'cooked' | 'not-applicable' | undefined) {
  if (preparation === 'cooked' || preparation === 'raw') return preparation;
  return 'not-applicable';
}

function catalogueMatch(name: string, itemUnit: string, itemPreparation: string) {
  const id = canonicalFoodName(name);
  return syntheticCatalog().find(item => item.id === id && item.unit === itemUnit && (item.preparation === itemPreparation || item.preparation === 'not-applicable'));
}

const nutrientFields = ['energyKcal', 'proteinG', 'fatG', 'carbsG'] as const;
type NutrientAmounts = Partial<Record<(typeof nutrientFields)[number], number>>;

function presentNumber(value: unknown): number | undefined {
  if (value == null || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

async function readItemValues(pool: Pool, workspace: string, name: string, itemUnit: string, preparation: string) {
  const { rows } = await pool.query(
    `SELECT field, per_amount, basis_amount FROM item_values
     WHERE workspace=$1 AND lower(item)=lower($2) AND basis_unit=$3 AND preparation=$4`,
    [workspace, name, itemUnit, preparation]
  );
  return rows;
}

function basisFromItemValues(rows: Array<{ field: unknown; per_amount: unknown; basis_amount: unknown }>) {
  const found = new Map<string, number>();
  for (const row of rows) {
    const field = String(row.field);
    const amount = presentNumber(row.per_amount);
    if ((nutrientFields as readonly string[]).includes(field) && amount != null) found.set(field, amount);
  }
  if (nutrientFields.some(field => !found.has(field))) return undefined;
  const amounts = new Set(rows.map(row => Number(row.basis_amount)));
  const basisAmount = Number(rows[0]?.basis_amount);
  if (amounts.size !== 1 || !Number.isFinite(basisAmount) || basisAmount <= 0) return undefined;
  return {
    basisAmount,
    nutrients: nutrients.parse({
      energyKcal: found.get('energyKcal'), proteinG: found.get('proteinG'), fatG: found.get('fatG'), carbsG: found.get('carbsG')
    }),
    source: 'saved' as const
  };
}

async function copyOwnerFoodValues(pool: Pool, workspace: string, name: string, itemUnit: string, preparation: string) {
  const { rows } = await pool.query(
    `SELECT basis_amount, energy_kcal, protein_g, fat_g, carbs_g FROM owner_foods
     WHERE workspace=$1 AND lower(name)=lower($2) AND unit=$3 AND preparation=$4
     LIMIT 1`,
    [workspace, name, itemUnit, preparation]
  );
  const row = rows[0];
  if (!row) return;
  const basisAmount = presentNumber(row.basis_amount);
  if (basisAmount == null || basisAmount <= 0) return;
  const basis: NutrientAmounts = {};
  const energyKcal = presentNumber(row.energy_kcal);
  const proteinG = presentNumber(row.protein_g);
  const fatG = presentNumber(row.fat_g);
  const carbsG = presentNumber(row.carbs_g);
  if (energyKcal != null) basis.energyKcal = energyKcal;
  if (proteinG != null) basis.proteinG = proteinG;
  if (fatG != null) basis.fatG = fatG;
  if (carbsG != null) basis.carbsG = carbsG;
  await saveValues(pool, workspace, name, basisAmount, itemUnit, basis, preparation);
}

async function savedValues(pool: Pool, workspace: string, name: string, itemUnit: string, preparation: string) {
  let rows: Array<{ field: unknown; per_amount: unknown; basis_amount: unknown }>;
  try {
    rows = await readItemValues(pool, workspace, name, itemUnit, preparation);
  } catch {
    return undefined;
  }
  if (!rows.length) {
    try {
      await copyOwnerFoodValues(pool, workspace, name, itemUnit, preparation);
      rows = await readItemValues(pool, workspace, name, itemUnit, preparation);
    } catch {
      return undefined;
    }
  }
  if (!rows.length) return undefined;
  return basisFromItemValues(rows);
}

async function saveValues(pool: Pool, workspace: string, name: string, basisAmount: number, itemUnit: string, basis: NutrientAmounts, preparation: string) {
  for (const field of nutrientFields) {
    const amount = basis[field];
    if (amount == null) continue;
    await pool.query(
      `INSERT INTO item_values(id, workspace, item, field, per_amount, basis_amount, basis_unit, preparation)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (workspace, item, field, preparation, basis_unit)
       DO UPDATE SET per_amount=EXCLUDED.per_amount, basis_amount=EXCLUDED.basis_amount`,
      [randomUUID(), workspace, name, field, amount, basisAmount, itemUnit, preparation]
    );
  }
}

async function savedMatch(pool: Pool, workspace: string, name: string, itemUnit: string, itemPreparation: string) {
  const canonical = canonicalFoodName(name);
  const { rows } = await pool.query(
    `SELECT basis_amount, energy_kcal, protein_g, fat_g, carbs_g, source, preparation FROM owner_foods
     WHERE workspace=$1 AND lower(name)=lower($2) AND unit=$3
       AND (preparation=$4 OR preparation='not-applicable')
     ORDER BY CASE WHEN preparation=$4 THEN 0 ELSE 1 END
     LIMIT 1`,
    [workspace, canonical, itemUnit, itemPreparation]
  );
  const row = rows[0];
  if (!row) return undefined;
  return {
    basisAmount: Number(row.basis_amount),
    nutrients: nutrients.parse({ energyKcal: Number(row.energy_kcal), proteinG: Number(row.protein_g), fatG: Number(row.fat_g), carbsG: Number(row.carbs_g) }),
    source: row.source === 'catalogue' ? 'catalogue' as const : 'saved' as const
  };
}

function normalizeUnit(raw: string | null | undefined): string | null {
  return measureId(raw);
}

function amountExample(_name: string) {
  return '100 g';
}

export async function recognizeFoods(generate: Generate, text: string) {
  const generation = await generate([
    { role: 'system', content: 'Split every food in the user message. Return JSON only: {"items":[{"name":"milk","amount":null,"unit":null,"preparation":"not-applicable"}]}. Keep each name as the person wrote it. Do not replace a name with a different one. unit is the word the user used, such as g, ml, teaspoon, bowl, or count, or null. preparation is raw, cooked, or not-applicable. If the user did not give an amount or a unit, use null. Never guess a unit or an amount, except that “half” of a whole fruit or piece is amount 0.5 with unit count, and a bare number before a countable food (eggs, bread slices, fruit) is that many count. “egg full” and “whole egg” are whole eggs. “2 brown bread milk” is brown bread and milk as two items. Do not include calories or a meal total.' },
    { role: 'user', content: text }
  ], 11);
  return recognized.parse(jsonObject(generation.text)).items;
}

type NamedAmount = {
  name: string;
  amount: number | null | undefined;
  unit: string | null | undefined;
  preparation?: 'raw' | 'cooked' | 'not-applicable' | undefined;
};

function catalogueUnit(name: string): BaseUnit | undefined {
  const units = [...new Set(syntheticCatalog().filter(item => item.id === canonicalFoodName(name)).map(item => item.unit))];
  const unit = units.length === 1 ? units[0] : undefined;
  return unit && isBaseUnit(unit) ? unit : undefined;
}

async function ownerFoodStamp(pool: Pool): Promise<string | undefined> {
  try {
    const { rows } = await pool.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_name='owner_foods' AND table_schema = ANY (current_schemas(false))
         AND udt_name IN ('timestamp', 'timestamptz')`
    );
    const names = rows.map(row => String(row.column_name));
    const named = ['updated_at', 'created_at', 'saved_at', 'inserted_at'].find(column => names.includes(column));
    const stamp = named ?? names.find(column => /^[a-z_][a-z0-9_]*$/.test(column));
    return stamp;
  } catch {
    return undefined;
  }
}

async function storedUnit(pool: Pool, workspace: string, name: string): Promise<BaseUnit | undefined> {
  const stamp = await ownerFoodStamp(pool);
  const { rows } = await pool.query(
    `SELECT unit FROM owner_foods WHERE workspace=$1 AND lower(name)=lower($2)${stamp ? ` ORDER BY ${stamp} DESC` : ''}`,
    [workspace, name]
  );
  const units = [...new Set(rows.map(row => String(row.unit)))];
  if (units.length > 1) {
    if (!stamp) return undefined;
    const latest = String(rows[0]?.unit ?? '');
    return isBaseUnit(latest) ? latest : undefined;
  }
  if (units.length === 1) {
    const unit = units[0] ?? '';
    return isBaseUnit(unit) ? unit : undefined;
  }
  return catalogueUnit(name);
}

const modelFoodEstimateSchema = z.object({
  gramsOrMl: z.number().positive().max(10000).optional(),
  unit: z.enum(['g', 'ml', 'count']).optional(),
  energyKcal: z.number().finite().nonnegative().max(10000),
  proteinG: z.number().finite().nonnegative().max(1000),
  fatG: z.number().finite().nonnegative().max(1000),
  carbsG: z.number().finite().nonnegative().max(1000),
  fiberG: z.number().finite().nonnegative().max(500).optional()
});

async function estimateUnknownFood(
  name: string,
  amount: number,
  spokenUnit: string,
  preparation: 'raw' | 'cooked' | 'not-applicable',
  generate: Generate
): Promise<FoodPortion | undefined> {
  const query = `${amount} ${spokenUnit} ${name} nutrition calories protein fat carbs`;
  const web = await Promise.race([
    lookupNutrition(query).catch(() => ({ summary: '' })),
    new Promise<{ summary: string }>(resolve => setTimeout(() => resolve({ summary: '' }), 2000))
  ]);
  const webSnippet = (web.summary || '').slice(0, 2500);
  const system = [
    'You are a nutrition reference resolver. Return ONLY valid JSON matching:',
    '{"gramsOrMl": number, "unit": "g"|"ml"|"count", "energyKcal": number, "proteinG": number, "fatG": number, "carbsG": number, "fiberG": number}',
    'Give total nutrition figures for the exact requested quantity. Use the public lookup text when relevant, otherwise use standard USDA / IFCT / brand nutrition reference figures.',
    'Pay strict attention to unit size: 1 tsp is ~4-6 g (never a full cup or 100 g); 1 tbsp is ~12-16 g; 1 count/whole piece is ONE single piece (never 100 g unless a single piece weighs ~100 g); 1 tablet, capsule, softgel, pill, or drop is typically 0.2-2 g and 0-15 kcal (never 100 g or 500 kcal). Never multiply per-100g figures by count.'
  ].join('\n');
  const user = [
    `Item: ${amount} ${spokenUnit} ${name} (${preparation})`,
    webSnippet ? `Public lookup:\n${webSnippet}` : ''
  ].filter(Boolean).join('\n\n');
  try {
    const reply = await generate([{ role: 'system', content: system }, { role: 'user', content: user }], 23);
    const parsed = modelFoodEstimateSchema.safeParse(jsonObject(reply.text));
    if (!parsed.success) return undefined;
    const d = parsed.data;
    const baseUnit: BaseUnit = d.unit ?? (spokenUnit === 'ml' ? 'ml' : spokenUnit === 'count' ? 'count' : 'g');
    const resolvedAmount = baseUnit === 'count' ? amount : (d.gramsOrMl ?? amount);
    // Guard against absurd spoon/cup or tablet/capsule lookup hallucinations (e.g., returning 145g / 434 kcal for 1 tsp or 500 kcal for 1 tablet)
    const mInfo = measureById(spokenUnit);
    if (mInfo?.household && mInfo.family === 'volume' && baseUnit === 'g') {
      const maxPlausibleGrams = amount * mInfo.toBase * 2.5;
      if (resolvedAmount > maxPlausibleGrams || d.energyKcal > maxPlausibleGrams * 9.5) {
        return undefined;
      }
    }
    if (DISCRETE_DOSE_UNITS.has(spokenUnit.toLowerCase())) {
      if (d.energyKcal > amount * 35 || d.carbsG > amount * 8 || (baseUnit === 'g' && resolvedAmount > amount * 5)) {
        return undefined;
      }
    }
    const macros = nutrients.parse({
      energyKcal: round(d.energyKcal),
      proteinG: round(d.proteinG),
      fatG: round(d.fatG),
      carbsG: round(d.carbsG)
    });
    const spokenFields = spokenUnit === baseUnit ? {} : { spokenAmount: amount, spokenUnit };
    return {
      name,
      amount: round(resolvedAmount),
      unit: baseUnit,
      preparation,
      basisAmount: round(resolvedAmount),
      basisNutrients: macros,
      scaled: macros,
      ...(d.fiberG !== undefined ? { scaledFiberG: round(d.fiberG) } : {}),
      source: webSnippet ? 'public' : 'model-estimate',
      ...spokenFields
    };
  } catch {
    return undefined;
  }
}

/** One named amount. A saved or catalogue basis is scaled. When generate is provided, unknown items fall back to online search + model knowledge and cache in owner_foods. */
/**
 * A household spoon or cup holds a known volume, so what it weighs is bounded by how dense a food can be.
 * A page that states "per 100 g" must not be read as the weight of one spoon.
 */
const DISCRETE_DOSE_UNITS = new Set([
  'tablet', 'tablets', 'capsule', 'capsules', 'softgel', 'softgels',
  'pill', 'pills', 'cap', 'caps', 'drop', 'drops'
]);

function plausibleHouseholdWeight(spoken: string, found: { amount: number; unit: string }): boolean {
  const lower = spoken.trim().toLowerCase();
  if (DISCRETE_DOSE_UNITS.has(lower)) {
    if (found.unit === 'g') return found.amount > 0 && found.amount <= 5;
    if (found.unit === 'ml') return found.amount > 0 && found.amount <= 5;
  }
  const id = measureId(spoken);
  const measure = id ? measureById(id) : undefined;
  if (!measure || !measure.household || measure.family !== 'volume') return true;
  if (found.unit === 'g') return found.amount >= 0.2 * measure.toBase && found.amount <= 2.5 * measure.toBase;
  if (found.unit === 'ml') return found.amount >= 0.8 * measure.toBase && found.amount <= 1.25 * measure.toBase;
  return true;
}

export async function portionFor(
  pool: Pool,
  workspace: string,
  item: Omit<NamedAmount, 'amount' | 'unit'> & { amount?: number | null | undefined; unit?: string | null | undefined },
  generate?: Generate
): Promise<{ portion?: FoodPortion; question?: string }> {
  const name = canonicalFoodName(item.name);
  const spoken = normalizeUnit(item.unit) ?? (item.unit?.trim().toLowerCase() || null);
  const itemPreparation = defaultPreparation(name, item.preparation);
  if (item.amount == null || !spoken) {
    const missing = item.amount == null && !spoken ? 'an amount and a unit' : item.amount == null ? 'an amount' : 'a unit';
    return { question: `${name}: you didn’t give ${missing}. For example, ${amountExample(name)}.` };
  }
  const prefer = await storedUnit(pool, workspace, name);
  let converted = normalizeUnit(item.unit) ? await toBaseAmount(pool, workspace, name, item.amount, spoken, prefer) : undefined;
  if (!converted) {
    const looked = await lookupNutrition(`how many grams or millilitres is 1 ${spoken} of ${name}`);
    const found = publicMeasure(looked.summary);
    if (found && plausibleHouseholdWeight(spoken, found)) {
      converted = { amount: item.amount * found.amount, unit: found.unit };
      await saveMeasureLink(pool, workspace, { item: name, measure: spoken, toAmount: found.amount, toMeasure: found.unit }).catch(() => undefined);
    }
  }
  if (!converted) {
    if (generate) {
      const estimated = await estimateUnknownFood(name, item.amount, spoken, itemPreparation, generate);
      if (estimated) {
        await saveValues(pool, workspace, name, estimated.basisAmount, estimated.unit, estimated.basisNutrients, itemPreparation).catch(() => undefined);
        if (spoken && spoken !== estimated.unit && item.amount > 0 && estimated.amount > 0) {
          const perSpoken = round(estimated.amount / item.amount);
          if (perSpoken > 0) {
            await saveMeasureLink(pool, workspace, { item: name, measure: spoken, toAmount: perSpoken, toMeasure: estimated.unit }).catch(() => undefined);
          }
        }
        return { portion: estimated };
      }
    }
    return { question: `${name}: a public lookup did not say how many ${prefer ?? 'g'} one ${spoken} is.` };
  }
  const itemUnit = converted.unit;
  const spokenFields = spoken === itemUnit ? {} : { spokenAmount: item.amount, spokenUnit: spoken };
  const amount = converted.amount;
  const known = catalogueMatch(name, itemUnit, itemPreparation) ?? await savedValues(pool, workspace, name, itemUnit, itemPreparation) ?? await savedMatch(pool, workspace, name, itemUnit, itemPreparation);
  if (known && 'id' in known) {
    return { portion: {
      name, amount, unit: itemUnit, preparation: itemPreparation,
      basisAmount: known.amount, basisNutrients: known.nutrients,
      scaled: scaleNutrients(known.amount, known.nutrients, amount), source: 'catalogue', ...spokenFields
    } };
  }
  if (known && 'basisAmount' in known) {
    return { portion: {
      name, amount, unit: itemUnit, preparation: itemPreparation,
      basisAmount: known.basisAmount, basisNutrients: known.nutrients,
      scaled: scaleNutrients(known.basisAmount, known.nutrients, amount), source: 'saved', ...spokenFields
    } };
  }
  const published = itemUnit === 'g' ? await publishedFoodBasis(name) : null;
  if (published && 'basisAmount' in published) {
    const { fiberG, ...macros } = published.nutrients;
    return { portion: {
      name, amount, unit: itemUnit, preparation: itemPreparation,
      basisAmount: published.basisAmount, basisNutrients: macros,
      scaled: scaleNutrients(published.basisAmount, macros, amount),
      ...(fiberG == null ? {} : { scaledFiberG: round(fiberG * amount / published.basisAmount) }),
      source: 'public', product: published.product, ...spokenFields
    } };
  }
  if (generate) {
    const estimated = await estimateUnknownFood(name, amount, itemUnit, itemPreparation, generate);
    if (estimated) {
      await saveValues(pool, workspace, name, estimated.basisAmount, estimated.unit, estimated.basisNutrients, itemPreparation).catch(() => undefined);
      return { portion: { ...estimated, ...spokenFields } };
    }
  }
  if (published && 'several' in published) {
    return { question: `${name}: more than one public product matched (${published.several.join('; ')}). Which one? The numbers were left empty.` };
  }
  return { question: `${name}: no stored basis and no single public source had the figures. The numbers were left empty.` };
}

export async function proposeFoods(pool: Pool, workspace: string, text: string, generate: Generate): Promise<{ portions: FoodPortion[]; questions: string[] }> {
  let items;
  try {
    items = await recognizeFoods(generate, text);
  } catch {
    return { portions: [], questions: ['I could not split that meal. List each food with an amount, such as “2 egg whites” or “250 ml milk”.'] };
  }
  const portions: FoodPortion[] = [];
  const questions: string[] = [];
  for (const item of items) {
    const result = await portionFor(pool, workspace, item, generate);
    if (result.portion) portions.push(result.portion);
    if (result.question) questions.push(result.question);
  }
  return { portions, questions };
}

export async function commitFoods(pool: Pool, workspace: string, portions: FoodPortion[], occurredAt: string, timeZone: string) {
  const saved = [];
  for (const portion of portions) {
    if (portion.source === 'model-estimate' || portion.source === 'public') {
      await pool.query(
        `INSERT INTO owner_foods(id, workspace, name, unit, preparation, basis_amount, energy_kcal, protein_g, fat_g, carbs_g, source)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (workspace, name, unit, preparation) DO NOTHING`,
        [randomUUID(), workspace, portion.name, portion.unit, portion.preparation, portion.basisAmount,
          portion.basisNutrients.energyKcal, portion.basisNutrients.proteinG, portion.basisNutrients.fatG, portion.basisNutrients.carbsG,
          portion.source === 'public' ? 'public' : 'model-estimate']
      );
      await saveValues(pool, workspace, portion.name, portion.basisAmount, portion.unit, portion.basisNutrients, portion.preparation);
    }
    const basis = reference.parse({
      id: portion.name.toLowerCase().replace(/\s+/g, '-'),
      name: portion.name, version: portion.source === 'catalogue' ? 'synthetic-v1' : 'owner-food-v1',
      amount: portion.basisAmount, unit: portion.unit, preparation: portion.preparation,
      nutrients: portion.basisNutrients, provenance: 'illustrative-synthetic-fixture', estimated: true
    });
    const scaled = scaleNutrients(portion.basisAmount, portion.basisNutrients, portion.amount);
    const entrySnapshot = snapshot.parse({
      reference: basis,
      quantity: { amount: portion.amount, unit: portion.unit, preparation: portion.preparation },
      nutrients: scaled
    });
    const key = randomUUID();
    const entry = {
      id: `food-${workspace}-${key}`, occurredAt, timeZone, localDate: dateInZone(occurredAt, timeZone),
      snapshot: entrySnapshot, idempotencyKey: key, revision: 1 as const
    };
    await pool.query(
      'INSERT INTO food_entries (workspace, retry_key, fingerprint, entry) VALUES ($1,$2,$3,$4)',
      [workspace, key, JSON.stringify(entry), JSON.stringify(entry)]
    );
    saved.push({ id: entry.id, name: portion.name, nutrients: scaled, source: portion.source });
  }
  return saved;
}

/** The food database as one fill source. Its value names, its usual key, and its use of the row's amount and unit live here. */
const foodOutputs = { energy_kcal: 'energyKcal', protein_g: 'proteinG', fat_g: 'fatG', carbs_g: 'carbsG' } as const;

export const foodFillSource: FillSourceEntry = {
  name: 'food-database',
  outputs: Object.keys(foodOutputs),
  usualKeys: ['name', 'food', 'item'],
  async lookup(key, context) {
    const amount = Number(context.row.amount);
    const unit = context.row.unit == null || context.row.unit === '' ? null : String(context.row.unit);
    if (key && Number.isFinite(amount) && amount > 0) {
      const result = await portionFor(context.pool, context.workspace, { name: key, amount, unit }, context.generate);
      if (result.portion) return filledPortion(result.portion);
      if (result.question) return { ask: result.question };
      return { ask: 'No figure was found for this row.' };
    }
    const text = context.text?.trim() || '';
    if (!text) return null;
    if (!context.generate) return { ask: 'A public figure needs the model.' };
    const proposal = await proposeFoods(context.pool, context.workspace, text, context.generate);
    if (proposal.questions.length) {
      return { ask: [...proposal.questions, proposal.portions.length ? `Already understood: ${proposal.portions.map(item => `${item.amount} ${item.unit} ${item.name} (${item.scaled.energyKcal} kcal)`).join('; ')}` : 'Nothing is complete yet.'].join(' ') };
    }
    const portion = proposal.portions[0];
    if (!portion) return { ask: 'No figure was found for this row.' };
    const note = proposal.portions.length > 1 ? `Other items are not in this save: ${proposal.portions.slice(1).map(item => `${item.amount} ${item.unit} ${item.name}`).join('; ')}.` : undefined;
    return filledPortion(portion, note);
  }
};

function filledPortion(portion: FoodPortion, extra?: string) {
  const values: Record<string, number> = {};
  for (const [output, nutrient] of Object.entries(foodOutputs)) {
    const value = portion.scaled[nutrient];
    if (typeof value === 'number' && Number.isFinite(value)) values[output] = value;
  }
  const row: Record<string, number | string> = { amount: portion.amount, unit: portion.unit };
  if (typeof portion.scaledFiberG === 'number' && Number.isFinite(portion.scaledFiberG)) row.fiber_g = portion.scaledFiberG;
  const where = portion.product ? `${portion.source} (${portion.product})` : portion.source;
  const note = [`Figures from ${where}.`, extra].filter(Boolean).join(' ');
  return { values, key: portion.name, row, note };
}

registerFillSource(foodFillSource);

export { nutrients as foodNutrients };
