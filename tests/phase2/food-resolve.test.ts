import { describe, expect, it } from 'vitest';
import { canonicalFoodName, scaleNutrients } from '../../apps/health-web/src/food-resolve.js';

describe('food portion scaling', () => {
  it('scales from the stored basis instead of trusting a meal total', () => {
    const scaled = scaleNutrients(100, { energyKcal: 60, proteinG: 3.2, fatG: 3.2, carbsG: 4.8 }, 250);
    expect(scaled.energyKcal).toBe(150);
    expect(scaled.proteinG).toBe(8);
  });

  it('maps common names to one food row', () => {
    expect(canonicalFoodName('Egg Whites')).toBe('egg whites');
    expect(canonicalFoodName('  Beetroot  ')).toBe('beetroot');
  });
});
