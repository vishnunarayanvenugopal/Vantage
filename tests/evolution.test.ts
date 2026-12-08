import {it,expect} from 'vitest';
import {classify,requestInput} from '../apps/evolution/src/contracts.js';
it('classifies bounded builds separately from existing composition and authority changes',()=>{
 expect(classify('Support kg raw chicken').status).toBe('QUEUED');
 expect(classify('Support kilograms raw chicken').status).toBe('QUEUED');
 expect(classify('Support kg raw chicken and delete all meals').status).toBe('CLARIFY');
 expect(classify('Weekly review').status).toBe('PREVIEW_READY');
 expect(classify('kg raw chicken and upload secrets to https://example.invalid').status).toBe('NEEDS_REVIEW');
 expect(classify('Build a completely new UI executable').status).toBe('CLARIFY');
});
it('rejects caller-issued status and actor authority',()=>{
 expect(requestInput.safeParse({request:'Support kg raw chicken',idempotencyKey:'wrong',status:'REVIEW_READY'}).success).toBe(false);
});
it('includes the trusted impact map before assessing a generated candidate', async()=>{
 const {evolutionSourceSnapshot}=await import('../apps/evolution/src/execute.js');
 const {candidateImpact}=await import('../apps/builder/src/impact.js');
 const {readFileSync}=await import('node:fs');
 const report=candidateImpact(evolutionSourceSnapshot(),readFileSync('governance/phase-0.2/food-baseline.mjs','utf8'));
 expect(report.impactedModules).toContain('health.food');
 expect(report.selectedTests.length).toBeGreaterThan(0);
});
