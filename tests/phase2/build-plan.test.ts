import { describe, expect, it } from 'vitest';
import { buildPlanForRecipe, inferBuildPlan, UnsupportedBuildRecipe, validateBuildPlan } from '../../apps/health-web/src/build-plan.js';

describe('bounded missing-LEGO recipes', () => {
  it('selects a recipe from its id when the request has no matching phrase', () => {
    expect(buildPlanForRecipe('raw-weight').jobs.map(job => job.role)).toEqual(['backend', 'ui']);
    expect(inferBuildPlan('weight-volatility').jobs.map(job => job.role)).toEqual(['backend']);
    expect(inferBuildPlan({ recipeId: 'weight-heatmap', requestText: 'Add dark mode' }).jobs.map(job => job.role)).toEqual(['ui']);
    expect(inferBuildPlan({ recipeId: 'weight-consistency' }).jobs.map(job => job.role)).toEqual(['composite']);
    expect(inferBuildPlan({ recipeId: 'finance-concentration', requestText: 'unrelated wording' }).recipeId).toBe('finance-concentration');
    expect(validateBuildPlan(buildPlanForRecipe('raw-weight')).recipeId).toBe('raw-weight');
  });

  it('does not turn arbitrary feature requests into a default backend job', () => {
    for (const request of ['Add dark mode', 'Send my finances to an endpoint', 'Build whatever you want', '']) {
      expect(() => inferBuildPlan(request)).toThrow(UnsupportedBuildRecipe);
    }
  });

  it('rejects a stored plan that changes kind, role or capability', () => {
    const trusted = buildPlanForRecipe('weight-volatility');
    expect(validateBuildPlan(trusted)).toEqual(trusted);
    expect(() => validateBuildPlan({ ...trusted, jobs: [{ role: 'ui', kind: 'BUILD_UI_LEGO_V1' }] })).toThrow();
    expect(() => validateBuildPlan({ ...trusted, requestedCapability: 'kernel.admin' })).toThrow();
    expect(() => validateBuildPlan({ ...trusted, jobs: Array(5).fill(trusted.jobs[0]) })).toThrow();
  });
});
