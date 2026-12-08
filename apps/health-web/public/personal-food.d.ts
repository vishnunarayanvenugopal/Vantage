export type FoodDraft = {
  item?: string;
  amount?: number;
  unit?: string;
  preparation?: string;
  when?: 'today' | 'yesterday';
};

export function normalizeFoodText(text: string): string;
export function foodDraftFrom(text: string, seed?: FoodDraft): FoodDraft;
export function foodWriteIntent(text: string): boolean;
export function foodItemIntent(text: string): boolean;
export function unsupportedFoodIntent(text: string): boolean;
export function unsupportedFoodLabel(text: string): string;
export function splitMeal(text: string): Array<{ kind: 'catalog' | 'note'; text?: string; label: string; item?: string; detail?: string }>;
