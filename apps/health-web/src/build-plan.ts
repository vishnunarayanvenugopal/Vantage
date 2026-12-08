import { z } from 'zod';
import type { TaskKind } from '../../phase2-builder/src/contracts.js';
import shippedRecipes from './build-recipes.json' with { type: 'json' };

/** A recipe is a bounded, verifier-supported candidate family, not arbitrary code. */
export type BuildRole = 'backend' | 'ui' | 'composite';
export type BuildRecipeId = 'raw-weight' | 'weight-volatility' | 'weight-heatmap' | 'weight-consistency' | 'finance-concentration';
export interface BuildPlanJob { role: BuildRole; kind: TaskKind; variant?: 'raw-weight' | 'finance-concentration' }
export interface BuildPlan {
  recipeId: BuildRecipeId;
  requestedCapability: string;
  summary: string;
  jobs: BuildPlanJob[];
}

export const buildRecipes = shippedRecipes as Record<BuildRecipeId, BuildPlan & { phrases: string[] }>;

const recipeIdSchema = z.enum(['raw-weight', 'weight-volatility', 'weight-heatmap', 'weight-consistency', 'finance-concentration']);
export class UnsupportedBuildRecipe extends Error {
  constructor() { super('No bounded builder recipe supports this request. The feature needs a separately reviewed recipe and verifier oracle.'); }
}

export function buildPlanForRecipe(raw: unknown): BuildPlan {
  const id = recipeIdSchema.parse(raw);
  return structuredClone(buildRecipes[id]);
}

const namedRecipeId = new RegExp(`\\b(${recipeIdSchema.options.join('|')})\\b`, 'i');

const phraseRecipeOrder = ['finance-concentration', 'raw-weight', 'weight-consistency', 'weight-volatility', 'weight-heatmap'] as const satisfies readonly BuildRecipeId[];

function carriedRecipeId(request: unknown): unknown {
  if (!request || typeof request !== 'object' || Array.isArray(request) || !('recipeId' in request)) return undefined;
  const id = request.recipeId;
  return id === undefined || id === null || id === '' ? undefined : id;
}

/** A carried recipe id selects the recipe. Phrase text is only a fallback for free text with no id. */
export function inferBuildPlan(request: string | { recipeId?: unknown; requestText?: string }): BuildPlan {
  const carried = carriedRecipeId(request);
  if (carried !== undefined) return buildPlanForRecipe(carried);
  const text = (typeof request === 'string' ? request : request.requestText ?? '').trim();
  const named = namedRecipeId.exec(text)?.[1]?.toLowerCase();
  if (named) return buildPlanForRecipe(named);
  if (!text || text.length > 500) throw new UnsupportedBuildRecipe();
  for (const id of phraseRecipeOrder) {
    if (buildRecipes[id].phrases.every(phrase => new RegExp(phrase, 'i').test(text))) return buildPlanForRecipe(id);
  }
  throw new UnsupportedBuildRecipe();
}

function reviewedPlanFields(plan: { recipeId: unknown; requestedCapability: unknown; summary: unknown; jobs: unknown }) {
  return { recipeId: plan.recipeId, requestedCapability: plan.requestedCapability, summary: plan.summary, jobs: plan.jobs };
}

/** Recheck stored plans before a worker creates jobs. Client-supplied plans never pass. */
export function validateBuildPlan(raw: unknown): BuildPlan {
  const candidate = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? Object.fromEntries(Object.entries(raw).filter(([key]) => key !== 'phrases'))
    : raw;
  const parsed = z.strictObject({
    recipeId: recipeIdSchema,
    requestedCapability: z.string(),
    summary: z.string(),
    jobs: z.array(z.strictObject({
      role: z.enum(['backend', 'ui', 'composite']),
      kind: z.enum(['BUILD_BACKEND_LEGO_V1', 'BUILD_UI_LEGO_V1', 'BUILD_COMPOSITE_V1']),
      variant: z.enum(['raw-weight', 'finance-concentration']).optional()
    })).min(1).max(4)
  }).parse(candidate);
  const trusted = buildRecipes[parsed.recipeId];
  if (JSON.stringify(reviewedPlanFields(parsed)) !== JSON.stringify(reviewedPlanFields(trusted))) throw new Error('Build plan differs from the reviewed recipe');
  return structuredClone(trusted);
}
