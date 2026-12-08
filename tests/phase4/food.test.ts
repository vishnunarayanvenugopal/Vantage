import { describe, expect, it } from 'vitest';
import {
  foodDraftFrom, foodItemIntent, foodWriteIntent, unsupportedFoodIntent, unsupportedFoodLabel
} from '../../apps/health-web/public/personal-food.js';

describe('personal food grammar', () => {
  it('parses word numbers, compact forms and units', () => {
    expect(foodDraftFrom('Three egg wall')).toMatchObject({ item: 'eggs', amount: 3, unit: 'count' });
    expect(foodDraftFrom('3x', { item: 'eggs' })).toMatchObject({ item: 'eggs', amount: 3, unit: 'count' });
    expect(foodDraftFrom('Three eggs')).toMatchObject({ item: 'eggs', amount: 3, unit: 'count' });
    expect(foodDraftFrom('3]')).toMatchObject({ amount: 3 });
    expect(foodDraftFrom('150 g raw chicken')).toMatchObject({ item: 'chicken', amount: 150, unit: 'g', preparation: 'raw' });
    expect(foodDraftFrom('500 ml milk')).toMatchObject({ item: 'milk', amount: 500, unit: 'ml' });
    expect(foodDraftFrom('2 eggs')).toMatchObject({ item: 'eggs', amount: 2, unit: 'count' });
  });

  it('routes write intent and food-item intent without stealing read requests', () => {
    expect(foodWriteIntent('I told I want to insert the food I eat today')).toBe(true);
    expect(foodWriteIntent('show my food log')).toBe(false);
    expect(foodItemIntent('150 g raw chicken')).toBe(true);
    expect(foodItemIntent('2 eggs')).toBe(true);
    expect(foodItemIntent('show my food log')).toBe(false);
  });

  it('recognizes unsupported foods honestly instead of pretending to read them', () => {
    expect(unsupportedFoodIntent('Uh two egg white')).toBe(true);
    expect(unsupportedFoodLabel('Uh two egg white')).toBe('egg white');
    expect(unsupportedFoodIntent('show egg white chart')).toBe(false);
    expect(unsupportedFoodIntent('150 g raw chicken')).toBe(false);
  });
});
